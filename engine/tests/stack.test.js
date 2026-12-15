#!/usr/bin/env node
'use strict';
/*
 * Stack tests: two throwaway repos with local bare remotes, a stack file in a temp CONVEYOR2_HOME,
 * and migrate commands that append to a shared log, so order and skipping can be checked.
 * Run: node engine/tests/stack.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor2-stack-'));
process.env.CONVEYOR2_HOME = path.join(tmp, 'home');
const stack = require('../lib/stack');
const slots = require('../lib/slots');
const config = require('../lib/config');

let pass = 0, fail = 0;
const check = (cond, label, extra) => { if (cond) { pass++; console.log(`  ok    ${label}`); } else { fail++; console.log(`  FAIL  ${label}${extra ? ' — ' + extra : ''}`); } };
const g = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const fwd = p => p.replace(/\\/g, '/');
const log = path.join(tmp, 'migrations.log');
const lines = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []);

function makeRepo(name) {
  const remote = path.join(tmp, `${name}.git`), repo = path.join(tmp, name);
  g(['init', '-q', '--bare', '-b', 'dev', remote], tmp);
  g(['clone', '-q', remote, repo], tmp);
  g(['config', 'user.email', 't@t'], repo); g(['config', 'user.name', 't'], repo); g(['config', 'core.autocrlf', 'false'], repo);
  fs.writeFileSync(path.join(repo, 'schema.txt'), `${name}-v1\n`);
  fs.writeFileSync(path.join(repo, 'deps.lock'), 'lock-1\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n');
  g(['add', '-A'], repo); g(['commit', '-qm', 'v1'], repo); g(['push', '-q', 'origin', 'dev'], repo);
  fs.writeFileSync(path.join(repo, '.env'), `DB=${name}_dev\n`);
  // Your own checkout sits on a feature branch: the stack must not care.
  g(['checkout', '-qb', 'feature/x'], repo);
  return repo;
}
const owner = makeRepo('owner'), reader = makeRepo('reader');
const migrate = `echo "$(basename "$(dirname "$PWD")")/$(cat schema.txt) $(grep DB .env)" >> "${fwd(log)}"`;
fs.mkdirSync(path.join(process.env.CONVEYOR2_HOME, 'stacks'), { recursive: true });
fs.writeFileSync(stack.stackFile('shop'), [
  'base: dev',
  'setup: ["echo installed >> installed.txt"]',
  'lockfiles: [deps.lock]',
  'repos:',
  `  - path: ${fwd(owner)}`,
  `    migrate: '${migrate}'`,
  `  - path: ${fwd(reader)}`,
  `    migrate: '${migrate}'`,
  ''].join('\n'));

console.log('\nsync');
const s1 = stack.sync('shop');
check(s1.ran && s1.repos.length === 2, 'first sync migrates every repo', JSON.stringify(s1));
check(lines().length === 2 && /owner-v1 DB=owner_dev/.test(lines()[0]) && /reader-v1 DB=reader_dev/.test(lines()[1]),
  'in stack order, at the base, with the checkout\'s .env', lines().join(' | '));
check(s1.repos.every(r => r.setup_ran), 'setup runs when a stack worktree is built');
check(g(['rev-parse', '--abbrev-ref', 'HEAD'], owner) === 'feature/x' && !fs.existsSync(path.join(owner, 'installed.txt')), 'your own checkout is untouched');

const s2 = stack.sync('shop');
check(!s2.ran && lines().length === 2, 'nothing ran when no base moved');

console.log('\na base moves');
const pushNew = (repo, text) => {
  const tmpClone = path.join(tmp, `push-${Date.now()}`);
  g(['clone', '-q', '-b', 'dev', g(['remote', 'get-url', 'origin'], repo), tmpClone], tmp);
  g(['config', 'user.email', 't@t'], tmpClone); g(['config', 'user.name', 't'], tmpClone);
  fs.writeFileSync(path.join(tmpClone, 'schema.txt'), text);
  g(['commit', '-qam', text.trim()], tmpClone); g(['push', '-q', 'origin', 'dev'], tmpClone);
};
pushNew(owner, 'owner-v2\n');
const s3 = stack.sync('shop');
check(s3.ran && lines().length === 4 && /owner-v2/.test(lines()[2]) && /reader-v1/.test(lines()[3]), 'all repos migrate again, in order, at the new base', lines().join(' | '));
check(s3.repos.every(r => !r.setup_ran), 'no reinstall when lockfiles did not change');
check(stack.sync('shop', null, { force: true }).ran && lines().length === 6, 'force migrates even when nothing moved');

console.log('\nfailure');
const st = stack.load('shop');
const bad = fs.readFileSync(stack.stackFile('shop'), 'utf8').replace(`  - path: ${fwd(reader)}\n    migrate: '${migrate}'`, `  - path: ${fwd(reader)}\n    migrate: 'echo dup key >&2; exit 4'`);
fs.writeFileSync(stack.stackFile('shop'), bad);
let err = null; try { stack.sync('shop', null, { force: true }); } catch (e) { err = e; }
check(err && err.code === 'STACK_FAILED' && /dup key/.test(err.message) && /reader/.test(err.message), 'a failing migrate is STACK_FAILED with its output and the repo', err && err.message);
let again = null; try { stack.sync('shop'); } catch (e) { again = e; }
check(again && again.code === 'STACK_FAILED', 'and is retried on the next sync, not skipped');
check(st.repos[0].migrate[0] === migrate, 'stack file loads with its repos');

let missing = null; try { stack.load('nope'); } catch (e) { missing = e; }
check(missing && /no stack file/.test(missing.message), 'an unknown stack is reported');

console.log('\nslot claim with stack: self');
fs.mkdirSync(path.join(owner, '.conveyor'), { recursive: true });
fs.writeFileSync(path.join(owner, '.conveyor', 'config.yml'), [
  'version: 2', 'scm:', '  provider: github', '  base: dev', 'stages:', '  test:', '    command: "true"',
  'workspace:', '  provider: slots', '  slots:', '    count: 1', '    copy: [.env]', '    stack: self', `    stack_migrate: ['${migrate}']`,
  `    prepare: ['echo "{engine}" > engine.txt']`, ''].join('\n'));
const cfg = config.load(owner);
check(config.problems(cfg).length === 0, 'a config with stack: self has no problems', config.problems(cfg).join('; '));
const c = slots.claim(cfg, { task: 'T-1', branch: 'conveyor/t-1' });
check(c.ok && c.stack && c.stack.ran && c.stack.stack === `self-${cfg.project.slug}`, 'claim syncs the stack before prepare', JSON.stringify(c.stack));
check(fs.readFileSync(path.join(c.path, 'engine.txt'), 'utf8').trim() === fwd(path.resolve(__dirname, '..')), '{engine} is filled in for prepare');
slots.release(cfg, c.slot);
const c2 = slots.claim(cfg, { task: 'T-2', branch: 'conveyor/t-2' });
check(c2.stack && c2.stack.ran, 'every claim pulls and migrates the stack, even when no base moved');
slots.release(cfg, c2.slot);
const badCfg = JSON.parse(JSON.stringify(cfg)); badCfg.workspace.slots.stack = 'nope';
check(config.problems(badCfg).some(x => /workspace.slots.stack/.test(x)), 'a config naming a missing stack has a problem');

for (const r of [owner, reader]) { try { g(['worktree', 'prune'], r); } catch {} }
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
console.log(`\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
