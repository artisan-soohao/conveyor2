#!/usr/bin/env node
'use strict';
/*
 * Slot manager tests against a throwaway repo with a local bare "remote".
 * Run: node engine/tests/slots.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor2-slots-'));
process.env.CONVEYOR2_HOME = path.join(tmp, 'home');
const slots = require('../lib/slots');
const config = require('../lib/config');

let pass = 0, fail = 0;
const check = (cond, label, extra) => { if (cond) { pass++; console.log(`  ok    ${label}`); } else { fail++; console.log(`  FAIL  ${label}${extra ? ' — ' + extra : ''}`); } };
const g = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

// remote + checkout
const remote = path.join(tmp, 'remote.git');
const repo = path.join(tmp, 'app');
g(['init', '-q', '--bare', '-b', 'main', remote], tmp);
g(['clone', '-q', remote, repo], tmp);
g(['config', 'user.email', 't@t'], repo); g(['config', 'user.name', 't'], repo); g(['config', 'core.autocrlf', 'false'], repo);
fs.writeFileSync(path.join(repo, 'app.txt'), 'v1\n');
fs.writeFileSync(path.join(repo, 'deps.lock'), 'lock-1\n');
fs.writeFileSync(path.join(repo, '.gitignore'), '.env\ninstalled.txt\ndeps/\nplaceholders.txt\n');
fs.mkdirSync(path.join(repo, '.conveyor'));
fs.writeFileSync(path.join(repo, '.conveyor', 'config.yml'), [
  'version: 2',
  'scm:',
  '  provider: github',
  '  base: main',
  'stages:',
  '  test:',
  '    command: "true"',
  'workspace:',
  '  provider: slots',
  '  slots:',
  '    count: 2',
  '    copy: [.env]',
  '    env:',
  '      file: .env',
  '      set:',
  '        DB_DATABASE: "app_slot{n}"',
  '    mirror: [deps]',
  '    setup:',
  '      - "echo installed-$(cat deps.lock) >> installed.txt"',
  '      - "echo \'{home}|{engine}\' > placeholders.txt"',
  '    lockfiles: [deps.lock]',
  ''].join('\n'));
g(['add', '-A'], repo); g(['commit', '-qm', 'base'], repo); g(['push', '-q', 'origin', 'main'], repo);
fs.writeFileSync(path.join(repo, '.env'), 'APP_KEY=abc\nDB_DATABASE=app_dev\n');
fs.mkdirSync(path.join(repo, 'deps', 'pkg'), { recursive: true });
fs.writeFileSync(path.join(repo, 'deps', 'pkg', 'a.txt'), 'dep-a\n');

const cfg = config.load(repo);
check(config.problems(cfg).length === 0, 'config loads with no problems', config.problems(cfg).join('; '));

console.log('\nclaim');
const a = slots.claim(cfg, { task: 'T-1', branch: 'conveyor/t-1' });
check(a.ok && a.slot === 'slot-1' && a.created && a.setup_ran, 'first claim creates slot-1 and runs setup');
check(fs.existsSync(path.join(a.path, 'app.txt')), 'slot is a checkout of the base branch');
const env1 = fs.readFileSync(path.join(a.path, '.env'), 'utf8');
check(/APP_KEY=abc/.test(env1) && /DB_DATABASE=app_slot1/.test(env1) && !/app_dev/.test(env1), '.env copied with the per-slot database');
check(g(['rev-parse', '--abbrev-ref', 'HEAD'], a.path) === 'conveyor/t-1', 'slot is on the task branch');
check(fs.readFileSync(path.join(repo, '.env'), 'utf8').includes('app_dev'), "your own checkout's .env is untouched");
check(g(['rev-parse', '--abbrev-ref', 'HEAD'], repo) === 'main', 'your own checkout stays on its branch');
check(fs.existsSync(path.join(a.path, 'deps', 'pkg', 'a.txt')), 'mirror copies deps/ from your checkout into the slot');
{
  const ph = fs.readFileSync(path.join(a.path, 'placeholders.txt'), 'utf8').trim();
  const fwd = x => x.replace(/\\/g, '/');
  check(ph === `${fwd(require('os').homedir())}|${fwd(path.resolve(__dirname, '..'))}`, '{home} and {engine} are filled in for setup', ph);
}

const b = slots.claim(cfg, { task: 'T-2', branch: 'conveyor/t-2' });
check(b.slot === 'slot-2' && /app_slot2/.test(fs.readFileSync(path.join(b.path, '.env'), 'utf8')), 'second task gets slot-2 with its own database');

let busy = null;
try { slots.claim(cfg, { task: 'T-3', branch: 'conveyor/t-3' }); } catch (e) { busy = e; }
check(busy && busy.code === 'NO_FREE_SLOT', 'a third task is refused while both slots are busy');

const again = slots.claim(cfg, { task: 'T-1', branch: 'conveyor/t-1' });
check(again.slot === 'slot-1' && !again.setup_ran, 'the same task resumes in its own slot without re-running setup');

console.log('\nrelease and reuse');
fs.writeFileSync(path.join(a.path, 'scratch.txt'), 'leftover');
fs.writeFileSync(path.join(a.path, 'app.txt'), 'dirty');
const r = slots.release(cfg, 'slot-1');
check(r.released, 'release frees slot-1');
check(!fs.existsSync(path.join(a.path, 'scratch.txt')) && fs.readFileSync(path.join(a.path, 'app.txt'), 'utf8') === 'v1\n', 'release cleans tracked and untracked changes');
check(fs.existsSync(path.join(a.path, '.env')) && fs.existsSync(path.join(a.path, 'installed.txt')), 'release keeps ignored files (.env, installed deps)');

const c = slots.claim(cfg, { task: 'T-3', branch: 'conveyor/t-3' });
check(c.slot === 'slot-1' && !c.created && !c.setup_ran, 'the next task reuses slot-1 without reinstalling');

console.log('\nlockfile change re-runs setup');
slots.release(cfg, 'slot-1');
fs.writeFileSync(path.join(repo, 'deps.lock'), 'lock-2\n');
g(['commit', '-qam', 'bump deps'], repo); g(['push', '-q', 'origin', 'main'], repo);
const d = slots.claim(cfg, { task: 'T-4', branch: 'conveyor/t-4' });
check(d.setup_ran && /installed-lock-2/.test(fs.readFileSync(path.join(d.path, 'installed.txt'), 'utf8')), 'a changed lockfile on base re-runs setup');

console.log('\nan existing remote branch is continued, not reset');
g(['checkout', '-qb', 'conveyor/t-5'], repo); fs.writeFileSync(path.join(repo, 'wip.txt'), 'wip\n');
g(['add', '-A'], repo); g(['commit', '-qm', 'wip'], repo); g(['push', '-q', 'origin', 'conveyor/t-5'], repo); g(['checkout', '-q', 'main'], repo);
slots.release(cfg, 'slot-1');
const e = slots.claim(cfg, { task: 'T-5', branch: 'conveyor/t-5' });
check(fs.existsSync(path.join(e.path, 'wip.txt')), 'claiming a task whose branch exists on the remote picks up its commits');

console.log('\nfailed setup frees the slot and retries next time');
slots.release(cfg, 'slot-1'); slots.release(cfg, 'slot-2');
const bad = JSON.parse(JSON.stringify(cfg)); bad.workspace.slots.setup = ['exit 7']; bad.workspace.slots.lockfiles = ['nope.lock'];
let err = null; try { slots.claim(bad, { task: 'T-6', branch: 'conveyor/t-6' }); } catch (x) { err = x; }
const st = slots.status(cfg);
check(err && /exit/.test(err.message) && st.slots.every(s => s.status === 'free'), 'setup failure is reported and leaves no slot claimed');

console.log('\nprepare runs on every claim');
{
  const pc = JSON.parse(JSON.stringify(cfg));
  pc.workspace.slots.prepare = ['echo "{slot} {task} {task_lower} {branch} $(git rev-parse --abbrev-ref HEAD)" >> prepared.txt'];
  const p1 = slots.claim(pc, { task: 'T-7', branch: 'conveyor/t-7' });
  const line = () => fs.readFileSync(path.join(p1.path, 'prepared.txt'), 'utf8').trim().split('\n');
  check(p1.prepared === 1 && line().length === 1 && line()[0] === `${p1.slot} T-7 t-7 conveyor/t-7 conveyor/t-7`, 'prepare runs after checkout, on the task branch, with its vars filled in', line().join(' | '));
  const p2 = slots.claim(pc, { task: 'T-7', branch: 'conveyor/t-7' });
  check(p2.slot === p1.slot && !p2.setup_ran && line().length === 2, 'and again on the next claim, even with no setup to run', line().join(' | '));
  slots.release(pc, p1.slot);
  const pf = JSON.parse(JSON.stringify(pc)); pf.workspace.slots.prepare = ['echo migrate failed >&2; exit 3'];
  let perr = null; try { slots.claim(pf, { task: 'T-8', branch: 'conveyor/t-8' }); } catch (x) { perr = x; }
  const stf = JSON.parse(fs.readFileSync(path.join(cfg.workspace.slots.root, 'state.json'), 'utf8')).slots;
  const failed = Object.entries(stf).find(([, v]) => /prepare failed/.test(v.last_error || ''));
  check(perr && perr.code === 'PREPARE_FAILED' && /migrate failed/.test(perr.message), 'a failing prepare is reported with its output', perr && perr.message);
  check(failed && failed[1].status === 'free' && failed[1].setup_ok === true && failed[1].lock_hash, 'and frees the slot but keeps its setup (no reinstall next time)', JSON.stringify(failed));
  const p3 = slots.claim(pc, { task: 'T-9', branch: 'conveyor/t-9' });
  check(!p3.setup_ran && p3.prepared === 1, 'the next claim skips setup and prepares again', JSON.stringify(p3));
  slots.release(pc, p3.slot);
}

console.log('\na branch held by a stale worktree (moved project) is freed');
{
  const holds = b => g(['worktree', 'list', '--porcelain'], repo).split(/\r?\n/).includes(`branch refs/heads/${b}`);
  // An old slot of a copy of this repo that has since moved: still registered here, its .git points elsewhere.
  const mkStale = (name, b) => {
    const wt = path.join(tmp, 'old-slots', name);
    g(['worktree', 'add', '-q', '-b', b, wt, 'origin/main'], repo);
    fs.rmSync(path.join(wt, '.git'), { force: true });   // hidden on Windows: cannot be overwritten in place
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(tmp, 'Herd', 'app', '.git', 'worktrees', name)}\n`);
    return wt;
  };
  slots.release(cfg, 'slot-1'); slots.release(cfg, 'slot-2');
  const old = mkStale('slot-9', 'conveyor/stale-a');
  check(holds('conveyor/stale-a'), 'setup: the stale worktree holds the branch');
  const c = slots.claim(cfg, { task: 'STALE-A', branch: 'conveyor/stale-a' });
  check(c.ok && g(['rev-parse', '--abbrev-ref', 'HEAD'], c.path) === 'conveyor/stale-a',
    'claim frees it and checks the branch out in the slot', JSON.stringify(c));
  check((c.released_worktrees || []).some(r => r.action === 'unregistered' && /slot-9/.test(r.path)) && fs.existsSync(path.join(old, 'app.txt')),
    'the claim reports it; the old folder stays on disk', JSON.stringify(c.released_worktrees));

  const dirty = mkStale('slot-8', 'conveyor/stale-b');
  fs.writeFileSync(path.join(dirty, 'unsaved.txt'), 'x\n');
  let e8 = null; try { slots.releaseBranch(repo, 'conveyor/stale-b', path.join(tmp, 'elsewhere')); } catch (x) { e8 = x; }
  check(e8 && e8.code === 'BRANCH_IN_USE' && /uncommitted changes/.test(e8.message) && holds('conveyor/stale-b'), 'a stale worktree with uncommitted work is named and left alone', e8 && e8.message);

  const live = path.join(tmp, 'live-wt');
  g(['worktree', 'add', '-q', '-b', 'conveyor/stale-c', live, 'origin/main'], repo);
  let e7 = null; try { slots.releaseBranch(repo, 'conveyor/stale-c', path.join(tmp, 'elsewhere')); } catch (x) { e7 = x; }
  check(e7 && e7.code === 'BRANCH_IN_USE' && /another worktree of this repo/.test(e7.message) && holds('conveyor/stale-c'), 'a live worktree of this repo is never touched', e7 && e7.message);

  const gone = mkStale('slot-6', 'conveyor/stale-d');
  fs.rmSync(gone, { recursive: true, force: true });
  const r6 = slots.releaseBranch(repo, 'conveyor/stale-d', path.join(tmp, 'elsewhere'));
  check(!holds('conveyor/stale-d'), 'a worktree whose folder is gone is pruned', JSON.stringify(r6));
  slots.release(cfg, c.slot);
}

console.log('\nCLI');
const cli = spawnSync('node', [path.join(__dirname, '..', 'lib', 'slots.js'), 'status', '--repo', repo], { encoding: 'utf8', env: process.env });
let out = null; try { out = JSON.parse(cli.stdout); } catch {}
check(cli.status === 0 && out && out.count === 2 && out.created === 2, 'slots.js status prints JSON');

try { g(['worktree', 'prune'], repo); } catch {}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
