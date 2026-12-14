#!/usr/bin/env node
'use strict';
/*
 * The command the SUITE step runs: by default only the task's own tests, not the
 * whole suite (stages.test.scope: related | full; default related).
 *
 * Why: a whole suite on a dev machine is slow and full of tests that need
 * services the slot does not have (Redis, a shared schema, Linux paths). Runs
 * ended needs_help on tests the task never touched (TM-1602: Feature suite cut
 * off at 9%, 73 Unit failures from a missing redis-server), while the task's own
 * tests were green. CI on the PR still runs the whole suite.
 *
 * The task's own tests, decided by rule, not by the agent:
 *   - test files the branch adds, modifies or renames against the merge-base
 *     (committed, uncommitted and untracked), inside the test cwd;
 *   - test files named in goals.json proofs that exist.
 * None found: exit 3 (the task has no tests to show; the run goes to needs help).
 *
 * Passing files to the runner (stages.test.files_per_run):
 *   one   one invocation per file (phpunit, artisan test, pest: one path argument)
 *   many  all files appended to one invocation (jest, vitest, pytest, flutter test, ...)
 *   default: one for a PHP runner, many otherwise.
 * A command of the form "cd <dir> && <cmd>" takes paths relative to <dir>.
 *
 * Usage: node suite-cmd.js --repo <slot> --base <sha> [--config resolved-config.json] [--goals goals.json]
 *        (in a run, --config and --goals default to $CONVEYOR2_RUN_DIR's files)
 * Prints { scope, files, command, cwd }. Exit 0, or 3 when scope is related and no test file was found.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const IS_TEST_PATH = /(^|\/)(tests?|spec|__tests__|integration_test)\/|[._-](test|spec)\.[a-z]+$|Test\.php$/i;
const PHP_RUNNER = /\b(phpunit|artisan\s+test|pest)\b/;

const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };
const q = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.split('\n').map(s => s.trim()).filter(Boolean) : [];
}

/* Leading "cd <dir> &&" in the command: test paths are relative to <dir>. */
function splitCd(command) {
  const m = /^\s*cd\s+("[^"]+"|'[^']+'|\S+)\s*&&\s*/.exec(command);
  return m ? { dir: m[1].replace(/^["']|["']$/g, ''), rest: command.slice(m[0].length) } : { dir: '.', rest: command };
}

/* Test paths named in goal proofs ("tests/Unit/FooTest.php", "test/foo_test.dart"). */
function goalTests(goals) {
  const out = [];
  for (const g of (goals && goals.goals) || []) {
    const text = [g.proof && g.proof.detail, g.proof && g.proof.test, g.test].filter(Boolean).join(' ');
    for (const tok of text.split(/[\s,;()`'"]+/)) {
      const t = tok.replace(/::.*$/, '').replace(/[.:]+$/, '');
      if (t && IS_TEST_PATH.test(t) && /\.[a-z]+$/i.test(t)) out.push(t);
    }
  }
  return out;
}

function relatedFiles({ repo, base, testDir, goals }) {
  const abs = path.resolve(repo, testDir);
  const changed = [
    ...git(abs, ['diff', '--name-only', '--relative', '--diff-filter=AMR', base]),
    ...git(abs, ['ls-files', '--others', '--exclude-standard']),
  ];
  // goal paths are written from the repo root or from the test dir
  const prefix = path.relative(repo, abs).split(path.sep).join('/');
  const fromGoals = goalTests(goals).map(p => (prefix && p.startsWith(prefix + '/') ? p.slice(prefix.length + 1) : p));
  const seen = new Set();
  for (const f of [...changed, ...fromGoals]) {
    const p = f.split(path.sep).join('/');
    if (IS_TEST_PATH.test(p) && /\.[a-z]+$/i.test(p) && fs.existsSync(path.join(abs, p))) seen.add(p);
  }
  return [...seen].sort();
}

function build({ repo, base, test, goals }) {
  const command = test.command;
  const cwd = test.cwd || '.';
  if ((test.scope || 'related') === 'full') return { scope: 'full', files: [], command, cwd };
  const { dir, rest } = splitCd(command);
  const files = relatedFiles({ repo, base, testDir: path.join(cwd, dir), goals });
  if (!files.length) return { scope: 'related', files, command: null, cwd };
  const perRun = test.files_per_run || (PHP_RUNNER.test(rest) ? 'one' : 'many');
  const lead = dir === '.' ? '' : `cd ${q(dir)} && `;
  const cmd = perRun === 'one'
    ? `${lead}( rc=0; for f in ${files.map(q).join(' ')}; do ${rest} "$f" || rc=1; done; exit $rc )`
    : `${lead}${rest} ${files.map(q).join(' ')}`;
  return { scope: 'related', files, command: cmd, cwd };
}

module.exports = { build, relatedFiles, goalTests, splitCd };

if (require.main === module) {
  const args = {};
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) args[a[i].slice(2)] = a[i + 1], i++;
  const runDir = process.env.CONVEYOR2_RUN_DIR || '';
  const cfg = readJson(args.config || path.join(runDir, 'resolved-config.json'), {});
  const goals = readJson(args.goals || path.join(runDir, 'goals.json'), null);
  const test = (cfg.stages && cfg.stages.test) || {};
  if (!args.repo || !args.base || !test.command) {
    process.stderr.write('usage: suite-cmd.js --repo <slot> --base <sha> [--config resolved-config.json] [--goals goals.json]\n');
    process.exit(2);
  }
  const r = build({ repo: path.resolve(args.repo), base: args.base, test, goals });
  process.stdout.write(JSON.stringify(r, null, 2) + '\n');
  process.exit(r.scope === 'related' && !r.files.length ? 3 : 0);
}
