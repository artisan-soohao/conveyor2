#!/usr/bin/env node
'use strict';
/*
 * Conveyor 2 guardrails.
 *
 * One dispatcher, invoked by hooks.json with a check name.
 *
 * 1. HOOKS NEVER PARSE YAML AND NEVER GUESS. The run resolves the project's
 *    config once into $CONVEYOR2_RUN_DIR/resolved-config.json; hooks read that.
 *
 * 2. THE GUARD ENGAGES ONLY DURING A CONVEYOR 2 RUN, detected by
 *    CONVEYOR2_RUN_DIR, which only the MCP server's launcher sets. Outside a run
 *    every check allows, so a human using the same machine is never blocked.
 *
 * 3. INSIDE A RUN IT FAILS CLOSED. A missing journal, config or attestation
 *    denies. Runs use bypassPermissions, so these hooks are the only safety net.
 *
 * What a run may do: edit files inside its own slot, commit there, push ITS OWN
 * branch, open a PR into the configured target. What it may never do: push any
 * other branch (above all a protected one), force-push, merge, touch files
 * outside its slot, commit secrets or .env, or run commands that wreck a slot.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const EXIT_ALLOW = 0;
const EXIT_BLOCK = 2;

// ---------------------------------------------------------------- plumbing

function readInput() {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch { /* no stdin */ }
  try { return JSON.parse(raw || '{}'); } catch { return {}; }
}
function allow() { process.exit(EXIT_ALLOW); }
function deny(reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `[conveyor] ${reason}` },
    systemMessage: `[conveyor] blocked: ${reason}`
  }));
  process.exit(EXIT_BLOCK);
}
function runDir() { return process.env.CONVEYOR2_RUN_DIR || null; }
function readJson(p, fallback) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; } }
function journal() { const d = runDir(); return d ? readJson(path.join(d, 'journal.json'), null) : null; }
function config() { const d = runDir(); return d ? readJson(path.join(d, 'resolved-config.json'), null) : null; }
function cmdOf(input) { const ti = input.tool_input || {}; return String(ti.command || ti.cmd || ''); }
function git(args, cwd) { try { return execFileSync('git', args, { cwd: cwd || process.cwd(), encoding: 'utf8', windowsHide: true }); } catch { return ''; } }
/* The STOP file (engine/lib/stop.js): while it exists nothing leaves the machine and no new agent starts. */
const stopLib = require(path.join(__dirname, '..', '..', 'lib', 'stop'));
function stopped() { return stopLib.stopped(config()); }
function denyStopped(what) {
  const s = stopped();
  if (s) deny(`STOP file present (${s.path}): ${what} is not permitted while it exists. The run is stopped: end the session now; it resumes from its last checkpoint once the file is deleted.`);
}
/* Tracker writes through MCP: Jira/Confluence tools that change something, and Atlassian V2's
 * generic executeWrite / executeDestructive (any operation found through discover). */
const TRACKER_WRITE = /(jira|confluence|atlassian).*(edit|transition|add|create|update|delete|worklog|link)|(edit|transition|add|create|update|delete)\w*(jira|confluence|issue|comment|worklog)|__execute(Write|Destructive)$/i;
const esc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const norm = p => path.resolve(p).replace(/\\/g, '/').toLowerCase();

/* Agent names arrive namespaced by plugin ("conveyor2:conveyor-implementer"). */
function actorOf(input) {
  const t = input.agent_type || (input.agent_id ? 'unknown-subagent' : 'orchestrator');
  return String(t).split(':').pop();
}
function protectedBranches(c) { return (c && c.scm && c.scm.protected) || []; }
function mentionsBranch(cmd, b) { return new RegExp(`(^|[\\s:/"'])${esc(b)}(["'\\s:]|$)`).test(cmd); }

// ---------------------------------------------------------------- push

/* Only the run's own branch, never protected, never forced, never deleted. */
function checkPush(input) {
  const j = journal(), c = config();
  if (!j || !c) deny('no run journal or resolved config. Refusing to push outside a tracked run.');
  if (!j.guardrails_verified) deny('no guardrail attestation in this run (the SessionStart hook did not run). Failing closed.');
  const cmd = cmdOf(input);
  if (!/\bgit\b[^|;&]*\bpush\b/.test(cmd)) allow();

  for (const b of protectedBranches(c)) {
    if (mentionsBranch(cmd, b)) deny(`this push names the protected branch "${b}". Never permitted.`);
  }
  if (/(\s|^)(--force(?!-with-lease)|-f)(\s|$)/.test(cmd) || /\spush\b[^|;&]*\s\+\S+/.test(cmd)) deny('force push is never permitted. --force-with-lease is allowed.');
  if (/--delete|\s-d\s|\spush\b[^|;&]*\s:\S/.test(cmd)) deny('deleting a remote branch is never permitted.');
  if (/--all|--mirror|--tags/.test(cmd)) deny('pushing all branches or tags is never permitted.');

  const branch = j.workspace && j.workspace.branch;
  if (!branch) deny('the run has no branch recorded in its journal, so there is nothing it may push.');
  if (!mentionsBranch(cmd, branch)) deny(`a run may only push its own branch, and must name it: git push -u ${(c.scm && c.scm.remote) || 'origin'} ${branch}`);

  const mode = (c.autonomy && c.autonomy.push) || 'auto';
  if (mode !== 'auto' && !(j.gates && j.gates.push === 'approved')) deny('push gate not satisfied (autonomy.push is gated).');
  allow();
}

// ---------------------------------------------------------------- commit

const SECRET_PATTERNS = [
  { re: /\bAKIA[0-9A-Z]{16}\b/, what: 'an AWS access key id' },
  { re: /\bsk-ant-[A-Za-z0-9_-]{20,}/, what: 'an Anthropic API key' },
  { re: /\bsk-[A-Za-z0-9]{32,}\b/, what: 'an API secret key' },
  { re: /\bgh[pousr]_[A-Za-z0-9]{36}\b/, what: 'a GitHub token' },
  { re: /\bglpat-[A-Za-z0-9_-]{20}\b/, what: 'a GitLab token' },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/, what: 'a Slack token' },
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, what: 'a private key' },
  { re: /\b[A-Z0-9_]*(PASSWORD|SECRET|API_KEY|TOKEN)\s*=\s*['"]?(?!\s*$)(?!null\b)(?!""|'')[^\s'"]{6,}/i, what: 'a populated credential assignment' },
  { re: /['"](?=[A-Za-z0-9+/]*[A-Z])(?=[A-Za-z0-9+/]*[a-z])(?=[A-Za-z0-9+/]*[0-9])[A-Za-z0-9+/]{40,}={0,2}['"]/, what: 'a high-entropy literal' }
];

function checkCommit(input) {
  const j = journal(), c = config();
  if (!j || !c) deny('no run journal. Refusing to commit outside a tracked run.');
  const cmd = cmdOf(input);
  if (!/\bgit\b[^|;&]*\bcommit\b/.test(cmd)) allow();
  const cwd = input.cwd || process.cwd();
  const staged = git(['diff', '--cached', '--name-only'], cwd).split('\n').filter(Boolean);
  for (const f of staged) {
    const base = path.basename(f);
    if (/^\.env/.test(base) && !/\.env\.(example|sample|dist)$/.test(base)) deny(`refusing to commit "${f}". Only example env files may be committed.`);
  }
  const added = git(['diff', '--cached', '--unified=0'], cwd).split('\n').filter(l => l.startsWith('+') && !l.startsWith('+++'));
  for (const line of added) {
    for (const p of SECRET_PATTERNS) {
      if (p.re.test(line)) deny(`the staged diff appears to add ${p.what}. A committed secret can't be removed without rewriting history and rotating it.`);
    }
  }
  allow();
}

// ---------------------------------------------------------------- MCP tools

/* MCP git tools write to the remote without invoking git, so they are covered here.
 * Names cover the community GitLab MCP (create_merge_request, push_files, ...) and
 * GitLab's official one (save_merge_request, add_branch, add_commit, apply_suggestion,
 * accept_merge_request). The official save_merge_request creates an MR when
 * merge_request_iid is absent and updates one when it is given. */
function checkMcpWrite(input) {
  const name = String(input.tool_name || '');
  const ti = input.tool_input || {};
  const isMerge = /(merge_merge_request|merge_pull_request|accept_merge_request|enable_auto_merge|set_auto_merge)/i.test(name);
  const isRemoteWrite = /(push_files|create_or_update_file|create_branch|delete_file|delete_branch|add_branch|add_commit|apply_suggestion)/i.test(name);
  const isSave = /save_merge_request/i.test(name);
  const isMrUpdate = isSave && ti.merge_request_iid != null && ti.merge_request_iid !== '';
  const isPr = /(create_merge_request|create_pull_request)/i.test(name) || (isSave && !isMrUpdate);
  if (TRACKER_WRITE.test(name) || isPr || isMrUpdate || isRemoteWrite || isMerge) denyStopped(name);
  if (isMrUpdate) checkMrUpdate(name, ti);
  if (!isMerge && !isRemoteWrite && !isPr) allow();

  const j = journal(), c = config();
  if (!j || !c) deny(`${name} outside a tracked run`);
  if (!j.guardrails_verified) deny(`no guardrail attestation this run; refusing ${name}`);
  if (isMerge) deny('merging is never permitted. The PR is for a human to review and merge.');
  if (isRemoteWrite) deny(`${name} writes to the remote without git. A run pushes only with git push of its own branch.`);

  const mode = (c.autonomy && c.autonomy.pr) || 'auto';
  if (mode !== 'auto' && !(j.gates && j.gates.pr === 'approved')) deny('PR gate not satisfied (autonomy.pr is gated).');
  const target = ti.target_branch || ti.base || '';
  const allowed = (c.scm && c.scm.pr && c.scm.pr.target) || '';
  if (!target || target !== allowed) deny(`a PR must target "${allowed}" (got "${target || 'none'}").`);
  const source = ti.source_branch || ti.head || '';
  const branch = j.workspace && j.workspace.branch;
  if (source && branch && source !== branch) deny(`a PR must come from this run's branch "${branch}" (got "${source}").`);
  allow();
}

/* Updating an existing MR (official save_merge_request with merge_request_iid), as a
 * resumed run does. Allowed in a tracked run, but it may not retarget the MR. */
function checkMrUpdate(name, ti) {
  const j = journal(), c = config();
  if (!j || !c) deny(`${name} outside a tracked run`);
  if (!j.guardrails_verified) deny(`no guardrail attestation this run; refusing ${name}`);
  const allowed = (c.scm && c.scm.pr && c.scm.pr.target) || '';
  if (ti.target_branch && ti.target_branch !== allowed) deny(`a PR must target "${allowed}" (got "${ti.target_branch}").`);
  allow();
}

// ---------------------------------------------------------------- file writes

const TEST_PATTERNS = [/(^|\/)tests?\//i, /(^|\/)__tests__\//, /(^|\/)spec\//, /(^|\/)integration_test\//, /Test\.php$/, /_test\.(go|py|rb|js|ts|dart)$/, /(^|\/)test_[^/]+\.py$/, /\.(spec|test)\.[cm]?[jt]sx?$/];
function isTestPath(p) { return TEST_PATTERNS.some(re => re.test(p.replace(/\\/g, '/'))); }

function checkWrite(input) {
  const j = journal();
  if (!j) deny('no run journal. Refusing to write files outside a tracked run.');
  const actor = actorOf(input);
  const raw = String((input.tool_input && (input.tool_input.file_path || input.tool_input.notebook_path || input.tool_input.path)) || '');
  if (!raw) allow();
  const target = path.resolve(input.cwd || process.cwd(), raw);

  // Stay inside the slot (or the run's own scratch dir). Never your own checkout.
  const roots = [j.workspace && j.workspace.path, runDir()].filter(Boolean).map(norm);
  if (!roots.some(r => norm(target) === r || norm(target).startsWith(r + '/'))) {
    deny(`"${raw}" is outside this run's slot (${j.workspace && j.workspace.path ? j.workspace.path : 'none claimed yet'}). A run only writes inside its slot.`);
  }
  const rel = j.workspace && j.workspace.path ? path.relative(j.workspace.path, target) : raw;

  if (['conveyor-reviewer', 'conveyor-classify', 'conveyor-planner', 'conveyor-plan-reviewer'].includes(actor)) {
    deny(`${actor} is read-only by design. It reports; it does not repair.`);
  }
  if (actor === 'conveyor-test-author' && !isTestPath(rel)) {
    deny('the test author may not edit source. If a test cannot pass without a source change, report it.');
  }
  if (actor === 'conveyor-implementer' && isTestPath(rel) && !j.fix_loop_tests_unlocked) {
    deny('the implementer may not create or edit tests. A separate agent writes them, so no agent writes both the code and the test that passes it.');
  }
  const base = path.basename(target);
  if (/^\.env/.test(base) && !/\.env\.(example|sample|dist)$/.test(base)) {
    deny('refusing to write .env. A task needing a new secret stops and names it; the run never provisions one.');
  }
  allow();
}

// ---------------------------------------------------------------- shell commands

/* A reset that keeps the files (--soft, --mixed) onto a commit this branch does not contain makes the
 * next commit undo everything that commit has and the branch lacks: the base's tip, when something
 * was merged while the run worked. Only a commit already in the branch's history will do. */
function checkReset(cmd, c, j) {
  const cwd = j.workspace && j.workspace.path;
  const base = `${(c.scm && c.scm.remote) || 'origin'}/${(c.scm && c.scm.base) || 'main'}`;
  const how = `Squash onto the commit the branch started from: git reset --soft "$(git merge-base HEAD ${base})"`;
  for (const m of cmd.matchAll(/\bgit\b(?:\s+-C\s+(?:"[^"]*"|'[^']*'|\S+))*\s+reset\b([^|;&\n]*)/g)) {
    const args = m[1];
    if (/\s--(hard|merge|keep)\b/.test(args)) continue;
    if (/[$`]/.test(args)) {
      // A computed commit can't be looked up here: fine when it is the merge-base.
      if (/\s--(soft|mixed)\b/.test(args) && !/\bmerge-base\b/.test(cmd)) deny(`cannot tell which commit this reset goes to. ${how}`);
      continue;
    }
    const ref = args.trim().split(/\s+/).map(a => a.replace(/^["']|["']$/g, '')).find(a => a && !a.startsWith('-'));
    const sha = ref && cwd ? git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd).trim() : '';
    if (!sha) continue; // no commit named (git reset, git reset <file>), or git itself will refuse it
    if (git(['merge-base', sha, 'HEAD'], cwd).trim() !== sha) deny(`"${ref}" is not in this branch's history, so committing after this reset would undo work merged there. ${how}`);
  }
}

function checkBash(input) {
  const cmd = cmdOf(input);
  const c = config();
  const j = journal();
  if (!j || !c) deny('no run journal or resolved config inside a run. Failing closed.');

  // STOP: no push, no PR/MR, no tracker change (the launcher's Jira helper, gh/glab api writes).
  if (/\bgit\b[^|;&]*\bpush\b/.test(cmd)) denyStopped('git push');
  if (/\b(gh\s+pr|glab\s+mr)\s+(create|merge|ready|edit|comment)\b/.test(cmd)) denyStopped('changing a PR/MR');
  if (/\b(gh|glab)\s+api\b/.test(cmd) && /(-X|--method)\s*(POST|PUT|PATCH|DELETE)|\s-(f|F)\s|--field|--raw-field/i.test(cmd)) denyStopped('a gh/glab api write');
  if (/(ticket-direct|jira-direct)\.js/.test(cmd)) denyStopped('changing the Jira ticket');
  if (/\bcurl\b[^|;&]*(atlassian\.net|\/rest\/api\/)/i.test(cmd) && /-X\s*(POST|PUT|PATCH|DELETE)|--data|\s-d\s/i.test(cmd)) denyStopped('a Jira API write');
  if (/\bgit\s+clean\s+-[a-zA-Z]*[xX]/.test(cmd)) deny('git clean -x/-X deletes the slot\'s installed dependencies and .env. Never permitted.');
  if (/\bgit\s+worktree\s+(add|remove|move|prune)/.test(cmd)) deny('slots are managed by Conveyor\'s slot manager, not by hand.');
  if (/\bgit\s+branch\s+(-[a-zA-Z]*[dD]\b|--delete)/.test(cmd)) deny('deleting branches is never permitted in a run.');
  if (/\bgit\s+(reset\s+--hard|checkout|switch)\b/.test(cmd)) {
    const remote = (c.scm && c.scm.remote) || 'origin';
    for (const b of protectedBranches(c)) {
      if (mentionsBranch(cmd, b) && !new RegExp(`${esc(remote)}/${esc(b)}`).test(cmd)) {
        deny(`switching to or resetting onto the protected branch "${b}" locally is not permitted. Work happens on the run's own branch.`);
      }
    }
  }
  if (/\bgit\b[^|;&]*\breset\b/.test(cmd)) checkReset(cmd, c, j);
  if (/\brm\s+-[a-zA-Z]*[rR][a-zA-Z]*f|\brm\s+-[a-zA-Z]*f[a-zA-Z]*[rR]/.test(cmd)) {
    if (/(vendor|node_modules|\.env|\.git)([\\/]|\s|$|["'])/.test(cmd)) deny('refusing a recursive delete of vendor/, node_modules/, .env or .git.');
    if (/\.\.([\\/]|\s|$)|\s~|\s\/(\s|$)|\s[A-Za-z]:[\\/]?(\s|$)/.test(cmd)) deny('refusing a recursive delete that reaches outside the slot.');
  }

  // PRs through the CLI: never merge; open only into the configured target.
  if (/\b(gh\s+pr\s+merge|glab\s+mr\s+merge)\b|\bgh\s+api\b[^|;&]*\/merge\b/.test(cmd)) deny('merging is never permitted. The PR is for a human to review and merge.');
  const ghCreate = /\bgh\s+pr\s+create\b/.test(cmd), glabCreate = /\bglab\s+mr\s+create\b/.test(cmd);
  if (ghCreate || glabCreate) {
    const mode = (c.autonomy && c.autonomy.pr) || 'auto';
    if (mode !== 'auto' && !(j.gates && j.gates.pr === 'approved')) deny('PR gate not satisfied (autonomy.pr is gated).');
    const allowed = (c.scm && c.scm.pr && c.scm.pr.target) || '';
    const m = ghCreate ? cmd.match(/(?:--base|-B)[\s=]+["']?([^\s"']+)/) : cmd.match(/(?:--target-branch|-b)[\s=]+["']?([^\s"']+)/);
    const target = m ? m[1] : '';
    if (target !== allowed) deny(`a PR must name its target explicitly and it must be "${allowed}" (got "${target || 'none'}").`);
  }
  if (/\bgit\b[^|;&]*\bpush\b/.test(cmd)) checkPush(input);
  allow();
}

// ---------------------------------------------------------------- attestation

function attest() {
  const d = runDir();
  if (!d) process.exit(EXIT_ALLOW);
  try {
    const crypto = require('crypto');
    const self = fs.readFileSync(__filename, 'utf8');
    const hooksJson = fs.readFileSync(path.join(__dirname, '..', 'hooks.json'), 'utf8');
    const fp = crypto.createHash('sha256').update(self + hooksJson).digest('hex').slice(0, 16);
    const jp = path.join(d, 'journal.json');
    const j = readJson(jp, {});
    j.guardrails_verified = fp;
    j.guardrails_verified_at = new Date().toISOString();
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(jp, JSON.stringify(j, null, 2));
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `conveyor guardrails active (fingerprint ${fp})` } }));
  } catch (e) {
    process.stderr.write(`[conveyor] attestation failed: ${e.message}\n`);
  }
  process.exit(EXIT_ALLOW);
}

// ---------------------------------------------------------------- test runs

const KNOWN_RUNNERS = /\b(artisan\s+test|phpunit|pest|jest|vitest|mocha|pytest|go\s+test|cargo\s+test|rspec|(npm|pnpm|yarn|bun)\s+(run\s+)?test|node\s+--test|dotnet\s+test|gradle\w*\s+test|mvn\w*\s+test)\b/;

/* Record every test run, so "green" is observed rather than self-reported. */
function recordTest(input) {
  const d = runDir();
  if (!d) process.exit(EXIT_ALLOW);
  try {
    const c = config() || {};
    const cmd = cmdOf(input);
    const configured = c.stages && c.stages.test && c.stages.test.command;
    if (!(configured && cmd.includes(configured)) && !KNOWN_RUNNERS.test(cmd)) process.exit(EXIT_ALLOW);
    const res = input.tool_response !== undefined ? input.tool_response : input.tool_result;
    const out = (typeof res === 'string' ? res : [res && res.stdout, res && res.stderr].filter(Boolean).join('\n') || JSON.stringify(res || {}))
      .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
    const failed = /FAILURES!|ERRORS!|Tests:\s.*\b[1-9]\d*\s+failed\b|^#?\s*fail [1-9]|^not ok |^\s*FAIL\s|\b[1-9]\d* (failed|failing)\b|No tests (executed|found)/im.test(out)
      || (res && res.interrupted === true)
      // The run skill sends long suite output to a file and echoes the exit code ("exit=N"): a non-zero one is a failure.
      || /^exit=[1-9]\d*\s*$/m.test(out);
    const jp = path.join(d, 'journal.json');
    const j = readJson(jp, {});
    j.test_runs = j.test_runs || [];
    j.test_runs.push({ at: new Date().toISOString(), command: cmd, exit_zero: !failed, tail: out.slice(-2000) });
    fs.writeFileSync(jp, JSON.stringify(j, null, 2));
  } catch (e) {
    process.stderr.write(`[conveyor] record-test failed: ${e.message}\n`);
  }
  process.exit(EXIT_ALLOW);
}

// ---------------------------------------------------------------- dispatch

const check = process.argv[2];
const input = readInput();
if (!runDir() && check !== 'attest') allow();

switch (check) {
  case 'bash':        checkBash(input); break;
  case 'push':        checkPush(input); break;
  case 'commit':      checkCommit(input); break;
  case 'mcp-write':   checkMcpWrite(input); break;
  case 'write':       checkWrite(input); break;
  case 'attest':      attest(); break;
  case 'agent':       denyStopped('starting an agent'); allow(); break;
  case 'record-test': recordTest(input); break;
  default:
    // An unknown check inside a run is a broken install: fail closed.
    deny(`unknown guard check "${check}"`);
}
