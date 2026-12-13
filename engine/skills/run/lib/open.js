#!/usr/bin/env node
'use strict';
/*
 * Conveyor run — the opening steps in one call (launch check, journal init,
 * preflight, ticket fingerprint, rule-based classify), so the run session spends
 * one turn on them instead of five.
 *
 * Usage: node open.js          (CONVEYOR2_RUN_DIR set)
 *
 * Prints one JSON object { ok, step, ... } and stops at the first thing that needs
 * the session's judgement:
 *   exit 0  ok. `ticket_ready: false` means ticket.txt is not there yet (a Jira ticket the
 *           launcher could not read): read it, write ticket.txt, then run
 *           journal.js ticket and classify.js yourself (skill steps 2-3).
 *           `classify` is the rules' classification when they decided it (also written to
 *           classify.json and the journal); `decided: false` means invoke conveyor-classify.
 *           `resume: true` means task.json continues a stopped run: classify is not run.
 *   exit 1  the launch check failed (step "session-check"): no guardrails, stop at once.
 *   exit 1  preflight failed (step "preflight"): `preflight` is its report; follow the
 *           skill (needsSkill, then env_failed).
 *   exit 4  the STOP file is present: end the session.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const runDir = process.env.CONVEYOR2_RUN_DIR;
const here = __dirname;
const out = o => process.stdout.write(JSON.stringify(o, null, 2) + '\n');
const node = (script, args) => spawnSync(process.execPath, [path.join(here, script), ...args], { encoding: 'utf8', env: process.env, windowsHide: true });
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
if (!runDir) { out({ ok: false, step: 'env', message: 'CONVEYOR2_RUN_DIR is not set' }); process.exit(1); }

// journal.js set / the stop guard: exit 4 prints its own JSON; pass it on and stop.
function setStage(stage) {
  const r = node('journal.js', ['set', 'stage', stage]);
  if (r.status === 4) { process.stdout.write(r.stdout); process.exit(4); }
  if (r.status !== 0) { out({ ok: false, step: 'journal', message: (r.stderr || r.stdout || '').trim().slice(0, 500) }); process.exit(1); }
}

// 0. Launch check
const sc = node('session-check.js', []);
if (sc.status !== 0) {
  out({ ok: false, step: 'session-check', message: 'launch check failed: no guardrails, record nothing and stop', detail: ((sc.stdout || '') + (sc.stderr || '')).trim().slice(0, 800) });
  process.exit(1);
}
const init = node('journal.js', ['init']);
if (init.status !== 0) { out({ ok: false, step: 'journal', message: (init.stderr || '').trim().slice(0, 500) }); process.exit(1); }

const cfg = readJson(path.join(runDir, 'resolved-config.json'), null);
const task = readJson(path.join(runDir, 'task.json'), {}) || {};
if (!cfg) { out({ ok: false, step: 'config', message: 'resolved-config.json is missing or unreadable' }); process.exit(1); }
const result = { ok: true, run_dir: runDir, task: { key: task.key || null, branch: task.branch || null, resume: !!task.resume, resume_of: task.resume_of || null, resume_reason: task.resume_reason || null } };

// 1. Preflight
setStage('PREFLIGHT');
const pf = node('preflight.js', ['--config', path.join(runDir, 'resolved-config.json'), '--repo', (cfg.project && cfg.project.repo) || process.cwd()]);
let pfReport; try { pfReport = JSON.parse(pf.stdout); } catch { pfReport = { raw: (pf.stdout || pf.stderr || '').slice(0, 800) }; }
if (pf.status !== 0) { out({ ...result, ok: false, step: 'preflight', preflight: pfReport }); process.exit(1); }
result.preflight = pfReport;

// 2. The task text: the launcher's ticket.txt, or the text task itself
const ticket = path.join(runDir, 'ticket.txt');
if (!fs.existsSync(ticket) && task.text) fs.writeFileSync(ticket, String(task.text));
result.ticket_ready = fs.existsSync(ticket);
if (!result.ticket_ready) { out({ ...result, message: 'ticket.txt is not there: read the ticket (skill step 2), write ticket.txt, then journal.js ticket and classify.js' }); process.exit(0); }
setStage('TASK');
const fp = node('journal.js', ['ticket', ticket]);
if (fp.status !== 0) { out({ ...result, ok: false, step: 'ticket', message: (fp.stderr || '').trim().slice(0, 500) }); process.exit(1); }
try { result.ticket_fp = JSON.parse(fp.stdout).ticket_fp; } catch { }

// 3. Rule-based classify (a resumed run reads its classification from the checkpoints instead)
if (task.resume) { out({ ...result, resume: true, message: 'resume: claim a slot (step 4), then journal.js resume' }); process.exit(0); }
setStage('CLASSIFY');
const cl = node('classify.js', [ticket]);
let verdict; try { verdict = JSON.parse(cl.stdout); } catch { verdict = null; }
if (!verdict) { out({ ...result, ok: false, step: 'classify', message: (cl.stderr || cl.stdout || '').trim().slice(0, 500) }); process.exit(1); }
result.classify = verdict;
if (cl.status === 0 && verdict.decided) {
  fs.writeFileSync(path.join(runDir, 'classify.json'), JSON.stringify(verdict, null, 2));
  node('journal.js', ['set', 'classify', JSON.stringify(verdict)]);
  result.message = 'classified by rules: use it as is (skill step 3), then checkpoint CLASSIFY';
} else {
  result.message = 'the rules could not decide: invoke conveyor-classify (skill step 3)';
}
out(result);
process.exit(0);
