#!/usr/bin/env node
'use strict';
/*
 * Conveyor run — journal bookkeeping.
 *
 * Two tiers, because CONVEYOR2_RUN_DIR is fixed for the lifetime of ONE
 * firing (one `claude -p` process, one ticket attempt), but a gate — the
 * plan-approval gate above all — must survive across separate firings, each
 * with a different CONVEYOR2_RUN_DIR, potentially days apart:
 *
 *   ephemeral: $CONVEYOR2_RUN_DIR/journal.json
 *     The only file hooks/lib/guard.js ever reads. Its shape must stay
 *     exactly what guard.js expects: guardrails_verified (written by the
 *     SessionStart attest hook), release_contract, gates, stage,
 *     fix_loop_tests_unlocked, test_runs[] (appended by record-test) — plus
 *     whatever fields this script adds on top (ticket_key, workspace,
 *     fix_loops_used, parked, parked_reason).
 *
 *   durable: <store.runs>/<runner.id>/tickets/<TICKET-KEY>/journal.json
 *     Checkpointed at every stage boundary. This is what actually survives
 *     between firings and is what makes a gate resumable. It is never read
 *     by any hook — only by this script, and only for the ticket named on
 *     the command line, so a run can never accidentally pick up another
 *     ticket's state.
 *
 * checkpoint-in MERGES durable fields over live ones rather than replacing
 * the ephemeral file outright, and always keeps the CURRENT session's own
 * guardrails_verified / guardrails_verified_at — never a stale value copied
 * in from a durable journal written by an earlier firing's attestation.
 * Overwriting those would make this session's hooks trust a fingerprint that
 * isn't actually this session's.
 *
 * Usage:
 *   node journal.js init
 *   node journal.js read
 *   node journal.js set <dotted.path> <json-or-string-value>
 *   node journal.js checkpoint-out <TICKET-KEY>
 *   node journal.js checkpoint-in <TICKET-KEY>
 *   node journal.js list-parked
 *   node journal.js ticket <file>              fingerprint the task text (summary + description)
 *   node journal.js checkpoint <STAGE> [json]  a stage is done: record it with HEAD, ticket and config prints and
 *                                              move the run into the next stage (set stage is for jumps only)
 *   node journal.js resume                     continue task.json resume_of from its first stage left (task.json only: suite: from SUITE), or (reuse:
 *                                              "ticket") reuse the ticket's CLASSIFY and PLAN checkpoints
 *
 * The plan lives in $CONVEYOR2_RUN_DIR/plan.json and nowhere else: the journal's
 * `plan` is a mirror of that file, rewritten from it by checkpoint PLAN, resume
 * and checkpoint-in (see engine/lib/resume.js).
 *
 * checkpoint/resume are what make an interrupted run continue where it stopped
 * instead of starting over: see engine/lib/resume.js.
 *
 * init/read/set operate on the ephemeral journal only and require
 * CONVEYOR2_RUN_DIR. checkpoint-* and list-parked additionally need
 * $CONVEYOR2_RUN_DIR/resolved-config.json to resolve store.runs and runner.id.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

function expand(p) {
  if (!p) return p;
  return p.replace(/^~(?=$|\/)/, os.homedir());
}

function fail(msg) {
  process.stderr.write(`journal: ${msg}\n`);
  process.exit(1);
}

const resume = require('../../../lib/resume');
const stop = require('../../../lib/stop');
const runDir = process.env.CONVEYOR2_RUN_DIR;
if (!runDir) fail('CONVEYOR2_RUN_DIR is not set');

const ephemeralPath = path.join(runDir, 'journal.json');

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return fallback; }
}
function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(obj, null, 2));
}
function readEphemeral() { return readJson(ephemeralPath, {}); }
function writeEphemeral(obj) { writeJson(ephemeralPath, obj); }

function setPath(obj, dotted, value) {
  const parts = dotted.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (typeof cur[k] !== 'object' || cur[k] === null) cur[k] = {};
    cur = cur[k];
  }
  cur[parts[parts.length - 1]] = value;
  return obj;
}

// Shallow-merge b over a, one level deep for known object-valued fields
// (gates, workspace), otherwise a plain top-level overwrite. Deliberately not
// a generic deep merge — the journal's shape is small and known, and a
// generic deep merge would silently do the wrong thing the day a field's
// shape changes.
function mergeDurableOverLive(live, durable) {
  const merged = { ...live, ...durable };
  merged.guardrails_verified = live.guardrails_verified;
  merged.guardrails_verified_at = live.guardrails_verified_at;
  if (live.gates || durable.gates) merged.gates = { ...(live.gates || {}), ...(durable.gates || {}) };
  if (live.workspace || durable.workspace) merged.workspace = { ...(live.workspace || {}), ...(durable.workspace || {}) };
  // test_runs is per-firing evidence (written by the PostToolUse hook in
  // *this* process); a resumed firing starts a fresh list rather than
  // inheriting a previous firing's runs under a new CONVEYOR2_RUN_DIR.
  merged.test_runs = live.test_runs || [];
  return merged;
}

function resolvedConfig() {
  const p = path.join(runDir, 'resolved-config.json');
  const c = readJson(p, null);
  if (!c) fail(`resolved-config.json not found at ${p} — run resolve-config.js first`);
  return c;
}

function durableTicketPath(ticketKey, cfg) {
  const runsRoot = expand((cfg.store && cfg.store.runs) || '~/.conveyor2/runs');
  return path.join(runsRoot, 'tickets', ticketKey, 'journal.json');
}

/*
 * The STOP file is enforced here, not left to the skill: a run may not enter
 * another stage while it exists. The stop is written as the run's outcome and
 * the command exits 4, which the skill treats as "exit now".
 */
const EXIT_STOPPED = 4;
/*
 * runner.pipeline: REVIEW and SUITE run in code (mcp/pipeline.js), not in the run session.
 * The session entering one of them is told to end now (exit 5); the launcher carries on.
 * The runner itself sets CONVEYOR2_PIPELINE_RUNNER and is never stopped here.
 */
const PIPELINE_STAGES = ['REVIEW', 'SUITE'];
function handoffIfPipeline(stage, extra = {}) {
  if (process.env.CONVEYOR2_PIPELINE !== '1' || process.env.CONVEYOR2_PIPELINE_RUNNER === '1') return;
  if (!PIPELINE_STAGES.includes(String(stage).toUpperCase())) return;
  const j = readEphemeral();
  j.stage = String(stage).toUpperCase();
  j.handoff = { at: j.stage, by: 'pipeline', when: new Date().toISOString() };
  writeEphemeral(j);
  process.stdout.write(JSON.stringify({ ok: true, handoff: true, stage: j.stage, ...extra,
    message: `Pipeline handoff: ${j.stage} runs in code after this session. Record nothing else (no outcome) and end the session now.` }, null, 2) + '\n');
  process.exit(5);
}

function stoppedNow() { return stop.stopped(readJson(path.join(runDir, 'resolved-config.json'), null)); }
function haltForStop(s, stage, extra = {}) {
  const j = readEphemeral();
  if (!(j.outcome && j.outcome.reason === 'stopped')) j.outcome = stop.outcome(s, { runId: path.basename(runDir), stage });
  j.stopped = { at: new Date().toISOString(), stop_file: s.path, before: stage || null };
  writeEphemeral(j);
  process.stdout.write(JSON.stringify({ ok: false, stopped: true, stop_file: s.path, ...extra,
    message: `STOP file present (${s.path}): the run is stopped. Record nothing else and end the session now.` }, null, 2) + '\n');
  process.exit(EXIT_STOPPED);
}

const cmd = process.argv[2];

switch (cmd) {
  case 'init': {
    const j = readEphemeral();
    j.ticket_key = j.ticket_key || null;
    j.stage = j.stage || 'INIT';
    j.gates = j.gates || {};
    j.workspace = j.workspace || {};
    j.fix_loops_used = j.fix_loops_used || 0;
    j.fix_loop_tests_unlocked = j.fix_loop_tests_unlocked || false;
    j.test_runs = j.test_runs || [];
    j.parked = j.parked || false;
    j.parked_reason = j.parked_reason || null;
    writeEphemeral(j);
    process.stdout.write(JSON.stringify(j, null, 2) + '\n');
    break;
  }

  case 'read': {
    process.stdout.write(JSON.stringify(readEphemeral(), null, 2) + '\n');
    break;
  }

  case 'set': {
    const dotted = process.argv[3];
    const rawVal = process.argv[4];
    if (!dotted || rawVal === undefined) fail('usage: journal.js set <dotted.path> <value>');
    let value;
    try { value = JSON.parse(rawVal); } catch (e) { value = rawVal; }
    if (dotted === 'stage') { const s = stoppedNow(); if (s) haltForStop(s, String(value)); }
    if (dotted === 'stage') handoffIfPipeline(String(value));
    const j = readEphemeral();
    setPath(j, dotted, value);
    writeEphemeral(j);
    process.stdout.write(JSON.stringify(j, null, 2) + '\n');
    break;
  }

  case 'checkpoint-out': {
    const ticketKey = process.argv[3];
    if (!ticketKey) fail('usage: journal.js checkpoint-out <TICKET-KEY>');
    const cfg = resolvedConfig();
    const live = readEphemeral();
    live.ticket_key = ticketKey;
    writeEphemeral(live);
    writeJson(durableTicketPath(ticketKey, cfg), live);
    process.stdout.write(JSON.stringify({ ok: true, path: durableTicketPath(ticketKey, cfg) }, null, 2) + '\n');
    break;
  }

  case 'checkpoint-in': {
    const ticketKey = process.argv[3];
    if (!ticketKey) fail('usage: journal.js checkpoint-in <TICKET-KEY>');
    const cfg = resolvedConfig();
    const durablePath = durableTicketPath(ticketKey, cfg);
    const durable = readJson(durablePath, null);
    if (!durable) fail(`no durable journal for ${ticketKey} at ${durablePath}`);
    const live = readEphemeral();
    const merged = mergeDurableOverLive(live, durable);
    // plan.json is the plan; the durable copy of the journal's mirror never overrides it.
    const planFile = resume.readPlan(runDir);
    if (planFile) merged.plan = planFile.value;
    writeEphemeral(merged);
    process.stdout.write(JSON.stringify(merged, null, 2) + '\n');
    break;
  }

  case 'list-parked': {
    const cfg = resolvedConfig();
    const runsRoot = expand((cfg.store && cfg.store.runs) || '~/.conveyor2/runs');
    const ticketsDir = path.join(runsRoot, 'tickets');
    const out = [];
    if (fs.existsSync(ticketsDir)) {
      for (const key of fs.readdirSync(ticketsDir)) {
        const p = path.join(ticketsDir, key, 'journal.json');
        const j = readJson(p, null);
        if (j && j.parked) {
          out.push({ ticket_key: j.ticket_key || key, stage: j.stage, parked_reason: j.parked_reason, gates: j.gates || {} });
        }
      }
    }
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    break;
  }

  case 'ticket': {
    const file = process.argv[3];
    if (!file) fail('usage: journal.js ticket <file with the task text>');
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { fail(`cannot read ${file}: ${e.message}`); }
    const j = readEphemeral();
    j.ticket_fp = resume.ticketFingerprint(text);
    writeEphemeral(j);
    process.stdout.write(JSON.stringify({ ok: true, ticket_fp: j.ticket_fp }) + '\n');
    break;
  }

  case 'checkpoint': {
    const stage = String(process.argv[3] || '').toUpperCase();
    if (!resume.STAGES.includes(stage)) fail(`usage: journal.js checkpoint <${resume.STAGES.join('|')}> [json]`);
    let data = {};
    if (process.argv[4] !== undefined) { try { data = JSON.parse(process.argv[4]); } catch (e) { data = { note: process.argv[4] }; } }
    const cfg = resolvedConfig();
    const j = readEphemeral();
    j.checkpoints = j.checkpoints || {};
    j.run_id = path.basename(runDir);
    const extra = {};
    if (stage === 'PLAN') {
      // plan.json is the plan. Mirror it into the journal; a run that only set the journal's plan gets the file written.
      const file = (data && typeof data.plan_file === 'string' && data.plan_file) || 'plan.json';
      let p = resume.readPlan(runDir, file);
      if (!p && j.plan) { resume.writePlan(path.join(runDir, file), j.plan); p = resume.readPlan(runDir, file); }
      if (p) { j.plan = p.value; extra.plan_file = file; extra.plan_sha = p.sha; }
    }
    j.checkpoints[stage] = {
      ...(data && typeof data === 'object' ? data : { value: data }),
      ...extra,
      at: new Date().toISOString(),
      head: resume.headOf(j.workspace && j.workspace.path),
      ticket_fp: j.ticket_fp || null,
      config_hash: resume.configHash(cfg),
    };
    writeEphemeral(j);
    // Also the durable per-ticket copy (checkpoint-out), when the ticket is known.
    const key = j.ticket_key || (readJson(path.join(runDir, 'task.json'), {}) || {}).key;
    if (key) { j.ticket_key = key; writeJson(durableTicketPath(key, cfg), j); writeEphemeral(j); }
    // The finished stage is recorded either way, so a resume continues from it; but no further.
    { const s = stoppedNow(); if (s) haltForStop(s, null, { checkpointed: stage }); }
    // A finished stage moves the run into the next one, so `set stage` is only for jumps
    // (PLAN_GATE, OPEN_ITEMS, going back to a stage).
    const nextStage = resume.STAGES[resume.STAGES.indexOf(stage) + 1] || null;
    if (nextStage) { j.stage = nextStage; writeEphemeral(j); }
    if (nextStage) handoffIfPipeline(nextStage, { checkpointed: stage });
    process.stdout.write(JSON.stringify({ ok: true, stage, next_stage: nextStage, checkpoint: j.checkpoints[stage] }, null, 2) + '\n');
    break;
  }

  case 'resume': {
    const cfg = resolvedConfig();
    const task = readJson(path.join(runDir, 'task.json'), {}) || {};
    const byTicket = !task.resume_of && task.reuse === 'ticket';
    if (!task.resume_of && !byTicket) fail('task.json has no resume_of: this run does not continue another one');
    const runsDir = expand((cfg.store && cfg.store.runs) || path.dirname(runDir));
    const live = readEphemeral();
    const src = byTicket ? resume.ticketSource(runsDir, task.key) : resume.findSource(runsDir, task.resume_of);
    if (!src && byTicket) {
      // Nothing to reuse after all (the ticket's journal went away): an ordinary run from CLASSIFY.
      live.resume = { from: null, reason: task.resume_reason || null, resume_at: 'CLASSIFY', step: resume.STEP.CLASSIFY, kept: [],
        redo: [{ stage: 'CLASSIFY', reason: `no checkpoints for ${task.key}` }], copied: [], at: new Date().toISOString() };
      writeEphemeral(live);
      process.stdout.write(JSON.stringify(live.resume, null, 2) + '\n');
      break;
    }
    if (!src) fail(`run ${task.resume_of} was not found in ${runsDir}`);
    if (src.task.key && task.key && src.task.key !== task.key) fail(`run ${src.id} is for ${src.task.key}, not ${task.key}`);
    const current = { head: resume.headOf(live.workspace && live.workspace.path), ticket_fp: live.ticket_fp || null, config_hash: resume.configHash(cfg) };
    const { checkpoints, legacy } = resume.checkpointsOf(src.journal, src.dir);
    const planApproved = task.resume_reason === 'plan_approved';
    // A new run keeps the ticket's plan only up to PLAN, and in a gated project only a plan someone approved.
    const gated = cfg.stages && cfg.stages.plan && cfg.stages.plan.approval === 'gated';
    const upTo = byTicket ? (gated && !(checkpoints.PLAN && checkpoints.PLAN.approved) ? 'CLASSIFY' : 'PLAN') : null;
    const suiteOnly = task.only === 'suite';
    const conflictFix = task.only === 'conflicts';
    const result = suiteOnly ? resume.suiteOnly({ checkpoints })
      : conflictFix ? resume.conflictFix({ checkpoints })
      : resume.evaluate({ checkpoints, current, sourceConfigHash: resume.configHash(src.config), dir: live.workspace && live.workspace.path,
        planApproved, upTo });
    const { journal, copied, plan } = resume.carryOver({ live, src, runDir, result, onlyKept: byTicket });
    if (suiteOnly) {
      // Test only: no fix rounds (the budget is spent), so a red suite goes to needs help and no code changes.
      journal.suite_only = true;
      journal.fix_loops_used = Math.max(journal.fix_loops_used || 0, (cfg.stages && cfg.stages.review && cfg.stages.review.max_fix_loops) ?? 2);
    }
    if (conflictFix) { journal.conflict_fix = true; journal.fix_loops_used = 0; }   // a fresh fix budget for the merged code
    if (planApproved && journal.checkpoints.PLAN) journal.checkpoints.PLAN = { ...journal.checkpoints.PLAN, approved: true };
    journal.resume = {
      from: src.id, requested: task.resume_of || null, reason: task.resume_reason || null, only: suiteOnly ? 'suite' : conflictFix ? 'conflicts' : undefined, resume_at: result.resume_at, step: resume.STEP[result.resume_at],
      kept: result.kept, redo: result.redo, copied, plan, legacy_source: legacy, at: new Date().toISOString(),
      ticket_compared: !!current.ticket_fp, pr_url: result.resume_at === 'DONE' ? (checkpoints.SHIP && checkpoints.SHIP.pr_url) || null : undefined,
    };
    writeEphemeral(journal);
    process.stdout.write(JSON.stringify(journal.resume, null, 2) + '\n');
    break;
  }

  default:
    fail(`unknown command "${cmd}" (expected init|read|set|checkpoint|resume|ticket|checkpoint-out|checkpoint-in|list-parked)`);
}
