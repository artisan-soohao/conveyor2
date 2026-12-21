'use strict';
/*
 * Updates, driven by the user from the Conveyor panel:
 *
 *   1. When the MCP server starts it checks GitHub for a newer main (at most once
 *      per 6 h) and records it as available_sha. It installs nothing by itself.
 *   2. The panel shows "update available" and its Update button runs
 *      `node autoupdate.js install`, which starts the detached installer
 *      (npm install -g of that commit, then a refresh of the panel plugin).
 *   3. Once an install finished after the running server started (updated_at >
 *      loaded_at), the panel asks the user to restart Claude so the new code loads.
 *
 *   CONVEYOR2_NO_AUTOUPDATE=1   no check at server start (the panel's buttons still work)
 *   CONVEYOR2_UPDATE_REPO       override the git URL
 *
 * State lives in ~/.conveyor2/update.json. At startup the server also records
 * `runner` (its node and this script's path), so the panel knows what to run,
 * and `installed_version` (package.json's version), which the panel shows
 * instead of the commit hash.
 *
 *   node autoupdate.js check     check now, ignoring the throttle; prints the status
 *   node autoupdate.js install   start the installer for the newest main; prints the result
 *   node autoupdate.js status    print the status
 *   node autoupdate.js <sha> <url>   the detached installer itself
 */
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const URL = process.env.CONVEYOR2_UPDATE_REPO || 'https://github.com/artisan-soohao/conveyor2.git';
const THROTTLE_MS = 6 * 3600 * 1000;
const LOCK_MS = 10 * 60 * 1000;
const { home } = require('../engine/lib/common');
const STATE_FILE = () => path.join(home(), 'update.json');

const read = () => { try { return JSON.parse(fs.readFileSync(STATE_FILE(), 'utf8')); } catch { return {}; } };
function write(patch) {
  fs.mkdirSync(path.dirname(STATE_FILE()), { recursive: true });
  fs.writeFileSync(STATE_FILE(), JSON.stringify({ ...read(), ...patch }, null, 2));
}

/* This copy's package.json version, read from disk (not require's cache), so after
 * an install it is the new copy's. Null when it can't be read. */
function ownVersion(pkgDir = path.resolve(__dirname, '..')) {
  try { const v = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')).version; return typeof v === 'string' && v ? v : null; } catch { return null; }
}

function remoteSha(url = URL) {
  const r = spawnSync('git', ['ls-remote', url, 'HEAD'], { encoding: 'utf8', timeout: 15000, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  const m = r.status === 0 && /^([0-9a-f]{40})\s/.exec(r.stdout || '');
  return m ? m[1] : null;
}

/*
 * Pure: what the panel shows. The panel keeps its own copy (updateStatus in
 * panel/hooks/register.tsx); keep the two in step.
 *   installing  the installer is running
 *   restart     an install finished after the running server started
 *   available   main has a commit that is not installed (or the installed one is unknown)
 *   current     nothing to do
 */
function status(state, now = Date.now()) {
  const s = state || {};
  if (s.installing_at && now - s.installing_at < LOCK_MS) return 'installing';
  if (s.updated_at && s.loaded_at && s.updated_at > s.loaded_at) return 'restart';
  if (s.available_sha && s.available_sha !== s.installed_sha) return 'available';
  return 'current';
}

/* Pure: whether the Update button may start the installer now. */
function decide({ state, remote, now, runActive }) {
  if (!remote) return 'skip';
  if (state.installing_at && now - state.installing_at < LOCK_MS) return 'skip';
  if (state.installed_sha === remote) return 'skip';
  if (runActive) return 'skip';
  return 'install';
}

/* At server start: note what this process loaded and how to run this script, then check (throttled). */
function onServerStart() {
  try { write({ loaded_at: Date.now(), loaded_sha: read().installed_sha || null, installed_version: ownVersion(), runner: { node: process.execPath, script: __filename } }); } catch { }
  return check();
}

/* Records the newest main as available_sha. Never installs. */
function check({ force = false } = {}) {
  if (!force && process.env.CONVEYOR2_NO_AUTOUPDATE === '1') return false;
  try {
    const now = Date.now();
    const state = read();
    if (!force && state.checked_at && now - state.checked_at < THROTTLE_MS) return false;
    const remote = remoteSha();
    if (!remote) {
      if (force) write({ checked_at: now, last_error: 'Could not reach the update repository.', last_error_at: now });
      return false;
    }
    write({ checked_at: now, available_sha: remote, ...(force ? { last_error: null, last_error_at: null } : {}) });
    return remote !== state.installed_sha;
  } catch { return false; }
}

function anyRunActive() {
  try {
    const runs = require('./runs');
    return runs.allRuns().map(runs.current).some(r => r.state === 'running' || r.state === 'starting');
  } catch { return false; }
}

/* The Update button: start the detached installer for the newest main. */
function startInstall({ runActive = anyRunActive, remote = remoteSha, spawnInstaller = spawnDetached } = {}) {
  const now = Date.now();
  const state = read();
  const sha = remote() || state.available_sha || null;
  if (sha) write({ checked_at: now, available_sha: sha });
  if (decide({ state, remote: sha, now, runActive: runActive() }) !== 'install') {
    const reason = !sha ? 'Could not reach the update repository.'
      : state.installing_at && now - state.installing_at < LOCK_MS ? 'An update is already installing.'
      : state.installed_sha === sha ? 'Already up to date.'
      : 'A Conveyor run is active; update once it ends.';
    return { started: false, reason, sha };
  }
  write({ installing_at: now, last_error: null, last_error_at: null });
  spawnInstaller(sha);
  return { started: true, sha };
}

function spawnDetached(sha) {
  const child = spawn(process.execPath, [__filename, sha, URL], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
}

/*
 * Pure: the npm global prefix this copy of the package was installed under, so an
 * update replaces the copy Claude actually loads. Without it, `npm install -g`
 * uses whatever prefix the current npm has (e.g. a Node version manager's), and
 * the update lands in a folder Claude never reads. Null when this copy is not a
 * global install (a git checkout, npm link): then npm's own prefix is used.
 *   Windows: <prefix>\node_modules\@artisan\conveyor2-mcp
 *   POSIX:   <prefix>/lib/node_modules/@artisan/conveyor2-mcp
 */
function installPrefix(pkgDir, platform = process.platform) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const scope = p.dirname(pkgDir);
  const nm = p.dirname(scope);
  if (p.basename(scope) !== '@artisan' || p.basename(nm) !== 'node_modules') return null;
  const parent = p.dirname(nm);
  if (platform === 'win32') return parent;
  return p.basename(parent) === 'lib' ? p.dirname(parent) : null;
}

function install(sha, url) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const prefix = installPrefix(path.resolve(__dirname, '..'));
  const args = ['install', '-g', ...(prefix ? ['--prefix', prefix] : []), `git+${url.replace(/^git\+/, '')}#${sha}`];
  const r = spawnSync(npm, args.map(a => process.platform === 'win32' && /\s/.test(a) ? `"${a}"` : a), { encoding: 'utf8', windowsHide: true, shell: process.platform === 'win32', timeout: 5 * 60 * 1000 });
  if (r.status === 0) {
    // The new package's panel: setup.js is read from disk only now, so this is the new copy.
    try { require('./setup').setupPanel({}); } catch { }
    const version = ownVersion();
    write({ installed_sha: sha, installed_version: version, available_sha: sha, installing_at: null, updated_at: Date.now() });
    try { require('./notify').show({ title: 'Conveyor updated', body: `Installed ${version ? `v${version}` : sha.slice(0, 7)}. Restart Claude to load it.`, url: null }); } catch { }
  } else {
    const why = String(r.error ? r.error.message : (r.stderr || r.stdout || `npm exited ${r.status}`)).trim().split(/\r?\n/).slice(-3).join(' ');
    write({ installing_at: null, last_error: `Install failed: ${why}`.slice(0, 500), last_error_at: Date.now() });
  }
}

module.exports = { check, decide, status, installPrefix, ownVersion, remoteSha, onServerStart, startInstall, read, LOCK_MS };

if (require.main === module) {
  const cmd = process.argv[2];
  const out = o => process.stdout.write(JSON.stringify(o) + '\n');
  if (cmd === 'check') { check({ force: true }); const s = read(); out({ status: status(s), ...s }); }
  else if (cmd === 'install') out(startInstall());
  else if (cmd === 'status') { const s = read(); out({ status: status(s), ...s }); }
  else if (/^[0-9a-f]{40}$/.test(cmd || '')) install(cmd, process.argv[3] || URL);
  else { console.error('usage: autoupdate.js check | install | status'); process.exit(1); }
}
