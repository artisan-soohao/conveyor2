#!/usr/bin/env node
'use strict';
/*
 * Conveyor 2 run — preflight. Re-checks what can change between runs: are the
 * services the project's tests need actually up right now. Slot availability is
 * checked by the slot claim itself.
 *
 * Failure here means the environment is broken, not the task: the run stops
 * before claiming a slot or writing code, and reports it.
 *
 * Usage: node preflight.js --config <resolved-config.json> [--repo <path>]
 * Exit 0 = clear. Exit 1 = environment problem. Prints a JSON report; an entry
 * with needsSkill names a skill the caller should invoke, then re-run this once.
 */
const fs = require('fs');
const path = require('path');
const { sh } = require('../../../lib/common');

const args = process.argv.slice(2);
const argOf = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const CONFIG_PATH = argOf('--config');
const REPO = path.resolve(argOf('--repo') || process.cwd());

let cfg;
try { cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); }
catch (e) {
  process.stdout.write(JSON.stringify({ ok: false, reason: `cannot read resolved config: ${e.message}` }, null, 2) + '\n');
  process.exit(1);
}

const services = [];
for (const svc of ((cfg.preflight && cfg.preflight.services) || [])) {
  let r = sh(svc.probe, { cwd: REPO, timeout: 30000 });
  const entry = { name: svc.name, ok: r.status === 0 };
  if (!entry.ok && svc.start) {
    if (/^skill:/.test(svc.start)) entry.needsSkill = svc.start.slice('skill:'.length);
    else {
      const s = sh(svc.start, { cwd: REPO, timeout: 120000 });
      entry.startAttempted = svc.start;
      if (s.status === 0) { r = sh(svc.probe, { cwd: REPO, timeout: 30000 }); entry.ok = r.status === 0; }
    }
  }
  if (!entry.ok) entry.detail = ((r.stdout || '') + (r.stderr || '')).trim().slice(0, 300);
  services.push(entry);
}
const ok = services.every(s => s.ok);
process.stdout.write(JSON.stringify({ ok, services }, null, 2) + '\n');
process.exit(ok ? 0 : 1);
