#!/usr/bin/env node
'use strict';
/*
 * Conveyor 2 run — launch-check. The first thing the run skill does.
 *
 * guard.js is inert unless CONVEYOR2_RUN_DIR was set in the process Claude Code
 * itself was launched from (hooks are children of that process, so nothing a
 * skill does mid-session can arm them). Only the MCP server's launcher sets it.
 * Without it, every guardrail is off while the run has bypassPermissions, so the
 * run must refuse to do anything.
 *
 * Exit 0 + JSON {ok:true,...} on success; exit 1 + JSON {ok:false, reason}.
 */
const fs = require('fs');
const path = require('path');

function fail(reason) {
  process.stdout.write(JSON.stringify({ ok: false, reason }, null, 2) + '\n');
  process.exit(1);
}

const runDir = process.env.CONVEYOR2_RUN_DIR;
if (!runDir) {
  fail('CONVEYOR2_RUN_DIR is not set, so the guardrails are off for this session. ' +
       'Do not proceed. Start tasks through the Conveyor MCP (conveyor_start), not by invoking this skill directly.');
}
if (!fs.existsSync(runDir)) fail(`CONVEYOR2_RUN_DIR (${runDir}) does not exist. The launcher should have created it.`);
try { const p = path.join(runDir, '.write-probe'); fs.writeFileSync(p, ''); fs.unlinkSync(p); }
catch { fail(`CONVEYOR2_RUN_DIR (${runDir}) is not writable.`); }

let journal = null;
try { journal = JSON.parse(fs.readFileSync(path.join(runDir, 'journal.json'), 'utf8')); } catch { journal = null; }
if (!journal || !journal.guardrails_verified) {
  fail('No guardrail attestation in journal.json: the SessionStart hook did not run, so the enforcement ' +
       'layer may not be loaded for this session. Do not proceed.');
}
for (const f of ['task.json', 'resolved-config.json']) {
  if (!fs.existsSync(path.join(runDir, f))) fail(`${f} is missing from the run dir. The launcher writes it; start the task through conveyor_start.`);
}

process.stdout.write(JSON.stringify({ ok: true, runDir, guardrailsVerified: journal.guardrails_verified }, null, 2) + '\n');
process.exit(0);
