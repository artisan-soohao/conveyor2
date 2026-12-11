'use strict';
/*
 * Starting, tracking and resuming background runs.
 *
 * A run is a folder: <store.runs>/<run-id>/ with
 *   run.json             what the MCP server and launcher know (state, pid, outcome)
 *   task.json            what the run skill reads (key/text/branch/resume)
 *   resolved-config.json the project's config, resolved once, read by the hooks
 *   journal.json         the run skill's and hooks' working state
 *   claude.log           the background Claude Code session's output
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { home, readJson, writeJson, slug, fill, which } = require('../engine/lib/common');
const config = require('../engine/lib/config');

const ENGINE = path.join(__dirname, '..', 'engine');
const LAUNCHER = path.join(__dirname, 'launcher.js');
const KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/;

function claudeBin() {
  return process.env.CONVEYOR2_CLAUDE || which('claude');
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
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
  const j = readJson(path.join(r.dir, 'journal.json'), {});
  let state = r.state;
  if ((state === 'running' || state === 'starting') && !pidAlive(r.launcher_pid)) state = r.outcome ? 'finished' : 'interrupted';
  const outcome = r.outcome || j.outcome || null;
  let active_at = null;
  for (const f of ['journal.json', 'claude.log']) { try { const m = fs.statSync(path.join(r.dir, f)).mtime.toISOString(); if (!active_at || m > active_at) active_at = m; } catch { } }
  let reviews = 0; try { reviews = fs.readdirSync(r.dir).filter(f => /^review-rd+.json$/.test(f)).length; } catch { }
  return { ...r, state, stage: j.stage || null, outcome, workspace: j.workspace || null, active_at, reviews, test_runs: (j.test_runs || []).length };
}

function newId(key) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return `${slug(key, 24)}-${stamp}-${crypto.randomBytes(2).toString('hex')}`;
}

function start({ repo, task, resumeOf, scheduled }) {
  const cfg = config.load(repo);
  // An approved plan continues as the same kind of run (a scheduled one keeps its labels).
  if (resumeOf && scheduled === undefined) {
    const prev = readJson(path.join(resumeOf.dir, 'task.json'), {});
    if (prev.scheduled) scheduled = { label: prev.scheduler_label || cfg.scheduler.label };
  }
  // Scheduled runs are unattended: by default (by_complexity) only a large or
  // risky plan stops for approval; a small one goes straight to the PR.
  if (scheduled) cfg.stages.plan.approval = (scheduled && scheduled.plan_approval) || cfg.scheduler.plan_approval;
  const problems = config.problems(cfg);
  if (problems.length) throw new Error(`the project's .conveyor/config.yml has problems:\n- ${problems.join('\n- ')}`);
  const claude = claudeBin();
  if (!claude) throw new Error('the `claude` CLI was not found. Install Claude Code (https://docs.claude.com/claude-code) or set CONVEYOR2_CLAUDE to its full path.');

  let key, text = null, resume = false;
  if (resumeOf) {
    key = resumeOf.key; text = resumeOf.text; resume = true;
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

  const branch = fill(cfg.scm.branch_template, { task: slug(key, 50), key, ticket: key, ticket_lower: key.toLowerCase() });
  const id = newId(key);
  const dir = path.join(cfg.store.runs, id);
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, 'resolved-config.json'), cfg);
  writeJson(path.join(dir, 'task.json'), { key, text, branch, resume, resume_of: resumeOf ? resumeOf.id : null, scheduled: !!scheduled, scheduler_label: scheduled && scheduled.label ? scheduled.label : (scheduled ? cfg.scheduler.label : null) });
  writeJson(path.join(dir, 'journal.json'), {});
  const run = {
    id, key, text, branch, repo: cfg.project.repo, project: cfg.project.slug,
    state: 'starting', started_at: new Date().toISOString(), resume_of: resumeOf ? resumeOf.id : null,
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
  return start({ repo: r.repo, resumeOf: r });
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

module.exports = { ENGINE, KEY_RE, claudeBin, allRuns, findRun, current, start, approvePlan, logTail, lastReview, pidAlive };
