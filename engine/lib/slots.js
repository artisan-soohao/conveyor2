#!/usr/bin/env node
'use strict';
/*
 * Built-in slot manager.
 *
 * A slot is a git worktree of the project that lives outside your checkout
 * (default ~/.conveyor2/slots/<project>/slot-N), with its own copied .env,
 * per-slot overrides (e.g. its own test database) and installed dependencies.
 * A task claims a free slot, works on its own branch there, and the slot is
 * freed when the PR is open. Slots are created lazily, up to
 * workspace.slots.count, and reused, so dependencies are installed once per
 * slot rather than once per task (setup re-runs only when a lockfile changes).
 * workspace.slots.prepare runs on EVERY claim, after the task's branch is checked
 * out: what depends on the branch, not the lockfile (e.g. create the slot's
 * databases if missing and migrate them to the branch). A failing prepare frees
 * the slot but keeps its setup and the task's branch, so a retry starts there.
 * workspace.slots.stack names a stack (engine/lib/stack.js) whose shared local databases are
 * migrated to their base branch before prepare runs.
 * workspace.slots.mirror lists folders (vendor/, node_modules/) copied from your checkout into the
 * slot with each OS's fast copy (robocopy, an APFS clone, rsync) before setup, whenever setup runs.
 * In setup, prepare and env.set, {engine} is this engine's folder and {home} your home folder,
 * so a config needs no machine-specific paths and works on Windows, macOS and Linux alike.
 *
 * workspace.provider: script hands all of this to a project's own pool
 * script instead (claim must print the slot path as its last line).
 *
 * Claiming a slot this task already holds (an interrupted run being resumed or
 * retried) adopts what it left behind: uncommitted work is committed on the
 * task's branch as a "conveyor: <KEY> checkpoint" commit, and a local branch
 * with unpushed commits is kept rather than reset to the remote.
 *
 * With --run-dir, claim also records { slot, path, branch } as the run journal's
 * workspace and sets its stage to CLAIMED.
 *
 * CLI (prints JSON, exit 0 ok / 1 error):
 *   node slots.js claim   --repo <checkout> --task <KEY> --branch <name> [--run-dir <dir>]
 *   node slots.js release --repo <checkout> --slot <slot-N>
 *   node slots.js status  --repo <checkout>
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { readJson, writeJson, sh, git, withLock, fill, hashFiles, mirrorDir } = require('./common');
const config = require('./config');
const stack = require('./stack');

const ENGINE_DIR = path.resolve(__dirname, '..');

const SETUP_TIMEOUT = 30 * 60 * 1000;
const PREPARE_TIMEOUT = 15 * 60 * 1000;

function stateFile(root) { return path.join(root, 'state.json'); }
function loadState(root) { return readJson(stateFile(root), { slots: {} }); }

function vars(cfg, slotName) {
  const n = (slotName.match(/(\d+)$/) || [])[1] || '0';
  return { n, slot: slotName, project: cfg.project.slug, engine: ENGINE_DIR.replace(/\\/g, '/'), home: os.homedir().replace(/\\/g, '/') };
}

function remoteRef(cfg, branch) { return `${cfg.scm.remote}/${branch}`; }

function hasRef(repo, ref) {
  return git(['rev-parse', '--verify', '--quiet', ref], repo, { allowFail: true }) !== null;
}

function setEnvValues(file, values) {
  let text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  for (const [k, v] of Object.entries(values)) {
    const line = `${k}=${v}`;
    const re = new RegExp(`^${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=.*$`, 'm');
    text = re.test(text) ? text.replace(re, () => line) : text.replace(/\n?$/, `\n${line}\n`);
  }
  fs.writeFileSync(file, text);
}

const samePath = (a, b) => {
  const n = p => path.resolve(String(p).replace(/[\\/]\.git$/, '')).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
};

/*
 * Git refuses to check out a branch that another worktree of the repo holds. A worktree
 * is stale when the repo still lists it but its folder is gone, or its folder belongs to
 * another repo now (the project was moved, e.g. Herd/ -> Flock/, and the old slots point
 * at the old .git). A stale one that holds `branch` and has no uncommitted work is
 * unregistered (its folder is left on disk); one with work, or a live worktree of this
 * repo, is reported by name and left alone.
 * Returns [{ path, action: 'pruned' | 'unregistered' }].
 */
function releaseBranch(repo, branch, slotPath) {
  git(['worktree', 'prune'], repo, { allowFail: true });   // folders that are gone
  const common = path.resolve(repo, git(['rev-parse', '--git-common-dir'], repo));
  const list = git(['worktree', 'list', '--porcelain'], repo, { allowFail: true }) || '';
  const holders = list.split(/\r?\n\r?\n/).map(b => ({
    path: (/^worktree (.+)$/m.exec(b) || [])[1],
    branch: (/^branch (.+)$/m.exec(b) || [])[1],
  })).filter(w => w.path && w.branch === `refs/heads/${branch}` && !samePath(w.path, slotPath) && !samePath(w.path, repo));
  const done = [];
  for (const w of holders) {
    const admin = (fs.existsSync(path.join(common, 'worktrees')) ? fs.readdirSync(path.join(common, 'worktrees')) : [])
      .map(id => path.join(common, 'worktrees', id))
      .find(d => { try { return samePath(fs.readFileSync(path.join(d, 'gitdir'), 'utf8').trim(), w.path); } catch { return false; } });
    if (!admin) continue;
    if (!fs.existsSync(w.path)) { fs.rmSync(admin, { recursive: true, force: true }); done.push({ path: w.path, action: 'pruned' }); continue; }
    // Its .git file: "gitdir: <admin dir>". Pointing anywhere else, the folder is another repo's now.
    let points = null;
    try { points = (/^gitdir:\s*(.+)$/m.exec(fs.readFileSync(path.join(w.path, '.git'), 'utf8')) || [])[1]; } catch { }
    const live = points && samePath(path.resolve(w.path, points.trim()), admin);
    if (live) {
      const e = new Error(`branch ${branch} is checked out in another worktree of this repo, ${w.path}. ` +
        'Switch that worktree to another branch (or remove it), then start the run again.');
      e.code = 'BRANCH_IN_USE';
      throw e;
    }
    const dirty = git(['--git-dir', admin, '--work-tree', w.path, 'status', '--porcelain'], repo, { allowFail: true });
    if (dirty === null || dirty) {
      const e = new Error(`branch ${branch} is held by a stale worktree, ${w.path} (it belongs to another copy of this repo now), ` +
        `and it ${dirty ? 'has uncommitted changes' : 'could not be checked'}. Save or discard them, then delete ${admin} and start the run again.`);
      e.code = 'BRANCH_IN_USE';
      throw e;
    }
    fs.rmSync(admin, { recursive: true, force: true });
    done.push({ path: w.path, action: 'unregistered' });
  }
  return done;
}

/* ------------------------------------------------------------------ built-in */

function claimBuiltin(cfg, { task, branch, runDir }) {
  const s = cfg.workspace.slots;
  const root = s.root;
  const picked = withLock(root, () => {
    const st = loadState(root);
    // Resume: the same task keeps the same slot.
    let name = Object.keys(st.slots).find(k => st.slots[k].status === 'claimed' && st.slots[k].task === task);
    const sameTask = !!name;
    const prevRunDir = name ? st.slots[name].run_dir || null : null;
    if (!name) name = Object.keys(st.slots).sort().find(k => st.slots[k].status === 'free');
    if (!name) {
      const used = Object.keys(st.slots).length;
      if (used >= s.count) {
        const e = new Error(`all ${s.count} slots are busy (${Object.values(st.slots).map(x => x.task).join(', ')}). ` +
          'Wait for a run to finish, or raise workspace.slots.count.');
        e.code = 'NO_FREE_SLOT';
        throw e;
      }
      for (let i = 1; ; i++) if (!st.slots[`slot-${i}`]) { name = `slot-${i}`; break; }
      st.slots[name] = { status: 'free' };
    }
    st.slots[name] = { ...st.slots[name], status: 'claimed', task, branch, run_dir: runDir || null,
      claimed_at: new Date().toISOString() };
    writeJson(stateFile(root), st);
    return { name, entry: st.slots[name], sameTask, prevRunDir };
  });

  const slotPath = path.join(root, picked.name);
  try {
    const repo = cfg.project.repo;
    const remote = cfg.scm.remote;
    git(['fetch', '--quiet', remote, cfg.scm.base], repo);
    git(['fetch', '--quiet', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`], repo, { allowFail: true });

    let created = false;
    if (!fs.existsSync(path.join(slotPath, '.git'))) {
      fs.mkdirSync(root, { recursive: true });
      git(['worktree', 'prune'], repo, { allowFail: true });
      git(['worktree', 'add', '--detach', slotPath, remoteRef(cfg, cfg.scm.base)], repo);
      for (const f of s.copy || []) {
        const from = path.join(repo, f);
        if (fs.existsSync(from)) { fs.mkdirSync(path.dirname(path.join(slotPath, f)), { recursive: true }); fs.copyFileSync(from, path.join(slotPath, f)); }
      }
      created = true;
    }
    if (s.env && s.env.file && s.env.set) {
      const v = vars(cfg, picked.name);
      const values = Object.fromEntries(Object.entries(s.env.set).map(([k, x]) => [k, fill(x, v)]));
      setEnvValues(path.join(slotPath, s.env.file), values);
    }

    // Work this same task left uncommitted (an interrupted run) is its own, not
    // someone else's: keep it as a checkpoint commit before touching the branch.
    const adopted = !created && picked.sameTask ? adoptWork(cfg, slotPath, { task, branch, prevRunDir: picked.prevRunDir }) : null;

    // The task's branch: continue it if it exists (a resumed or retried task), else start from base.
    // A local branch with commits the remote lacks (unpushed work of an earlier run of this task) is kept as it is.
    const ownLocal = (picked.sameTask || (picked.entry.branch === branch && picked.entry.resumable)) && hasRef(slotPath, `refs/heads/${branch}`);
    const remoteHas = hasRef(slotPath, `refs/remotes/${remote}/${branch}`);
    const localAhead = ownLocal && remoteHas && parseInt(git(['rev-list', '--count', `${remoteRef(cfg, branch)}..refs/heads/${branch}`], slotPath, { allowFail: true }) || '0', 10) > 0;
    git(['checkout', '--quiet', '--detach'], slotPath, { allowFail: true });
    // A stale worktree (a moved project's old slot) may still hold the branch: free it, or say who holds it.
    const released = releaseBranch(repo, branch, slotPath);
    if (remoteHas && !localAhead) git(['checkout', '--quiet', '-B', branch, remoteRef(cfg, branch)], slotPath);
    else if (ownLocal) git(['checkout', '--quiet', branch], slotPath);
    else git(['checkout', '--quiet', '-B', branch, remoteRef(cfg, cfg.scm.base)], slotPath);

    // Every claim, new or resumed: an existing task branch takes in the latest base (fetched above),
    // so fixes and migrations merged since the branch was cut reach this slot before it runs.
    // On conflict the merge is aborted and the branch is kept as it was.
    let baseSync = 'fresh';
    if (remoteHas || ownLocal) {
      const behind = parseInt(git(['rev-list', '--count', `HEAD..${remoteRef(cfg, cfg.scm.base)}`], slotPath, { allowFail: true }) || '0', 10);
      if (behind === 0) baseSync = 'up_to_date';
      else {
        const id = cfg.git_identity || {};
        const who = [];
        if (!git(['config', 'user.name'], slotPath, { allowFail: true }) || id.name) who.push('-c', `user.name=${id.name || 'Conveyor'}`);
        if (!git(['config', 'user.email'], slotPath, { allowFail: true }) || id.email) who.push('-c', `user.email=${id.email || 'conveyor@localhost'}`);
        const merged = git([...who, 'merge', '--no-edit', '--quiet', '-m', `Merge ${cfg.scm.base} into ${branch}`, remoteRef(cfg, cfg.scm.base)], slotPath, { allowFail: true });
        if (merged === null) { git(['merge', '--abort'], slotPath, { allowFail: true }); baseSync = `conflict (${behind} base commits not merged)`; }
        else baseSync = `merged ${behind} base commits`;
      }
    }

    // Dependencies: install on creation, and again whenever a lockfile changed.
    const lockHash = hashFiles(slotPath, s.lockfiles);
    const prev = loadState(root).slots[picked.name] || {};
    let setupRan = false;
    if (created || !prev.setup_ok || prev.lock_hash !== lockHash) {
      const v = vars(cfg, picked.name);
      for (const m of s.mirror || []) {
        const r = mirrorDir(path.join(cfg.project.repo, m), path.join(slotPath, m), { timeout: SETUP_TIMEOUT });
        if (!r.ok) throw new Error(`slot mirror failed: "${m}": ${r.detail}`);
      }
      for (const cmd of s.setup || []) {
        const r = sh(fill(cmd, v), { cwd: slotPath, timeout: SETUP_TIMEOUT });
        if (r.status !== 0) {
          throw new Error(`slot setup failed: "${cmd}" exited ${r.status}: ${((r.stderr || '') + (r.stdout || '')).trim().slice(-600)}`);
        }
      }
      setupRan = true;
    }
    withLock(root, () => {
      const st = loadState(root);
      st.slots[picked.name] = { ...st.slots[picked.name], setup_ok: true, lock_hash: lockHash, resumable: true };
      writeJson(stateFile(root), st);
    });

    // A stack: every claim, pull each repo's base and migrate the shared local databases to it.
    const stackRun = s.stack ? stack.sync(s.stack, cfg, { force: true }) : null;

    // Every claim: bring branch-dependent state (databases, caches) to this branch.
    const pv = { ...vars(cfg, picked.name), task, task_lower: String(task).toLowerCase(), branch };
    for (const cmd of s.prepare || []) {
      const r = sh(fill(cmd, pv), { cwd: slotPath, timeout: PREPARE_TIMEOUT });
      if (r.status !== 0) {
        const e = new Error(`slot prepare failed: "${cmd}" exited ${r.status}: ${((r.stderr || '') + (r.stdout || '')).trim().slice(-600)}`);
        e.code = 'PREPARE_FAILED';
        throw e;
      }
    }
    return { ok: true, slot: picked.name, path: slotPath, branch, created, setup_ran: setupRan, prepared: (s.prepare || []).length, stack: stackRun, adopted_work: adopted, base_sync: baseSync, ...(released.length ? { released_worktrees: released } : {}) };
  } catch (e) {
    // Leave nothing half-claimed: free it, and force setup to run again next time.
    withLock(root, () => {
      const st = loadState(root);
      const cur = st.slots[picked.name] || {};
      // A failed prepare leaves the installed dependencies valid (no setup again) and the task's
      // branch resumable; anything earlier forces setup to run again.
      st.slots[picked.name] = ['PREPARE_FAILED', 'STACK_FAILED'].includes(e.code)
        ? { status: 'free', setup_ok: cur.setup_ok, lock_hash: cur.lock_hash, resumable: true, branch: cur.branch, last_task: task, last_error: e.message.slice(0, 600) }
        : { status: 'free', setup_ok: false, last_error: e.message.slice(0, 600) };
      writeJson(stateFile(root), st);
    });
    throw e;
  }
}

/*
 * Commit what an earlier run of the same task left uncommitted in the slot, so
 * the resumed run starts from it instead of calling it foreign work. Only on the
 * task's own branch; otherwise it is left as it is and reported.
 */
function adoptWork(cfg, slotPath, { task, branch, prevRunDir }) {
  const dirty = git(['status', '--porcelain'], slotPath, { allowFail: true });
  if (!dirty) return null;
  const files = dirty.split('\n').filter(Boolean).length;
  const from = prevRunDir ? path.basename(prevRunDir) : null;
  const on = git(['rev-parse', '--abbrev-ref', 'HEAD'], slotPath, { allowFail: true });
  if (on !== branch) return { files, committed: false, from_run: from, reason: `the slot is on ${on || 'no branch'}, not ${branch}; left uncommitted` };
  const raw = cfg.git && cfg.git.identity;
  const m = typeof raw === 'string' ? /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(raw) : null;
  const id = m ? { name: m[1], email: m[2] } : (raw && typeof raw === 'object' ? raw : {});
  const who = [];
  if (!git(['config', 'user.name'], slotPath, { allowFail: true }) || id.name) who.push('-c', `user.name=${id.name || 'Conveyor'}`);
  if (!git(['config', 'user.email'], slotPath, { allowFail: true }) || id.email) who.push('-c', `user.email=${id.email || 'conveyor@localhost'}`);
  git(['add', '-A'], slotPath);
  git([...who, 'commit', '--quiet', '--no-verify', '-m', `conveyor: ${task} checkpoint (uncommitted work kept from ${from ? `run ${from}` : 'an earlier run'})`], slotPath);
  return { files, committed: true, commit: git(['rev-parse', 'HEAD'], slotPath), from_run: from };
}

function releaseBuiltin(cfg, slotName) {
  const root = cfg.workspace.slots.root;
  const slotPath = path.join(root, slotName);
  if (fs.existsSync(path.join(slotPath, '.git'))) {
    // Back to a clean, detached tree. Ignored files (vendor/, node_modules/, .env) stay: that's the point of a slot.
    git(['checkout', '--quiet', '--detach'], slotPath, { allowFail: true });
    git(['reset', '--quiet', '--hard'], slotPath, { allowFail: true });
    git(['clean', '-fdq'], slotPath, { allowFail: true });
  }
  return withLock(root, () => {
    const st = loadState(root);
    const prev = st.slots[slotName] || {};
    st.slots[slotName] = { status: 'free', setup_ok: prev.setup_ok, lock_hash: prev.lock_hash,
      last_task: prev.task, released_at: new Date().toISOString() };
    writeJson(stateFile(root), st);
    return { ok: true, slot: slotName, released: prev.status === 'claimed' };
  });
}

function statusBuiltin(cfg) {
  const s = cfg.workspace.slots;
  const st = loadState(s.root);
  const list = Object.keys(st.slots).sort().map(name => ({ slot: name, path: path.join(s.root, name), ...st.slots[name] }));
  return { ok: true, provider: 'slots', root: s.root, count: s.count, created: list.length,
    free: list.filter(x => x.status === 'free').length + Math.max(0, s.count - list.length), slots: list };
}

/* ------------------------------------------------------------------ script hand-off */

function runScript(cfg, template, v) {
  const r = sh(fill(template, v), { cwd: cfg.project.repo, timeout: SETUP_TIMEOUT });
  if (r.status !== 0) throw new Error(`"${fill(template, v)}" exited ${r.status}: ${((r.stderr || '') + (r.stdout || '')).trim().slice(-600)}`);
  return (r.stdout || '').trim();
}

function claimScript(cfg, { task, branch }) {
  const out = runScript(cfg, cfg.workspace.script.claim, { task: task.toLowerCase(), task_upper: task, branch });
  const slotPath = out.split(/\r?\n/).filter(Boolean).pop();
  if (!slotPath || !fs.existsSync(slotPath)) throw new Error(`pool script did not print an existing slot path (got "${slotPath}")`);
  git(['checkout', '--quiet', '-B', branch], slotPath, { allowFail: true });
  return { ok: true, slot: path.basename(slotPath), path: slotPath, branch, created: false, setup_ran: false };
}

/* ------------------------------------------------------------------ dispatch */

function claim(cfg, opts) {
  const r = cfg.workspace.provider === 'script' ? claimScript(cfg, opts) : claimBuiltin(cfg, opts);
  // Record the slot in the run's journal here, so the model never has to copy a
  // (Windows) path into hand-written JSON: the write and push guards read it.
  if (r.ok && opts.runDir) {
    const jp = path.join(opts.runDir, 'journal.json');
    const j = readJson(jp, {}) || {};
    j.workspace = { slot: r.slot, path: r.path, branch: r.branch };
    j.stage = 'CLAIMED';
    if (r.adopted_work) j.adopted_work = r.adopted_work;
    writeJson(jp, j);
    r.journal = 'workspace recorded';
  }
  return r;
}
function release(cfg, slotName) {
  if (cfg.workspace.provider === 'script') { runScript(cfg, cfg.workspace.script.release, { slot: slotName }); return { ok: true, slot: slotName, released: true }; }
  return releaseBuiltin(cfg, slotName);
}
function status(cfg) {
  if (cfg.workspace.provider === 'script') {
    const out = cfg.workspace.script.status ? runScript(cfg, cfg.workspace.script.status, {}) : '';
    return { ok: true, provider: 'script', output: out };
  }
  return statusBuiltin(cfg);
}

/* True if a slot holds nothing that isn't on the remote; otherwise the reason.
 * ws is the run journal's workspace { slot, path, branch }. */
function isSafe(cfg, ws) {
  if (!ws || !ws.path || !fs.existsSync(ws.path)) return true;
  try {
    const dirty = git(['status', '--porcelain', '--untracked-files=no'], ws.path, { allowFail: true });
    if (dirty) return 'it has uncommitted changes';
    const remote = (cfg.scm && cfg.scm.remote) || 'origin';
    const base = cfg.scm && cfg.scm.base;
    const pushed = git(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${ws.branch}`], ws.path, { allowFail: true });
    const ahead = git(['rev-list', '--count', pushed ? `${remote}/${ws.branch}..HEAD` : `${remote}/${base}..HEAD`], ws.path, { allowFail: true });
    if (ahead && parseInt(ahead, 10) > 0) return `it has ${ahead} commit(s) not on the remote`;
    return true;
  } catch (e) {
    return `could not check it (${e.message})`;
  }
}

module.exports = { claim, release, status, isSafe, releaseBranch };

if (require.main === module) {
  const a = process.argv.slice(2);
  const arg = n => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : null; };
  const print = o => process.stdout.write(JSON.stringify(o, null, 2) + '\n');
  try {
    const repo = path.resolve(arg('--repo') || process.cwd());
    const cfg = config.load(repo);
    const cmd = a[0];
    if (cmd === 'claim') print(claim(cfg, { task: arg('--task'), branch: arg('--branch'), runDir: arg('--run-dir') }));
    else if (cmd === 'release') print(release(cfg, arg('--slot')));
    else if (cmd === 'status') print(status(cfg));
    else throw new Error('usage: slots.js claim|release|status --repo <checkout> ...');
  } catch (e) {
    print({ ok: false, code: e.code || 'ERROR', error: e.message });
    process.exit(1);
  }
}
