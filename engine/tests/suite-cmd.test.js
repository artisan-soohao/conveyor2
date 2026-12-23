#!/usr/bin/env node
'use strict';
/*
 * The SUITE step's command (engine/skills/run/lib/suite-cmd.js): only the task's own tests.
 * Run: node engine/tests/suite-cmd.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const sc = require('../skills/run/lib/suite-cmd');

let pass = 0, fail = 0;
const check = (cond, label, extra) => { if (cond) { pass++; console.log(`  ok    ${label}`); } else { fail++; console.log(`  FAIL  ${label}${extra ? ' — ' + String(extra).slice(0, 600) : ''}`); } };

const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-suite-'));
const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
const put = (p, s = 'x') => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), s); };
g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
put('app/Old.php'); put('tests/Unit/OldTest.php'); put('core/tests/Feature/OldTest.php');
g('add', '-A'); g('commit', '-qm', 'base');
const base = g('rev-parse', 'HEAD');
put('app/New.php'); put('tests/Unit/NewTest.php'); put('tests/Unit/OldTest.php', 'changed');
g('add', '-A'); g('commit', '-qm', 'task');
put('tests/Feature/UntrackedTest.php');                       // written, not committed yet
put('core/tests/Feature/CoreTest.php');

console.log('\nrelated (default)');
{
  const r = sc.build({ repo, base, test: { command: 'php vendor/bin/phpunit' }, goals: null });
  check(r.scope === 'related', 'scope defaults to related');
  check(JSON.stringify(r.files) === JSON.stringify(['core/tests/Feature/CoreTest.php', 'tests/Feature/UntrackedTest.php', 'tests/Unit/NewTest.php', 'tests/Unit/OldTest.php']),
    'branch test files only: added, changed, untracked; not source files, not untouched tests', JSON.stringify(r.files));
  check(/for f in .*tests\/Unit\/NewTest\.php.*do php vendor\/bin\/phpunit "\$f" \|\| rc=1; done; exit \$rc/.test(r.command), 'phpunit: one invocation per file, red if any is red', r.command);
  check(r.command.includes('php vendor/bin/phpunit'), 'the configured command stays in the line (record-test hook sees it)');
}
{
  const r = sc.build({ repo, base, test: { command: 'npx jest' }, goals: null });
  check(/^npx jest '.+' '.+'/.test(r.command) && !/for f in/.test(r.command), 'non-PHP runner: all files in one invocation', r.command);
  const o = sc.build({ repo, base, test: { command: 'npx jest', files_per_run: 'one' }, goals: null });
  check(/for f in/.test(o.command), 'files_per_run: one overrides the default');
}
{
  const r = sc.build({ repo, base, test: { command: 'cd core && php artisan test' }, goals: null });
  check(JSON.stringify(r.files) === JSON.stringify(['tests/Feature/CoreTest.php']) && /^cd 'core' && \( rc=0; for f in 'tests\/Feature\/CoreTest\.php'; do php artisan test "\$f"/.test(r.command),
    '"cd core && ..." : only tests under core, paths relative to core', JSON.stringify(r));
  const c = sc.build({ repo, base, test: { command: 'php artisan test', cwd: 'core' }, goals: null });
  check(JSON.stringify(c.files) === JSON.stringify(['tests/Feature/CoreTest.php']) && c.cwd === 'core', 'stages.test.cwd: same, relative to cwd', JSON.stringify(c));
}
{
  const goals = { goals: [{ id: 'G1', proof: { type: 'test', detail: 'tests/Unit/OldTest.php::test_a asserts x; core/tests/Feature/OldTest.php' } }] };
  const r = sc.build({ repo, base, test: { command: 'php artisan test', cwd: 'core' }, goals });
  check(r.files.includes('tests/Feature/OldTest.php'), 'a test named in goals.json is run even if the branch did not change it', JSON.stringify(r.files));
  check(sc.goalTests({ goals: [{ proof: { detail: 'tests/Unit/Nope.php does not exist' } }] }).length === 1
    && !sc.build({ repo, base, test: { command: 'phpunit' }, goals: { goals: [{ proof: { detail: 'tests/Unit/GoneTest.php' } }] } }).files.includes('tests/Unit/GoneTest.php'),
    'a goal path that does not exist is dropped');
}

console.log('\nhelpers under tests/ are not tests');
{
  const at = g('rev-parse', 'HEAD');
  put('tests/Concerns/BuildsUsers.php', '<?php trait BuildsUsers {}'); put('tests/TestCase.php'); put('tests/fixtures/users.json', '{}');
  const build = (command = 'phpunit') => sc.build({ repo, base: at, test: { command }, goals: null });
  let r = build();
  check(r.files.length && !r.files.some(f => /Concerns|TestCase|fixtures/.test(f)), 'a trait, base class or fixture is not run as a test', JSON.stringify(r.files));
  put('tests/Unit/OldTest.php', '<?php class OldTest { use BuildsUsers; }'); g('add', '-A'); g('commit', '-qm', 'helpers');
  const at2 = g('rev-parse', 'HEAD');
  put('tests/Concerns/BuildsUsers.php', '<?php trait BuildsUsers { /* changed */ }');
  r = sc.build({ repo, base: at2, test: { command: 'phpunit' }, goals: null });
  check(JSON.stringify(r.files) === '["tests/Unit/OldTest.php"]' && !r.note, 'only a helper changed: the tests that use it are run', JSON.stringify(r));
  for (let i = 0; i < 25; i++) put(`tests/Many/M${i}Test.php`, 'use BuildsUsers;');
  g('add', 'tests/Many'); g('commit', '-qm', 'many');
  r = sc.build({ repo, base: g('rev-parse', 'HEAD'), test: { command: 'phpunit' }, goals: null });
  check(r.files.length === 20 && /20 of the 26/.test(r.note), 'a widely used helper: capped, and the note says so', JSON.stringify(r));
  g('checkout', '-q', '--', '.');
  put('test/plain.js', "test('x', () => {});"); put('test/util.js', 'module.exports = {};');
  const yes = ['a/FooTest.php', 'x/foo_test.dart', 'x/foo_test.go', 'tests/test_a.py', 'src/a.test.ts', 'src/a.spec.jsx', '__tests__/a.js', 'spec/a_spec.rb', 'test/plain.js'];
  const no = ['tests/Pest.php', 'tests/conftest.py', 'test/util.js', 'test/helpers.dart', 'tests/data.json', 'src/latest.js'];
  check(yes.every(f => sc.isTestFile(repo, f)), 'each language\'s test naming is recognised', yes.filter(f => !sc.isTestFile(repo, f)));
  check(!no.some(f => sc.isTestFile(repo, f)), 'helpers are not', no.filter(f => sc.isTestFile(repo, f)));
  fs.rmSync(path.join(repo, 'test'), { recursive: true });
}

console.log('\nfull, and nothing found');
{
  const r = sc.build({ repo, base, test: { command: 'php vendor/bin/phpunit', scope: 'full' }, goals: null });
  check(r.scope === 'full' && r.command === 'php vendor/bin/phpunit', 'scope: full runs the command as configured');
  const head = g('rev-parse', 'HEAD');
  fs.rmSync(path.join(repo, 'tests/Feature/UntrackedTest.php')); fs.rmSync(path.join(repo, 'core/tests/Feature/CoreTest.php'));
  const n = sc.build({ repo, base: head, test: { command: 'phpunit' }, goals: null });
  check(n.command === null && n.files.length === 0, 'no test file on the branch: no command');
  const cfg = path.join(repo, 'cfg.json');
  fs.writeFileSync(cfg, JSON.stringify({ stages: { test: { command: 'phpunit' } } }));
  const cli = spawnSync(process.execPath, [require.resolve('../skills/run/lib/suite-cmd'), '--repo', repo, '--base', head, '--config', cfg, '--goals', path.join(repo, 'none.json')], { encoding: 'utf8' });
  check(cli.status === 3, 'CLI exits 3 when there is nothing to run', cli.stdout + cli.stderr);
}

fs.rmSync(repo, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
