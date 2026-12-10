'use strict';
/*
 * Self-update: when the MCP server starts, check GitHub for a newer main and
 * install it in the background. The new code runs from the NEXT launch.
 *
 *   CONVEYOR2_NO_AUTOUPDATE=1   never check or install (also use to pin a version)
 *   CONVEYOR2_UPDATE_REPO       override the git URL
 *
 * State lives in ~/.conveyor2/update.json. Checks are throttled to one per 6h,
 * an install is skipped while a run is active, and every failure is silent.
 * Run as a script (`node autoupdate.js <sha> <url>`) it is the detached installer.
 */
const fs = require('fs');
const os = require('os');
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

function remoteSha(url = URL) {
  const r = spawnSync('git', ['ls-remote', url, 'HEAD'], { encoding: 'utf8', timeout: 15000, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  const m = r.status === 0 && /^([0-9a-f]{40})\s/.exec(r.stdout || '');
  return m ? m[1] : null;
}

/* Pure decision, so it can be tested without a network. */
function decide({ state, remote, now, runActive }) {
  if (!remote) return 'skip';
  if (state.installing_at && now - state.installing_at < LOCK_MS) return 'skip';
  if (state.installed_sha === remote) return 'skip';
  if (runActive) return 'skip';
  return 'install';
}

function check({ runActive = () => false } = {}) {
  if (process.env.CONVEYOR2_NO_AUTOUPDATE === '1') return false;
  try {
    const now = Date.now();
    const state = read();
    if (state.checked_at && now - state.checked_at < THROTTLE_MS) return false;
    const remote = remoteSha();
    if (!remote) return false;
    if (state.installed_sha === remote) { write({ checked_at: now }); return false; }
    if (decide({ state, remote, now, runActive: runActive() }) !== 'install') return false;
    write({ checked_at: now, installing_at: now });
    const child = spawn(process.execPath, [__filename, remote, URL], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    return true;
  } catch { return false; }
}

function install(sha, url) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const r = spawnSync(npm, ['install', '-g', `git+${url.replace(/^git\+/, '')}#${sha}`], { stdio: 'ignore', windowsHide: true, shell: process.platform === 'win32', timeout: 5 * 60 * 1000 });
  if (r.status === 0) {
    write({ installed_sha: sha, installing_at: null, updated_at: Date.now() });
    try { require('./notify').show({ title: 'Conveyor updated', body: `Installed ${sha.slice(0, 7)}. Takes effect the next time the app launches.`, url: null }); } catch { }
  } else {
    write({ installing_at: null, last_error_at: Date.now() });
  }
}

module.exports = { check, decide, remoteSha };
if (require.main === module) install(process.argv[2], process.argv[3]);
