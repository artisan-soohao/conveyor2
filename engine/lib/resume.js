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
 *
 * A new run of a ticket (conveyor_start, the scheduler; not `fresh`) whose last
 * run did not stop part-way still reuses that ticket's CLASSIFY and PLAN from
 * <store.runs>/tickets/<KEY>/journal.json, on the same rules (ticketSource):
 * the ticket text is what decides whether the plan still stands.
 *
 * The plan has one source of truth: plan.json in the run folder that holds the
 * PLAN checkpoint. The journal's `plan` field is only a mirror of it (for the
 * panel), rewritten from the file at every PLAN checkpoint and every resume, so
 * a plan edited in plan.json after its checkpoint (say, before approving it) is
 * the plan the continuation uses.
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
const OWN = ['outcome', 'stage', 'run_id', 'stopped', 'suite_only', 'workspace', 'guardrails_verified', 'guardrails_verified_at', 'test_runs', 'ticket_fp', 'ticket_key',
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
  // What a run loads and which models its agents use don't change the work it planned.
  delete c.store; delete c.scheduler; delete c.notify; delete c.run; delete c.agents; delete c.conflicts;
  if (c.stages && c.stages.plan) { delete c.stages.plan.approval; delete c.stages.plan.approval_ttl_hours; }
  return crypto.createHash('sha1').update(stable(c)).digest('hex').slice(0, 16);
}

/* Letters and digits only, lower case: the same ticket rendered twice gives the same print. */
/* A ticket.txt the launcher wrote (ticket-direct.js) also carries status, labels, links and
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
function evaluate({ checkpoints, current, sourceConfigHash, dir, planApproved, upTo = null }) {
  const kept = [];
  let redo = null;
  const stages = upTo ? STAGES.slice(0, STAGES.indexOf(upTo) + 1) : STAGES;
  for (const stage of stages) {
    const cp = checkpoints[stage];
    if (!cp) { redo = redo || { stage, reason: 'not completed' }; break; }
    if (cp.ticket_fp && current.ticket_fp && cp.ticket_fp !== current.ticket_fp) { redo = { stage, reason: 'the ticket was edited after this stage' }; break; }
    const approvedPlan = planApproved && stage === 'PLAN';
    if (stage !== 'CLASSIFY' && !approvedPlan) {
      // The source run's own config, hashed now, first: the hash's rules may have changed since the checkpoint was written.
      const was = sourceConfigHash || cp.config_hash;
      if (was && current.config_hash && was !== current.config_hash) { redo = { stage, reason: 'the project config changed' }; break; }
      const h = headStill(dir, cp.head, current.head);
      if (!h.ok) { redo = { stage, reason: h.why }; break; }
    }
    kept.push(stage);
  }
  if (!redo && upTo && upTo !== STAGES[STAGES.length - 1]) redo = { stage: STAGES[STAGES.indexOf(upTo) + 1], reason: 'a new run of the ticket redoes the work after the plan' };
  const resume_at = redo ? redo.stage : 'DONE';
  const redone = redo ? STAGES.slice(STAGES.indexOf(redo.stage)) : [];
  return { resume_at, kept, redo: redo ? [redo, ...redone.slice(1).map(s => ({ stage: s, reason: `after ${redo.stage}` }))] : [] };
}

/*
 * conveyor_resume only: "suite" — run the suite again on what the branch holds now, nothing else.
 * Every stage before SUITE that the source run completed is kept as it is, whatever changed since
 * (config, ticket, branch head): the point is to re-test the PR branch, not to redo the work.
 */
function suiteOnly({ checkpoints }) {
  const kept = STAGES.slice(0, STAGES.indexOf('SUITE')).filter(s => checkpoints[s]);
  return { resume_at: 'SUITE', kept, redo: [{ stage: 'SUITE', reason: 'suite-only re-run' }, { stage: 'SHIP', reason: 'after SUITE' }] };
}

/*
 * A conflict run (mcp/conflicts.js): the base was merged into the PR branch. The plan, goals and
 * work stand, whatever moved; REVIEW and SUITE judge the merged code again.
 */
function conflictFix({ checkpoints }) {
  const kept = STAGES.slice(0, STAGES.indexOf('REVIEW')).filter(s => checkpoints[s]);
  return { resume_at: 'REVIEW', kept, redo: ['REVIEW', 'SUITE', 'SHIP'].map(stage => ({ stage, reason: 'the base was merged into the PR branch' })) };
}

/* Artifacts in the run folder that belong to a stage. */
function artifactsFor(stage, files) {
  if (stage === 'CLASSIFY') return files.filter(f => f === 'classify.json');
  if (stage === 'PLAN') return files.filter(f => /^plan(\..+)?\.json$/.test(f));
  if (stage === 'GOALS') return files.filter(f => f === 'goals.json');
  if (stage === 'REVIEW') return files.filter(f => /^review-r\d+\.(json|out)$/.test(f));
  return [];
}

/*
 * Carry a source run into this one. Mutates and returns the live journal;
 * copies the kept stages' artifacts into runDir.
 */
function carryOver({ live, src, runDir, result, onlyKept = false }) {
  const keptSet = new Set(result.kept);
  const j = { ...live };
  // onlyKept (a new run reusing a ticket's checkpoints): nothing but the kept stages' own fields.
  const keptFields = new Set(result.kept.flatMap(s => FIELDS[s] || []));
  for (const [k, v] of Object.entries(src.journal || {})) {
    if (OWN.includes(k) || (k in j && ['gates'].includes(k))) continue;
    if (onlyKept && !keptFields.has(k)) continue;
    j[k] = v;
  }
  for (const stage of STAGES) if (!keptSet.has(stage)) for (const f of FIELDS[stage] || []) delete j[f];
  if (!keptSet.has('IMPLEMENT')) { j.fix_loops_used = 0; j.fix_loop_tests_unlocked = false; }
  const cps = checkpointsOf(src.journal, src.dir).checkpoints;
  j.checkpoints = Object.fromEntries(result.kept.map(s => [s, cps[s]]));
  let files = [];
  try { files = fs.readdirSync(src.dir); } catch { }
  const copied = [];
  // Review rounds continue only if the goal ledger they were run against is kept.
  const stagesWithFiles = ['CLASSIFY', 'PLAN', 'GOALS', ...(keptSet.has('GOALS') ? ['REVIEW'] : [])];
  for (const stage of stagesWithFiles) {
    if (stage !== 'REVIEW' && !keptSet.has(stage)) continue;
    for (const f of artifactsFor(stage, files)) {
      const to = path.join(runDir, f);
      if (!fs.existsSync(to)) { fs.copyFileSync(path.join(src.dir, f), to); copied.push(f); }
    }
  }
  // The plan: plan.json is its one source. Bring it from the source run (or, for a run from before
  // plan.json was kept, write it from the journal) and mirror it into the journal.
  let plan = null;
  if (keptSet.has('PLAN')) {
    const to = path.join(runDir, 'plan.json');
    if (!fs.existsSync(to) && src.journal && src.journal.plan) { writePlan(to, src.journal.plan); copied.push('plan.json (from the journal)'); }
    plan = readPlan(runDir);
    if (plan) {
      j.plan = plan.value;
      const cp = j.checkpoints.PLAN || {};
      plan.edited = !!(cp.plan_sha && cp.plan_sha !== plan.sha);
    }
  }
  // Decisions made so far stand, unless everything is redone.
  // A new run reusing a ticket's plan keeps only the decisions made while classifying and planning.
  if (result.kept.length && files.includes('decisions.json') && !fs.existsSync(path.join(runDir, 'decisions.json'))) {
    if (onlyKept) {
      const all = readJson(path.join(src.dir, 'decisions.json'), []);
      const mine = (Array.isArray(all) ? all : []).filter(d => d && /classif|plan/i.test(String(d.by || '')));
      fs.writeFileSync(path.join(runDir, 'decisions.json'), JSON.stringify(mine, null, 2)); copied.push(`decisions.json (${mine.length} from classify and plan)`);
    } else { fs.copyFileSync(path.join(src.dir, 'decisions.json'), path.join(runDir, 'decisions.json')); copied.push('decisions.json'); }
  }
  return { journal: j, copied, plan: plan ? { file: 'plan.json', sha: plan.sha, edited: plan.edited } : null };
}

/* plan.json of a run folder: { value, sha } or null. */
function readPlan(dir, file = 'plan.json') {
  let raw;
  try { raw = fs.readFileSync(path.join(dir, file), 'utf8'); } catch { return null; }
  let value;
  try { value = JSON.parse(raw); } catch { value = raw; }
  return { value, sha: crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16) };
}

function writePlan(to, plan) {
  fs.writeFileSync(to, typeof plan === 'string' ? plan : JSON.stringify(plan, null, 2));
}

/* <store.runs>/tickets/<KEY>/journal.json: the ticket's last checkpointed state. */
function ticketJournalPath(runsDir, key) { return path.join(runsDir, 'tickets', key, 'journal.json'); }

/*
 * A new (not resumed) run of a ticket: the ticket's durable journal as a source
 * for CLASSIFY and PLAN, with the run folder that wrote it for plan.json and
 * decisions.json. null if it has neither checkpoint.
 */
function ticketSource(runsDir, key) {
  if (!key) return null;
  const p = ticketJournalPath(runsDir, key);
  const j = readJson(p, null);
  if (!j || !j.checkpoints || !(j.checkpoints.CLASSIFY || j.checkpoints.PLAN)) return null;
  const runDir = j.run_id ? path.join(runsDir, j.run_id) : null;
  const dir = runDir && fs.existsSync(runDir) ? runDir : path.dirname(p);
  return { id: j.run_id ? `tickets/${key} (run ${j.run_id})` : `tickets/${key}`, dir, journal: j, task: { key },
    config: runDir ? readJson(path.join(runDir, 'resolved-config.json'), null) : null };
}

module.exports = { STAGES, STEP, configHash, ticketFingerprint, headOf, headStill, checkpointsOf, findSource, evaluate, suiteOnly, conflictFix, carryOver,
  readPlan, writePlan, ticketJournalPath, ticketSource };
