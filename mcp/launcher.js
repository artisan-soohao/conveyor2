#!/usr/bin/env node
'use strict';
/*
 * The detached process that owns one background run.
 *
 *   node launcher.js <run-dir>
 *
 * 1. Starts headless Claude Code with the bundled engine as its plugin and
 *    CONVEYOR2_RUN_DIR set, which is what arms the guardrail hooks.
 * 2. Enforces a wall-clock limit.
 * 3. When Claude exits, reads the outcome the run skill recorded (or, with none,
 *    recognises a usage limit and records interrupted + retry_after), frees the
 *    slot if the work is safe (pushed, or none was written), records the final
 *    state, and sends the desktop notification.
 *
 * Started detached by the MCP server, so it outlives the server and the chat.
 */
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { readJson, writeJson, which, IS_WIN, hiddenConsole, toolPath, treeOpts, killTree } = require('../engine/lib/common');
const slots = require('../engine/lib/slots');
const notify = require('./notify');
const { createFormatter } = require('./stream-log');
const stopLib = require('../engine/lib/stop');

const runDir = path.resolve(process.argv[2] || '');
const runFile = path.join(runDir, 'run.json');
const run = readJson(runFile, null);
if (!run) { process.stderr.write(`launcher: no run.json in ${runDir}\n`); process.exit(1); }
const cfg = readJson(path.join(runDir, 'resolved-config.json'), {});
const update = patch => writeJson(runFile, { ...readJson(runFile, run), ...patch });

// launcher_started_at lets readers tell this process from a later one given the same pid (runs.runAlive).
update({ state: 'running', launcher_pid: process.pid, launcher_started_at: new Date(Date.now() - process.uptime() * 1000).toISOString() });

// A heartbeat for readers that cannot check a pid (the read-only panel): its
// mtime says this launcher was alive then. Kept out of run.json so it never
// races the other writers of that file.
const HEARTBEAT = path.join(runDir, 'launcher.alive');
const beat = () => { try { fs.writeFileSync(HEARTBEAT, new Date().toISOString()); } catch { } };
beat();
const heartbeat = setInterval(beat, 30000);

const PROMPT = `Run the Conveyor 2 task in the run dir (${runDir}) using the conveyor2 run skill. ` +
  'Follow that skill exactly, from the launch check to recording the outcome.';
const slotsRoot = cfg.workspace && cfg.workspace.slots && cfg.workspace.slots.root;
const addDirs = [runDir, slotsRoot].filter(Boolean);
for (const d of addDirs) fs.mkdirSync(d, { recursive: true });

// The review engine runs its own claude -p call: agents.models.reviewer is its model.
function reviewModels(c) {
  const m = (c.agents && c.agents.models) || {};
  return m.reviewer ? { CONVEYOR_REVIEW_MODEL: m.reviewer } : {};
}

// Only the MCP servers and plugins the run needs, and no auto-memory (lean.js).
let lean;
try { lean = require('./lean').plan(cfg, { repo: run.repo, runDir }); }
catch (e) { lean = { args: [], env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }, files: [], notes: [`could not prepare the lean run (${e.message}); loading everything`] }; }

const runModel = cfg.agents && cfg.agents.models && cfg.agents.models.run;
// What every Claude of this run starts with: the engine (its guardrail hooks) and the lean set.
// Pipeline agents add their own --model.
const baseArgs = ['--plugin-dir', run.engine, ...lean.args];
for (const d of addDirs) baseArgs.push('--add-dir', d);
// stream-json so claude.log shows each action as it happens, not only the final
// answer when the session ends.
const sessionArgs = prompt => [...baseArgs, ...(runModel ? ['--model', runModel] : []),
  '--permission-mode', 'bypassPermissions', '--output-format', 'stream-json', '--verbose', '-p', prompt];
// runner.pipeline: the session hands over at REVIEW (journal.js exits 5), REVIEW and SUITE run in
// code (pipeline.js), then a second session does SHIP. DECISIONS.md, "The pipeline runner".
const PIPELINE = !!(cfg.runner && cfg.runner.pipeline);
const SHIP_PROMPT = `Run the Conveyor 2 task in the run dir (${runDir}) using the conveyor2 run skill, from its ` +
  '"Pipeline: SHIP session" section: REVIEW and SUITE were done in code and pipeline.json holds the result. ' +
  'Do the launch check, then only step 11 (or step 10 then 11 when pipeline.json says needs_help), and record the outcome.';

// Tools installed after this process started (e.g. glab via winget) are not on
// the inherited PATH; put the folders where they were found in front of it.
// On macOS / Linux also the user's login-shell PATH (toolPath), so php, composer and node
// installed through Homebrew, Herd or nvm are found by the run as they are in a Terminal.
const toolDirs = ['git', 'gh', 'glab'].map(t => which(t)).filter(Boolean).map(p => path.dirname(p));
const runPath = Array.from(new Set([...toolDirs, ...(IS_WIN ? (process.env.PATH || '') : toolPath()).split(path.delimiter)])).filter(Boolean).join(path.delimiter);

const limitMin = (cfg.runner && cfg.runner.hard_timeout_minutes) || 120;

const log = fs.openSync(path.join(runDir, 'claude.log'), 'a');
fs.writeSync(log, `[launcher] ${new Date().toISOString()} starting: ${run.claude} (cwd ${run.repo})\n`);
for (const n of lean.notes) fs.writeSync(log, `[launcher] ${n}\n`);
// The run's own Jira reads and writes, without a model (ticket-direct.js): the ticket goes to
// ticket.txt, a scheduled ticket is marked picked up, and at the end (finish) its labels and status
// follow the outcome. The run skill reads tracker.json and does only what is not marked done.
const ticketDirect = (step, status) => {
  const pf = spawnSync(process.execPath, [path.join(__dirname, 'ticket-direct.js'), runDir, step, ...(status ? [status] : [])], hiddenConsole({ encoding: 'utf8', timeout: 180000 }));
  try { return JSON.parse(String(pf.stdout || '').trim().split('\n').pop()); } catch { return { ok: false, reason: (pf.error && pf.error.message) || 'no answer' }; }
};
// A STOP file already there: start nothing, touch nothing (not even the ticket's labels).
{
  const s0 = stopLib.stopped(cfg);
  if (s0) {
    const outcome = stopLib.outcome(s0, { runId: run.id, note: 'it was there before the run started' });
    fs.writeSync(log, `[launcher] ${outcome.summary}\n`);
    require('./lean').cleanup(lean.files);
    clearInterval(heartbeat);
    update({ state: 'interrupted', finished_at: new Date().toISOString(), outcome, slot: null, slot_released: false });
    process.exit(0);
  }
}
{
  const r = ticketDirect('start');
  if (r.ok) fs.writeSync(log, `[launcher] ticket read directly from ${r.server} into ticket.txt (${r.chars} chars)${r.labelled === true ? '; labelled conveyor-running' : r.picked_up === false ? `; could not label it conveyor-running (${r.label_error}), the run does it` : r.labelled === false ? `; could not label it conveyor-running (${r.label_error})` : ''}\n`);
  else if (!r.skipped) fs.writeSync(log, `[launcher] ticket not read directly (${r.reason}); the run reads it with its Jira tool\n`);
}
// This launcher is detached and has no console. stderr goes to the log (an
// inherited handle), so Claude gets a hidden console of its own and the MCP
// servers it starts share it: no terminal window per server (hiddenConsole).
// In print mode Claude Code stops background work (e.g. a subagent dispatched
// in the background) 10 minutes after the last turn, which killed runs mid-
// IMPLEMENT. Wait as long as the run may last; the hard timeout below still ends it.
const childEnv = { ...process.env, PATH: runPath, CONVEYOR2_RUN_DIR: runDir, MSYS_NO_PATHCONV: '1', CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(limitMin * 60000), ...reviewModels(cfg), ...lean.env, ...(PIPELINE ? { CONVEYOR2_PIPELINE: '1' } : {}) };

// Raw events go to claude.jsonl; one readable line per action goes to claude.log.
const raw = fs.openSync(path.join(runDir, 'claude.jsonl'), 'a');
// The last events are kept in memory to recognise a usage limit when Claude stops.
let recent = [];
const fmt = createFormatter(s => fs.writeSync(log, s), s => { fs.writeSync(raw, s); recent.push(s); if (recent.length > 40) recent = recent.slice(-40); });

// The child working right now (a session, the review engine, a fix agent, the suite):
// what the STOP file and the hard timeout end.
let current = null;
const killCurrent = () => {
  killTree(current);
};

// One Claude session; resolves with its exit code (or the spawn error).
function session(prompt) {
  return new Promise(resolve => {
    // CONVEYOR2_CLAUDE may point at a .js stand-in (tests) or a .cmd shim.
    const { cmd, args, shell } = require('./runs').claudeCommand(run.claude, sessionArgs(prompt));
    let child;
    try { child = spawn(cmd, args, hiddenConsole(treeOpts({ cwd: run.repo, shell, stdio: ['ignore', 'pipe', log], env: childEnv }))); }
    catch (e) { fs.writeSync(log, `\n[launcher] could not start claude: ${e.message}\n`); return resolve({ code: null, err: e }); }
    current = child;
    update({ claude_pid: child.pid });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', d => fmt.feed(d));
    let settled = false;
    child.on('error', e => { if (settled) return; settled = true; fs.writeSync(log, `\n[launcher] could not start claude: ${e.message}\n`); resolve({ code: null, err: e }); });
    // On exit, let stdout drain so the last lines are logged, but don't wait on it
    // forever: a leftover grandchild can hold the pipe open after Claude is gone.
    let stdoutEnded = false;
    child.stdout.on('end', () => { stdoutEnded = true; });
    child.on('exit', code => {
      const done = () => { if (settled) return; settled = true; fmt.end(); resolve({ code, err: null }); };
      if (stdoutEnded) return done();
      const t = setTimeout(done, 5000);
      child.stdout.once('end', () => { clearTimeout(t); done(); });
    });
  });
}

// The STOP file, enforced: once it appears the run gets a short grace period to
// end itself (journal.js already refuses the next stage, the guards refuse push,
// PR, Jira writes and new agents), then the launcher stops it. Either way the
// outcome is interrupted / stopped, the slot is kept and Jira is left alone.
const STOP_GRACE_MS = Number(process.env.CONVEYOR2_STOP_GRACE_MS) || 60000;
let stopSeen = null, stopKilled = false;
const stopWatch = setInterval(() => {
  const s = stopLib.stopped(cfg);
  if (!s || stopSeen) return;
  stopSeen = { ...s, seen_at: new Date().toISOString() };
  fs.writeSync(log, `\n[launcher] STOP file present (${s.path}); the run gets ${Math.round(STOP_GRACE_MS / 1000)}s to end, then it is stopped\n`);
  setTimeout(() => {
    if (finished) return;
    stopKilled = true;
    fs.writeSync(log, '\n[launcher] stopping the run (STOP file)\n');
    killCurrent();
  }, STOP_GRACE_MS).unref();
}, Number(process.env.CONVEYOR2_STOP_POLL_MS) || 3000);

let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  fs.writeSync(log, `\n[launcher] hard timeout after ${limitMin} minutes; stopping the run\n`);
  killCurrent();
}, limitMin * 60000);

// A usage limit met by a pipeline agent (a session's own is read from `recent`).
let pipelineLimit = null;

// session → (pipeline: REVIEW ⇄ fix + SUITE in code → SHIP session)
async function main() {
  if (run.only === 'conflicts') {
    // No run session: conflicts.js merges the base into the PR branch and calls one agent for the conflicted files.
    const c = await require('./conflicts').fix({
      run, runDir, cfg, engineDir: run.engine, claude: run.claude, env: childEnv, baseArgs,
      onChild: x => { current = x; }, onAgentData: d => fmt.feed(d), log: t => fs.writeSync(log, t),
      stopped: () => !!(stopSeen || stopLib.stopped(cfg)) || timedOut,
      detectLimit: text => require('./usage-limit').detect(text),
    });
    if (c.usage_limit) pipelineLimit = c.usage_limit;
    return finish(0, null);
  }
  let r = await session(PROMPT);
  if (r.err || !PIPELINE || timedOut || stopKilled) return finish(r.code, r.err);
  const j = readJson(path.join(runDir, 'journal.json'), {});
  if (j.outcome || !j.handoff) return finish(r.code, null);
  fs.writeSync(log, `\n[launcher] pipeline: ${j.handoff.at} runs in code\n`);
  const res = await require('./pipeline').reviewAndSuite({
    runDir, cfg, engineDir: run.engine, claude: run.claude, env: childEnv, baseArgs, key: run.key,
    onChild: c => { current = c; },
    onAgentData: d => fmt.feed(d),
    log: t => fs.writeSync(log, t),
    stopped: () => !!(stopSeen || stopLib.stopped(cfg)) || timedOut,
    detectLimit: text => require('./usage-limit').detect(text),
  });
  fs.writeSync(log, `\n[launcher] pipeline: ${res.status}${res.reason ? ` (${res.reason})` : ''}\n`);
  if (res.status === 'usage_limit') { pipelineLimit = res.limit; return finish(null, null); }
  if (res.status === 'stopped' || timedOut || stopSeen) return finish(null, null);
  r = await session(SHIP_PROMPT);
  return finish(r.code, r.err);
}
main().catch(e => { fs.writeSync(log, `\n[launcher] ${e.stack || e.message}\n`); finish(null, e); });

let finished = false;
function finish(code, err) {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  clearInterval(heartbeat);
  clearInterval(stopWatch);
  require('./lean').cleanup(lean.files);
  const j = readJson(path.join(runDir, 'journal.json'), {});
  // An open PR is done (pr_opened), not needs_help: the draft PR says what is still open.
  let outcome = require('./pipeline').doneWithPr(j.outcome || null, j);
  // Stopped by a usage/rate limit: interrupted, with the time it resets, so the
  // MCP server resumes it from its last completed stage after that (runs.autoResume).
  const limit = !outcome && !err && !timedOut ? (pipelineLimit || require('./usage-limit').detect(recent.join(''))) : null;
  if (limit) {
    outcome = {
      status: 'interrupted', reason: 'usage_limit', retry_after: limit.retry_after, limit_message: limit.message,
      summary: `stopped by the usage limit (${limit.message}); resumes by itself after ${limit.retry_after}${limit.guessed ? ' (reset time not read; retrying in an hour)' : ''} while Conveyor's MCP server is running`,
      pr_url: null,
    };
  }
  // Stopped by the STOP file: whatever the run said, it is interrupted / stopped (keeps its slot, resumable),
  // unless it had already opened its PR before the file appeared.
  const stopNow = stopSeen || stopLib.stopped(cfg);
  if (stopNow && !(outcome && outcome.status === 'pr_opened')) {
    const note = [stopKilled ? 'the launcher ended it after the grace period' : null,
      outcome && outcome.reason !== 'stopped' ? `the run had recorded ${outcome.status}${outcome.summary ? `: ${String(outcome.summary).slice(0, 200)}` : ''}` : null].filter(Boolean).join('; ');
    outcome = stopLib.outcome(stopNow, { runId: run.id, stage: j.stopped && j.stopped.before, note: note || null });
  }
  if (!outcome) {
    outcome = {
      status: 'interrupted',
      summary: err ? `could not start Claude Code: ${err.message}`
        : timedOut ? `stopped after the ${limitMin}-minute limit` : `Claude Code exited (code ${code}) without recording an outcome`,
      pr_url: null,
    };
  }

  // Free the slot only when nothing in it can be lost.
  const ws = j.workspace || {};
  let slotReleased = false, slotNote = null;
  const freeing = ['pr_opened', 'needs_detail', 'plan_rejected', 'env_failed', 'blocked'].includes(outcome.status)
    || (outcome.status === 'needs_help' && outcome.pr_url);
  if (ws.slot && freeing) {
    const safe = slots.isSafe(cfg, ws);
    if (safe === true) {
      try { slots.release(cfg, ws.slot); slotReleased = true; } catch (e) { slotNote = `could not free ${ws.slot}: ${e.message}`; }
    } else slotNote = `kept ${ws.slot}: ${safe}`;
  } else if (ws.slot) {
    const ttl = cfg.stages && cfg.stages.plan && cfg.stages.plan.approval_ttl_hours;
    slotNote = outcome.status === 'waiting_plan_approval'
      ? `kept ${ws.slot} (waiting_plan_approval${ttl > 0 ? `; freed after ${ttl}h unless approved` : ''})`
      : `kept ${ws.slot} (${outcome.status}: work may be in it)`;
  }

  // Labels and status after the outcome (conveyor-pr-open / conveyor-needs-help, pr_open transition), when the launcher
  // handles Jira; done before the run reads as finished, so nobody sees a finished run with stale labels.
  let trackerNote = null;
  if ((readJson(path.join(runDir, 'tracker.json'), {}) || {}).direct && !(outcome.reason === 'stopped')) {
    const t = ticketDirect('end', outcome.status);
    trackerNote = t.ok ? t.end : `Jira not updated: ${t.reason}`;
    fs.writeSync(log, `\n[launcher] ticket: ${trackerNote}\n`);
  }

  update({
    state: outcome.status === 'interrupted' ? 'interrupted' : 'finished', tracker_note: trackerNote,
    finished_at: new Date().toISOString(), exit_code: code, outcome,
    slot: ws.slot || null, slot_released: slotReleased, slot_note: slotNote,
  });
  fs.writeSync(log, `\n[launcher] ${new Date().toISOString()} finished: ${outcome.status}${slotNote ? ` (${slotNote})` : ''}\n`);

  const sent = notify.runFinished({ key: run.key, outcome, enabled: !(cfg.notify && cfg.notify.desktop === false) });
  update({ notified: sent });

  const onPr = cfg.notify && cfg.notify.on_pr;
  if (!onPr || !outcome.pr_url) process.exit(0);
  notify.prHook({ command: onPr, run, outcome, cwd: run.repo }).then((hook) => {
    update({ pr_hook: hook });
    fs.writeSync(log, `[launcher] notify.on_pr ${hook && hook.error ? `failed: ${hook.error}` : `ran (exit ${hook && hook.code})`}\n`);
  }, (e) => {
    fs.writeSync(log, `[launcher] notify.on_pr failed: ${e && e.message}\n`);
  }).finally(() => process.exit(0));
}
