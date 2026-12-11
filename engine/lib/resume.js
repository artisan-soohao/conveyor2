'use strict';
/*
 * Resuming a run from its last completed stage.
 *
 * A run records a checkpoint when each stage completes (journal.js checkpoint
 * <STAGE>): journal.checkpoints[STAGE] = { at, head, ticket_fp, config_hash, ...data }.
 * A run started with task.json resume_of reads the run it continues (walking
 * back through its lineage to the nearest run that got anywhere), keeps every
 * checkpoint whose inputs are unchanged, copies those stages' artifacts and
 * journal fields into its own run folder, and starts at the first stage left.
 *
 * A checkpoint's inputs are:
 *   - the ticket: its fingerprint (summary + description, normalised so that
 *     formatting differences between two renderings don't count) — an edited
 *     ticket redoes everything from CLASSIFY;
 *   - the config: a hash of resolved-config.json without the fields that don't
 *     change the work (store, scheduler, notify, plan approval mode) — PLAN on;
 *   - the branch HEAD (stages after the slot claim): the slot's HEAD must be the
 *     checkpoint's head, or descend from it through Conveyor's own commits only
 *     ("conveyor: ..." rounds and checkpoints). Anything else means someone else
 *     moved the branch — PLAN on is redone.
 * A plan a human approved (resume_reason plan_approved) is kept unless the
 * ticket changed: approving it was the point.
 *
 * Runs from before checkpoints existed have none: CLASSIFY and PLAN are
 * inferred from the journal's classify and plan fields, nothing later.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const STAGES = ['CLASSIFY', 'PLAN', 'IMPLEMENT', 'TESTS', 'GOALS', 'REVIEW', 'SUITE', 'SHIP'];
/* Where each stage is done in the run skill, for the resume message. */
const STEP = { CLASSIFY: 3, PLAN: 5, IMPLEMENT: 6, TESTS: 6, GOALS: 7, REVIEW: 8, SUITE: 9, SHIP: 11, DONE: 11 };

/* Journal fields a stage produced: dropped when that stage is redone. */
const FIELDS = {
  CLASSIFY: ['classify', 'shape', 'confidence', 'parent_key'],
  PLAN: ['plan', 'plan_review', 'complexity', 'plan_state'],
  IMPLEMENT: ['fix_loops_used', 'fix_loop_tests_unlocked'],
  GOALS: ['review'],
};
/* Never carried over: this run's own. */
const OWN = ['outcome', 'stage', 'workspace', 'guardrails_verified', 'guardrails_verified_at', 'test_runs', 'ticket_fp', 'ticket_key',
  'resume', 'adopted_work', 'checkpoints', 'parked', 'parked_reason'];

const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };

function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

function configHash(cfg) {
  if (!cfg) return null;
  const c = JSON.parse(JSON.stringify(cfg));
  delete c.store; delete c.scheduler; delete c.notify;
  if (c.stages && c.stages.plan) { delete c.stages.plan.approval; delete c.stages.plan.approval_ttl_hours; }
  return crypto.createHash('sha1').update(stable(c)).digest('hex').slice(0, 16);
}

/* Letters and digits only, lower case: the same ticket rendered twice gives the same print. */
/* A ticket.txt the launcher wrote (ticket-prefetch.js) also carries status, labels, links and
 * comments, which a run changes itself (claim, label, plan comment): only its first line (key and
 * summary) and its Description section are the ticket's content. */
function ticketContent(text) {
  const s = String(text || '').replace(/\r\n/g, '\n');
  const d = s.search(/^Description:$/m);
  if (d < 0) return s;
  const rest = s.slice(d + 'Description:'.length);
  const c = rest.search(/^Comments:$/m);
  return s.split('\n')[0] + '\n' + (c < 0 ? rest : rest.slice(0, c));
}

function ticketFingerprint(text) {
  const t = ticketContent(text).toLowerCase().replace(/[^a-z0-9]+/g, '');
  return t ? crypto.createHash('sha1').update(t).digest('hex').slice(0, 16) : null;
}

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? (r.stdout || '').trim() : null;
}

function headOf(dir) { return dir && fs.existsSync(dir) ? git(['rev-parse', 'HEAD'], dir) : null; }

/* Is `now` the checkpoint's head, or reached from it only by Conveyor's own commits? */
function headStill(dir, then, now) {
  if (!then || !now) return { ok: true };
  if (then === now) return { ok: true };
  if (git(['merge-base', '--is-ancestor', then, now], dir) === null) return { ok: false, why: `branch HEAD moved (${then.slice(0, 8)} is no longer in its history)` };
  const subjects = (git(['log', '--format=%s', `${then}..${now}`], dir) || '').split('\n').filter(Boolean);
  const foreign = subjects.filter(s => !/^conveyor[:\s]/i.test(s));
  return foreign.length ? { ok: false, why: `branch HEAD moved (${foreign.length} commit(s) not made by Conveyor since the checkpoint, e.g. "${foreign[0].slice(0, 60)}")` } : { ok: true };
}

/* Checkpoints of a journal, inferring the first two for runs from before checkpoints existed. */
function checkpointsOf(j, dir) {
  if (j && j.checkpoints && Object.keys(j.checkpoints).length) return { checkpoints: j.checkpoints, legacy: false };
  const out = {};
  if (j && (j.classify || j.shape)) out.CLASSIFY = { legacy: true };
  if (out.CLASSIFY && j.plan) out.PLAN = { legacy: true };
  void dir;
  return { checkpoints: out, legacy: true };
}

/* The run this one continues: task.json resume_of, then back through its lineage to the nearest run with any checkpoint. */
function findSource(runsDir, id) {
  const seen = new Set();
  let first = null;
  while (id && !seen.has(id)) {
    seen.add(id);
    const dir = path.join(runsDir, id);
    if (!fs.existsSync(dir)) break;
    const j = readJson(path.join(dir, 'journal.json'), {}) || {};
    const t = readJson(path.join(dir, 'task.json'), {}) || {};
    const src = { id, dir, journal: j, task: t, config: readJson(path.join(dir, 'resolved-config.json'), null) };
    if (!first) first = src;
    if (Object.keys(checkpointsOf(j, dir).checkpoints).length) return src;
    id = t.resume_of;
  }
  return first;
}

/*
 * Which checkpoints still hold. Pure apart from the git checks (dir).
 * current: { head, ticket_fp, config_hash }, source config hash for legacy ones.
 * Returns { resume_at, kept: [stage], redo: [{ stage, reason }] }.
 */
function evaluate({ checkpoints, current, sourceConfigHash, dir, planApproved }) {
  const kept = [];
  let redo = null;
  for (const stage of STAGES) {
    const cp = checkpoints[stage];
    if (!cp) { redo = redo || { stage, reason: 'not completed' }; break; }
    if (cp.ticket_fp && current.ticket_fp && cp.ticket_fp !== current.ticket_fp) { redo = { stage, reason: 'the ticket was edited after this stage' }; break; }
    const approvedPlan = planApproved && stage === 'PLAN';
    if (stage !== 'CLASSIFY' && !approvedPlan) {
      const was = cp.config_hash || sourceConfigHash;
      if (was && current.config_hash && was !== current.config_hash) { redo = { stage, reason: 'the project config changed' }; break; }
      const h = headStill(dir, cp.head, current.head);
      if (!h.ok) { redo = { stage, reason: h.why }; break; }
    }
    kept.push(stage);
  }
  const resume_at = redo ? redo.stage : 'DONE';
  const redone = redo ? STAGES.slice(STAGES.indexOf(redo.stage)) : [];
  return { resume_at, kept, redo: redo ? [redo, ...redone.slice(1).map(s => ({ stage: s, reason: `after ${redo.stage}` }))] : [] };
}

/* Artifacts in the run folder that belong to a stage. */
function artifactsFor(stage, files) {
  if (stage === 'PLAN') return files.filter(f => /^plan(\..+)?\.json$/.test(f));
  if (stage === 'GOALS') return files.filter(f => f === 'goals.json');
  if (stage === 'REVIEW') return files.filter(f => /^review-r\d+\.(json|out)$/.test(f));
  return [];
}

/*
 * Carry a source run into this one. Mutates and returns the live journal;
 * copies the kept stages' artifacts into runDir.
 */
function carryOver({ live, src, runDir, result }) {
  const keptSet = new Set(result.kept);
  const j = { ...live };
  for (const [k, v] of Object.entries(src.journal || {})) if (!OWN.includes(k) && !(k in j && ['gates'].includes(k))) j[k] = v;
  for (const stage of STAGES) if (!keptSet.has(stage)) for (const f of FIELDS[stage] || []) delete j[f];
  if (!keptSet.has('IMPLEMENT')) { j.fix_loops_used = 0; j.fix_loop_tests_unlocked = false; }
  const cps = checkpointsOf(src.journal, src.dir).checkpoints;
  j.checkpoints = Object.fromEntries(result.kept.map(s => [s, cps[s]]));
  let files = [];
  try { files = fs.readdirSync(src.dir); } catch { }
  const copied = [];
  // Review rounds continue only if the goal ledger they were run against is kept.
  const stagesWithFiles = ['PLAN', 'GOALS', ...(keptSet.has('GOALS') ? ['REVIEW'] : [])];
  for (const stage of stagesWithFiles) {
    if (stage !== 'REVIEW' && !keptSet.has(stage)) continue;
    for (const f of artifactsFor(stage, files)) {
      const to = path.join(runDir, f);
      if (!fs.existsSync(to)) { fs.copyFileSync(path.join(src.dir, f), to); copied.push(f); }
    }
  }
  // Decisions made so far stand, unless everything is redone.
  if (result.kept.length && files.includes('decisions.json') && !fs.existsSync(path.join(runDir, 'decisions.json'))) {
    fs.copyFileSync(path.join(src.dir, 'decisions.json'), path.join(runDir, 'decisions.json')); copied.push('decisions.json');
  }
  return { journal: j, copied };
}

module.exports = { STAGES, STEP, configHash, ticketFingerprint, headOf, headStill, checkpointsOf, findSource, evaluate, carryOver };
