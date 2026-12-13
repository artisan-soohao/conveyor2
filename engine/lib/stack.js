#!/usr/bin/env node
'use strict';
/*
 * Stacks: repos that share local databases, kept migrated to their base branch.
 *
 * A stack is ~/.conveyor2/stacks/<name>.yml:
 *
 *   base: staging-my                # every repo's branch the local databases must match
 *   setup: ["composer install"]     # default for each repo: run when its worktree is built or a lockfile changes
 *   lockfiles: [composer.lock]
 *   repos:                          # in migration order: a repo whose tables others build on comes first
 *     - path: C:/code/ordering
 *       migrate: "php artisan migrate --force --no-interaction"   # the default
 *     - path: C:/code/admin
 *
 * A project joins with workspace.slots.stack: <name> (or `self`: a stack of the project alone,
 * at scm.base, using its own slots.setup, lockfiles and stack_migrate, default the Laravel migrate). Before every slot claim, sync() fetches
 * each repo's base; if any moved since the last sync it runs every repo's migrate, in order, from
 * a worktree of its own (~/.conveyor2/stacks/<name>/<repo>) checked out at that base, with the
 * repo checkout's .env copied in. So the migrations reach the databases your own checkouts use,
 * while your checkouts and the ticket slots are never touched. One sync at a time (a lock).
 * A failure throws with code STACK_FAILED: the run ends env_failed, and the next claim retries.
 *
 * CLI (prints JSON):  node stack.js sync <name> [--force]   |   node stack.js status <name>
 */
const fs = require('fs');
const path = require('path');
const { home, readJson, writeJson, sh, git, withLock, slug, hashFiles } = require('./common');
const { resolveYaml } = require('./yaml');

const STEP_TIMEOUT = 30 * 60 * 1000;
const DEFAULT_MIGRATE = 'php artisan migrate --force --no-interaction';

function stackDir(name) { return path.join(home(), 'stacks', name); }
function stackFile(name) { return path.join(home(), 'stacks', `${name}.yml`); }

function fail(msg) { const e = new Error(msg); e.code = 'STACK_FAILED'; return e; }

/* The stack definition, with defaults. `cfg` (a project's config) resolves `self`. */
function load(name, cfg) {
  let raw;
  if (name === 'self') {
    if (!cfg) throw fail('stack "self" needs the project config');
    const s = cfg.workspace.slots || {};
    raw = { base: cfg.scm.base, remote: cfg.scm.remote, setup: s.setup, lockfiles: s.lockfiles, migrate: s.stack_migrate || undefined,
      repos: [{ path: cfg.project.repo, copy: s.copy && s.copy.length ? s.copy : undefined }] };
    name = `self-${cfg.project.slug}`;
  } else {
    if (!/^[\w.-]+$/.test(name)) throw fail(`bad stack name "${name}"`);
    const f = stackFile(name);
    if (!fs.existsSync(f)) throw fail(`no stack file ${f}`);
    raw = resolveYaml(fs.readFileSync(f, 'utf8')) || {};
  }
  if (!raw.base) throw fail(`stack ${name}: base is required`);
  if (!Array.isArray(raw.repos) || !raw.repos.length) throw fail(`stack ${name}: repos is required`);
  const repos = raw.repos.map((r, i) => {
    if (!r || !r.path) throw fail(`stack ${name}: repos[${i}] needs a path`);
    const repo = path.resolve(r.path);
    return {
      repo, key: slug(path.basename(repo)) || `repo-${i + 1}`,
      base: r.base || raw.base, remote: r.remote || raw.remote || 'origin',
      migrate: [].concat(r.migrate || raw.migrate || DEFAULT_MIGRATE),
      setup: [].concat(r.setup || raw.setup || []),
      lockfiles: [].concat(r.lockfiles || raw.lockfiles || []),
      copy: [].concat(r.copy || raw.copy || ['.env']),
    };
  });
  return { name, base: raw.base, repos, dir: stackDir(name) };
}

function tail(r) { return ((r.stderr || '') + (r.stdout || '')).replace(/\x1b\[[0-9;]*m/g, '').trim().slice(-800); }

/*
 * Bring the stack's databases to its base. Skips (one fetch per repo) when no repo's base moved
 * since the last successful sync, unless force. Returns { stack, ran, repos: [{ repo, sha, setup_ran }] }.
 */
function sync(name, cfg, { force = false, log = () => {} } = {}) {
  const st = load(name, cfg);
  fs.mkdirSync(st.dir, { recursive: true });
  return withLock(st.dir, () => {
    const stateF = path.join(st.dir, 'state.json');
    const state = readJson(stateF, { repos: {} });
    const heads = st.repos.map(r => {
      if (!fs.existsSync(path.join(r.repo, '.git'))) throw fail(`stack ${st.name}: ${r.repo} is not a git checkout`);
      git(['fetch', '--quiet', r.remote, r.base], r.repo, { allowFail: true });
      const sha = git(['rev-parse', '--verify', '--quiet', `${r.remote}/${r.base}`], r.repo, { allowFail: true });
      if (!sha) throw fail(`stack ${st.name}: ${r.repo} has no ${r.remote}/${r.base}`);
      return sha;
    });
    const unchanged = st.repos.every((r, i) => state.repos[r.key] && state.repos[r.key].sha === heads[i] && state.repos[r.key].ok);
    if (unchanged && !force) return { stack: st.name, ran: false, repos: st.repos.map((r, i) => ({ repo: r.repo, sha: heads[i] })) };

    const done = [];
    st.repos.forEach((r, i) => {
      const wt = path.join(st.dir, r.key);
      const prev = state.repos[r.key] || {};
      let created = false;
      if (!fs.existsSync(path.join(wt, '.git'))) {
        git(['worktree', 'prune'], r.repo, { allowFail: true });
        git(['worktree', 'add', '--detach', wt, heads[i]], r.repo);
        created = true;
      }
      git(['checkout', '--quiet', '--detach', '--force', heads[i]], wt);
      git(['clean', '-fdq'], wt, { allowFail: true });
      // The checkout's own settings (database names, credentials), as they are today.
      for (const f of r.copy) {
        const from = path.join(r.repo, f);
        if (fs.existsSync(from)) { fs.mkdirSync(path.dirname(path.join(wt, f)), { recursive: true }); fs.copyFileSync(from, path.join(wt, f)); }
      }
      const lockHash = hashFiles(wt, r.lockfiles);
      let setupRan = false;
      if (created || !prev.setup_ok || prev.lock_hash !== lockHash) {
        for (const cmd of r.setup) {
          log(`stack ${st.name}: ${r.key}: ${cmd}`);
          const x = sh(cmd, { cwd: wt, timeout: STEP_TIMEOUT });
          if (x.status !== 0) {
            state.repos[r.key] = { ...prev, setup_ok: false, ok: false };
            writeJson(stateF, state);
            throw fail(`stack ${st.name}: setup in ${r.key} failed: "${cmd}" exited ${x.status}: ${tail(x)}`);
          }
        }
        setupRan = true;
      }
      for (const cmd of r.migrate) {
        log(`stack ${st.name}: ${r.key}: ${cmd}`);
        const x = sh(cmd, { cwd: wt, timeout: STEP_TIMEOUT });
        if (x.status !== 0) {
          state.repos[r.key] = { sha: heads[i], setup_ok: true, lock_hash: lockHash, ok: false, at: new Date().toISOString() };
          writeJson(stateF, state);
          throw fail(`stack ${st.name}: migrating ${r.key} at ${r.remote}/${r.base} (${heads[i].slice(0, 8)}) failed: "${cmd}" exited ${x.status}: ${tail(x)}`);
        }
      }
      state.repos[r.key] = { sha: heads[i], setup_ok: true, lock_hash: lockHash, ok: true, at: new Date().toISOString() };
      writeJson(stateF, state);
      done.push({ repo: r.repo, sha: heads[i], setup_ran: setupRan });
    });
    return { stack: st.name, ran: true, repos: done };
  }, { timeoutMs: 45 * 60 * 1000, staleMs: 60 * 60 * 1000 });
}

function status(name, cfg) {
  const st = load(name, cfg);
  const state = readJson(path.join(st.dir, 'state.json'), { repos: {} });
  return { stack: st.name, base: st.base, repos: st.repos.map(r => ({ repo: r.repo, worktree: path.join(st.dir, r.key), ...(state.repos[r.key] || {}) })) };
}

module.exports = { load, sync, status, stackFile, stackDir, DEFAULT_MIGRATE };

if (require.main === module) {
  const [cmd, name] = process.argv.slice(2);
  try {
    if (cmd === 'sync') console.log(JSON.stringify(sync(name, null, { force: process.argv.includes('--force'), log: m => console.error(m) }), null, 2));
    else if (cmd === 'status') console.log(JSON.stringify(status(name), null, 2));
    else { console.error('usage: node stack.js sync <name> [--force] | status <name>'); process.exit(1); }
  } catch (e) {
    console.log(JSON.stringify({ ok: false, code: e.code || null, error: e.message }, null, 2));
    process.exit(1);
  }
}
