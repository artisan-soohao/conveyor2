'use strict';
/*
 * Starting, tracking and resuming background runs.
 *
 * A run is a folder: <store.runs>/<run-id>/ with
 *   run.json             what the MCP server and launcher know (state, pid, outcome)
 *   task.json            what the run skill reads (key/text/branch/resume, resume_of, resume_reason)
 *   resolved-config.json the project's config, resolved once, read by the hooks
 *   journal.json         the run skill's and hooks' working state
 *   claude.log           the background Claude Code session's output
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { home, readJson, writeJson, slug, fill, which, IS_WIN, withLock } = require('../engine/lib/common');
const config = require('../engine/lib/config');
const resumeLib = require('../engine/lib/resume');
const stopLib = require('../engine/lib/stop');

const ENGINE = path.join(__dirname, '..', 'engine');
const LAUNCHER = path.join(__dirname, 'launcher.js');
const KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/;

function claudeBin() {
  return process.env.CONVEYOR2_CLAUDE || which('claude');
}

/* How to spawn claude: a .js stand-in (tests) runs under node; a .cmd/.bat shim
 * needs a shell on Windows, with every argument quoted. */
function claudeCommand(claude, claudeArgs) {
  if (/\.js$/i.test(claude)) return { cmd: process.execPath, args: [claude, ...claudeArgs], shell: false };
  if (IS_WIN && /\.(cmd|bat)$/i.test(claude)) return { cmd: `"${claude}"`, args: claudeArgs.map(a => `"${String(a).replace(/"/g, '\\"')}"`), shell: true };
  return { cmd: claude, args: claudeArgs, shell: false };
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/*
 * When a live process started (ms since the epoch), or null when that cannot be
 * read. Cached for a minute: on Windows it costs a PowerShell call.
 */
const startCache = new Map();
function processStartedAt(pid) {
  const hit = startCache.get(pid);
  if (hit && Date.now() - hit.at < 60000) return hit.value;
  let value = null;
  try {
    const { spawnSync } = require('child_process');
    const res = IS_WIN
      ? spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        `$p = Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToUniversalTime().ToString('o') }`],
      { encoding: 'utf8', windowsHide: true, timeout: 15000 })
      : spawnSync('ps', ['-o', 'lstart=', '-p', String(Number(pid))], { encoding: 'utf8', timeout: 15000, env: { ...process.env, LC_ALL: 'C' } });
    const t = Date.parse(String(res.stdout || '').trim());
    if (Number.isFinite(t)) value = t;
  } catch { }
  startCache.set(pid, { at: Date.now(), value });
  return value;
}

/*
 * Is a process the run recorded (launcher or claude) still that process? A
 * dead pid is not; a live one is, unless its start time shows Windows (or any
 * OS) gave the pid to a newer process. The expected start is the launcher's
 * recorded launcher_started_at (to the second), or for runs recorded before
 * that, the run's started_at (the launcher and claude start within moments of
 * it). When the start time cannot be read, a live pid counts as alive: a run
 * is never called dead while its pid may still be it.
 */
const START_SLACK_MS = 15000, LATE_START_MS = 120000;
function ownProcessAlive(pid, expectedIso, { exact = false, startedAt = processStartedAt } = {}) {
  if (!pidAlive(pid)) return false;
  const expected = Date.parse(expectedIso || '');
  if (!Number.isFinite(expected)) return true;
  const got = startedAt(pid);
  if (got == null) return true;
  return exact ? Math.abs(got - expected) <= START_SLACK_MS : got >= expected - START_SLACK_MS && got <= expected + LATE_START_MS;
}

/* Is anything of the run still working? Its launcher, or the claude it started (a launcher killed alone leaves claude running). */
function runAlive(r, opts = {}) {
  const launcher = r.launcher_started_at
    ? ownProcessAlive(r.launcher_pid, r.launcher_started_at, { ...opts, exact: true })
    : ownProcessAlive(r.launcher_pid, r.started_at, opts);
  if (launcher) return true;
  return !!r.claude_pid && ownProcessAlive(r.claude_pid, r.launcher_started_at || r.started_at, opts);
}

/* A run recorded before its launcher wrote its pid gets this long to do so before it counts as lost. */
const NO_PID_GRACE_MS = 5 * 60000;

/*
 * A run whose launcher died without recording an outcome (killed, app or
 * machine restarted, crashed) would stay `running` forever. Write it back as
 * interrupted, so conveyor_status, the scheduler, the start lock and the panel
 * all see it ended, and conveyor_resume / autoResume can continue it from its
 * last completed stage. Its slot is kept as it is: the work in it belongs to
 * the run that resumes it, and the slot's own ownership checks decide later.
 * Under the run folder's lock, re-reading run.json, so two MCP servers record
 * it once. Returns the run as now recorded.
 */
function reapIfLost(r, { now = Date.now(), alive = runAlive } = {}) {
  if (r.state !== 'running' && r.state !== 'starting') return r;
  const lost = x => x.launcher_pid ? !alive(x) : now - Date.parse(x.started_at || 0) > NO_PID_GRACE_MS;
  if (!lost(r)) return r;
  const runFile = path.join(r.dir, 'run.json');
  try {
    return withLock(r.dir, () => {
      const disk = readJson(runFile, null);
      if (!disk || (disk.state !== 'running' && disk.state !== 'starting') || !lost(disk)) return disk ? { ...disk, dir: r.dir } : r;
      const j = readJson(path.join(r.dir, 'journal.json'), {}) || {};
      const at = new Date(now).toISOString();
      const who = disk.launcher_pid ? `the launcher (pid ${disk.launcher_pid})` : 'the launcher';
      let outcome = disk.outcome || j.outcome || null;
      if (outcome) outcome = { ...outcome, launcher_note: `${who} stopped before recording this outcome; noticed ${at}` };
      else outcome = {
        status: 'interrupted', reason: 'launcher_died',
        summary: `${who} stopped without reporting an outcome${j.stage ? ` (last stage: ${j.stage})` : ''}; noticed ${at}`,
        pr_url: null,
      };
      const slot = disk.slot || (j.workspace && j.workspace.slot) || null;
      const patch = {
        state: outcome.status === 'interrupted' ? 'interrupted' : 'finished', finished_at: at, outcome, launcher_lost: true,
        slot, slot_released: false,
        slot_note: slot ? `kept ${slot} (${who} stopped without reporting: work may be in it)` : (disk.slot_note || null),
      };
      const next = { ...disk, ...patch };
      writeJson(runFile, next);
      return { ...next, dir: r.dir };
    }, { timeoutMs: 5000 });
  } catch { return r; }
}

/* Every run folder on this machine, newest first. */
function allRuns() {
  const root = path.join(home(), 'runs');
  const out = [];
  if (!fs.existsSync(root)) return out;
  for (const project of fs.readdirSync(root)) {
    const pdir = path.join(root, project);
    let entries = [];
    try { entries = fs.readdirSync(pdir); } catch { continue; }
    for (const id of entries) {
      const rj = readJson(path.join(pdir, id, 'run.json'), null);
      if (rj) out.push({ ...rj, dir: path.join(pdir, id) });
    }
  }
  return out.sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)));
}

function findRun(id) {
  const r = allRuns().find(x => x.id === id);
  if (!r) throw new Error(`no run with id "${id}". conveyor_status with no id lists recent runs.`);
  return r;
}

/* Refresh a run's state from the live process and its journal. */
function current(r) {
  r = reapIfLost(r);
  const j = readJson(path.join(r.dir, 'journal.json'), {});
  const state = r.state;
  const outcome = r.outcome || j.outcome || null;
  let active_at = null;
  for (const f of ['journal.json', 'claude.log']) { try { const m = fs.statSync(path.join(r.dir, f)).mtime.toISOString(); if (!active_at || m > active_at) active_at = m; } catch { } }
  let reviews = 0; try { reviews = fs.readdirSync(r.dir).filter(f => /^review-r\d+\.json$/.test(f)).length; } catch { }
  const out = { ...r, state, stage: j.stage || null, outcome, workspace: j.workspace || null, active_at, reviews, test_runs: (j.test_runs || []).length,
    journal_resume: j.resume || null };
  // A plan waiting for approval holds its slot; say since when, and for how long it may.
  if (outcome && outcome.status === 'waiting_plan_approval' && r.slot && !r.slot_released) {
    out.slot_held_since = r.finished_at || null;
    out.approval_ttl_hours = approvalTtl(r);
  }
  return out;
}

/* Lineage for conveyor_status: which run continued this one, and whether it could be resumed now. */
function withLineage(r, all = allRuns()) {
  const next = all.find(x => x.resume_of === r.id);
  const out = { ...r, resumed_by: next ? next.id : null };
  const newer = all.find(x => x.key === r.key && path.resolve(x.repo).toLowerCase() === path.resolve(r.repo).toLowerCase());
  out.resumable = !next && newer && newer.id === r.id && !whyNotResumable(r, 'explicit');
  return out;
}

function approvalTtl(r) {
  const c = readJson(path.join(r.dir, 'resolved-config.json'), {}) || {};
  const t = c.stages && c.stages.plan && c.stages.plan.approval_ttl_hours;
  return typeof t === 'number' && t >= 0 ? t : 24;
}

/*
 * A run waiting for plan approval keeps its slot so the approved run can pick
 * up where it stopped. After stages.plan.approval_ttl_hours (default 24; 0 =
 * never) the slot is freed, if nothing in it would be lost: the plan lives in
 * the run folder and the ticket, not the slot, and approving later claims a
 * slot again (the branch starts from base, as nothing was written). Run from
 * conveyor_status, conveyor_start and the scheduler loop. Returns what it did.
 */
function expireApprovals({ now = Date.now(), except = null } = {}) {
  const slots = require('../engine/lib/slots');
  const all = allRuns();
  const done = [];
  for (const r of all) {
    const o = r.outcome || {};
    if (r.state !== 'finished' || o.status !== 'waiting_plan_approval' || !r.slot || r.slot_released || r.approval_expired_at) continue;
    if (r.id === except || all.some(x => x.resume_of === r.id)) continue;   // already approved: the new run owns the slot now
    const ttl = approvalTtl(r);
    const since = Date.parse(r.finished_at || '');
    if (!(ttl > 0) || !since || now - since < ttl * 3600000) continue;
    const runFile = path.join(r.dir, 'run.json');
    const mark = patch => writeJson(runFile, { ...readJson(runFile, {}), approval_expired_at: new Date(now).toISOString(), ...patch });
    try {
      const cfg = readJson(path.join(r.dir, 'resolved-config.json'), null);
      if (!cfg || !cfg.workspace) continue;
      const ws = (readJson(path.join(r.dir, 'journal.json'), {}) || {}).workspace || { slot: r.slot };
      const waited = `${ttl}h waiting for plan approval`;
      if (cfg.workspace.provider === 'slots') {
        const entry = (slots.status(cfg).slots || []).find(x => x.slot === r.slot);
        const ours = entry && entry.status === 'claimed' && entry.task === r.key && (!entry.run_dir || path.resolve(entry.run_dir) === path.resolve(r.dir));
        if (!ours) { mark({ slot_note: `${r.slot} is no longer held by this run (checked after ${waited})` }); done.push({ id: r.id, slot: r.slot, released: false }); continue; }
      }
      const safe = slots.isSafe(cfg, ws);
      if (safe !== true) { mark({ slot_note: `kept ${r.slot} after ${waited}: ${safe}` }); done.push({ id: r.id, slot: r.slot, released: false }); continue; }
      slots.release(cfg, r.slot);
      mark({ slot_released: true, slot_note: `freed after ${waited}; approving it claims a slot again` });
      done.push({ id: r.id, slot: r.slot, released: true });
    } catch (e) {
      mark({ slot_note: `could not free ${r.slot} after its approval wait: ${e.message}` });
      done.push({ id: r.id, slot: r.slot, released: false, error: e.message });
    }
  }
  return done;
}

function newId(key) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return `${slug(key, 24)}-${stamp}-${crypto.randomBytes(2).toString('hex')}`;
}

/* A run's slot claim, from run.json or its journal. */
function claimedSlot(r) {
  return r.slot || (r.workspace && r.workspace.slot) || ((readJson(path.join(r.dir, 'journal.json'), {}) || {}).workspace || {}).slot || null;
}

/*
 * Can this run be continued from where it stopped? `how`:
 *   'start'    conveyor_start / the scheduler starting the same ticket again: interrupted, or env_failed after the claim
 *   'explicit' conveyor_resume: also blocked after the claim
 * Returns null if it can, else the reason it cannot. `r` is current(...).
 */
function whyNotResumable(r, how = 'start') {
  if (r.state === 'running' || r.state === 'starting') return `it is still running`;
  const st = r.outcome && r.outcome.status;
  // 'suite' (conveyor_resume only: "suite"): re-test the branch of a run that ended with a PR.
  if (how === 'suite') {
    if (!['needs_help', 'pr_opened'].includes(st)) return `only a run that ended needs_help or pr_opened can re-run its suite (this one: ${st || r.state})`;
    if (!(r.outcome && r.outcome.pr_url)) return 'it has no PR, so there is no branch to re-test: start it again';
    return null;
  }
  // 'conflicts' (conflicts.js, or conveyor_resume only: "conflicts"): merge the base into a finished run's PR branch.
  if (how === 'conflicts') {
    if (r.only === 'conflicts' && r.state === 'interrupted') return null;
    if (r.state === 'interrupted' || st === 'interrupted') return 'it stopped part-way: resume it first';
    return r.outcome && r.outcome.pr_url ? null : 'it has no PR, so there is nothing to resolve conflicts on';
  }
  if (r.state === 'interrupted' || st === 'interrupted') return null;
  const afterClaim = ['env_failed', ...(how === 'explicit' ? ['blocked'] : [])];
  if (afterClaim.includes(st)) return claimedSlot(r) ? null : `it ended ${st} before claiming a slot, so there is nothing to continue: start it again`;
  if (st === 'waiting_plan_approval') return 'it is waiting for plan approval: use conveyor_approve_plan';
  return `it finished (${st || r.state})`;
}

/* The newest run of a task in a project, refreshed. */
function latestFor(key, repo) {
  const norm = p => path.resolve(p).toLowerCase();
  const r = allRuns().find(x => x.key === key && norm(x.repo) === norm(repo));
  return r ? current(r) : null;
}

function start(opts) {
  // One at a time on this machine: two MCP servers (Code + Desktop) must not start or resume the same task twice.
  fs.mkdirSync(home(), { recursive: true });
  return withLock(home(), () => startLocked(opts));
}

function startLocked({ repo, task, resumeOf, scheduled, fresh, reason, auto, only = null, conflict = null }) {
  try { expireApprovals({ except: resumeOf ? resumeOf.id : null }); } catch { }   // free slots held past their approval wait before this run needs one
  const cfg = config.load(repo);
  // Scheduled runs are unattended: the plan is prepared and posted as a record,
  // never as a question, and the run goes straight on to the PR.
  if (scheduled) cfg.stages.plan.approval = 'auto';
  const stopNow = stopLib.stopped(cfg);
  if (stopNow) throw new Error(`a STOP file is present (${stopNow.path}): runs in this project are stopped. Delete it to start or resume runs again.`);
  const problems = config.problems(cfg);
  if (problems.length) throw new Error(`the project's .conveyor/config.yml has problems:\n- ${problems.join('\n- ')}`);
  const claude = claudeBin();
  if (!claude) throw new Error('the `claude` CLI was not found. Install Claude Code (https://docs.claude.com/claude-code) or set CONVEYOR2_CLAUDE to its full path.');

  let key, text = null, resume = false;
  if (!resumeOf && !fresh) {
    // A ticket whose last run stopped part-way continues from there rather than starting over.
    const t = String(task || '').trim();
    if (KEY_RE.test(t)) {
      const last = latestFor(t, cfg.project.repo);
      if (last && !whyNotResumable(last, 'start')) { resumeOf = last; reason = reason || (last.outcome && last.outcome.reason) || 'interrupted'; }
    }
  }
  if (resumeOf) {
    key = resumeOf.key; text = resumeOf.text; resume = true;
    const already = allRuns().find(x => x.resume_of === resumeOf.id);
    if (already) throw new Error(`run ${resumeOf.id} was already continued as run ${already.id}.`);
    // A resumed scheduled run stays scheduled: still unattended, still no plan gate.
    const prevTask = readJson(path.join(resumeOf.dir, 'task.json'), {}) || {};
    // A conflict run that was cut off is continued as one (it starts its merge again), never as an ordinary run.
    if (!only && prevTask.only === 'conflicts' && (resumeOf.state === 'interrupted' || (resumeOf.outcome || {}).status === 'interrupted')) only = 'conflicts';
    if (only === 'conflicts') {
      if (cfg.workspace.provider !== 'slots') throw new Error('resolving conflicts needs workspace.provider: slots.');
      if (cfg.scm.pr.target !== cfg.scm.base) throw new Error('resolving conflicts needs scm.pr.target to be scm.base: runs only merge the base.');
      conflict = conflict || { pr_url: (resumeOf.conflict && resumeOf.conflict.pr_url) || (resumeOf.outcome && resumeOf.outcome.pr_url) || null };
    }
    if (!scheduled && prevTask.scheduled) { scheduled = { label: prevTask.scheduler_label || cfg.scheduler.label }; cfg.stages.plan.approval = 'auto'; }
  } else {
    const t = String(task || '').trim();
    if (!t) throw new Error('name a task: a ticket key like KB-123, or a description of the work.');
    if (KEY_RE.test(t)) {
      key = t;
      if (cfg.tracker.provider !== 'jira') throw new Error(`"${t}" looks like a ticket key, but this project has no tracker configured (tracker.provider: none). Describe the task in words, or set tracker.provider: jira.`);
    } else {
      text = t;
      key = `TASK-${crypto.createHash('sha1').update(t + Date.now()).digest('hex').slice(0, 6)}`;
    }
  }

  // One live run per task.
  const live = allRuns().map(current).find(r => r.key === key && r.repo === cfg.project.repo && (r.state === 'running' || r.state === 'starting'));
  if (live) throw new Error(`${key} is already running (run ${live.id}). Use conveyor_status to follow it.`);

  // A conflict run works on the PR's own branch, whatever the template says by now.
  const branch = only === 'conflicts' ? resumeOf.branch : fill(cfg.scm.branch_template, { task: slug(key, 50), key, ticket: key, ticket_lower: key.toLowerCase() });
  const id = newId(key);
  const dir = path.join(cfg.store.runs, id);
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, 'resolved-config.json'), cfg);
  const prevJournal = resumeOf ? readJson(path.join(resumeOf.dir, 'journal.json'), {}) || {} : {};
  let resumeReason = resumeOf ? (reason || 'interrupted') : null;
  // A new run of a ticket that was classified and planned before reuses that (engine/lib/resume.js ticketSource):
  // the plan is redone only if the ticket text changed, or with `fresh`.
  let reuse = null;
  if (!resumeOf && !fresh && !text && resumeLib.ticketSource(cfg.store.runs, key)) { reuse = 'ticket'; resume = true; resumeReason = 'ticket_checkpoint'; }
  writeJson(path.join(dir, 'task.json'), { key, text, branch, resume, resume_of: resumeOf ? resumeOf.id : null, resume_reason: resumeReason, reuse, ...(only ? { only } : {}),
    scheduled: !!scheduled, scheduler_label: scheduled && scheduled.label ? scheduled.label : (scheduled ? cfg.scheduler.label : null) });
  writeJson(path.join(dir, 'journal.json'), {});
  const run = {
    id, key, text, branch, repo: cfg.project.repo, project: cfg.project.slug,
    state: 'starting', started_at: new Date().toISOString(), resume_of: resumeOf ? resumeOf.id : null,
    resume_reason: resumeReason, reuse, ...(only ? { only } : {}), ...(conflict ? { conflict } : {}), resume_from_stage: resumeOf ? prevJournal.stage || resumeOf.stage || null : null,
    auto_resumes: auto ? (resumeOf.auto_resumes || 0) + 1 : 0,
    claude, engine: ENGINE,
  };
  writeJson(path.join(dir, 'run.json'), run);

  // Detached: the run survives the MCP server, the chat, and Claude closing.
  const child = spawn(process.execPath, [LAUNCHER, dir], {
    cwd: cfg.project.repo, detached: true, stdio: 'ignore', windowsHide: true, env: process.env,
  });
  child.unref();
  run.launcher_pid = child.pid;
  run.state = 'running';
  // The launcher may already have written to run.json; merge rather than overwrite.
  writeJson(path.join(dir, 'run.json'), { ...readJson(path.join(dir, 'run.json'), {}), launcher_pid: child.pid, state: 'running' });
  return { ...run, dir };
}

function approvePlan(id) {
  const r = current(findRun(id));
  const status = r.outcome && r.outcome.status;
  if (status !== 'waiting_plan_approval') {
    throw new Error(`run ${id} is not waiting for plan approval (state: ${r.state}${status ? `, outcome: ${status}` : ''}).`);
  }
  return start({ repo: r.repo, resumeOf: r, reason: 'plan_approved' });
}

/* conveyor_resume: continue a stopped run from its last completed stage.
 * only: 'suite' re-runs just the suite on the PR branch of a finished run, then updates the PR.
 * only: 'conflicts' merges the base into that PR branch and resolves the conflicts (conflicts.js). */
function resume(id, { only = null } = {}) {
  if (only && !['suite', 'conflicts'].includes(only)) throw new Error(`only must be "suite" or "conflicts", not "${only}"`);
  const r = current(findRun(id));
  const why = whyNotResumable(r, only || 'explicit');
  if (why) throw new Error(`run ${id} cannot be resumed: ${why}.`);
  const last = latestFor(r.key, r.repo);
  if (last && last.id !== r.id) throw new Error(`run ${id} is not the latest run of ${r.key} (${last.id} is${last.resume_of === r.id ? ', and it already continues this one' : ''}). Resume that one instead.`);
  if (only === 'suite') return start({ repo: r.repo, resumeOf: r, reason: 'suite_only', only });
  if (only === 'conflicts') return start({ repo: r.repo, resumeOf: r, reason: 'conflicts', only });
  return start({ repo: r.repo, resumeOf: r, reason: (r.outcome && r.outcome.reason) || 'resumed' });
}

/* Consecutive automatic resumes allowed before a run is left for a human (a run that dies the same way every time). */
const MAX_AUTO_RESUMES = 6;

/*
 * Runs that continue by themselves, called by the MCP server's scheduler loop
 * and by every scheduler poll:
 *   - an interrupted run with retry_after (a usage limit), once that time has passed;
 *   - an interrupted scheduled run (nobody is there to restart it), at once.
 * Only the latest run of each task, never one already continued, and at most
 * MAX_AUTO_RESUMES in a row. repoPaths limits it to some projects. Returns what it did.
 */
function autoResume({ now = Date.now(), repoPaths = null, startFn = start } = {}) {
  const roots = repoPaths ? new Set(repoPaths.map(p => path.resolve(p).toLowerCase())) : null;
  const seen = new Set();
  const out = [];
  for (const raw of allRuns()) {
    const tag = `${path.resolve(raw.repo).toLowerCase()}|${raw.key}`;
    if (seen.has(tag)) continue;
    seen.add(tag);   // newest first: only the latest run of each task counts
    if (roots && !roots.has(path.resolve(raw.repo).toLowerCase())) continue;
    const r = current(raw);
    if (r.state !== 'interrupted') continue;
    const o = r.outcome || {};
    const task = readJson(path.join(r.dir, 'task.json'), {}) || {};
    // Stopped by the STOP file: nothing resumes while it is there.
    if (o.reason === 'stopped' && stopLib.stopped(readJson(path.join(r.dir, 'resolved-config.json'), null))) { out.push({ id: r.id, key: r.key, waiting_for: 'the STOP file to be deleted' }); continue; }
    let reason = null;
    if (o.retry_after) {
      if (now < Date.parse(o.retry_after)) { out.push({ id: r.id, key: r.key, waiting_until: o.retry_after }); continue; }
      reason = 'usage_limit';
    } else if (task.scheduled) reason = 'scheduled_interrupted';
    else continue;
    if ((r.auto_resumes || 0) >= MAX_AUTO_RESUMES) { out.push({ id: r.id, key: r.key, gave_up: `${MAX_AUTO_RESUMES} automatic resumes in a row` }); continue; }
    try {
      const n = startFn({ repo: r.repo, resumeOf: r, reason, auto: true });
      out.push({ id: r.id, key: r.key, resumed_as: n.id, reason });
    } catch (e) { out.push({ id: r.id, key: r.key, error: e.message }); }
  }
  return out;
}

function logTail(dir, lines = 15) {
  try {
    const t = fs.readFileSync(path.join(dir, 'claude.log'), 'utf8');
    return t.split(/\r?\n/).filter(Boolean).slice(-lines).join('\n');
  } catch { return ''; }
}

function lastReview(dir) {
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => /^review-r\d+\.json$/.test(f)).sort((a, b) => parseInt(a.slice(8), 10) - parseInt(b.slice(8), 10)); } catch { }
  return files.length ? readJson(path.join(dir, files[files.length - 1]), null) : null;
}

module.exports = { ENGINE, KEY_RE, MAX_AUTO_RESUMES, claudeBin, claudeCommand, expireApprovals, allRuns, findRun, current, start, approvePlan, resume, autoResume,
  whyNotResumable, latestFor, withLineage, logTail, lastReview, pidAlive, processStartedAt, ownProcessAlive, runAlive, reapIfLost };
