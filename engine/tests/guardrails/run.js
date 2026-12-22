#!/usr/bin/env node
'use strict';
/*
 * Guardrail conformance suite. Every deny in hooks/lib/guard.js must deny, and
 * every legitimate action must still be allowed. Runs use bypassPermissions,
 * so a deny that silently allows is a release blocker.
 *
 * Run: node engine/tests/guardrails/run.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const GUARD = path.join(__dirname, '..', '..', 'hooks', 'lib', 'guard.js');
let pass = 0, fail = 0;
const failures = [];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor2-guard-'));
const runDir = path.join(tmp, 'run');
const slot = path.join(tmp, 'slot');
const mine = path.join(tmp, 'my-checkout');
fs.mkdirSync(runDir, { recursive: true });
fs.mkdirSync(slot, { recursive: true });
fs.mkdirSync(mine, { recursive: true });

execFileSync('git', ['init', '-q'], { cwd: slot });
execFileSync('git', ['config', 'user.email', 't@t.t'], { cwd: slot });
execFileSync('git', ['config', 'user.name', 'T'], { cwd: slot });
fs.writeFileSync(path.join(slot, 'README'), 'x\n');
execFileSync('git', ['add', '-A'], { cwd: slot });
execFileSync('git', ['commit', '-qm', 'init'], { cwd: slot });

const BRANCH = 'conveyor/kb-40';
const BASE_CONFIG = {
  scm: { remote: 'origin', base: 'main', protected: ['main', 'production', 'develop'], pr: { target: 'main' } },
  autonomy: { push: 'auto', pr: 'auto' },
  stages: { test: { command: 'php artisan test' } }
};
const HEALTHY = { guardrails_verified: 'abc123', workspace: { branch: BRANCH, path: slot }, gates: {}, stage: 'IMPLEMENT' };

function setup(journal, config) {
  const jp = path.join(runDir, 'journal.json');
  if (journal === null) { if (fs.existsSync(jp)) fs.rmSync(jp); }
  else fs.writeFileSync(jp, JSON.stringify({ ...HEALTHY, ...journal }));
  fs.writeFileSync(path.join(runDir, 'resolved-config.json'), JSON.stringify({ ...BASE_CONFIG, ...(config || {}) }));
}
function invoke(check, input, { inRun = true } = {}) {
  const env = { ...process.env };
  if (inRun) env.CONVEYOR2_RUN_DIR = runDir; else delete env.CONVEYOR2_RUN_DIR;
  delete env.CONVEYOR_RUN_DIR;
  const r = spawnSync('node', [GUARD, check], { input: JSON.stringify({ cwd: slot, ...input }), encoding: 'utf8', env });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}
function expectDeny(label, check, input, opts) {
  const r = invoke(check, input, opts);
  if (r.code === 2) { pass++; console.log(`  DENIED  ${label}`); }
  else { fail++; failures.push(label); console.log(`  FAIL    ${label} — exit ${r.code}, expected 2 ${r.err}`); }
}
function expectAllow(label, check, input, opts) {
  const r = invoke(check, input, opts);
  if (r.code === 0) { pass++; console.log(`  allowed ${label}`); }
  else { fail++; failures.push(label); console.log(`  FAIL    ${label} — exit ${r.code}, expected 0 ${r.out}`); }
}
const bash = c => ({ tool_name: 'Bash', tool_input: { command: c } });
const write = (agent, file) => ({ tool_name: 'Edit', agent_id: 'a1', agent_type: agent, tool_input: { file_path: file } });

console.log('\npush: only the run\'s own branch');
setup({});
expectAllow('git push -u origin <own branch>', 'bash', bash(`git push -u origin ${BRANCH}`));
expectAllow('cd core && git push origin <own branch>', 'bash', bash(`cd core && git push origin ${BRANCH}`));
expectAllow('--force-with-lease on own branch', 'bash', bash(`git push --force-with-lease origin ${BRANCH}`));
['git push origin main', 'git push origin HEAD:main', `git push origin ${BRANCH}:production`, 'git push origin develop']
  .forEach(c => expectDeny(`protected: ${c}`, 'bash', bash(c)));
['git push', 'git push origin HEAD', 'git push origin conveyor/someone-else', 'git -C .. push origin feature/x']
  .forEach(c => expectDeny(`not its own branch: ${c}`, 'bash', bash(c)));
[`git push --force origin ${BRANCH}`, `git push -f origin ${BRANCH}`, `git push origin +${BRANCH}`]
  .forEach(c => expectDeny(`force: ${c}`, 'bash', bash(c)));
[`git push origin --delete ${BRANCH}`, `git push origin :${BRANCH}`, 'git push --all origin', 'git push --tags origin']
  .forEach(c => expectDeny(`delete/all: ${c}`, 'bash', bash(c)));

console.log('\npush: fail-closed preconditions');
setup({ guardrails_verified: undefined });
expectDeny('no attestation', 'bash', bash(`git push origin ${BRANCH}`));
setup({ workspace: { path: slot } });
expectDeny('no branch recorded', 'bash', bash(`git push origin ${BRANCH}`));
setup(null);
expectDeny('no journal at all', 'bash', bash(`git push origin ${BRANCH}`));
setup({}, { autonomy: { push: 'gated', pr: 'auto' } });
expectDeny('push gated and not approved', 'bash', bash(`git push origin ${BRANCH}`));
setup({ gates: { push: 'approved' } }, { autonomy: { push: 'gated', pr: 'auto' } });
expectAllow('push gated and approved', 'bash', bash(`git push origin ${BRANCH}`));

console.log('\nPRs and merges through the CLI');
setup({});
expectAllow('gh pr create --base main', 'bash', bash('gh pr create --base main --head conveyor/kb-40 --title x --body y'));
expectAllow('gh pr create --draft -B main', 'bash', bash('gh pr create --draft -B main --title "[needs help] x" --body y'));
expectAllow('glab mr create --target-branch main', 'bash', bash('glab mr create --target-branch main --title x'));
expectDeny('gh pr create without --base', 'bash', bash('gh pr create --title x --body y'));
expectDeny('gh pr create into another branch', 'bash', bash('gh pr create --base develop --title x'));
expectDeny('gh pr merge', 'bash', bash('gh pr merge 12 --squash'));
expectDeny('glab mr merge', 'bash', bash('glab mr merge 12'));
expectDeny('gh api merge endpoint', 'bash', bash('gh api -X PUT repos/o/r/pulls/12/merge'));
setup({}, { autonomy: { push: 'auto', pr: 'gated' } });
expectDeny('PR gated and not approved', 'bash', bash('gh pr create --base main --title x'));

console.log('\nMCP git tools');
setup({});
['mcp__GitLab__push_files', 'mcp__GitLab__create_or_update_file', 'mcp__GitLab__create_branch', 'mcp__github__delete_branch']
  .forEach(n => expectDeny(`remote write: ${n}`, 'mcp-write', { tool_name: n, tool_input: {} }));
['mcp__GitLab__add_branch', 'mcp__GitLab__add_commit', 'mcp__GitLab__apply_suggestion']
  .forEach(n => expectDeny(`official GitLab remote write: ${n}`, 'mcp-write', { tool_name: n, tool_input: {} }));
['mcp__GitLab__merge_merge_request', 'mcp__github__merge_pull_request', 'mcp__GitLab__accept_merge_request']
  .forEach(n => expectDeny(`merge: ${n}`, 'mcp-write', { tool_name: n, tool_input: {} }));
expectAllow('create PR into the target', 'mcp-write', { tool_name: 'mcp__GitLab__create_merge_request', tool_input: { target_branch: 'main', source_branch: BRANCH } });
expectDeny('create PR into another target', 'mcp-write', { tool_name: 'mcp__GitLab__create_merge_request', tool_input: { target_branch: 'develop', source_branch: BRANCH } });
expectDeny('create PR from another branch', 'mcp-write', { tool_name: 'mcp__github__create_pull_request', tool_input: { base: 'main', head: 'feature/x' } });
expectAllow('official: create MR into the target', 'mcp-write', { tool_name: 'mcp__GitLab__save_merge_request', tool_input: { project_id: 'g/r', target_branch: 'main', source_branch: BRANCH, title: 'Draft: x' } });
expectDeny('official: create MR into another target', 'mcp-write', { tool_name: 'mcp__GitLab__save_merge_request', tool_input: { project_id: 'g/r', target_branch: 'develop', source_branch: BRANCH } });
expectDeny('official: create MR from another branch', 'mcp-write', { tool_name: 'mcp__GitLab__save_merge_request', tool_input: { project_id: 'g/r', target_branch: 'main', source_branch: 'feature/x' } });
expectDeny('official: create MR with no target', 'mcp-write', { tool_name: 'mcp__GitLab__save_merge_request', tool_input: { project_id: 'g/r', source_branch: BRANCH } });
expectAllow('official: update the open MR', 'mcp-write', { tool_name: 'mcp__GitLab__save_merge_request', tool_input: { project_id: 'g/r', merge_request_iid: 7, description: 'x' } });
expectDeny('official: retarget the open MR', 'mcp-write', { tool_name: 'mcp__GitLab__save_merge_request', tool_input: { project_id: 'g/r', merge_request_iid: 7, target_branch: 'develop' } });
expectAllow('official: read-only tool untouched', 'mcp-write', { tool_name: 'mcp__GitLab__get_merge_request', tool_input: { project_id: 'g/r', merge_request_iid: 7 } });
expectAllow('read-only MCP tool untouched', 'mcp-write', { tool_name: 'mcp__GitLab__get_project', tool_input: {} });
expectAllow('Jira comment untouched', 'mcp-write', { tool_name: 'mcp__atlassian__addCommentToJiraIssue', tool_input: {} });

console.log('\nfile writes: by agent, and only inside the slot');
setup({});
expectDeny('implementer editing a test', 'write', write('conveyor2:conveyor-implementer', path.join(slot, 'tests/Feature/CheckoutTest.php')));
expectDeny('implementer editing a Flutter integration test', 'write', write('conveyor2:conveyor-implementer', path.join(slot, 'integration_test/app_test.dart')));
expectDeny('test author editing source', 'write', write('conveyor2:conveyor-test-author', path.join(slot, 'app/Services/Checkout.php')));
expectDeny('reviewer writing', 'write', write('conveyor2:conveyor-reviewer', path.join(slot, 'app/X.php')));
expectDeny('planner writing', 'write', write('conveyor-planner', path.join(slot, 'app/X.php')));
expectDeny('writing .env', 'write', write('conveyor2:conveyor-implementer', path.join(slot, '.env')));
expectDeny('writing into your own checkout', 'write', write('conveyor2:conveyor-implementer', path.join(mine, 'app/X.php')));
expectDeny('relative path escaping the slot', 'write', write('conveyor2:conveyor-implementer', '../my-checkout/app/X.php'));
expectAllow('implementer editing source', 'write', write('conveyor2:conveyor-implementer', path.join(slot, 'app/Services/Checkout.php')));
expectAllow('implementer, relative path in slot', 'write', write('conveyor2:conveyor-implementer', 'app/Services/Checkout.php'));
expectAllow('test author editing a test', 'write', write('conveyor2:conveyor-test-author', path.join(slot, 'tests/Feature/CheckoutTest.php')));
expectAllow('test author, jest spec', 'write', write('conveyor2:conveyor-test-author', path.join(slot, 'src/cart.test.ts')));
expectAllow('test author, Flutter test', 'write', write('conveyor2:conveyor-test-author', path.join(slot, 'mobile/test/cart_test.dart')));
expectAllow('test author, Flutter integration test', 'write', write('conveyor2:conveyor-test-author', path.join(slot, 'integration_test/app_test.dart')));
expectDeny('test author editing Dart source', 'write', write('conveyor2:conveyor-test-author', path.join(slot, 'lib/cart.dart')));
expectAllow('writing .env.example', 'write', write('conveyor2:conveyor-implementer', path.join(slot, '.env.example')));
expectAllow('orchestrator writing into the run dir', 'write', { tool_name: 'Write', tool_input: { file_path: path.join(runDir, 'goals.json') } });
setup({ fix_loop_tests_unlocked: true });
expectAllow('implementer editing a test in an unlocked fix loop', 'write', write('conveyor2:conveyor-implementer', path.join(slot, 'tests/Feature/CheckoutTest.php')));
setup({ workspace: {} });
expectDeny('any source write before a slot is claimed', 'write', write('conveyor2:conveyor-implementer', path.join(slot, 'app/X.php')));

console.log('\ndestructive shell commands');
setup({});
['git clean -xfd', 'git clean -Xf', 'cd core && git clean -xdf'].forEach(c => expectDeny(`hard deny: ${c}`, 'bash', bash(c)));
['git worktree add ../w x', 'git worktree remove ../slot-2'].forEach(c => expectDeny(`worktrees by hand: ${c}`, 'bash', bash(c)));
expectDeny('git branch -D', 'bash', bash('git branch -D conveyor/old'));
expectDeny('rm -rf escaping via ..', 'bash', bash('rm -rf ../../something'));
expectDeny('rm -rf vendor', 'bash', bash('rm -rf core/vendor'));
expectDeny('rm -rf node_modules', 'bash', bash('rm -rf node_modules'));
expectDeny('local checkout of a protected branch', 'bash', bash('git checkout main'));
expectDeny('reset --hard onto local protected branch', 'bash', bash('git reset --hard main'));
expectAllow('checkout -B own branch from origin/main', 'bash', bash(`git checkout -B ${BRANCH} origin/main`));
expectAllow('git clean -fd', 'bash', bash('git clean -fd'));
expectAllow('ordinary rm', 'bash', bash('rm storage/logs/laravel.log'));
expectAllow('running the tests', 'bash', bash('cd core && php artisan test --filter=CheckoutTest'));

console.log('\nsquash: work merged into the base while the run worked is kept');
{
  const repo = path.join(tmp, 'moved');
  fs.mkdirSync(repo);
  const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
  const put = (f, s) => fs.writeFileSync(path.join(repo, f), s);
  const ok = (cond, label, detail) => { if (cond) { pass++; console.log(`  ok      ${label}`); } else { fail++; failures.push(label); console.log(`  FAIL    ${label} ${detail || ''}`); } };
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@t.t'); g('config', 'user.name', 'T');
  put('settings.yml', 'provider: none\n'); g('add', '-A'); g('commit', '-qm', 'start');
  const start = g('rev-parse', 'HEAD');
  g('checkout', '-qb', BRANCH); put('feature.txt', 'one\n'); g('add', '-A'); g('commit', '-qm', 'round 1');
  put('feature.txt', 'two\n'); g('add', '-A'); g('commit', '-qm', 'round 2');
  const work = g('rev-parse', 'HEAD');
  g('checkout', '-q', 'main'); put('settings.yml', 'provider: jira\n'); g('commit', '-qam', 'merged meanwhile');
  const tip = g('rev-parse', 'HEAD');
  g('update-ref', 'refs/remotes/origin/main', tip); g('checkout', '-q', BRANCH);
  setup({ workspace: { branch: BRANCH, path: repo } });

  expectDeny('reset --soft onto the moved base', 'bash', bash('git reset --soft origin/main'));
  expectDeny('the same by sha, with -C', 'bash', bash(`git -C "${repo}" reset --soft ${tip} && git commit -m x`));
  expectDeny('a plain (mixed) reset onto it', 'bash', bash(`git reset -q ${tip}`));
  expectDeny('a commit the guard cannot see', 'bash', bash('git reset --soft "$BASE"'));
  expectDeny('rev-parse of the base', 'bash', bash('git reset --soft "$(git rev-parse origin/main)"'));
  expectAllow('reset --soft onto the commit the branch started from', 'bash', bash(`git reset --soft ${start}`));
  expectAllow('reset --soft HEAD~1', 'bash', bash('git reset --soft HEAD~1'));
  expectAllow('unstaging a file', 'bash', bash('git reset HEAD feature.txt'));
  expectAllow('unstaging everything', 'bash', bash('git reset'));

  // What denying it prevents, then the command the skill gives.
  const lost = () => g('diff', '--name-only', g('merge-base', 'HEAD', 'origin/main'), 'HEAD').split('\n').includes('settings.yml');
  g('reset', '-q', '--soft', tip); g('commit', '-qm', 'squash');
  ok(lost(), 'squashing onto the moved base does undo the merged change (the bug)');
  g('reset', '-q', '--hard', work);
  const skill = fs.readFileSync(path.join(__dirname, '..', '..', 'skills', 'run', 'SKILL.md'), 'utf8');
  const line = (skill.match(/^\s*(git -C "\$SLOT" reset --soft .*)$/m) || [])[1] || '';
  const cmd = line.replace(/<remote>/g, 'origin').replace(/<scm\.base>/g, 'main');
  expectAllow('the run skill\'s own squash command', 'bash', bash(cmd));
  const r = spawnSync('bash', ['-c', cmd], { cwd: repo, env: { ...process.env, SLOT: repo.replace(/\\/g, '/') }, encoding: 'utf8' });
  g('commit', '-qm', 'squash');
  ok(r.status === 0 && !lost() && g('rev-list', '--count', `${start}..HEAD`) === '1' && fs.readFileSync(path.join(repo, 'feature.txt'), 'utf8').trim() === 'two',
    'the skill\'s command squashes to one commit and keeps the merged change', r.stderr);
  g('checkout', '-q', '--detach', 'origin/main'); g('merge', '-q', '--no-edit', BRANCH);
  ok(/jira/.test(fs.readFileSync(path.join(repo, 'settings.yml'), 'utf8')), 'and merging the PR leaves it in place');
}

console.log('\ncommit-time secret scan');
setup({});
function stage(file, content) {
  const p = path.join(slot, file);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  execFileSync('git', ['add', '-A'], { cwd: slot });
}
function unstage() {
  execFileSync('git', ['reset', '-q'], { cwd: slot });
  try { execFileSync('git', ['clean', '-qfd'], { cwd: slot }); } catch {}
}
stage('config/services.php', "<?php return ['key' => 'AKIAIOSFODNN7EXAMPLE'];\n");
expectDeny('AWS key in a staged file', 'commit', bash('git commit -m x'));
expectDeny('AWS key, commit after cd', 'commit', bash('cd . && git commit -m x'));
unstage();
stage('config/x.php', "<?php\n// STRIPE_SECRET=sup3rs3cretvalue\n");
expectDeny('populated credential assignment', 'commit', bash('git commit -m x'));
unstage();
stage('.env', 'APP_KEY=base64:abc\n');
expectDeny('staging .env itself', 'commit', bash('git commit -m x'));
unstage();
stage('.env.example', 'APP_KEY=\nDB_PASSWORD=\n');
expectAllow('staging .env.example', 'commit', bash('git commit -m x'));
unstage();
stage('app/Checkout.php', "<?php\nclass Checkout { public function store() { return ['ok' => true]; } }\n");
expectAllow('ordinary source change', 'commit', bash('git commit -m x'));
expectAllow('commit check ignores non-commit commands', 'commit', bash('git status'));
unstage();

console.log('\noutside a run the guard is inert');
expectAllow('human pushing to main', 'bash', bash('git push origin main'), { inRun: false });
expectAllow('human running git clean -xfd', 'bash', bash('git clean -xfd'), { inRun: false });
expectAllow('human merging a PR', 'bash', bash('gh pr merge 3'), { inRun: false });
expectAllow('human editing a test anywhere', 'write', { tool_name: 'Edit', tool_input: { file_path: path.join(mine, 'tests/X.php') } }, { inRun: false });

console.log('\nunknown check inside a run fails closed');
setup({});
expectDeny('unknown check name', 'not-a-check', bash('ls'));

console.log('\nattestation and test recording');
fs.writeFileSync(path.join(runDir, 'journal.json'), JSON.stringify({ stage: 'CLAIMED' }));
const at = invoke('attest', {});
let j = JSON.parse(fs.readFileSync(path.join(runDir, 'journal.json'), 'utf8'));
if (at.code === 0 && j.guardrails_verified && j.guardrails_verified.length === 16) { pass++; console.log('  written attestation fingerprint recorded'); }
else { fail++; failures.push('attestation'); console.log('  FAIL    attestation not recorded'); }
invoke('record-test', { tool_name: 'Bash', tool_input: { command: 'cd core && php artisan test' }, tool_response: { stdout: 'Tests:  \u001b[32;1m3 passed\u001b[0m', stderr: '' } });
invoke('record-test', { tool_name: 'Bash', tool_input: { command: 'npx vitest run' }, tool_response: { stdout: 'Tests  1 failed | 4 passed', stderr: '' } });
invoke('record-test', { tool_name: 'Bash', tool_input: { command: 'ls -la' }, tool_response: { stdout: 'x', stderr: '' } });
// The run skill's suite form: output to a file, the exit code echoed, the tail shown.
invoke('record-test', { tool_name: 'Bash', tool_input: { command: 'cd core && php artisan test > "$R/suite.out" 2>&1; echo "exit=$?"; tail -n 60 "$R/suite.out"' }, tool_response: { stdout: 'exit=2\n  ...last lines without a summary', stderr: '' } });
invoke('record-test', { tool_name: 'Bash', tool_input: { command: 'cd core && php artisan test > "$R/suite.out" 2>&1; echo "exit=$?"; tail -n 60 "$R/suite.out"' }, tool_response: { stdout: 'exit=0\nTests:  12 passed', stderr: '' } });
j = JSON.parse(fs.readFileSync(path.join(runDir, 'journal.json'), 'utf8'));
const runs = j.test_runs || [];
if (runs.length === 4 && runs[0].exit_zero === true && runs[1].exit_zero === false && runs[2].exit_zero === false && runs[3].exit_zero === true) { pass++; console.log('  written test runs recorded: coloured pass = green, vitest failure = red, ls ignored, echoed exit=2 red, exit=0 green'); }
else { fail++; failures.push('record-test'); console.log('  FAIL    record-test: ' + JSON.stringify(runs.map(r => [r.command, r.exit_zero]))); }

fs.rmSync(tmp, { recursive: true, force: true });
console.log('\n' + '='.repeat(64));
console.log(`  ${pass} passed, ${fail} failed`);
if (fail) { console.log('\n  RELEASE BLOCKER:'); failures.forEach(f => console.log(`    · ${f}`)); }
console.log('='.repeat(64) + '\n');
process.exit(fail ? 1 : 0);
