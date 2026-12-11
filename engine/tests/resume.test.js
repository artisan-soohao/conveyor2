#!/usr/bin/env node
'use strict';
/*
 * Resume from the last completed stage: journal.js checkpoint/resume, the
 * skip-vs-redo rules (HEAD, ticket, config), lineage, runs from before
 * checkpoints, and a slot adopting the same ticket's uncommitted work.
 * Run: node engine/tests/resume.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor2-resume-'));
process.env.CONVEYOR2_HOME = path.join(tmp, 'home');
const resume = require('../lib/resume');
const slots = require('../lib/slots');
const config = require('../lib/config');
const { detect } = require('../../mcp/usage-limit');

let pass = 0, fail = 0;
const check = (cond, label, extra) => { if (cond) { pass++; console.log(`  ok    ${label}`); } else { fail++; console.log(`  FAIL  ${label}${extra ? ' — ' + String(extra).slice(0, 600) : ''}`); } };
const g = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const JOURNAL = path.join(__dirname, '..', 'skills', 'run', 'lib', 'journal.js');
const J = (runDir, ...a) => execFileSync(process.execPath, [JOURNAL, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CONVEYOR2_RUN_DIR: runDir } });
const readJ = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const writeJ = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o, null, 2)); };

// A remote, a checkout with a config, and a slot-like work tree for the branch.
const remote = path.join(tmp, 'remote.git');
const repo = path.join(tmp, 'app');
g(['init', '-q', '--bare', '-b', 'main', remote], tmp);
g(['clone', '-q', remote, repo], tmp);
for (const [k, v] of [['user.email', 't@t'], ['user.name', 't'], ['core.autocrlf', 'false']]) g(['config', k, v], repo);
fs.writeFileSync(path.join(repo, 'app.txt'), 'v1\n');
fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n');
fs.mkdirSync(path.join(repo, '.conveyor'));
fs.writeFileSync(path.join(repo, '.conveyor', 'config.yml'), [
  'version: 2', 'scm:', '  provider: github', '  base: main', 'stages:', '  test:', '    command: "true"',
  'workspace:', '  provider: slots', '  slots:', '    count: 2', ''].join('\n'));
g(['add', '-A'], repo); g(['commit', '-qm', 'base'], repo); g(['push', '-q', 'origin', 'main'], repo);
const cfg = config.load(repo);
const runsDir = cfg.store.runs;

/* A run folder: task.json, resolved-config.json, journal.json. */
function mkRun(id, { task = {}, journal = {}, cfgOver = null, files = {} } = {}) {
  const dir = path.join(runsDir, id);
  writeJ(path.join(dir, 'task.json'), { key: 'KB-1', text: null, branch: 'conveyor/kb-1', resume: false, ...task });
  writeJ(path.join(dir, 'resolved-config.json'), cfgOver || cfg);
  writeJ(path.join(dir, 'journal.json'), journal);
  for (const [f, v] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), typeof v === 'string' ? v : JSON.stringify(v));
  return dir;
}

console.log('\nfingerprints and config hash');
{
  check(resume.ticketFingerprint('Add **CSV** export\n\n- AC1: works') === resume.ticketFingerprint('add csv export ac1 works'), 'the ticket print ignores formatting and case');
  check(resume.ticketFingerprint('add csv export') !== resume.ticketFingerprint('add pdf export'), 'an edited ticket gives another print');
  const pre = (status, labels, comments, desc = 'A CSV export.') => `KB-1: Add CSV export\nStatus: ${status}\nLabels: ${labels}\n\nDescription:\n${desc}\n${comments ? '\nComments:\n' + comments + '\n' : ''}`;
  check(resume.ticketFingerprint(pre('To Do', 'scheduled', '')) === resume.ticketFingerprint(pre('In Progress', 'conveyor-running', '- Pat, 2026-12-01: plan posted')),
    'a prefetched ticket\'s print ignores status, labels and comments (a run changes those itself)');
  check(resume.ticketFingerprint(pre('To Do', 'x', '')) !== resume.ticketFingerprint(pre('To Do', 'x', '', 'A PDF export.')), 'but not an edited description');
  const gated = JSON.parse(JSON.stringify(cfg)); gated.stages.plan.approval = 'gated'; gated.scheduler.enabled = true;
  check(resume.configHash(cfg) === resume.configHash(gated), 'plan approval and scheduler settings do not count as a config change');
  const other = JSON.parse(JSON.stringify(cfg)); other.stages.test.command = 'npm test';
  check(resume.configHash(cfg) !== resume.configHash(other), 'a changed test command does');
}

console.log('\nresume at each stage boundary');
{
  const S = resume.STAGES;
  const cur = { head: null, ticket_fp: 'T', config_hash: 'C' };
  for (let i = 0; i <= S.length; i++) {
    const cps = Object.fromEntries(S.slice(0, i).map(s => [s, { ticket_fp: 'T', config_hash: 'C' }]));
    const r = resume.evaluate({ checkpoints: cps, current: cur });
    const want = i < S.length ? S[i] : 'DONE';
    check(r.resume_at === want && r.kept.length === i, `${i} stage(s) done -> resume at ${want}`, JSON.stringify(r));
  }
  const gap = resume.evaluate({ checkpoints: { CLASSIFY: {}, IMPLEMENT: {} }, current: cur });
  check(gap.resume_at === 'PLAN' && gap.kept.join() === 'CLASSIFY', 'a missing stage stops the chain: nothing after it is trusted', JSON.stringify(gap));
}

console.log('\nskip vs redo');
{
  // A work tree on the task branch with commits: base -> plan point -> conveyor commits / foreign commit.
  const wt = path.join(tmp, 'wt');
  g(['clone', '-q', remote, wt], tmp);
  for (const [k, v] of [['user.email', 't@t'], ['user.name', 't'], ['core.autocrlf', 'false']]) g(['config', k, v], wt);
  g(['checkout', '-qb', 'conveyor/kb-1'], wt);
  const h0 = g(['rev-parse', 'HEAD'], wt);
  fs.writeFileSync(path.join(wt, 'a.txt'), 'impl\n'); g(['add', '-A'], wt); g(['commit', '-qm', 'conveyor: KB-1 implement'], wt);
  const h1 = g(['rev-parse', 'HEAD'], wt);
  fs.writeFileSync(path.join(wt, 'b.txt'), 'more\n'); g(['add', '-A'], wt); g(['commit', '-qm', 'conveyor: KB-1 checkpoint (uncommitted work kept from run x)'], wt);
  const h2 = g(['rev-parse', 'HEAD'], wt);
  const cps = { CLASSIFY: { ticket_fp: 'T' }, PLAN: { head: h0, ticket_fp: 'T', config_hash: 'C' }, IMPLEMENT: { head: h1, ticket_fp: 'T', config_hash: 'C' } };

  let r = resume.evaluate({ checkpoints: cps, current: { head: h2, ticket_fp: 'T', config_hash: 'C' }, dir: wt });
  check(r.resume_at === 'TESTS' && r.kept.join() === 'CLASSIFY,PLAN,IMPLEMENT', 'HEAD moved only by Conveyor\'s own commits: completed stages are skipped', JSON.stringify(r));
  r = resume.evaluate({ checkpoints: cps, current: { head: h2, ticket_fp: 'T2', config_hash: 'C' }, dir: wt });
  check(r.resume_at === 'CLASSIFY' && /ticket was edited/.test(r.redo[0].reason) && r.redo.length === resume.STAGES.length, 'the ticket edited after the checkpoint: everything is redone from CLASSIFY', JSON.stringify(r.redo[0]));
  r = resume.evaluate({ checkpoints: cps, current: { head: h2, ticket_fp: 'T', config_hash: 'C2' }, dir: wt });
  check(r.resume_at === 'PLAN' && /config changed/.test(r.redo[0].reason) && r.kept.join() === 'CLASSIFY', 'the config changed: CLASSIFY is kept, PLAN on is redone', JSON.stringify(r));

  fs.writeFileSync(path.join(wt, 'c.txt'), 'human\n'); g(['add', '-A'], wt); g(['commit', '-qm', 'hotfix by a human'], wt);
  const h3 = g(['rev-parse', 'HEAD'], wt);
  r = resume.evaluate({ checkpoints: cps, current: { head: h3, ticket_fp: 'T', config_hash: 'C' }, dir: wt });
  check(r.resume_at === 'PLAN' && /branch HEAD moved/.test(r.redo[0].reason) && /hotfix by a human/.test(r.redo[0].reason), 'someone else committed on the branch: PLAN on is redone', JSON.stringify(r.redo[0]));
  r = resume.evaluate({ checkpoints: cps, current: { head: h3, ticket_fp: 'T', config_hash: 'C' }, dir: wt, planApproved: true });
  check(r.resume_at === 'IMPLEMENT' && r.kept.join() === 'CLASSIFY,PLAN', 'an approved plan is kept even then; IMPLEMENT is redone', JSON.stringify(r));

  g(['reset', '-q', '--hard', h0], wt);
  fs.writeFileSync(path.join(wt, 'd.txt'), 'rewritten\n'); g(['add', '-A'], wt); g(['commit', '-qm', 'conveyor: KB-1 implement'], wt);
  r = resume.evaluate({ checkpoints: cps, current: { head: g(['rev-parse', 'HEAD'], wt), ticket_fp: 'T', config_hash: 'C' }, dir: wt });
  check(r.resume_at === 'IMPLEMENT' && /no longer in its history/.test(r.redo[0].reason), 'history rewritten under a checkpoint: that stage is redone', JSON.stringify(r.redo[0]));
}

console.log('\njournal.js checkpoint and resume (CLI)');
{
  const wt = path.join(tmp, 'wt2');
  g(['clone', '-q', remote, wt], tmp);
  for (const [k, v] of [['user.email', 't@t'], ['user.name', 't'], ['core.autocrlf', 'false']]) g(['config', k, v], wt);
  g(['checkout', '-qb', 'conveyor/kb-1'], wt);
  const ws = { slot: 'slot-1', path: wt, branch: 'conveyor/kb-1' };

  // The first run: classify, plan, implement, goals done; stopped during REVIEW.
  const a = mkRun('kb-1-a', { journal: { workspace: ws, stage: 'REVIEW', guardrails_verified: 'old', test_runs: [{ x: 1 }] }, files: { 'decisions.json': '[{"question":"q"}]' } });
  fs.writeFileSync(path.join(a, 'ticket.txt'), 'KB-1 add export\n');
  J(a, 'ticket', path.join(a, 'ticket.txt'));
  J(a, 'set', 'classify', '{"shape":"has_ac"}'); J(a, 'checkpoint', 'CLASSIFY', '{"shape":"has_ac"}');
  writeJ(path.join(a, 'plan.json'), { approach: 'x' });
  J(a, 'set', 'plan', '{"approach":"x"}'); J(a, 'checkpoint', 'PLAN', '{"aligned":true}');
  fs.writeFileSync(path.join(wt, 'a.txt'), 'impl\n'); g(['add', '-A'], wt); g(['commit', '-qm', 'conveyor: KB-1 implement'], wt);
  J(a, 'checkpoint', 'IMPLEMENT');
  J(a, 'checkpoint', 'TESTS', '{"red_green":"failed on base, passes"}');
  writeJ(path.join(a, 'goals.json'), { goals: [] }); J(a, 'set', 'review.start_sha', '"abc"'); J(a, 'set', 'fix_loops_used', '1');
  J(a, 'checkpoint', 'GOALS');
  writeJ(path.join(a, 'review-r1.json'), { verdict: 'blocked' });
  const ja = readJ(path.join(a, 'journal.json'));
  check(Object.keys(ja.checkpoints).join() === 'CLASSIFY,PLAN,IMPLEMENT,TESTS,GOALS' && ja.checkpoints.IMPLEMENT.head === g(['rev-parse', 'HEAD'], wt) && ja.checkpoints.PLAN.ticket_fp && ja.checkpoints.PLAN.config_hash,
    'checkpoint records each stage with HEAD, ticket print and config hash', JSON.stringify(ja.checkpoints));
  check(fs.existsSync(path.join(runsDir, 'tickets', 'KB-1', 'journal.json')), 'a checkpoint also writes the durable per-ticket journal');

  // An interrupted resume attempt that got nowhere, then the real resume: lineage is followed back.
  mkRun('kb-1-b', { task: { resume: true, resume_of: 'kb-1-a' }, journal: { stage: 'PREFLIGHT' } });
  const c = mkRun('kb-1-c', { task: { resume: true, resume_of: 'kb-1-b', resume_reason: 'interrupted' }, journal: { workspace: ws, stage: 'CLAIMED', guardrails_verified: 'new', test_runs: [] } });
  fs.writeFileSync(path.join(c, 'ticket.txt'), 'KB-1   Add Export\n');
  J(c, 'ticket', path.join(c, 'ticket.txt'));
  const out = JSON.parse(J(c, 'resume'));
  const jc = readJ(path.join(c, 'journal.json'));
  check(out.from === 'kb-1-a' && out.requested === 'kb-1-b' && out.resume_at === 'REVIEW' && out.step === 8, 'resume follows the lineage to the run that got somewhere and starts at REVIEW (step 8)', JSON.stringify(out));
  check(['plan.json', 'goals.json', 'review-r1.json', 'decisions.json'].every(f => out.copied.includes(f) && fs.existsSync(path.join(c, f))), 'the kept stages\' artifacts are copied into the new run', JSON.stringify(out.copied));
  check(jc.plan && jc.plan.approach === 'x' && jc.classify.shape === 'has_ac' && jc.review.start_sha === 'abc' && jc.fix_loops_used === 1, 'and their journal fields (classify, plan, review start, fix budget used)', JSON.stringify(jc));
  check(jc.guardrails_verified === 'new' && jc.stage === 'CLAIMED' && jc.workspace.path === wt && !jc.outcome && jc.test_runs.length === 0, 'this run keeps its own attestation, stage, workspace and test runs', JSON.stringify({ g: jc.guardrails_verified, s: jc.stage }));
  check(jc.resume.resume_at === 'REVIEW' && Object.keys(jc.checkpoints).join() === 'CLASSIFY,PLAN,IMPLEMENT,TESTS,GOALS', 'the journal records the resume and the kept checkpoints');

  // Same, but the ticket was edited since: everything is redone, nothing is copied.
  const d = mkRun('kb-1-d', { task: { resume: true, resume_of: 'kb-1-a' }, journal: { workspace: ws, stage: 'CLAIMED' } });
  fs.writeFileSync(path.join(d, 'ticket.txt'), 'KB-1 add export as PDF too\n');
  J(d, 'ticket', path.join(d, 'ticket.txt'));
  const outD = JSON.parse(J(d, 'resume'));
  const jd = readJ(path.join(d, 'journal.json'));
  check(outD.resume_at === 'CLASSIFY' && outD.copied.length === 0 && !jd.plan && !jd.classify && !jd.review && jd.fix_loops_used === 0, 'an edited ticket: resume at CLASSIFY with nothing carried over', JSON.stringify(outD));

  // The branch moved by someone else: CLASSIFY kept, PLAN on redone, the plan is not copied.
  fs.writeFileSync(path.join(wt, 'h.txt'), 'human\n'); g(['add', '-A'], wt); g(['commit', '-qm', 'human change'], wt);
  const e = mkRun('kb-1-e', { task: { resume: true, resume_of: 'kb-1-a' }, journal: { workspace: ws } });
  fs.copyFileSync(path.join(a, 'ticket.txt'), path.join(e, 'ticket.txt')); J(e, 'ticket', path.join(e, 'ticket.txt'));
  const outE = JSON.parse(J(e, 'resume'));
  check(outE.resume_at === 'PLAN' && /branch HEAD moved/.test(outE.redo[0].reason) && !outE.copied.includes('plan.json') && outE.copied.includes('decisions.json'), 'a branch moved by someone else: PLAN on is redone, the plan is not reused', JSON.stringify(outE));

  // A run that shipped but never recorded its outcome: DONE with the PR url.
  const f = mkRun('kb-1-f', { journal: { checkpoints: Object.fromEntries(resume.STAGES.map(s => [s, s === 'SHIP' ? { pr_url: 'https://x/pr/1' } : {}])) } });
  const f2 = mkRun('kb-1-f2', { task: { resume: true, resume_of: 'kb-1-f' }, journal: {} });
  void f;
  const outF = JSON.parse(J(f2, 'resume'));
  check(outF.resume_at === 'DONE' && outF.pr_url === 'https://x/pr/1', 'every stage done (it opened its PR, then stopped): DONE with the PR url', JSON.stringify(outF));

  // A run from before checkpoints existed (like KB-418's): classify + plan inferred, nothing later.
  mkRun('kb-1-old', { journal: { stage: 'REVIEW', classify: { shape: 'has_ac' }, plan: { approach: 'old' }, review: { start_sha: 'zzz' } }, files: { 'plan.json': '{"approach":"old"}', 'goals.json': '{}' } });
  const n = mkRun('kb-1-new', { task: { resume: true, resume_of: 'kb-1-old' }, journal: { workspace: ws } });
  const outN = JSON.parse(J(n, 'resume'));
  const jn = readJ(path.join(n, 'journal.json'));
  check(outN.legacy_source && outN.resume_at === 'IMPLEMENT' && outN.kept.join() === 'CLASSIFY,PLAN' && jn.plan.approach === 'old' && !jn.review && !outN.copied.includes('goals.json'),
    'a run from before checkpoints: its classification and plan are kept, IMPLEMENT on is redone', JSON.stringify(outN));
  const cfg2 = JSON.parse(JSON.stringify(cfg)); cfg2.stages.test.command = 'other';
  mkRun('kb-1-old2', { journal: { classify: {}, plan: {} }, cfgOver: cfg2 });
  const n2 = mkRun('kb-1-new2', { task: { resume: true, resume_of: 'kb-1-old2' }, journal: { workspace: ws } });
  check(JSON.parse(J(n2, 'resume')).resume_at === 'PLAN', 'for such a run a config change is found from its resolved-config.json');

  const wrong = mkRun('kb-2-x', { task: { key: 'KB-2', resume: true, resume_of: 'kb-1-a' }, journal: {} });
  let refused = false; try { J(wrong, 'resume'); } catch (er) { refused = /is for KB-1, not KB-2/.test(String(er.stderr)); }
  check(refused, 'resume refuses another ticket\'s run');
}

console.log('\na slot adopts the same ticket\'s uncommitted work');
{
  const runA = path.join(tmp, 'runA'); fs.mkdirSync(runA);
  const c1 = slots.claim(cfg, { task: 'KB-9', branch: 'conveyor/kb-9', runDir: runA });
  fs.writeFileSync(path.join(c1.path, 'half.txt'), 'half done\n');
  fs.appendFileSync(path.join(c1.path, 'app.txt'), 'edited\n');
  // The run dies here: no commit, slot still claimed by KB-9.
  const runB = path.join(tmp, 'runB'); fs.mkdirSync(runB);
  const c2 = slots.claim(cfg, { task: 'KB-9', branch: 'conveyor/kb-9', runDir: runB });
  const log = g(['log', '--format=%s', '-1'], c2.path);
  check(c2.slot === c1.slot && c2.adopted_work && c2.adopted_work.committed && c2.adopted_work.files === 2 && c2.adopted_work.from_run === 'runA', 'claiming again for the same ticket commits its leftover work', JSON.stringify(c2.adopted_work));
  check(/^conveyor: KB-9 checkpoint \(uncommitted work kept from run runA\)$/.test(log) && !g(['status', '--porcelain'], c2.path) && fs.existsSync(path.join(c2.path, 'half.txt')), 'as a "conveyor: KB-9 checkpoint" commit, leaving the slot clean with the work in it', log);
  check(readJ(path.join(runB, 'journal.json')).adopted_work.committed === true, 'the claim records adopted_work in the new run\'s journal');
  check(g(['rev-parse', '--abbrev-ref', 'HEAD'], c2.path) === 'conveyor/kb-9', 'and stays on the ticket\'s branch');

  // The branch was pushed once, then more local work: a resume keeps the local commits.
  g(['push', '-q', 'origin', 'conveyor/kb-9'], c2.path);
  fs.writeFileSync(path.join(c2.path, 'more.txt'), 'x\n'); g(['add', '-A'], c2.path); g(['-c', 'user.email=c@c', '-c', 'user.name=c', 'commit', '-qm', 'conveyor: KB-9 round 1'], c2.path);
  const local = g(['rev-parse', 'HEAD'], c2.path);
  const c3 = slots.claim(cfg, { task: 'KB-9', branch: 'conveyor/kb-9', runDir: runB });
  check(g(['rev-parse', 'HEAD'], c3.path) === local && !c3.adopted_work, 'unpushed local commits of the task are kept, not reset to the remote branch', g(['log', '--oneline', '-3'], c3.path));

  // Another ticket never adopts: its leftovers are not this run's.
  const c4 = slots.claim(cfg, { task: 'KB-10', branch: 'conveyor/kb-10' });
  check(c4.slot !== c1.slot && !c4.adopted_work, 'another ticket gets another slot and adopts nothing');
}

console.log('\nusage limit messages');
{
  const now = Date.parse('2026-12-11T12:42:03Z');
  let d = detect("[20:42:03] final: You've hit your 5-hour limit · resets 9:50pm (Asia/Kuala_Lumpur)", now);
  check(d && d.retry_after === '2026-12-11T13:52:00.000Z' && !d.guessed, 'KB-418\'s message: resets 9:50pm Kuala Lumpur = 13:50Z, retry at 13:52Z', JSON.stringify(d));
  d = detect('{"type":"result","result":"You\'ve hit your weekly limit · resets Dec 14, 9am (Asia/Kuala_Lumpur)"}', now);
  check(d && d.retry_after === '2026-12-14T01:02:00.000Z', 'a reset on another day, inside a JSON event', JSON.stringify(d));
  d = detect("You've hit your 5-hour limit · resets 8pm (Asia/Kuala_Lumpur)", Date.parse('2026-12-11T13:00:00Z'));
  check(d && d.retry_after === '2026-12-12T12:02:00.000Z', 'a time already past today means tomorrow', JSON.stringify(d));
  d = detect(`Claude AI usage limit reached|${Math.floor(now / 1000) + 600}`, now);
  check(d && d.retry_after === new Date(now + 600000 + 120000).toISOString(), 'the older "usage limit reached|<epoch>" form', JSON.stringify(d));
  d = detect("You've hit your limit · resets whenever", now);
  check(d && d.guessed && d.retry_after === new Date(now + 3600000).toISOString(), 'an unreadable reset time: retry in an hour', JSON.stringify(d));
  check(detect('all tests passed; no limits here', now) === null && detect('', now) === null, 'ordinary output is not a limit');
}

try { g(['worktree', 'prune'], repo); } catch { }
if (!process.env.KEEP_TMP) try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { }
console.log(`\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
