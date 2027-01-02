#!/usr/bin/env node
'use strict';
/*
 * Merge conflicts on open PRs (conflicts.js): real git, slots, journal, pipeline and detached launcher;
 * stubbed gh, review and resolver agent. Each scenario has its own project; the runs go side by side.
 * Run: node mcp/test/conflicts.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor2-conflicts-'));
Object.assign(process.env, { CONVEYOR2_HOME: path.join(TMP, 'home'), CONVEYOR2_NO_NOTIFY: '1', CONVEYOR2_STOP_GRACE_MS: '200', CONVEYOR2_STOP_POLL_MS: '100',
  CONVEYOR2_CLAUDE: path.join(__dirname, 'fake-agent.js'), CONVEYOR2_GH: path.join(__dirname, 'fake-gh.js'),
  CONVEYOR_REVIEW_CLAUDE: path.join(__dirname, '..', '..', 'engine', 'review', 'test', 'fake-claude.js') });
const runs = require('../runs');
const conflicts = require('../conflicts');
const config = require('../../engine/lib/config');
const slots = require('../../engine/lib/slots');
const resumeLib = require('../../engine/lib/resume');
const scheduler = require('../scheduler');

let pass = 0, fail = 0;
const check = (cond, label, extra) => { if (cond) { pass++; console.log(`  ok    ${label}`); } else { fail++; console.log(`  FAIL  ${label}${extra !== undefined ? ' — ' + String(typeof extra === 'string' ? extra : JSON.stringify(extra)).slice(0, 1500) : ''}`); } };
const g = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const write = (root, files) => { for (const [f, c] of Object.entries(files)) { const p = path.join(root, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, c); } };
const PR = 'https://github.com/o/r/pull/2';
const BRANCH = 'conveyor/task-b';
const BOTH = 'top\nfrom A\nfrom B\nend\n';
const DONE = { status: 'done', resolutions: [{ file: 'app.txt', how: 'kept both lines' }], decisions: [{ question: 'Which first?', decision: 'A first', why: 'it was merged first' }] };
// The suite: both tickets' lines must be there, and the test files it was given are logged.
const SUITE = 'const t=require("fs").readFileSync("app.txt","utf8");console.log("files "+process.argv.slice(2).join(" "));process.exit(/from A/.test(t)&&/from B/.test(t)?0:1)\n';

/* A project where TASK-A is merged into main and TASK-B's PR, cut from before it, changes the same line. */
function project(name, { baseFile = 'top\nfrom A\nend\n', yaml = '', prepare = 'cp app.txt prepared.log' } = {}) {
  const dir = path.join(TMP, name), remote = path.join(dir, 'remote.git'), repo = path.join(dir, 'repo');
  fs.mkdirSync(dir);
  g(['init', '-q', '--bare', '-b', 'main', remote], dir);
  g(['clone', '-q', remote, repo], dir);
  for (const [k, v] of [['user.email', 't@t'], ['user.name', 't'], ['core.autocrlf', 'false']]) g(['config', k, v], repo);
  write(repo, { 'app.txt': 'top\nold\nend\n', 'suite.js': SUITE,
    '.conveyor/config.yml': `version: 2\nscm:\n  provider: github\n  base: main\nworkspace:\n  slots:\n    count: 2\n    prepare: ['${prepare}']\nstages:\n  test:\n    command: "node suite.js"\nconflicts:\n  auto: true\n${yaml}`, '.gitignore': 'prepared.log\n' });
  const commit = m => { g(['add', '-A'], repo); g(['commit', '-qm', m], repo); };
  commit('base'); g(['push', '-q', 'origin', 'HEAD:main'], repo);
  g(['checkout', '-qb', BRANCH], repo);
  write(repo, { 'app.txt': 'top\nfrom B\nend\n', 'test/b.test.js': 'b\n' }); commit('TASK-B: b'); g(['push', '-q', 'origin', BRANCH], repo);
  const prHead = g(['rev-parse', 'HEAD'], repo);
  g(['checkout', '-q', 'main'], repo); g(['branch', '-qD', BRANCH], repo);
  write(repo, { 'app.txt': baseFile, 'test/a.test.js': 'a\n' }); commit('TASK-1: a'); g(['push', '-q', 'origin', 'main'], repo);
  const cfg = config.load(repo);
  const record = (key, id, outcome, extra = {}) => {
    id = `${name}-${id}`;   // run ids are unique per machine
    const d = path.join(cfg.store.runs, id);
    write(d, { 'run.json': JSON.stringify({ id, key, text: 'do ' + key, branch: key === 'TASK-B' ? BRANCH : 'conveyor/' + key.toLowerCase(), repo: cfg.project.repo, project: cfg.project.slug, state: 'finished', started_at: '2026-01-01T00:00:00Z', outcome, ...extra.run }),
      'task.json': JSON.stringify({ key, text: 'do ' + key, branch: BRANCH, ...extra.task }), 'ticket.txt': `do ${key}`, 'plan.json': JSON.stringify({ approach: `plan of ${key}` }),
      'goals.json': JSON.stringify({ goals: [{ id: 'G1', claim: 'B line' }] }), 'resolved-config.json': JSON.stringify(cfg),
      'journal.json': JSON.stringify({ fix_loops_used: 2, checkpoints: { CLASSIFY: {}, PLAN: {}, IMPLEMENT: {}, TESTS: { uncovered: [{ criterion: 'AC-9' }] }, GOALS: {}, REVIEW: {}, SUITE: {}, SHIP: { pr_url: outcome.pr_url } } }) });
    return d;
  };
  record('TASK-1', 'task-1-run', { status: 'pr_opened', pr_url: 'https://github.com/o/r/pull/1' });
  record('TASK-B', 'task-b-run', { status: 'pr_opened', pr_url: PR });
  execFileSync(process.execPath, [path.join(__dirname, '..', '..', 'engine', 'review', 'engine.js'), 'goals', '--repo', repo, '--ticket', 'TASK-B', '--file', path.join(cfg.store.runs, `${name}-task-b-run`, 'goals.json')], { stdio: 'ignore' });
  return { name, dir, repo, remote, cfg, prHead, record, ghLog: path.join(dir, 'gh.jsonl'), agentLog: path.join(dir, 'agents.jsonl') };
}

const PROVEN = { reviewer: { out: { findings: [], least_confident: [], resolved: [{ id: 'G1', status: 'proven', reason: 'delivered' }] } } };
/* Start a conflict run with this scenario's environment (the launcher inherits it). */
function start(p, { files = { 'app.txt': BOTH }, answer = DONE, env = {} } = {}) {
  const script = path.join(p.dir, 'review.json');
  fs.writeFileSync(script, JSON.stringify(PROVEN));
  const set = { FAKE_CLAUDE_SCRIPT: script, FAKE_GH_LOG: p.ghLog, FAKE_AGENT_LOG: p.agentLog, FAKE_RESOLVE: JSON.stringify(files), FAKE_RESOLVE_OUT: JSON.stringify(answer), ...env };
  Object.assign(process.env, set);
  try { return runs.resume(`${p.name}-task-b-run`, { only: 'conflicts' }); } finally { for (const k of Object.keys(set)) delete process.env[k]; }
}
async function done(r) {
  for (let i = 0; i < 600; i++) {
    const x = readJson(path.join(r.dir, 'run.json'), {});
    if (x.state === 'finished' || x.state === 'interrupted') return { ...x, dir: r.dir, j: readJson(path.join(r.dir, 'journal.json'), {}), log: fs.readFileSync(path.join(r.dir, 'claude.log'), 'utf8') };
    await new Promise(res => setTimeout(res, 200));
  }
  throw new Error(`run ${r.id} did not finish: ${runs.logTail(r.dir, 30)}`);
}
const lines = f => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
const remoteHead = p => g(['rev-parse', BRANCH], p.remote);
const claimed = p => slots.status(p.cfg).slots.filter(s => s.status === 'claimed').length;
const untouched = (p, x, label) => check(remoteHead(p) === p.prHead && claimed(p) === 0, `${label}: nothing pushed, no slot held`, { head: remoteHead(p), was: p.prHead, slots: slots.status(p.cfg).slots, log: x.log.slice(-900) });

const scenarios = {
  async resolved() {
    const p = project('resolved'), x = await done(start(p));
    const out = [];
    out.push([x.outcome.status === 'pr_opened' && /resolved conflicts in app\.txt/.test(x.outcome.summary) && x.outcome.pr_url === PR, 'the run ends pr_opened on the same PR', { o: x.outcome, log: x.log.slice(-1200) }]);
    out.push([g(['show', `${BRANCH}:app.txt`], p.remote) === BOTH.trim(), 'the PR branch holds both tickets\' changes']);
    out.push([g(['merge-base', '--is-ancestor', p.prHead, BRANCH], p.remote) === '' && g(['merge-base', '--is-ancestor', 'main', BRANCH], p.remote) === '', 'the push kept the PR\'s commits and contains the base']);
    const [a] = lines(p.agentLog);
    out.push([a && a.argv[a.argv.indexOf('--model') + 1] === 'opus' && a.argv.includes('--plugin-dir'), 'the resolver runs on agents.models.conflict_resolver with the guardrail hooks', a && a.argv]);
    out.push([a && /UU app\.txt/.test(a.prompt) && /TASK-1: a/.test(a.prompt) && /other-TASK-1-plan\.json/.test(a.prompt), 'it is told the files, the base commits and the other ticket\'s plan', a && a.prompt]);
    const suite = fs.readFileSync(path.join(x.dir, 'suite.out'), 'utf8');
    out.push([/test\/a\.test\.js/.test(suite) && /test\/b\.test\.js/.test(suite), 'the suite ran both tickets\' tests', suite]);
    out.push([x.j.checkpoints.REVIEW.verdict === 'pass' && x.j.checkpoints.SUITE.result === 'green' && x.j.checkpoints.SHIP.pr_url === PR, 'review, suite and ship are checkpointed', x.j.checkpoints]);
    const c = lines(p.ghLog).filter(l => l.args[1] === 'comment');
    out.push([c.length === 1 && c[0].args[2] === PR && /`app\.txt`: kept both lines/.test(c[0].body) && /A first/.test(c[0].body), 'one PR comment says how each file was settled', c]);
    out.push([claimed(p) === 0 && x.slot_released, 'the slot is free again', x.slot_note]);
    out.push([fs.readFileSync(path.join(slots.status(p.cfg).slots[0].path, 'prepared.log'), 'utf8') === BOTH, 'prepare ran again on the merged tree']);
    return out;
  },
  async contradiction() {
    const p = project('contradiction'), x = await done(start(p, { files: {}, answer: { status: 'contradiction', reason: 'A removes the line B extends; DB_PASSWORD=hunter22 stays', resolutions: [] } }));
    untouched(p, x, 'contradiction');
    const c = lines(p.ghLog).filter(l => l.args[1] === 'comment');
    return [[x.outcome.status === 'needs_help' && x.outcome.final === true, 'a contradiction stays needs_help for a person', x.outcome],
      [c.length === 1 && /A removes the line/.test(c[0].body) && /a person has to choose/.test(c[0].body) && !/hunter22/.test(c[0].body + x.outcome.summary), 'the PR comment says what to choose, with secrets masked', c]];
  },
  async markers() {
    const p = project('markers'), x = await done(start(p, { files: {} }));
    untouched(p, x, 'markers left');
    return [[x.outcome.status === 'needs_help' && /markers are still in app\.txt/.test(x.outcome.summary), '"done" with markers left is refused', x.outcome],
      [/<<<<<<</.test(fs.readFileSync(path.join(x.dir, 'conflict-attempt.patch'), 'utf8')), 'the attempt\'s diff is kept in the run folder']];
  },
  async noLogin() {
    const fake = path.join(TMP, 'no-login.js');
    fs.writeFileSync(fake, "process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: 'Failed to authenticate' }) + '\\n'); process.exitCode = 1;");
    const p = project('noLogin'), was = process.env.CONVEYOR2_CLAUDE; process.env.CONVEYOR2_CLAUDE = fake;
    let r; try { r = start(p); } finally { process.env.CONVEYOR2_CLAUDE = was; }
    const x = await done(r);
    untouched(p, x, 'claude cannot sign in');
    return [[x.outcome.status === 'env_failed' && /Failed to authenticate/.test(x.outcome.summary) && !lines(p.ghLog).length, 'it is an environment problem that says why, with no comment on the PR', { o: x.outcome, gh: lines(p.ghLog) }]];
  },
  async silent() {
    const p = project('silent'), x = await done(start(p, { answer: { ...DONE, resolutions: [] } }));
    untouched(p, x, 'unexplained file');
    return [[/did not say how it settled app\.txt/.test(x.outcome.summary), 'every conflicted file must be accounted for', x.outcome]];
  },
  async red() {
    // Drops A's line: the other ticket's work. The fix agent cannot repair it, so the budget runs out.
    const p = project('red'), x = await done(start(p, { files: { 'app.txt': 'top\nfrom B\nend\n' } }));
    untouched(p, x, 'red suite');
    return [[x.outcome.status === 'needs_help' && /did not pass: suite red/.test(x.outcome.summary), 'a resolution that loses the other ticket\'s work fails the suite', x.outcome],
      [lines(p.agentLog).filter(a => a.role === 'implementer').length === 2, 'it had a fresh fix budget, though the first run had spent its own', lines(p.agentLog).map(a => a.role)]];
  },
  async clean() {
    const p = project('clean', { baseFile: 'top\nold\nend\n' }), x = await done(start(p));
    untouched(p, x, 'no conflict');
    return [[x.outcome.status === 'pr_opened' && /no conflicts with main/.test(x.outcome.summary) && !lines(p.agentLog).length, 'a PR that merges cleanly is left alone, no agent called', x.outcome]];
  },
  async merged() {
    const p = project('merged'), x = await done(start(p, { env: { FAKE_GH_STATE: 'MERGED' } }));
    untouched(p, x, 'PR merged meanwhile');
    return [[/was merged meanwhile/.test(x.outcome.summary), 'a PR closed or merged while it ran is not pushed to', x.outcome]];
  },
  async moved() {
    // Someone pushes to the PR while the resolver works.
    const p = project('moved');
    g(['fetch', '-q', 'origin'], p.repo);
    const tree = g(['rev-parse', `origin/${BRANCH}^{tree}`], p.repo);
    const theirs = g(['commit-tree', tree, '-p', `origin/${BRANCH}`, '-m', 'by hand'], p.repo);
    g(['push', '-q', 'origin', `${theirs}:refs/heads/side`], p.repo);
    const hook = path.join(p.dir, 'gh-moves.js');
    fs.writeFileSync(hook, `if(process.argv[3]==='view'){require('child_process').execFileSync('git',['update-ref','refs/heads/${BRANCH}','${theirs}'],{cwd:${JSON.stringify(p.remote)}});process.stdout.write('{"state":"OPEN"}')}`);
    const r = (() => { const was = process.env.CONVEYOR2_GH; process.env.CONVEYOR2_GH = hook; try { return start(p); } finally { process.env.CONVEYOR2_GH = was; } })();
    const x = await done(r);
    return [[remoteHead(p) === theirs && /branch changed while this ran/.test(x.outcome.summary), 'a commit someone pushed meanwhile is never overwritten', x.outcome]];
  },
  async cutoff() {
    // An earlier conflict run died mid-merge: its slot still holds files full of markers.
    const p = project('cutoff');
    const dead = p.record('TASK-B', 'task-b-dead', { status: 'interrupted', reason: 'launcher_died', pr_url: null },
      { run: { state: 'interrupted', only: 'conflicts', started_at: '2026-01-02T00:00:00Z', resume_of: 'cutoff-task-b-run', conflict: { pr_url: PR, pr_head: p.prHead } }, task: { only: 'conflicts', resume_of: 'cutoff-task-b-run' } });
    const c = slots.claim(p.cfg, { task: 'TASK-B', branch: BRANCH, runDir: dead });
    try { g(['merge', '--no-commit', 'origin/main'], c.path); } catch { }
    const dirty = /<<<<<<</.test(fs.readFileSync(path.join(c.path, 'app.txt'), 'utf8'));
    const script = path.join(p.dir, 'review.json'); fs.writeFileSync(script, JSON.stringify(PROVEN));
    const set = { FAKE_CLAUDE_SCRIPT: script, FAKE_GH_LOG: p.ghLog, FAKE_RESOLVE: JSON.stringify({ 'app.txt': BOTH }), FAKE_RESOLVE_OUT: JSON.stringify(DONE) };
    Object.assign(process.env, set);
    let r; try { r = runs.resume('cutoff-task-b-dead'); } finally { for (const k of Object.keys(set)) delete process.env[k]; }
    const x = await done(r);
    return [[dirty && x.only === 'conflicts' && x.outcome.status === 'pr_opened' && x.outcome.pr_url === PR, 'a cut-off conflict run is continued as one, by a plain resume too', { dirty, o: x.outcome, log: x.log.slice(-900) }],
      [g(['show', `${BRANCH}:app.txt`], p.remote) === BOTH.trim() && !/checkpoint \(uncommitted/.test(g(['log', '--format=%s', BRANCH], p.remote)), 'the half-made merge in its slot was dropped, not committed']];
  },
  async unpushed() {
    const p = project('unpushed');
    const c = slots.claim(p.cfg, { task: 'TASK-B', branch: BRANCH, runDir: path.join(p.cfg.store.runs, 'unpushed-task-b-run') });
    write(c.path, { 'wip.txt': 'x' });
    const x = await done(start(p));
    return [[x.outcome.status === 'blocked' && /still holds unpushed work/.test(x.outcome.summary) && fs.existsSync(path.join(c.path, 'wip.txt')) && remoteHead(p) === p.prHead, 'a slot with the ticket\'s own unpushed work is left alone', x.outcome]];
  },
  async stopAfterPush() {
    // The STOP file appears with the PR comment, after the push.
    const p = project('stopAfterPush'), hook = path.join(p.dir, 'gh-late.js');
    fs.writeFileSync(hook, `if(process.argv[3]==='comment')require('fs').writeFileSync(${JSON.stringify(path.join(p.repo, '.conveyor', 'STOP'))},'');else process.stdout.write('{"state":"OPEN"}')`);
    const was = process.env.CONVEYOR2_GH; process.env.CONVEYOR2_GH = hook;
    let r; try { r = start(p); } finally { process.env.CONVEYOR2_GH = was; }
    const x = await done(r);
    return [[x.outcome.status === 'pr_opened' && /resolved conflicts/.test(x.outcome.summary) && remoteHead(p) !== p.prHead, 'trouble after the push does not turn it into a failure', x.outcome]];
  },
  async reclaim() {
    // prepare fails on the merged tree only: the second claim frees the slot itself.
    const p = project('reclaim', { prepare: '! { grep -q A app.txt && grep -q B app.txt; }' }), x = await done(start(p));
    untouched(p, x, 'prepare fails on the merged tree');
    return [[x.outcome.status === 'env_failed' && /slot prepare failed/.test(x.outcome.summary) && !x.slot && !x.slot_released, 'the run does not free that slot a second time', { o: x.outcome, slot: x.slot, rel: x.slot_released }]];
  },
  async stop() {
    const p = project('stop'), stopFile = path.join(p.repo, '.conveyor', 'STOP');
    // The STOP file appears while the run is at work: gh pr view is asked right before the push.
    const hook = path.join(p.dir, 'gh-stops.js');
    fs.writeFileSync(hook, `require('fs').writeFileSync(${JSON.stringify(stopFile)},'');process.stdout.write('{"state":"OPEN"}')`);
    const was = process.env.CONVEYOR2_GH; process.env.CONVEYOR2_GH = hook;
    let r; try { r = start(p); } finally { process.env.CONVEYOR2_GH = was; }
    const x = await done(r);
    untouched(p, x, 'STOP file');
    return [[x.state === 'interrupted' && x.outcome.reason === 'stopped', 'the STOP file ends it before the push', x.outcome]];
  },
};

(async () => {
  console.log('conflict runs');
  const names = process.argv[2] ? [process.argv[2]] : Object.keys(scenarios);
  // A few at a time: each is several git, node and bash processes.
  const todo = names.slice();
  await Promise.all(Array.from({ length: 3 }, async () => {
    for (let n; (n = todo.shift());) {
      try { for (const [ok, label, extra] of await scenarios[n]()) check(ok, label, extra); } catch (e) { check(false, n, e.stack); }
    }
  }));

  console.log('finding them');
  {
    const p = project('scan');
    const pr = (o = {}) => ({ url: PR, headRefName: BRANCH, headRefOid: p.prHead, baseRefName: 'main', mergeable: 'CONFLICTING', ...o });
    const scan = prs => { const calls = []; const r = conflicts.scan({ repo: p.cfg.project.repo, cfg: p.cfg, list: () => ({ prs }), startFn: o => { calls.push(o); return { id: 'new' }; } }); return { ...r, calls }; };
    let r = scan([pr()]);
    check(r.calls.length === 1 && r.calls[0].only === 'conflicts' && r.calls[0].resumeOf.id === 'scan-task-b-run' && r.calls[0].conflict.pr_head === p.prHead, 'a conflicting PR a run opened gets a conflict run', r);
    r = scan([pr({ mergeable: 'MERGEABLE' }), pr({ mergeable: 'UNKNOWN' }), pr({ baseRefName: 'release' }), pr({ url: 'https://github.com/o/r/pull/9', headRefName: 'someone/else' })]);
    check(!r.calls.length && !r.skipped.length, 'mergeable, undecided, other-base and other people\'s PRs are left alone', r);
    const tried = (id, at, o = {}, c = {}) => p.record('TASK-B', id, { status: 'needs_help', pr_url: PR, conflicts: true, ...o }, { run: { only: 'conflicts', started_at: at, conflict: { pr_url: PR, pr_head: p.prHead, ...c } } });
    const at = h => ({ run: { only: 'conflicts', started_at: '2026-01-01T12:00:00Z', finished_at: new Date(Date.now() - h * 3600000).toISOString(), conflict: { pr_url: PR, pr_head: p.prHead } } });
    p.record('TASK-B', 'env', { status: 'env_failed', pr_url: PR }, at(1));
    r = scan([pr()]);
    check(!r.calls.length && /6 hours/.test(r.skipped[0]), 'an environment failure waits before the next try', r);
    p.record('TASK-B', 'env', { status: 'env_failed', pr_url: PR }, at(7));
    check(scan([pr()]).calls.length === 1, 'and is then tried again');
    tried('try-1', '2026-01-02T00:00:00Z');
    check(scan([pr()]).calls.length === 1, 'one failed attempt: tried again, the environment failure not counted');
    tried('try-2', '2026-01-03T00:00:00Z');
    r = scan([pr()]);
    check(!r.calls.length && /needs a person: 2 failed/.test(r.skipped[0]), 'two failed attempts: left for a person', r);
    check(scan([pr({ headRefOid: 'f'.repeat(40) })]).calls.length === 1, 'a new commit on the PR starts the count again');
    tried('try-3', '2026-01-04T00:00:00Z', { final: true }, { pr_head: 'e'.repeat(40) });
    check(!scan([pr({ headRefOid: 'e'.repeat(40) })]).calls.length, 'a contradiction is not retried');
    check(conflicts.scan({ repo: p.repo, cfg: p.cfg, list: () => ({ error: 'no gh' }) }).error === 'no gh', 'a failing gh is reported, not swallowed');
    fs.writeFileSync(path.join(p.repo, '.conveyor', 'STOP'), '');
    check(!scan([pr({ headRefOid: 'f'.repeat(40) })]).calls.length, 'the STOP file stops it');
    fs.rmSync(path.join(p.repo, '.conveyor', 'STOP'));
  }

  console.log('polling');
  {
    const p = project('poll'), said = [];
    let n = 0;
    const scan = () => { n++; return { started: ['TASK-B (run x)'], skipped: [], error: null }; };
    const poll = o => scheduler.pollAll(() => p.repo, { conflictScan: scan, notify: m => said.push(m.title), ...o });
    let r = await poll();
    check(n === 1 && r.length === 1 && r[0][1].picked.length === 1 && /merge conflicts/.test(said[0]), 'polled without the Jira scheduler, and says what it started', r);
    await poll();
    check(n === 1, 'at most once per interval');
    await poll({ force: true });
    check(n === 2, 'conveyor_poll runs it now');
    await poll({ force: true, conflictScan: () => ({ error: 'gh is not signed in' }) });
    check(/Scheduler \(conflicts .*\): FAILING.*gh is not signed in/.test(scheduler.describeHealth()), 'a failing check shows in conveyor_status', scheduler.describeHealth());
    const off = project('off', { yaml: '' }); fs.writeFileSync(path.join(off.repo, '.conveyor', 'config.yml'), fs.readFileSync(path.join(off.repo, '.conveyor', 'config.yml'), 'utf8').replace('auto: true', 'auto: false'));
    r = await scheduler.pollAll(() => off.repo, { conflictScan: scan, force: true });
    check(n === 2 && !r.length, 'off: no check at all');
  }

  console.log('config');
  {
    const base = { scm: { provider: 'github', base: 'main' }, stages: { test: { command: 'x' } } };
    const probs = o => config.problems(config.withDefaults({ ...base, ...o }, TMP)).join('\n');
    const d = config.withDefaults(base, TMP);
    check(d.conflicts.auto === false && d.conflicts.max_attempts === 2 && !probs({}), 'off by default');
    check(/needs scm\.provider: github/.test(probs({ scm: { provider: 'gitlab', base: 'main' }, conflicts: { auto: true } })) && /scm\.pr\.target/.test(probs({ scm: { provider: 'github', base: 'main', pr: { target: 'dev' } }, conflicts: { auto: true } })), 'auto says what it cannot do');
    const old = JSON.parse(JSON.stringify(d)); delete old.conflicts;
    check(resumeLib.configHash(old) === resumeLib.configHash(d), 'the new setting does not make stopped runs plan again');
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  if (!fail) fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); else console.log(`kept ${TMP}`);
  process.exit(fail ? 1 : 0);
})();
