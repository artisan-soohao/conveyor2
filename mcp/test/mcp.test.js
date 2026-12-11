#!/usr/bin/env node
'use strict';
/*
 * End-to-end test of the MCP server with a fake `claude`: speaks MCP over stdio,
 * runs init/doctor/start/status/approve, and checks the detached launcher frees
 * slots only when the work is safe on the remote.
 * Run: node mcp/test/mcp.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor2-mcp-'));
const HOME = path.join(tmp, 'home');
const CLI = path.join(__dirname, '..', 'cli.js');
const FAKE = path.join(__dirname, 'fake-claude.js');
let pass = 0, fail = 0;
const check = (cond, label, extra) => { if (cond) { pass++; console.log(`  ok    ${label}`); } else { fail++; console.log(`  FAIL  ${label}${extra ? '\n        ' + String(extra).slice(0, 800) : ''}`); } };
const g = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const sleep = ms => new Promise(r => setTimeout(r, ms));

// A project with a remote, a test script, and an .env.
const remote = path.join(tmp, 'remote.git');
const repo = path.join(tmp, 'shop');
g(['init', '-q', '--bare', '-b', 'main', remote], tmp);
g(['clone', '-q', remote, repo], tmp);
for (const [k, v] of [['user.email', 't@t'], ['user.name', 't'], ['core.autocrlf', 'false']]) g(['config', k, v], repo);
fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'shop', scripts: { test: 'node --test' } }, null, 2));
fs.writeFileSync(path.join(repo, 'package-lock.json'), '{"lockfileVersion":3}\n');
fs.writeFileSync(path.join(repo, '.gitignore'), '.env\nnode_modules/\n');
g(['add', '-A'], repo); g(['commit', '-qm', 'base'], repo); g(['push', '-q', 'origin', 'main'], repo);
g(['remote', 'set-head', 'origin', 'main'], repo);
fs.writeFileSync(path.join(repo, '.env'), 'APP_KEY=x\n');

class Client {
  constructor(cwd, env) {
    this.p = spawn(process.execPath, [CLI], { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    this.buf = ''; this.waiting = new Map(); this.id = 0;
    this.p.stdout.on('data', d => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        const w = this.waiting.get(m.id); if (w) { this.waiting.delete(m.id); w(m); }
      }
    });
  }
  req(method, params) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 300000);
      this.waiting.set(id, m => { clearTimeout(t); resolve(m); });
      this.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  notify(method, params) { this.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'); }
  async call(name, args) {
    const m = await this.req('tools/call', { name, arguments: args || {} });
    return { text: m.result.content.map(c => c.text).join('\n'), isError: !!m.result.isError };
  }
  close() { this.p.stdin.end(); }
}

const runJson = id => {
  const root = path.join(HOME, 'runs');
  for (const p of fs.readdirSync(root)) { const f = path.join(root, p, id, 'run.json'); if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8')); }
  return null;
};
async function waitDone(id) {
  for (let i = 0; i < 240; i++) {
    const r = runJson(id);
    if (r && (r.state === 'finished' || r.state === 'interrupted')) return r;
    await sleep(500);
  }
  return runJson(id);
}
const runId = text => (text.match(/run ([a-z0-9-]+-\d{14}-[0-9a-f]{4})/) || [])[1];

(async () => {
  const env = { CONVEYOR2_HOME: HOME, CONVEYOR2_CLAUDE: FAKE, CONVEYOR2_NO_NOTIFY: '1' };
  const c = new Client(repo, env);

  console.log('\nprotocol');
  const init = await c.req('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  check(init.result && init.result.serverInfo.name === 'conveyor' && init.result.capabilities.tools, 'initialize answers with server info and tools capability');
  c.notify('notifications/initialized', {});
  const tl = await c.req('tools/list', {});
  const names = tl.result.tools.map(t => t.name).sort().join(',');
  check(names === 'conveyor_approve_plan,conveyor_doctor,conveyor_init,conveyor_poll,conveyor_start,conveyor_status', 'lists the six tools', names);
  const bad = await c.req('nope/nope', {});
  check(bad.error && bad.error.code === -32601, 'unknown method is a JSON-RPC error');

  console.log('\nbefore setup');
  let r = await c.call('conveyor_status');
  check(/No Conveyor runs/.test(r.text), 'status with no runs says so');
  r = await c.call('conveyor_start', { task: 'add a readme' });
  check(r.isError && /conveyor_init/.test(r.text), 'start without a config points to conveyor_init', r.text);

  console.log('\ninit');
  r = await c.call('conveyor_init', {});
  check(!r.isError && /Wrote/.test(r.text) && /test command: npm test/.test(r.text) && /scm.base: main/.test(r.text), 'init works out the test command and base branch', r.text);
  check(/npm ci/.test(fs.readFileSync(path.join(repo, '.conveyor', 'config.yml'), 'utf8')), 'init adds dependency setup for slots');
  check(/\.conveyor\/STOP/.test(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8')), 'init ignores the STOP file');
  r = await c.call('conveyor_init', {});
  check(/already has/.test(r.text), 'init does not overwrite an existing config');
  // The test repo is a bare local remote, so scm.provider is unknown; answer it.
  r = await c.call('conveyor_init', { overwrite: true, answers: { scm_provider: 'github', setup: ['echo deps-installed > deps.txt'] } });
  check(!/Still missing/.test(r.text), 'with answers, the config has no problems', r.text);
  fs.appendFileSync(path.join(repo, '.gitignore'), 'deps.txt\n');
  g(['add', '-A'], repo); g(['commit', '-qm', 'conveyor config'], repo); g(['push', '-q', 'origin', 'main'], repo);

  console.log('\ndoctor');
  r = await c.call('conveyor_doctor', {});
  check(/READY|NOT READY/.test(r.text) && /guardrails: conformance suite: \d+ passed/.test(r.text) && /remote: origin\/main is reachable/.test(r.text), 'doctor runs the checks and the guardrail suite', r.text);
  check(/probe passed: npm test/.test(r.text), 'init set a test probe and doctor ran it', r.text);
  const cfgFile = path.join(repo, '.conveyor', 'config.yml');
  const goodCfg = fs.readFileSync(cfgFile, 'utf8');
  fs.writeFileSync(cfgFile, goodCfg.replace(/probe: .*/, 'probe: "node -e process.exit(3)"'));
  r = await c.call('conveyor_doctor', {});
  check(/NOT READY/.test(r.text) && /test probe failed/.test(r.text), 'a failing test probe makes doctor NOT READY', r.text);
  fs.writeFileSync(cfgFile, goodCfg.replace(/\n\s*probe: .*/, ''));
  r = await c.call('conveyor_doctor', {});
  check(/warn\s+tests: did not try npm test/.test(r.text), 'with no probe, doctor warns that it did not try the tests', r.text);
  fs.writeFileSync(cfgFile, goodCfg);

  console.log('\na task all the way to a PR');
  r = await c.call('conveyor_start', { task: 'add a changelog file' });
  const id1 = runId(r.text);
  check(!r.isError && id1, 'start returns at once with a run id', r.text);
  const done1 = await waitDone(id1);
  check(done1 && done1.state === 'finished' && done1.outcome.status === 'pr_opened', 'the background run finishes with pr_opened', JSON.stringify(done1));
  check(done1 && done1.slot_released === true, 'the slot is freed once the branch is pushed', done1 && done1.slot_note);
  const branches = g(['branch', '-a'], repo + '/../remote.git');
  check(/conveyor\/task-/.test(branches), 'the task branch is on the remote', branches);
  const argv = JSON.parse(fs.readFileSync(path.join(HOME, 'runs', fs.readdirSync(path.join(HOME, 'runs'))[0], id1, 'fake-argv.json'), 'utf8'));
  check(argv.includes('--plugin-dir') && argv.includes('bypassPermissions') && argv.includes('-p'), 'claude is started headless with the bundled engine');
  check(argv.includes('stream-json') && argv.includes('--verbose'), 'claude is asked for stream-json so progress can be logged');
  const runDir1 = path.join(HOME, 'runs', fs.readdirSync(path.join(HOME, 'runs'))[0], id1);
  const log1 = fs.readFileSync(path.join(runDir1, 'claude.log'), 'utf8');
  check(/\] Bash: git status \(Check the slot\)/.test(log1) && /session started \(model fake-model\)/.test(log1), 'claude.log shows each action as a readable line', log1);
  check(/"tool_use"/.test(fs.readFileSync(path.join(runDir1, 'claude.jsonl'), 'utf8')), 'the raw events are kept in claude.jsonl');
  check(g(['rev-parse', '--abbrev-ref', 'HEAD'], repo) === 'main' && !fs.existsSync(path.join(repo, 'deps.txt')), 'your own checkout is untouched');
  r = await c.call('conveyor_status', { run_id: id1 });
  check(/pr_opened/.test(r.text) && /https:\/\/example\.test\/pr\//.test(r.text) && /\(freed\)/.test(r.text), 'status shows the outcome, PR link and freed slot', r.text);

  console.log('\na crash keeps its slot');
  r = await c.call('conveyor_start', { task: 'crash halfway please' });
  const id2 = runId(r.text);
  const done2 = await waitDone(id2);
  check(done2 && done2.state === 'interrupted' && !done2.slot_released, 'a run that dies without an outcome is interrupted and keeps its slot', JSON.stringify(done2));

  console.log('\nplan gate and approval');
  r = await c.call('conveyor_start', { task: 'gate this plan' });
  const id3 = runId(r.text);
  const done3 = await waitDone(id3);
  check(done3 && done3.outcome.status === 'waiting_plan_approval' && !done3.slot_released, 'a gated plan waits and keeps its slot', JSON.stringify(done3));
  r = await c.call('conveyor_approve_plan', { run_id: id1 });
  check(r.isError && /not waiting for plan approval/.test(r.text), 'approving a run that is not waiting is refused');
  r = await c.call('conveyor_approve_plan', { run_id: id3 });
  const id4 = runId(r.text);
  const done4 = await waitDone(id4);
  check(done4 && done4.outcome.status === 'pr_opened' && done4.key === done3.key && done4.slot_released, 'approval resumes the same task to a PR and frees its slot', JSON.stringify(done4));

  console.log('\nslots run out');
  // slot-1 holds the crashed task; the default config has 2 slots, so one more fits, then none.
  const st = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, '..', '..', 'engine', 'lib', 'slots.js'), 'status', '--repo', repo], { encoding: 'utf8', env: { ...process.env, ...env } }));
  check(st.slots.filter(s => s.status === 'claimed').length === 1, 'only the crashed task still holds a slot', JSON.stringify(st.slots));

  console.log('\ninputs');
  r = await c.call('conveyor_start', { task: 'KB-12' });
  check(r.isError && /no tracker configured/.test(r.text), 'a ticket key without a tracker is refused with a clear reason');
  r = await c.call('conveyor_start', { task: '' });
  check(r.isError, 'an empty task is refused');
  r = await c.call('conveyor_start', { task: 'x', repo: path.join(tmp, 'nope') });
  check(r.isError && /folder not found/.test(r.text), 'an unknown repo folder is refused');

  console.log('\ninit detection');
  {
    const { detect, init } = require('../init.js');
    const lr = path.join(tmp, 'laravel');
    fs.mkdirSync(path.join(lr, 'core'), { recursive: true });
    g(['init', '-q'], lr);
    fs.writeFileSync(path.join(lr, 'core', 'artisan'), '');
    fs.writeFileSync(path.join(lr, 'core', 'composer.json'), '{}');
    fs.writeFileSync(path.join(lr, 'core', '.env'), 'DB_DATABASE=app\n');
    fs.writeFileSync(path.join(lr, 'core', 'phpunit.xml'), '<phpunit><!-- <server name="DB_CONNECTION" value="sqlite"/> <server name="DB_DATABASE" value=":memory:"/> --></phpunit>');
    const d = detect(lr);
    check(!d.guessed.some(x => /SQLite in memory/.test(x)), 'commented-out SQLite settings in phpunit.xml are ignored', d.guessed.join('; '));
    const w = init({ repo: lr, answers: { test_command: d.testCmd, no_slot_database: true } });
    const y = fs.readFileSync(w.path, 'utf8');
    check(y.includes('probe: "php vendor/bin/phpunit --list-tests"'), 'answering the same test command keeps the list-only probe', y.match(/probe: .*/));
    check(w.answers && w.answers.no_slot_database === true, 'init reports the answers it applied');
  }

  console.log('\nthree tasks at once');
  {
    // Earlier sections leave slots held on purpose (an interrupted run keeps its work, a gated plan waits), so make room.
    fs.writeFileSync(cfgFile, goodCfg.replace(/count: \d+/, 'count: 6'));
    const starts = await Promise.all(['add alpha file', 'add beta file', 'add gamma file'].map(t => c.call('conveyor_start', { task: t })));
    const ids = starts.map(x => runId(x.text));
    check(ids.every(Boolean) && new Set(ids).size === 3, 'three starts give three separate runs', starts.map(x => x.text).join(' | '));
    const dones = await Promise.all(ids.map(waitDone));
    check(dones.every(d => d && d.state === 'finished' && d.outcome.status === 'pr_opened'), 'all three finish with pr_opened', JSON.stringify(dones.map(d => d && d.outcome)));
    check(new Set(dones.map(d => d.branch)).size === 3, 'each run has its own branch');
    check(new Set(dones.map(d => d.pid || d.launcher_pid)).size === 3, 'each run is its own background process');
    fs.writeFileSync(cfgFile, goodCfg);
  }

  console.log('\nscheduled runs: plan gate by complexity');
  {
    fs.writeFileSync(cfgFile, goodCfg.replace(/count: \d+/, 'count: 6'));
    Object.assign(process.env, env);
    const runsm = require('../runs');
    const dirOf = id => path.join(HOME, 'runs', fs.readdirSync(path.join(HOME, 'runs'))[0], id);
    const readJ = (id, f) => JSON.parse(fs.readFileSync(path.join(dirOf(id), f), 'utf8'));

    const small = runsm.start({ repo, task: 'add a small banner file', scheduled: { label: 'scheduled' } });
    const doneS = await waitDone(small.id);
    check(readJ(small.id, 'resolved-config.json').stages.plan.approval === 'by_complexity', 'a scheduled run uses scheduler.plan_approval (by_complexity by default), not the project\'s auto');
    check(doneS && doneS.outcome.status === 'pr_opened' && doneS.slot_released, 'a small scheduled plan goes straight to a PR with no plan gate', JSON.stringify(doneS));
    const jS = readJ(small.id, 'journal.json');
    check(jS.complexity && jS.complexity.verdict === 'small' && jS.complexity.gate === false, 'the small verdict is recorded in the journal', JSON.stringify(jS.complexity));
    const bodyS = fs.existsSync(path.join(dirOf(small.id), 'pr-body.md')) ? fs.readFileSync(path.join(dirOf(small.id), 'pr-body.md'), 'utf8') : '';
    check(/## Impact/.test(bodyS) && /\*\*Touch-set\*\*/.test(bodyS) && /\*\*Affected flows\*\*/.test(bodyS) && /\*\*Risk\*\*/.test(bodyS) && /\*\*How to verify\*\*/.test(bodyS) && /Complexity:\*\* small/.test(bodyS), 'its PR body carries the Impact section: touch-set, flows, risk, how to verify', bodyS);

    const large = runsm.start({ repo, task: 'encrypt the database columns', scheduled: { label: 'scheduled' } });
    const doneL = await waitDone(large.id);
    check(doneL && doneL.outcome.status === 'waiting_plan_approval' && !doneL.slot_released, 'a large scheduled plan (encrypt the database) waits for approval and keeps its slot', JSON.stringify(doneL));
    const jL = readJ(large.id, 'journal.json');
    check(jL.complexity && jL.complexity.verdict === 'large' && jL.complexity.gate === true && jL.complexity.reasons.some(x => /encryption/.test(x)) && jL.complexity.reasons.some(x => /irreversible/.test(x)), 'the large verdict and its reasons are recorded', JSON.stringify(jL.complexity));
    check(!fs.existsSync(path.join(dirOf(large.id), 'pr-body.md')), 'no PR is prepared while it waits');
    r = await c.call('conveyor_approve_plan', { run_id: large.id });
    const idA = runId(r.text);
    const doneA = await waitDone(idA);
    check(doneA && doneA.outcome.status === 'pr_opened' && doneA.key === doneL.key && doneA.slot_released, 'approving it resumes the same task to a PR', JSON.stringify(doneA));
    const tA = readJ(idA, 'task.json');
    check(tA.scheduled === true && tA.scheduler_label === 'scheduled' && tA.resume === true, 'the resumed run is still a scheduled run, so it keeps the ticket labels honest', JSON.stringify(tA));
    check(/## Impact/.test(fs.readFileSync(path.join(dirOf(idA), 'pr-body.md'), 'utf8')), 'the approved PR also carries the Impact section');

    const manual = runsm.start({ repo, task: 'encrypt nothing, manual run' });
    const doneM = await waitDone(manual.id);
    check(doneM && doneM.outcome.status === 'pr_opened' && readJ(manual.id, 'resolved-config.json').stages.plan.approval === 'auto', 'a manual run keeps the project\'s stages.plan.approval (auto here)', JSON.stringify(doneM));
    const gatedOverride = runsm.start({ repo, task: 'add another small file', scheduled: { label: 'scheduled', plan_approval: 'auto' } });
    await waitDone(gatedOverride.id);
    check(readJ(gatedOverride.id, 'resolved-config.json').stages.plan.approval === 'auto', 'a scheduler group can override plan_approval');
    fs.writeFileSync(cfgFile, goodCfg);
  }

  console.log('\nscheduler');
  {
    const sch = require('../scheduler');
    const cfgm = require('../../engine/lib/config');
    const jql = sch.buildJql({ label: 'scheduled', status: 'To Do', jql: 'project = KB' });
    check(/labels = "scheduled" AND status = "To Do"/.test(jql) && /labels not in \("conveyor-running"/.test(jql) && /\(project = KB\)/.test(jql), 'the search wants labelled To Do tickets not already picked', jql);
    const k = sch.parseKeys('Sure: ["KB-1", "nope", "KB-22"]');
    check(JSON.stringify(k.keys) === '["KB-1","KB-22"]', 'only ticket keys are taken from the answer', JSON.stringify(k));
    check(sch.parseKeys('ERROR no jira').error === 'no jira', 'a Jira error is passed on');
    const base = { scm: { provider: 'github', base: 'main' }, stages: { test: { command: 'x' } } };
    const off = cfgm.withDefaults(base, repo);
    check(off.scheduler.enabled === false && off.scheduler.status === 'To Do' && off.scheduler.max_parallel === 3, 'the scheduler is off by default, To Do, 3 at a time');
    check(off.scheduler.plan_approval === 'by_complexity', 'scheduled runs gate plans by complexity by default');
    check(cfgm.problems(cfgm.withDefaults({ ...base, stages: { ...base.stages, plan: { approval: 'sometimes' } } }, repo)).some(p => /stages.plan.approval must be/.test(p)), 'an unknown plan approval mode is a config problem');
    check(cfgm.problems(cfgm.withDefaults({ ...base, scheduler: { plan_approval: 'nope' } }, repo)).some(p => /scheduler.plan_approval must be/.test(p)), 'an unknown scheduler plan_approval is a config problem');
    check(cfgm.problems(cfgm.withDefaults({ ...base, stages: { ...base.stages, plan: { approval: 'by_complexity' } } }, repo)).length === 0, 'by_complexity is a valid stages.plan.approval');
    check(cfgm.problems(cfgm.withDefaults({ ...base, scheduler: { enabled: true } }, repo)).some(p => /tracker.provider: jira/.test(p)), 'scheduler needs the Jira tracker');
    check(cfgm.problems(cfgm.withDefaults({ ...base, tracker: { provider: 'jira' }, scheduler: { enabled: true, max_parallel: 9 }, workspace: { slots: { count: 3 } } }, repo)).some(p => /more than workspace.slots.count/.test(p)), 'max_parallel cannot exceed the slot count');
    check(cfgm.problems(cfgm.withDefaults({ ...base, tracker: { provider: 'jira' }, scheduler: { enabled: true } }, repo)).length === 0, 'a valid scheduler config has no problems');
    const tk = sch.parseTickets('[{"key":"TL-1","labels":["scheduled","repo-api"]},{"key":"TL-2","labels":["scheduled"]},{"key":"TL-3","labels":["repo-nope"]},{"key":"TL-4","labels":["repo-api","repo-web"]},"TL-5"]');
    const grp = { route_prefix: 'repo-', repos: { api: '/r/api', web: '/r/web' } };
    const rt = sch.route(tk.tickets, grp);
    check(rt.routed.length === 1 && rt.routed[0].key === 'TL-1' && rt.routed[0].repo === '/r/api', 'a ticket goes to the repo named by its routing label', JSON.stringify(rt));
    check(rt.unrouted.length === 4 && /no repo-<repo> label/.test(rt.unrouted[0].reason) && /unknown repo "nope"/.test(rt.unrouted[1].reason) && /more than one/.test(rt.unrouted[2].reason), 'tickets with no, unknown or two repo labels are skipped with a reason', JSON.stringify(rt.unrouted));
    fs.mkdirSync(HOME, { recursive: true });
    fs.writeFileSync(path.join(HOME, 'scheduler.yml'), 'groups:\n  tealive:\n    jql: "project = TL"\n    site: x.atlassian.net\n    repos:\n      api: /r/api\n      web: /r/web\n  off:\n    enabled: false\n    repos:\n      a: /r/a\n');
    process.env.CONVEYOR2_HOME = HOME;
    const gs = sch.loadGroups();
    check(Object.keys(gs).join() === 'tealive' && gs.tealive.max_parallel === 3 && gs.tealive.interval_min === 15 && gs.tealive.status === 'To Do' && Object.keys(gs.tealive.repos).length === 2, 'a group is read from scheduler.yml with defaults; disabled groups are ignored', JSON.stringify(gs));
    fs.unlinkSync(path.join(HOME, 'scheduler.yml'));

    const res = await sch.tick(repo, { find: async () => ({ keys: ['KB-1'] }) });
    check(/not enabled/.test(res.error || ''), 'tick does nothing while the scheduler is off', JSON.stringify(res));
  }

  c.close();
  try { g(['worktree', 'prune'], repo); } catch { }
  await sleep(300);
  if (!process.env.KEEP_TMP) try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { }
  console.log(`\n  ${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
