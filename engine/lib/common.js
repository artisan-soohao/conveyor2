'use strict';
/*
 * Shared helpers for the Conveyor 2 engine and MCP server. No dependencies.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const IS_WIN = process.platform === 'win32';

/* Where everything Conveyor keeps outside a project lives. Overridable for tests. */
function home() {
  return process.env.CONVEYOR2_HOME || path.join(os.homedir(), '.conveyor2');
}

function expand(p) {
  if (!p) return p;
  return String(p).replace(/^~(?=$|[\\/])/, os.homedir());
}

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, p);
}

/* Git Bash on Windows, bash elsewhere: project commands in config are written in sh syntax. */
let bashPath;
function bash() {
  if (bashPath !== undefined) return bashPath;
  bashPath = 'bash';
  if (IS_WIN) {
    const candidates = [
      process.env.CONVEYOR2_BASH,
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
      path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Git', 'bin', 'bash.exe'),
    ].filter(Boolean);
    bashPath = candidates.find(c => fs.existsSync(c)) || 'bash.exe';
  }
  return bashPath;
}

/*
 * Windows: options that start a console program with no visible window, and
 * whose own children (MCP servers, git helpers, php...) get no window either.
 *
 * windowsHide alone is not enough. When none of the child's stdio is an
 * inherited handle, Node (libuv) also adds CREATE_NO_WINDOW: the child then has
 * no console at all, so every console program IT starts gets a brand-new,
 * visible console (with Windows Terminal as the default console host, one
 * terminal window each). Inheriting one handle (here: the null device, as an
 * extra fd) makes Windows give the child a hidden console instead (or share
 * ours), and its children share that hidden console. Elsewhere: unchanged.
 */
let nulFd;
function hiddenConsole(opts = {}) {
  if (!IS_WIN) return opts;
  let stdio = opts.stdio === undefined ? 'pipe' : opts.stdio;
  if (typeof stdio === 'string') stdio = [stdio, stdio, stdio];
  if (!stdio.some(s => typeof s === 'number' || s === 'inherit')) {
    if (nulFd === undefined) { try { nulFd = fs.openSync(os.devNull || '\\\\.\\nul', 'r'); } catch { nulFd = null; } }
    if (nulFd !== null) stdio = [...stdio, nulFd];
  }
  return { ...opts, stdio, windowsHide: true };
}

/* Run a shell command (sh syntax). Never throws; returns spawnSync's result. */
function sh(cmd, opts = {}) {
  // -l: run project commands with the user's shell profile (e.g. Herd adds php there).
  return spawnSync(bash(), ['-lc', cmd], hiddenConsole({
    cwd: opts.cwd || process.cwd(),
    encoding: 'utf8',
    timeout: opts.timeout || 120000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, MSYS_NO_PATHCONV: '1', CHERE_INVOKING: '1', ...(opts.env || {}) },
  }));
}

function git(args, cwd, opts = {}) {
  const r = spawnSync('git', args, hiddenConsole({ cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
  if (r.status !== 0 && !opts.allowFail) {
    throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || r.stdout || '').trim()}`);
  }
  return r.status === 0 ? (r.stdout || '').trim() : null;
}

/* Find an executable on PATH, plus the places installers usually put it, since
 * Claude Desktop starts MCP servers with a minimal PATH. */
function which(name, extra = []) {
  const exts = IS_WIN ? ['.exe', '.cmd', '.bat', ''] : [''];
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const h = os.homedir();
  const common = IS_WIN
    ? [path.join(h, '.local', 'bin'), path.join(h, 'AppData', 'Roaming', 'npm'),
       'C:\\Program Files\\nodejs', 'C:\\Program Files\\GitHub CLI', 'C:\\Program Files\\Git\\cmd',
       path.join(h, 'AppData', 'Local', 'Programs', 'glab')]
    : [path.join(h, '.local', 'bin'), '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', path.join(h, '.npm-global', 'bin')];
  for (const d of [...extra, ...dirs, ...common]) {
    for (const e of exts) {
      const p = path.join(d, name + e);
      try { if (fs.statSync(p).isFile()) return p; } catch { /* keep looking */ }
    }
  }
  return null;
}

/* A stable, readable id for a project checkout: folder name + short hash of its path. */
function projectSlug(repo) {
  const abs = path.resolve(repo).replace(/\\/g, '/').toLowerCase();
  const h = crypto.createHash('sha1').update(abs).digest('hex').slice(0, 6);
  return `${path.basename(abs).replace(/[^a-z0-9._-]/g, '_')}-${h}`;
}

function slug(s, max = 40) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max) || 'task';
}

/* A directory lock: mkdir is atomic everywhere. Stale after `staleMs`. */
function withLock(dir, fn, { timeoutMs = 30000, staleMs = 5 * 60000 } = {}) {
  const lock = path.join(dir, '.lock');
  fs.mkdirSync(dir, { recursive: true });
  const start = Date.now();
  for (;;) {
    try { fs.mkdirSync(lock); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > staleMs) { fs.rmSync(lock, { recursive: true, force: true }); continue; }
      } catch { continue; }
      if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for lock ${lock}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
  try { return fn(); } finally { fs.rmSync(lock, { recursive: true, force: true }); }
}

function fill(template, vars) {
  return String(template).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

function hashFiles(root, files) {
  const h = crypto.createHash('sha1');
  for (const f of files || []) {
    try { h.update(f + '\0' + fs.readFileSync(path.join(root, f))); } catch { h.update(f + '\0-'); }
  }
  return h.digest('hex').slice(0, 12);
}

module.exports = { IS_WIN, hiddenConsole, home, expand, readJson, writeJson, bash, sh, git, which, projectSlug, slug, withLock, fill, hashFiles };
