#!/usr/bin/env node
'use strict';
/*
 * Split the implement stage into groups of files, one fresh implementer each.
 *
 * Why: one implementer on a large touch-set keeps every file it ever read in
 * its context for the rest of its turns (KB-418: 34 files, context 33k -> 200k,
 * 7M cache-read tokens, $2.33 of a $3.28 run). A fresh agent per group of a few
 * files keeps each one small.
 *
 * Rules:
 *   - touch-set (minus test files: the implementer cannot touch tests) of at
 *     most `stages.implement.batch_files` files (default 8; 0 = never split):
 *     one group, exactly as before;
 *   - larger: the planner's own `group` numbers when it gave them (a group
 *     larger than twice the limit is cut), otherwise by layer (migrations,
 *     models, services, controllers/routes, views/assets) and directory, packed
 *     into groups of at most the limit, in that dependency order;
 *   - a group is done when the slot has its commit, "conveyor: <KEY> implement
 *     group N/M", made after the PLAN checkpoint: a resumed run goes on from the
 *     next group instead of redoing the stage.
 *
 * Usage (in a run): node batches.js            reads $CONVEYOR2_RUN_DIR plan.json, resolved-config.json, journal.json
 *        or:        node batches.js --plan <plan.json> [--limit N] [--slot <dir> --key <KEY> --since <sha>]
 * Prints { batched, limit, total_files, groups: [{ group, of, files: [{path, why, kind}], done }], next, commit_message_for_next }.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const DEFAULT_LIMIT = 8;
const TEST = [/(^|\/)tests?\//i, /(^|\/)__tests__\//, /(^|\/)spec\//, /Test\.php$/, /_test\.(go|py|rb|js|ts)$/, /(^|\/)test_[^/]+\.py$/, /\.(spec|test)\.[cm]?[jt]sx?$/];
const isTest = p => TEST.some(re => re.test(String(p).replace(/\\/g, '/')));

/* Dependency order: what others build on first. */
const LAYERS = [
  /(^|\/)(database|migrations?)\/|migration/i,
  /(^|\/)(models?|entities|schemas?)\/|\.prisma$/i,
  /(^|\/)(services?|repositor(y|ies)|lib|libs|helpers?|jobs?|events?|listeners?|policies|rules|requests?|actions?|enums?|support|traits?|config)\//i,
  /(^|\/)(controllers?|routes?|api|middleware|http)\/|routes?\.(php|js|ts)$/i,
  /(^|\/)(views?|resources|templates?|components?|pages?|public|assets?|styles?)\/|\.(blade\.php|vue|jsx|tsx|svelte|css|scss|html)$/i,
];
const layerOf = p => { const i = LAYERS.findIndex(re => re.test(String(p).replace(/\\/g, '/'))); return i < 0 ? 2 : i; };

function chunk(list, n) { const out = []; for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n)); return out; }

function group(touchSet, limit = DEFAULT_LIMIT) {
  const files = (Array.isArray(touchSet) ? touchSet : []).filter(t => t && t.path && !isTest(t.path));
  if (!limit || files.length <= limit) return { batched: false, groups: files.length ? [files] : [] };
  let groups;
  if (files.some(f => Number.isInteger(f.group))) {
    const by = new Map();
    for (const f of files) { const g = Number.isInteger(f.group) ? f.group : Infinity; if (!by.has(g)) by.set(g, []); by.get(g).push(f); }
    groups = [...by.keys()].sort((a, b) => a - b).flatMap(k => by.get(k).length > limit * 2 ? chunk(by.get(k), limit) : [by.get(k)]);
  } else {
    // By layer, then directory, so files that change together stay together; packed up to the limit.
    const sorted = files.slice().sort((a, b) => layerOf(a.path) - layerOf(b.path) || path.posix.dirname(a.path).localeCompare(path.posix.dirname(b.path)) || a.path.localeCompare(b.path));
    groups = [];
    let cur = [], curLayer = null;
    for (const f of sorted) {
      const l = layerOf(f.path);
      // A new layer starts a new group once the current one is reasonably full; never mix a layer into a full group.
      if (cur.length && (cur.length >= limit || (l !== curLayer && cur.length >= Math.ceil(limit / 2)))) { groups.push(cur); cur = []; }
      cur.push(f); curLayer = l;
    }
    if (cur.length) groups.push(cur);
  }
  return { batched: groups.length > 1, groups };
}

function doneGroups(slot, key, since) {
  if (!slot || !key || !fs.existsSync(slot)) return new Set();
  const range = since ? [`${since}..HEAD`] : ['HEAD'];
  const r = spawnSync('git', ['log', '--format=%s', ...range], { cwd: slot, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return new Set();
  const esc = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^conveyor: ${esc} implement group (\\d+)/(\\d+)`);
  const out = new Set();
  for (const s of r.stdout.split('\n')) { const m = re.exec(s); if (m) out.add(`${m[1]}/${m[2]}`); }
  return out;
}

function plan({ touchSet, limit = DEFAULT_LIMIT, slot = null, key = null, since = null }) {
  const { batched, groups } = group(touchSet, limit);
  const done = doneGroups(slot, key, since);
  const M = groups.length;
  const list = groups.map((files, i) => ({ group: i + 1, of: M, files: files.map(f => ({ path: f.path, why: f.why, kind: f.kind })), done: done.has(`${i + 1}/${M}`) }));
  const next = list.find(g => !g.done) || null;
  return {
    batched, limit, total_files: list.reduce((n, g) => n + g.files.length, 0), groups: list,
    next: next ? next.group : null,
    commit_message_for_next: next && key ? `conveyor: ${key} implement group ${next.group}/${M}` : null,
  };
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const arg = n => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const readJson = p => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
  const runDir = process.env.CONVEYOR2_RUN_DIR;
  const planFile = arg('--plan') || (runDir && path.join(runDir, 'plan.json'));
  const p = planFile && readJson(planFile);
  if (!p) { process.stderr.write(`batches: no plan at ${planFile || '(no --plan and no CONVEYOR2_RUN_DIR)'}\n`); process.exit(1); }
  const cfg = runDir ? readJson(path.join(runDir, 'resolved-config.json')) || {} : {};
  const j = runDir ? readJson(path.join(runDir, 'journal.json')) || {} : {};
  const task = runDir ? readJson(path.join(runDir, 'task.json')) || {} : {};
  const cfgLimit = cfg.stages && cfg.stages.implement && cfg.stages.implement.batch_files;
  const limit = arg('--limit') !== undefined ? Number(arg('--limit')) : (Number.isInteger(cfgLimit) ? cfgLimit : DEFAULT_LIMIT);
  const out = plan({
    touchSet: p.touch_set, limit,
    slot: arg('--slot') || (j.workspace && j.workspace.path),
    key: arg('--key') || task.key || j.ticket_key,
    since: arg('--since') || (j.checkpoints && j.checkpoints.PLAN && j.checkpoints.PLAN.head) || null,
  });
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
}

module.exports = { DEFAULT_LIMIT, group, plan, layerOf, isTest };
