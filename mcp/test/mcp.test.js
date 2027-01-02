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

const CLAUDE_DIR = path.join(tmp, 'claude-home');
fs.mkdirSync(path.join(CLAUDE_DIR, 'plugins', 'synced', 'org-1', 'data', '.claude-plugin'), { recursive: true });
fs.mkdirSync(path.join(CLAUDE_DIR, 'plugins', 'synced', 'org-1', 'review-std~g2'), { recursive: true });
fs.writeFileSync(path.join(CLAUDE_DIR, 'plugins', 'synced', 'org-1', 'data', '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'data' }));
fs.writeFileSync(path.join(CLAUDE_DIR, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'es-mcp@uploads': [{}], 'keep-me@market': [{}] } }));
fs.writeFileSync(path.join(CLAUDE_DIR, 'settings.json'), JSON.stringify({ enabledPlugins: { 'understand@ua': true }, hooks: {} }));
const FAKE_JIRA = path.join(__dirname, 'fake-mcp-jira.js');
fs.writeFileSync(path.join(CLAUDE_DIR, '.claude.json'), JSON.stringify({ mcpServers: { 'jira-x': { type: 'stdio', command: 'node', args: ['jira.js'], env: { TOKEN: 'secret' } }, slack: { type: 'http', url: 'https://x' },
  'jira-fake': { type: 'stdio', command: process.execPath, args: [FAKE_JIRA], env: { FAKE_MCP_MODE: 'ok', FAKE_MCP_OUT: path.join(tmp, 'jira-calls.jsonl') } },
  'jira-broken': { type: 'stdio', command: process.execPath, args: [FAKE_JIRA], env: { FAKE_MCP_MODE: 'error' } } } }));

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
  // No background scheduler loop: the tests drive polls and auto-resume themselves.
  const env = { CONVEYOR2_HOME: HOME, CONVEYOR2_CLAUDE: FAKE, CONVEYOR2_NO_NOTIFY: '1', CONVEYOR2_NO_SCHEDULER: '1', CLAUDE_CONFIG_DIR: CLAUDE_DIR };
  const c = new Client(repo, env);

  console.log('\nprotocol');
  const init = await c.req('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  check(init.result && init.result.serverInfo.name === 'conveyor' && init.result.capabilities.tools, 'initialize answers with server info and tools capability');
  c.notify('notifications/initialized', {});
  const tl = await c.req('tools/list', {});
  const names = tl.result.tools.map(t => t.name).sort().join(',');
  check(names === 'conveyor_approve_plan,conveyor_doctor,conveyor_init,conveyor_poll,conveyor_resume,conveyor_start,conveyor_status', 'lists the seven tools', names);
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
  check(/no coding standards set/.test(r.text) && /\.claude\/skills\/project-standards\/SKILL\.md/.test(r.text), 'init suggests project-wide standards when there are none', r.text);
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
  check(/warn\s+standards: no coding standards set/.test(r.text), 'doctor warns when there are no coding standards', r.text);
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
  check(argv[argv.indexOf('--model') + 1] === 'sonnet', 'the run session is pinned to agents.models.run (default sonnet) with --model', JSON.stringify(argv));
  check(argv.includes('stream-json') && argv.includes('--verbose'), 'claude is asked for stream-json so progress can be logged');
  const fenv = JSON.parse(fs.readFileSync(path.join(HOME, 'runs', fs.readdirSync(path.join(HOME, 'runs'))[0], id1, 'fake-env.json'), 'utf8'));
  check(fenv.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS === String(120 * 60000), 'claude may wait for background subagents as long as the run may last (not print mode\'s 10 minutes)', JSON.stringify(fenv));
  const runDir1 = path.join(HOME, 'runs', fs.readdirSync(path.join(HOME, 'runs'))[0], id1);
  const log1 = fs.readFileSync(path.join(runDir1, 'claude.log'), 'utf8');
  check(/\] Bash: git status \(Check the slot\)/.test(log1) && /session started \(model fake-model\)/.test(log1), 'claude.log shows each action as a readable line', log1);
  check(/"tool_use"/.test(fs.readFileSync(path.join(runDir1, 'claude.jsonl'), 'utf8')), 'the raw events are kept in claude.jsonl');
  check(g(['rev-parse', '--abbrev-ref', 'HEAD'], repo) === 'main' && !fs.existsSync(path.join(repo, 'deps.txt')), 'your own checkout is untouched');
  check(fenv.CLAUDE_CODE_DISABLE_AUTO_MEMORY === '1', 'a run never loads the user\'s auto-memory', JSON.stringify(fenv));
  check(fenv.CONVEYOR_REVIEW_MODEL === 'opus', 'the review engine gets agents.models.reviewer as its model (default opus)', JSON.stringify(fenv));
  check(!argv.includes('--strict-mcp-config') && !argv.includes('--mcp-config') && !argv.includes('--settings'), 'with run.mcp_servers unset, claude loads MCP servers and plugins as before', JSON.stringify(argv));
  check(/run\.mcp_servers is not set/.test(log1), 'and claude.log says how to load less', log1.slice(0, 600));
  r = await c.call('conveyor_status', { run_id: id1 });
  check(/pr_opened/.test(r.text) && /https:\/\/example\.test\/pr\//.test(r.text) && /\(freed\)/.test(r.text), 'status shows the outcome, PR link and freed slot', r.text);

  console.log('\na lean run loads only the MCP servers and plugins it needs');
  {
    const cfgPath = path.join(repo, '.conveyor', 'config.yml');
    const before = fs.readFileSync(cfgPath, 'utf8');
    fs.writeFileSync(cfgPath, before + '\nrun:\n  mcp_servers: [jira-x, no-such-server]\n  plugins: [keep-me]\n');
    r = await c.call('conveyor_start', { task: 'add a lean file' });
    const idL = runId(r.text);
    const doneL = await waitDone(idL);
    fs.writeFileSync(cfgPath, before);
    check(doneL && doneL.outcome && doneL.outcome.status === 'pr_opened', 'the lean run still reaches a PR', JSON.stringify(doneL));
    const dirL = path.join(HOME, 'runs', fs.readdirSync(path.join(HOME, 'runs'))[0], idL);
    const argvL = JSON.parse(fs.readFileSync(path.join(dirL, 'fake-argv.json'), 'utf8'));
    const lean = JSON.parse(fs.readFileSync(path.join(dirL, 'fake-lean.json'), 'utf8'));
    check(argvL.includes('--strict-mcp-config') && lean.mcp && lean.settings, 'claude gets --strict-mcp-config, an --mcp-config file and a --settings file', JSON.stringify(argvL));
    check(lean.mcp && JSON.stringify(Object.keys(lean.mcp.body.mcpServers)) === '["jira-x"]' && lean.mcp.body.mcpServers['jira-x'].env.TOKEN === 'secret',
      'the --mcp-config file holds only the listed servers that exist, with their full definition', JSON.stringify(lean.mcp));
    const ep = lean.settings ? lean.settings.body.enabledPlugins : {};
    check(ep['es-mcp@uploads'] === false && ep['understand@ua'] === false && ep['data@synced'] === false && ep['review-std@synced'] === false && ep['es-mcp@synced'] === false,
      'every other installed, enabled and claude.ai-synced plugin is switched off', JSON.stringify(ep));
    check(!('keep-me@market' in ep) && !('keep-me@synced' in ep) && !Object.keys(ep).some(k => /^conveyor2@/.test(k)), 'run.plugins and the engine stay on', JSON.stringify(ep));
    check(ep['cc-plugin-verbs@builtin'] === false && ep['cc-plugin-plugin-authoring@builtin'] === false && !('cc-plugin-privacy@builtin' in ep) && !('cc-plugin-agents-md@builtin' in ep),
      'built-in plugins a run has no use for are off; privacy and AGENTS.md stay on', JSON.stringify(ep));
    const ti = argvL.indexOf('--tools');
    check(ti > -1 && argvL[ti + 1] === 'Task,Bash,Read,Grep,Glob,Edit,Write,Skill,ToolSearch,Monitor,TaskStop', 'claude gets only the built-in tools runs use (--tools)', JSON.stringify(argvL));
    check(lean.mcp && !fs.existsSync(lean.mcp.path) && !fs.existsSync(lean.settings.path), 'both files are removed when the run ends');
    const logL = fs.readFileSync(path.join(dirL, 'claude.log'), 'utf8');
    check(/"no-such-server".*goes without it/.test(logL) && /lean run: MCP servers jira-x/.test(logL), 'claude.log names a missing server and what the run loads', logL.slice(0, 800));
  }
  {
    const lean = require('../lean');
    check(JSON.stringify(lean.neededPlugins({ stages: { implement: { skill: 'laravel-implementation-standards' }, review: { skill: 'laravel-code-review:laravel-code-review' } },
      preflight: { services: [{ name: 'es', start: 'skill:local-elastic' }, { name: 'db', start: 'docker start db' }] }, run: { plugins: ['extra'] } })) ===
      JSON.stringify(['laravel-implementation-standards', 'laravel-code-review', 'local-elastic', 'extra']), 'the plugins of the configured skills and services are kept');
    const cfgm = require('../../engine/lib/config');
    check(cfgm.problems(cfgm.withDefaults({ scm: { base: 'main', provider: 'github' }, stages: { test: { command: 'x' } }, run: { mcp_servers: 'GitLab' } }, repo)).some(x => /run\.mcp_servers/.test(x)),
      'run.mcp_servers that is not a list is a config problem');
    check(JSON.stringify(lean.toolArgs({ run: { tools: 'all' } })) === '[]' && JSON.stringify(lean.toolArgs({ run: { tools: ['Read', 'Bash'] } })) === '["--tools","Read,Bash"]' &&
      lean.toolArgs({ run: {} })[1] === lean.RUN_TOOLS.join(','), "run.tools: a list replaces the default, 'all' loads every built-in tool");
    check(JSON.stringify(lean.plan({ run: { mcp_servers: null } }, { repo, runDir: repo }).args) === JSON.stringify(['--tools', lean.RUN_TOOLS.join(',')]), 'the built-in tool list applies without run.mcp_servers too');
    const base = { scm: { base: 'main', provider: 'github' }, stages: { test: { command: 'x' } } };
    check(cfgm.problems(cfgm.withDefaults({ ...base, run: { tools: 'some' } }, repo)).some(x => /run\.tools/.test(x)) &&
      !cfgm.problems(cfgm.withDefaults({ ...base, run: { tools: 'all' } }, repo)).some(x => /run\.tools/.test(x)), "run.tools must be a list or 'all'");
    check(cfgm.withDefaults(base, repo).scm.pr.open_items_label === 'open-items' &&
      cfgm.withDefaults({ ...base, scm: { ...base.scm, pr: { open_items_label: null } } }, repo).scm.pr.open_items_label === null &&
      !cfgm.problems(cfgm.withDefaults({ ...base, scm: { ...base.scm, pr: { open_items_label: null } } }, repo)).some(x => /open_items_label/.test(x)),
      'scm.pr.open_items_label defaults to open-items; null turns it off and is valid');
  }

  console.log('\nrunner.pipeline: REVIEW and SUITE in code, then a SHIP session');
  {
    const cfgPath = path.join(repo, '.conveyor', 'config.yml');
    const before = fs.readFileSync(cfgPath, 'utf8');
    fs.writeFileSync(cfgPath, before.replace(/command: npm test/, 'command: "node -e 0"') + '\nrunner:\n  pipeline: true\n');
    const scriptP = path.join(tmp, 'pipe-review.json');
    fs.writeFileSync(scriptP, JSON.stringify({ reviewer: { out: { findings: [], least_confident: [], resolved: [{ id: 'G1', status: 'proven', reason: 'ok' }] } } }));
    const saved = { ...process.env };
    Object.assign(process.env, env, { CONVEYOR_REVIEW_CLAUDE: path.join(__dirname, '..', '..', 'engine', 'review', 'test', 'fake-claude.js'), FAKE_CLAUDE_SCRIPT: scriptP });
    const runsm = require('../runs');
    const st = runsm.start({ repo, task: 'add a pipeline file' });
    const dp = await waitDone(st.id);
    process.env = saved;
    fs.writeFileSync(cfgPath, before);
    const dirP = path.join(HOME, 'runs', fs.readdirSync(path.join(HOME, 'runs')).filter(x => x !== 'tickets')[0], st.id);
    const rd = f => { try { return JSON.parse(fs.readFileSync(path.join(dirP, f), 'utf8')); } catch { return null; } };
    check(dp && dp.outcome && dp.outcome.status === 'pr_opened', 'a pipeline run reaches a PR', JSON.stringify(dp && dp.outcome));
    check((rd('fake-handoff.json') || {}).exit === 5, 'the session handed over at GOALS (journal.js exit 5)', JSON.stringify(rd('fake-handoff.json')));
    const jp = rd('journal.json') || {};
    check(jp.checkpoints && jp.checkpoints.REVIEW && jp.checkpoints.REVIEW.by === 'pipeline' && jp.checkpoints.SUITE && jp.checkpoints.SUITE.by === 'pipeline', 'REVIEW and SUITE were checkpointed by the pipeline', JSON.stringify(jp.checkpoints));
    const ship = rd('fake-ship.json') || {};
    check(ship.pipeline && ship.pipeline.status === 'green' && ship.pipeline.review === 'review-r1.json', 'the SHIP session got pipeline.json (green, its review file)', JSON.stringify(ship.pipeline));
    const logP = fs.readFileSync(path.join(dirP, 'claude.log'), 'utf8');
    check(/\[launcher\] pipeline: REVIEW runs in code/.test(logP) && /\[launcher\] pipeline: green/.test(logP), 'claude.log shows the handover and the pipeline result', logP.slice(-1500));
    check(dp && dp.slot_released === true, 'the slot is freed after the pushed PR', dp && dp.slot_note);
  }

  console.log('\nthe launcher reads the Jira ticket itself, with no model');
  {
    const cfgPath = path.join(repo, '.conveyor', 'config.yml');
    const before = fs.readFileSync(cfgPath, 'utf8');
    const jiraCfg = server => before.replace(/tracker:\n  provider: none[^\n]*/, `tracker:\n  provider: jira\n  site: kotabuku.atlassian.net\n  mcp_server: ${server}\n  states:\n    claimed: In Progress\n    pr_open: In Review`);
    const CALLS = path.join(tmp, 'jira-calls.jsonl');
    const calls = () => (fs.existsSync(CALLS) ? fs.readFileSync(CALLS, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(x => x.call) : []);
    fs.writeFileSync(cfgPath, jiraCfg('jira-fake'));
    r = await c.call('conveyor_start', { task: 'KB-177' });
    const idT = runId(r.text);
    const doneT = await waitDone(idT);
    const dirT = path.join(HOME, 'runs', fs.readdirSync(path.join(HOME, 'runs'))[0], idT);
    const seen = JSON.parse(fs.readFileSync(path.join(dirT, 'fake-ticket-before.json'), 'utf8')).text || '';
    check(doneT && doneT.outcome && doneT.outcome.status === 'pr_opened', 'a Jira-key run still reaches a PR', JSON.stringify(doneT && doneT.outcome));
    check(/^KB-177: Add a changelog file/.test(seen) && /AC-1 the file lists this release/.test(seen), 'ticket.txt is there before claude starts, with the summary and description', seen);
    check(/Status: To Do/.test(seen) && /Story points: 3/.test(seen) && /Parent: KB-1 "The epic"/.test(seen) && /Link: is blocked by KB-2 "First this" \(Done\)/.test(seen), 'with status, points, parent and links', seen);
    check(/Pat, 2026-12-01: Use Keep a Changelog\./.test(seen) && !/long plan/.test(seen), 'and people\'s comments (ADF read as text), not Conveyor\'s own', seen);
    check(!/https?:\/\//.test(seen) && !/iconUrl|statusCategory|expand/.test(seen), 'and none of the API\'s URLs, ids and icons', seen);
    check(/ticket read directly from jira-fake into ticket\.txt/.test(fs.readFileSync(path.join(dirT, 'claude.log'), 'utf8')), 'claude.log says the ticket was read directly');
    const trT = JSON.parse(fs.readFileSync(path.join(dirT, 'tracker.json'), 'utf8'));
    check(trT.direct === true && trT.read === true && trT.picked_up === null && trT.labelled === true, 'tracker.json tells the run the launcher handles Jira and labelled it (no pick-up on a run started by hand)', JSON.stringify(trT));
    const cT = calls().filter(x => x.arguments && x.arguments.issueIdOrKey === 'KB-177');
    const lT = cT.filter(x => x.call === 'editJiraIssue').map(x => x.arguments.fields.labels);
    check(JSON.stringify(lT) === JSON.stringify([['scheduled', 'conveyor-running'], ['scheduled', 'conveyor-pr-open']]) && /labelled conveyor-pr-open/.test(runJson(idT).tracker_note || ''),
      'a run started by hand is labelled conveyor-running, then conveyor-pr-open on pr_opened (other labels kept)', JSON.stringify(lT));
    check(/"claimed":"moved to In Progress"/.test(fs.readFileSync(path.join(dirT, 'fake-claimed.json'), 'utf8')) && cT.some(x => x.call === 'transitionJiraIssue' && x.arguments.transition.id === '21'),
      'after the slot claim, ticket-direct.js claimed moves it to tracker.states.claimed (matched by the status it leads to)', JSON.stringify(cT));
    check(cT.some(x => x.call === 'transitionJiraIssue' && x.arguments.transition.id === '31') && /moved to In Review/.test(runJson(idT).tracker_note || ''),
      'on pr_opened the launcher moves it to tracker.states.pr_open itself and records it', JSON.stringify(runJson(idT).tracker_note));

    Object.assign(process.env, env);
    const sch = require('../runs').start({ repo, task: 'KB-179', scheduled: { label: 'scheduled' } });
    const doneS = await waitDone(sch.id);
    const cS = calls().filter(x => x.arguments && x.arguments.issueIdOrKey === 'KB-179' && x.call === 'editJiraIssue').map(x => x.arguments.fields.labels);
    check(doneS && doneS.outcome.status === 'pr_opened' && JSON.stringify(cS) === JSON.stringify([['conveyor-running'], ['conveyor-pr-open']]),
      'a scheduled run is labelled conveyor-running before claude starts and conveyor-pr-open after, by the launcher', JSON.stringify(cS));
    check(/labelled conveyor-running/.test(fs.readFileSync(path.join(path.dirname(dirT), sch.id, 'claude.log'), 'utf8')), 'claude.log says so');

    fs.writeFileSync(cfgPath, jiraCfg('jira-broken'));
    r = await c.call('conveyor_start', { task: 'KB-178' });
    const idB = runId(r.text);
    const doneB = await waitDone(idB);
    fs.writeFileSync(cfgPath, before);
    const dirB = path.join(HOME, 'runs', fs.readdirSync(path.join(HOME, 'runs'))[0], idB);
    check(JSON.parse(fs.readFileSync(path.join(dirB, 'fake-ticket-before.json'), 'utf8')).text === null && doneB && doneB.outcome.status === 'pr_opened',
      'when the direct read fails there is no ticket.txt and the run reads the ticket itself', JSON.stringify(doneB && doneB.outcome));
    check(JSON.parse(fs.readFileSync(path.join(dirB, 'tracker.json'), 'utf8')).direct === false && !runJson(idB).tracker_note && !fs.existsSync(path.join(dirB, 'fake-claimed.json')),
      'and tracker.json leaves every Jira step to the run (no direct claim or end)');
    check(/ticket not read directly \(getJiraIssue error: Jira is down/.test(fs.readFileSync(path.join(dirB, 'claude.log'), 'utf8')), 'and claude.log says why');
    const jd = require('../jira-direct');
    const adf = { type: 'doc', content: [{ type: 'heading', content: [{ type: 'text', text: 'Outcome' }] }, { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }] }] }] };
    check(/Outcome/.test(jd.adfText(adf)) && /- one/.test(jd.adfText(adf)), 'an ADF description reads as text with its list items');
    check(/Description:\n\(none\)/.test(jd.renderTicket({ key: 'KB-1', fields: { summary: 's' } })), 'a ticket with no description says so');
    const html = '<h2>Acceptance Criteria</h2><ol><li><p><strong>Given</strong> a page</p></li><li><p>it loads</p></li></ol><div data-type="panel-info"><p>Draft &amp; don&#039;t</p></div><ul><li><p><code>a.php</code></p></li><li><p>b</p></li></ul>';
    const ht = jd.renderTicket({ key: 'KB-1', fields: { summary: 's', description: html } });
    check(/\n## Acceptance Criteria\n\n1\. \*\*Given\*\* a page\n2\. it loads\n\nDraft & don't\n\n- `a\.php`\n- b\n/.test(ht), 'an HTML description (V2 sends one when it holds panels) reads as the same markdown-ish text', ht);
  }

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
  {
    const res4 = JSON.parse(fs.readFileSync(path.join(HOME, 'runs', fs.readdirSync(path.join(HOME, 'runs')).filter(x => x !== 'tickets')[0], id4, 'fake-resume.json'), 'utf8'));
    check(res4.resume_at === 'IMPLEMENT' && res4.kept.join() === 'CLASSIFY,PLAN' && res4.plan && !res4.plan.edited, 'the approval continuation reuses the classification and the approved plan: no classify or planner again', JSON.stringify(res4));
  }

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

    const fr = path.join(tmp, 'flutter');
    fs.mkdirSync(path.join(fr, 'mobile', 'test'), { recursive: true });
    g(['init', '-q'], fr);
    fs.writeFileSync(path.join(fr, 'mobile', 'pubspec.yaml'), 'name: app\ndependencies:\n  flutter:\n    sdk: flutter\n');
    fs.writeFileSync(path.join(fr, 'mobile', 'pubspec.lock'), '');
    fs.writeFileSync(path.join(fr, 'mobile', '.env'), 'API_URL=http://localhost\n');
    let f = detect(fr);
    check(f.app === 'mobile' && f.stack === 'flutter' && f.testCmd === 'flutter test', 'a Flutter app in a subfolder is detected', JSON.stringify([f.app, f.stack, f.testCmd]));
    check(f.setup.includes('cd mobile && flutter pub get') && f.lockfiles.includes('mobile/pubspec.lock'), 'Flutter slots run pub get, keyed on pubspec.lock', JSON.stringify([f.setup, f.lockfiles]));
    check(!f.envSet && f.copy.includes('mobile/.env'), 'a Flutter app gets its .env copied but no slot database', JSON.stringify([f.envSet, f.copy]));
    check(!f.questions.some(x => /test\/ folder/.test(x)), 'a Flutter app with a test/ folder is not asked about tests');
    const fw = init({ repo: fr, answers: { no_slot_database: true } });
    const fy = fs.readFileSync(fw.path, 'utf8');
    check(fy.includes('filter: "--plain-name \\"{name}\\""') && fy.includes('cwd: mobile'), 'init writes the Flutter name filter and the app folder', fy.match(/(filter|cwd): .*/g));
    const fw2 = init({ repo: fr, answers: { test_command: 'make test' }, overwrite: true });
    check(!/^\s*filter:/m.test(fs.readFileSync(fw2.path, 'utf8')), 'a different test command drops the detected filter');
    fs.writeFileSync(path.join(fr, 'mobile', '.fvmrc'), '{"flutter":"3.24.0"}');
    const initMod = require('../init.js');
    initMod._setFindTool(name => (name === 'fvm' ? '/usr/local/bin/fvm' : null));
    f = detect(fr);
    check(f.testCmd === 'fvm flutter test' && f.setup.includes('cd mobile && fvm flutter pub get'), 'an FVM-pinned Flutter app runs through fvm when fvm is installed', JSON.stringify([f.testCmd, f.setup]));
    check(f.guessed.some(x => /Flutter 3\.24\.0 pinned with FVM/.test(x)) && !f.questions.some(x => /fvm is not installed/.test(x)), 'the pinned version is named, with no question', f.guessed.join('; '));
    initMod._setFindTool(() => null);
    f = detect(fr);
    check(f.testCmd === 'flutter test' && f.setup.includes('cd mobile && flutter pub get'), 'without fvm installed, a pinned app falls back to the flutter on PATH', JSON.stringify([f.testCmd, f.setup]));
    check(f.questions.some(x => /pins Flutter 3\.24\.0, but fvm is not installed/.test(x)), 'and the user is asked about the ignored pin', f.questions.join('; '));
    fs.rmSync(path.join(fr, 'mobile', '.fvmrc'));
    fs.mkdirSync(path.join(fr, 'mobile', '.fvm'));
    fs.writeFileSync(path.join(fr, 'mobile', '.fvm', 'fvm_config.json'), '{"flutterSdkVersion":"3.19.6"}');
    check(JSON.stringify(initMod.fvmPin(path.join(fr, 'mobile'))) === '{"file":".fvm/fvm_config.json","version":"3.19.6"}', 'the older .fvm/fvm_config.json pin is read too', JSON.stringify(initMod.fvmPin(path.join(fr, 'mobile'))));
    initMod._setFindTool(name => require('../../engine/lib/common').which(name));

    const dr = path.join(tmp, 'dart');
    fs.mkdirSync(dr, { recursive: true });
    g(['init', '-q'], dr);
    fs.writeFileSync(path.join(dr, 'pubspec.yaml'), 'name: lib\ndev_dependencies:\n  test: ^1.25.0\n');
    f = detect(dr);
    check(f.stack === 'dart' && f.testCmd === 'dart test' && f.setup.includes('dart pub get') && !f.lockfiles.length, 'a plain Dart package uses dart, with no lockfile when none is committed', JSON.stringify([f.stack, f.testCmd, f.setup, f.lockfiles]));
    check(f.questions.some(x => /No test\/ folder/.test(x)), 'a Dart package without test/ is asked about its tests');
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

  console.log('\nscheduled runs never wait for a human');
  {
    // The project gates plans for runs started by hand; a scheduled run must still go straight to a PR.
    fs.writeFileSync(cfgFile, goodCfg.replace(/count: \d+/, 'count: 6').replace(/approval: \w+/, 'approval: gated'));
    Object.assign(process.env, env);
    const runsm = require('../runs');
    const dirOf = id => path.join(HOME, 'runs', fs.readdirSync(path.join(HOME, 'runs'))[0], id);
    const readJ = (id, f) => JSON.parse(fs.readFileSync(path.join(dirOf(id), f), 'utf8'));

    const sch1 = runsm.start({ repo, task: 'encrypt the database columns', scheduled: { label: 'scheduled' } });
    const d1 = await waitDone(sch1.id);
    check(readJ(sch1.id, 'resolved-config.json').stages.plan.approval === 'auto', 'a scheduled run has no plan gate, even where the project gates plans');
    check(d1 && d1.outcome.status === 'pr_opened' && d1.slot_released, 'even a large ticket runs straight to a PR, no approval stop', JSON.stringify(d1));
    check(readJ(sch1.id, 'journal.json').plan && fs.existsSync(path.join(dirOf(sch1.id), 'plan.json')), 'the plan is still prepared and recorded');
    const body = fs.existsSync(path.join(dirOf(sch1.id), 'pr-body.md')) ? fs.readFileSync(path.join(dirOf(sch1.id), 'pr-body.md'), 'utf8') : '';
    check(/## Impact/.test(body) && /\*\*Touch-set\*\*/.test(body) && /\*\*Affected flows\*\*/.test(body) && /\*\*Risk\*\*/.test(body) && /\*\*How to verify\*\*/.test(body), 'its PR body carries the Impact section', body);
    check(/## Decisions made/.test(body) && /Are the existing admin pages still wanted\?/.test(body) && /Why: the narrower reading/.test(body), 'and a Decisions made section with each decision and its reasoning', body);
    check(readJ(sch1.id, 'task.json').scheduled === true, 'it is marked as a scheduled run');

    const manual = runsm.start({ repo, task: 'gate this plan by hand' });
    const dM = await waitDone(manual.id);
    check(dM && dM.outcome.status === 'waiting_plan_approval', 'a run started by hand in the same project still waits at its gate', JSON.stringify(dM && dM.outcome));
    const rA = await c.call('conveyor_approve_plan', { run_id: manual.id });   // approved, so it holds no slot for later sections
    const dA = await waitDone(runId(rA.text));
    check(dA && dA.outcome.status === 'pr_opened' && dA.slot_released, 'approving it continues to a PR', JSON.stringify(dA && dA.outcome));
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
    check(off.scheduler.plan_approval === undefined, 'the scheduler has no plan approval setting: scheduled runs never wait');
    check(cfgm.problems(cfgm.withDefaults({ ...base, stages: { ...base.stages, plan: { approval: 'by_complexity' } } }, repo)).some(p => /stages.plan.approval must be auto, gated/.test(p)), 'only auto and gated are plan approval modes');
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

  console.log('\nscheduler: a failing poll is recorded, shown and notified');
  {
    const sch = require('../scheduler');
    const stateFile = path.join(HOME, 'scheduler.json');
    const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const group = { label: 'scheduled', status: 'To Do', interval_min: 15, max_parallel: 3, route_prefix: 'repo-', repos: { shop: repo } };
    const sent = [];
    const notify = m => { sent.push(m); return true; };
    const T = 1.9e12, MIN = 60000;
    const bad = async () => ({ error: 'no project KB' });

    let res = await sch.tickGroup('kb', group, { find: bad, now: T, notify });
    let h = state().group_health.kb;
    check(res.error === 'no project KB' && h.last_error === 'no project KB' && h.last_error_at === T && h.error_streak === 1, 'a failed search is recorded in scheduler.json with its time', JSON.stringify(h));
    check(sent.length === 0, 'one failed poll does not notify yet');
    res = await sch.tickGroup('kb', group, { find: bad, now: T + 20 * MIN, notify });
    check(state().group_health.kb.error_streak === 2 && sent.length === 1 && /failing/.test(sent[0].title) && /group kb: no project KB \(2 in a row\)/.test(sent[0].body), 'the second failure in a row sends one desktop notification', JSON.stringify(sent));
    check(/2 failed polls in a row/.test(sch.describe(res)), 'the poll result says how many polls failed in a row', sch.describe(res));
    await sch.tickGroup('kb', group, { find: async () => { throw new Error('boom'); }, now: T + 40 * MIN, notify });
    h = state().group_health.kb;
    check(h.error_streak === 3 && /Jira search crashed: boom/.test(h.last_error) && sent.length === 1, 'a search that throws is recorded too, and the third failure does not notify again', JSON.stringify(h));
    const lines = sch.describeHealth(T + 41 * MIN);
    check(/Scheduler \(group kb\): FAILING.*Jira search crashed: boom \(3 failed poll\(s\) in a row, last 1 min ago\)/.test(lines), 'describeHealth shows the failing scheduler and its error', lines);

    let r = await c.call('conveyor_status');
    check(/Scheduler \(group kb\): FAILING/.test(r.text) && /Jira search crashed: boom/.test(r.text), 'conveyor_status shows the last poll error', r.text.slice(0, 400));
    r = await c.call('conveyor_poll');
    check(/Until now:\n.*Scheduler \(group kb\): FAILING/.test(r.text), 'conveyor_poll shows the last poll error in its result', r.text);

    res = await sch.tickGroup('kb', group, { find: async () => ({ tickets: [] }), now: T + 60 * MIN, notify });
    h = state().group_health.kb;
    check(!res.error && h.error_streak === 0 && !('last_error' in h) && !('last_error_at' in h) && h.last_ok_at === T + 60 * MIN, 'a good poll clears the error', JSON.stringify(h));
    check(/Scheduler \(group kb\): OK/.test(sch.describeHealth(T + 61 * MIN)), 'and the scheduler shows as OK again');
    await sch.tickGroup('kb', group, { find: bad, now: T + 80 * MIN, notify, force: true });
    check(sent.length === 2 && /poll failed/.test(sent[1].title), 'a poll the user asked for (conveyor_poll) notifies on its first failure', JSON.stringify(sent));
    fs.unlinkSync(stateFile);
  }

  console.log('\nscheduler: the Jira search opens no windows and loads only the named MCP server');
  {
    const sch = require('../scheduler');
    const { hiddenConsole } = require('../../engine/lib/common');
    const out = path.join(tmp, 'search-argv.json');
    const claudeDir = path.join(tmp, 'claude-config');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(path.join(claudeDir, '.claude.json'), JSON.stringify({
      mcpServers: { 'atlassian-kb': { type: 'stdio', command: 'node', args: ['user-scope.js'] }, other: { command: 'uv', args: ['x'] } },
      projects: { [repo.replace(/\\/g, '/')]: { mcpServers: { 'atlassian-local': { command: 'node', args: ['local-scope.js'] } } } },
    }));
    const saved = { c: process.env.CONVEYOR2_CLAUDE, d: process.env.CLAUDE_CONFIG_DIR };
    Object.assign(process.env, { CONVEYOR2_CLAUDE: path.join(__dirname, 'fake-claude-search.js'), CLAUDE_CONFIG_DIR: claudeDir, FAKE_SEARCH_OUT: out });
    const sc = { label: 'scheduled', status: 'To Do' };

    process.env.FAKE_SEARCH_ANSWER = '[{"key":"KB-418","labels":["scheduled"]}]';
    let res = await sch.findCandidates(repo, sc, 'kotabuku.atlassian.net', 'atlassian-kb');
    let seen = JSON.parse(fs.readFileSync(out, 'utf8'));
    check(res.keys && res.keys.join() === 'KB-418', 'the search answer is read', JSON.stringify(res));
    check(seen.argv.includes('--strict-mcp-config') && Object.keys(seen.mcp.mcpServers).join() === 'atlassian-kb' && seen.mcp.mcpServers['atlassian-kb'].args[0] === 'user-scope.js',
      'with mcp_server set, claude loads only that server (--strict-mcp-config), as defined in ~/.claude.json', JSON.stringify(seen));
    const cfgPath = seen.argv[seen.argv.indexOf('--mcp-config') + 1];
    check(!fs.existsSync(cfgPath), 'the temporary MCP config (it may hold tokens) is deleted after the search');
    const log = fs.readFileSync(path.join(HOME, 'scheduler-search.log'), 'utf8');
    check(/fake-search: stderr line/.test(log) && /KB-418/.test(log), 'the search\'s stderr and answer are kept in scheduler-search.log', log);

    await sch.findCandidates(repo, sc, null, 'atlassian-local');
    seen = JSON.parse(fs.readFileSync(out, 'utf8'));
    check(seen.mcp && seen.mcp.mcpServers['atlassian-local'].args[0] === 'local-scope.js', 'a server set for this project only (local scope) is found too', JSON.stringify(seen.mcp));

    fs.unlinkSync(out);
    res = await sch.findCandidates(repo, sc, null, 'nope');
    check(/MCP server "nope".*not in ~\/\.claude\.json/.test(res.error || '') && !fs.existsSync(out), 'an unknown mcp_server is an error and claude is not started', JSON.stringify(res));

    await sch.findCandidates(repo, sc, null, null);
    seen = JSON.parse(fs.readFileSync(out, 'utf8'));
    check(!seen.argv.includes('--strict-mcp-config') && seen.mcp === null, 'with no mcp_server, the search uses every configured server as before');

    process.env.FAKE_SEARCH_ANSWER = 'ERROR no project KB';
    res = await sch.findCandidates(repo, sc, null, null);
    check(/^no project KB \(details: .*scheduler-search\.log\)$/.test(res.error || ''), 'a search error points at the log', JSON.stringify(res));

    // Background code starts nothing with a visible window: a run with one such launch leaves terminal windows behind.
    const bare = [], root = path.join(__dirname, '..', '..');
    for (const d of ['engine', 'mcp']) for (const f of fs.readdirSync(path.join(root, d), { recursive: true }).map(x => path.join(d, x))) {
      if (!f.endsWith('.js') || /[\\/](tests?|node_modules)[\\/]/.test(f) || path.basename(f) === 'setup.js') continue;   // setup runs in the user's own terminal
      const L = fs.readFileSync(path.join(root, f), 'utf8').split('\n');
      L.forEach((l, i) => {
        if (!/\b(spawn|spawnSync|execFile|execFileSync|execSync)\(/.test(l) || /^\s*(\/\/|\*)/.test(l)) return;
        if (/'(osascript|notify-send|ps|\/bin\/sh)'|spawnSync\(shell,/.test(l)) return;   // not on Windows
        if (!/hiddenConsole|windowsHide|, opts\)/.test(L.slice(i, i + 6).join('\n'))) bare.push(`${f}:${i + 1}`);
      });
    }
    check(!bare.length, 'every background process is started without a window', bare.join(', '));

    // Windows: the child must not get CREATE_NO_WINDOW (no console at all), or every
    // MCP server it starts opens its own terminal window. An inherited handle avoids it.
    const o = hiddenConsole({ stdio: ['ignore', 'pipe', 'pipe'] });
    if (process.platform === 'win32') {
      check(o.windowsHide === true && o.stdio.length === 4 && typeof o.stdio[3] === 'number', 'hiddenConsole adds an inherited handle so the child gets a hidden console its MCP servers share', JSON.stringify(o));
      const p = hiddenConsole({ stdio: ['ignore', 'pipe', 7] });
      check(p.stdio.length === 3 && p.windowsHide === true, 'hiddenConsole leaves stdio alone when a handle is already inherited (the launcher\'s log)', JSON.stringify(p));
      const s = require('../../engine/lib/common').sh('echo ok');
      check(s.status === 0 && s.stdout.trim() === 'ok', 'sh still returns output with the hidden console');
    } else check(o.windowsHide === undefined && o.stdio.length === 3, 'hiddenConsole changes nothing off Windows');

    process.env.CONVEYOR2_CLAUDE = saved.c;
    if (saved.d === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved.d;
    delete process.env.FAKE_SEARCH_ANSWER;
  }

  console.log('\nscheduler: the Jira search talks MCP directly, with no claude and no tokens');
  {
    const sch = require('../scheduler');
    const claudeOut = path.join(tmp, 'search-argv-direct.json');
    const mcpOut = path.join(tmp, 'fake-mcp.jsonl');
    const claudeDir = path.join(tmp, 'claude-config-direct');
    fs.mkdirSync(claudeDir, { recursive: true });
    const server = mode => ({ type: 'stdio', command: process.execPath, args: [path.join(__dirname, 'fake-mcp-jira.js')], env: { FAKE_MCP_MODE: mode, FAKE_MCP_OUT: mcpOut } });
    fs.writeFileSync(path.join(claudeDir, '.claude.json'), JSON.stringify({ mcpServers: Object.fromEntries(['ok', 'empty', 'error', 'hang', 'auth', 'cloudid', 'v2', 'v2lite', 'v2bare'].map(m => [`jira-${m}`, server(m)])) }));
    const saved = { c: process.env.CONVEYOR2_CLAUDE, d: process.env.CLAUDE_CONFIG_DIR };
    Object.assign(process.env, { CONVEYOR2_CLAUDE: path.join(__dirname, 'fake-claude-search.js'), CLAUDE_CONFIG_DIR: claudeDir, FAKE_SEARCH_OUT: claudeOut, FAKE_SEARCH_ANSWER: '[{"key":"KB-900","labels":[]}]' });
    const sc = { label: 'scheduled', status: 'To Do' };
    const reset = () => { for (const f of [claudeOut, mcpOut]) try { fs.unlinkSync(f); } catch { } };
    const calls = () => fs.existsSync(mcpOut) ? fs.readFileSync(mcpOut, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
    const searchLog = () => fs.readFileSync(path.join(HOME, 'scheduler-search.log'), 'utf8');
    const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const quick = { timeoutMs: 2000 };

    reset();
    let res = await sch.findCandidates(repo, sc, 'kotabuku.atlassian.net', 'jira-ok', quick);
    let c = calls();
    const search = c.find(x => x.call === 'searchJiraIssuesUsingJql');
    check(res.path === 'direct' && res.keys.join() === 'KB-501,KB-502' && res.tickets[0].labels.join() === 'scheduled,repo-api', 'a direct search returns {tickets, keys} like parseTickets', JSON.stringify(res));
    check(search && search.arguments.jql === sch.buildJql(sc) && search.arguments.cloudId === 'kotabuku.atlassian.net' && search.arguments.fields.join() === 'labels' && search.arguments.maxResults === 20,
      'it runs the scheduler JQL with the site as cloudId, labels only, at most 20', JSON.stringify(search));
    check(!c.some(x => x.call && x.call !== 'searchJiraIssuesUsingJql'), 'it calls nothing but the search (the search tool takes a site URL)', JSON.stringify(c));
    check(!fs.existsSync(claudeOut), 'no claude process is started');
    check(/path: direct MCP/.test(searchLog()) && /KB-501/.test(searchLog()), 'the search log says the direct path was used', searchLog());
    await sleep(300);
    check(!alive(c[0].started), 'the MCP server is shut down after the search');

    reset();
    res = await sch.findCandidates(repo, sc, 'kotabuku.atlassian.net', 'jira-empty', quick);
    check(res.path === 'direct' && Array.isArray(res.keys) && res.keys.length === 0 && !res.error && !fs.existsSync(claudeOut), 'an empty result is no tickets, and no fallback', JSON.stringify(res));

    reset();
    const idsFile = path.join(HOME, 'atlassian-cloud-ids.json');
    try { fs.unlinkSync(idsFile); } catch { }
    res = await sch.findCandidates(repo, sc, 'https://kotabuku.atlassian.net', 'jira-cloudid', quick);
    c = calls();
    check(res.keys && res.keys.length === 2 && c.find(x => x.call === 'searchJiraIssuesUsingJql').arguments.cloudId === 'kb-cloud-id', 'a search tool that needs a UUID gets the cloudId of tracker.site', JSON.stringify(c));
    reset();
    await sch.findCandidates(repo, sc, 'kotabuku.atlassian.net', 'jira-cloudid', quick);
    check(!calls().some(x => x.call === 'getAccessibleAtlassianResources') && JSON.parse(fs.readFileSync(idsFile, 'utf8'))['kotabuku.atlassian.net'] === 'kb-cloud-id', 'the cloudId is resolved once and cached', JSON.stringify(calls()));

    reset();
    res = await sch.findCandidates(repo, sc, 'kotabuku.atlassian.net', 'jira-error', quick);
    let seen = fs.existsSync(claudeOut) ? JSON.parse(fs.readFileSync(claudeOut, 'utf8')) : null;
    check(res.path === 'claude-fallback' && res.keys && res.keys.join() === 'KB-900' && /Jira is down/.test(res.direct_error || ''), 'a server error falls back to the claude -p search', JSON.stringify(res));
    check(seen && seen.argv.join(' ').includes('--model haiku') && seen.argv.includes('--strict-mcp-config') && seen.mcp.mcpServers['jira-error'],
      'the fallback runs on haiku, with only the named server', JSON.stringify(seen && seen.argv));
    const prompt = seen ? seen.argv[seen.argv.length - 1] : '';
    check(!/getAccessibleAtlassianResources/.test(prompt) && /kotabuku\.atlassian\.net/.test(prompt), 'the fallback prompt drops the site check when mcp_server is set', prompt);
    check(/direct MCP failed: .*Jira is down[\s\S]*path: claude -p \(fallback\)/.test(searchLog()), 'the search log says it fell back, and why', searchLog());

    reset();
    let t0 = Date.now();
    res = await sch.findCandidates(repo, sc, 'kotabuku.atlassian.net', 'jira-hang', quick);
    c = calls();
    check(res.path === 'claude-fallback' && /timed out/.test(res.direct_error || '') && Date.now() - t0 < 15000, 'a server that never answers times out, then falls back', JSON.stringify(res));
    await sleep(300);
    check(!alive(c[0].started), 'the hung server is killed (whole tree)');

    reset();
    t0 = Date.now();
    res = await sch.findCandidates(repo, sc, 'kotabuku.atlassian.net', 'jira-auth', { timeoutMs: 20000 });
    c = calls();
    check(res.auth && /jira-auth login has to be renewed/.test(res.error || '') && !fs.existsSync(claudeOut), 'a server that wants a browser sign-in is an auth error, with no fallback', JSON.stringify(res));
    check(Date.now() - t0 < 10000, 'and it does not wait for the sign-in to time out', `${Date.now() - t0} ms`);
    await sleep(300);
    check(!alive(c[0].started), 'the server is stopped before it can open a browser');

    // An auth error notifies on the first failed poll: it will not fix itself.
    const sent = [];
    const stateFile = path.join(HOME, 'scheduler.json');
    try { fs.unlinkSync(stateFile); } catch { }
    const pr = await sch.tickGroup('kbauth', { label: 'scheduled', status: 'To Do', interval_min: 15, max_parallel: 3, repos: { shop: repo } },
      { find: async () => ({ error: 'the atlassian-kb login has to be renewed', auth: true }), notify: m => sent.push(m), now: Date.now() });
    check(/login has to be renewed/.test(pr.error) && sent.length === 1 && /login needs renewing/.test(sent[0].title), 'an expired login is recorded and notified on its first failure', JSON.stringify(sent));
    try { fs.unlinkSync(stateFile); } catch { }

    reset();
    await sch.findCandidates(repo, sc, 'kotabuku.atlassian.net', null, quick);
    seen = JSON.parse(fs.readFileSync(claudeOut, 'utf8'));
    check(!calls().length && seen && /path: claude -p \(no scheduler.mcp_server set\)/.test(searchLog()) && /getAccessibleAtlassianResources/.test(seen.argv[seen.argv.length - 1]),
      'with no mcp_server the claude -p search runs, with its site check', searchLog());

    console.log('\nAtlassian MCP V2 (/v2/mcp): the same search, ticket read, labels and transitions');
    {
      const jd = require('../jira-direct');
      const lean = require('../lean');
      const opts = mode => ({ def: lean.mcpServerConfig(`jira-${mode}`, repo), cwd: repo, site: 'kotabuku.atlassian.net', timeoutMs: 5000 });
      const callsOf = name => calls().filter(x => x.call === name);

      reset();
      res = await sch.findCandidates(repo, sc, 'kotabuku.atlassian.net', 'jira-v2', quick);
      check(res.path === 'direct' && res.keys.join() === 'KB-501,KB-502' && res.tickets[0].labels.join() === 'scheduled,repo-api', 'a V2 search answer ({ data: { issues } }) parses', JSON.stringify(res));
      check(callsOf('searchJiraIssuesUsingJql')[0].arguments.fields.join() === 'labels' && callsOf('searchJiraIssuesUsingJql')[0].arguments.cloudId === 'kotabuku.atlassian.net', 'with fields [labels] and the site as cloudId', JSON.stringify(calls()));
      check(jd.parseSearchResult({ content: [{ type: 'text', text: JSON.stringify({ data: { isLast: true, issues: [] } }) }] }, /^[A-Z]+-\d+$/).keys.length === 0, 'an empty V2 search is no tickets, not an error');

      reset();
      let out = await jd.session(opts('v2'), async api => ({ v2: api.v2, text: jd.renderTicket(await jd.readTicket(api, 'KB-9')) }));
      const get = callsOf('getJiraIssue')[0];
      check(out.v2 === true && get && get.arguments.view === 'full' && get.arguments.fields.includes('issuelinks'), 'the server is told V2 by its schemas, and the ticket is read with view full plus the fields', JSON.stringify(get));
      for (const [re, what] of [[/^KB-9: Add a changelog file/, 'summary'], [/Type: Story/, 'type'], [/Status: To Do/, 'status'], [/Labels: scheduled/, 'labels'], [/Story points: 3/, 'story points (fields.customFields)'],
        [/Parent: KB-1 "The epic" \(To Do\)/, 'parent'], [/Link: is blocked by KB-2 "First this" \(Done\)/, 'links'], [/AC-1 the file lists this release/, 'description'], [/- Pat, 2026-12-01: Use Keep a Changelog\./, 'comments']])
        check(re.test(out.text || ''), `the V2 ticket text has its ${what}`, out.text || JSON.stringify(out));
      check(!/Conveyor plan/.test(out.text || '') && !callsOf('listJiraIssueComments').length, 'Conveyor\'s own comments are left out, and comments carried by the issue need no second read');

      reset();
      out = await jd.session(opts('v2lite'), async api => jd.renderTicket(await jd.readTicket(api, 'KB-9')));
      check(/- Pat, 2026-12-01: Use Keep a Changelog\./.test(out) && callsOf('listJiraIssueComments').length === 1, 'an issue that only counts its comments has them read with listJiraIssueComments, oldest first', out);

      reset();
      out = await jd.session(opts('v2'), api => jd.editLabels(api, 'KB-9', { add: ['conveyor-running'], remove: ['scheduled'] }));
      const edit = callsOf('editJiraIssue')[0];
      check(out.changed && edit && JSON.stringify(edit.arguments.fields) === JSON.stringify([{ id: 'labels', value: ['conveyor-running'] }]), 'V2 labels are written as fields [{ id: labels, value }]', JSON.stringify(edit));
      check(callsOf('getJiraIssue')[0].arguments.fields.join() === 'labels', 'after reading fields [labels]');

      reset();
      out = await jd.session(opts('v2'), api => jd.transitionTo(api, 'KB-9', 'In Progress'));
      let trs = callsOf('transitionJiraIssue');
      check(out.done === 'In Progress' && trs.length === 1 && trs[0].arguments.targetStatus.name === 'In Progress' && !trs[0].arguments.transition, 'a V2 transition moves by targetStatus', JSON.stringify(calls()));
      check(!calls().some(x => /getTransitions/.test(x.call || '')), 'and never asks for getTransitionsForJiraIssue');
      reset();
      out = await jd.session(opts('v2'), api => jd.transitionTo(api, 'KB-9', 'Start work'));
      trs = callsOf('transitionJiraIssue');
      check(out.done === 'Start work' && trs.length === 2 && trs[1].arguments.transition.name === 'Start work', 'a transition\'s own name works too (targetStatus, then transition by name)', JSON.stringify(trs));
      reset();
      out = await jd.session(opts('v2'), api => jd.transitionTo(api, 'KB-9', 'To Do'));
      check(out.already === true && !callsOf('transitionJiraIssue').length, 'an issue already in the status is { already }, with no transition', JSON.stringify(out));
      reset();
      out = await jd.session(opts('v2'), api => jd.transitionTo(api, 'KB-9', 'Nowhere'));
      check(out.missing && out.available.join() === 'Start work,Send to review' && callsOf('executeRead')[0].arguments.name === 'listJiraIssueTransitions', 'no such status: { missing, available }, the list read through executeRead listJiraIssueTransitions', JSON.stringify(out));
      reset();
      out = await jd.session(opts('v2bare'), api => jd.transitionTo(api, 'KB-9', 'Nowhere'));
      check(out.missing && Array.isArray(out.available) && /No transition/.test(out.reason || ''), 'with no executeRead it is still { missing }, with the server\'s reason', JSON.stringify(out));
      reset();
      out = await jd.session(opts('v2'), api => jd.transitionTo(api, 'KB-9', 'In Progress', { dryRun: true }));
      check(out.would && out.would.targetStatus.name === 'In Progress' && out.via === 'Start work' && !callsOf('transitionJiraIssue').length, 'a dry run finds the transition and performs nothing', JSON.stringify(out));
      reset();
      out = await jd.session(opts('ok'), api => jd.transitionTo(api, 'KB-9', 'In Progress', { dryRun: true }));
      check(out.would && out.would.transition.id === '21' && !callsOf('transitionJiraIssue').length, 'V1 dry run: the transition id from getTransitionsForJiraIssue', JSON.stringify(out));

      // The launcher's own steps, end to end, on a V2 server.
      reset();
      const rd = path.join(tmp, 'run-v2');
      fs.mkdirSync(rd, { recursive: true });
      fs.writeFileSync(path.join(rd, 'resolved-config.json'), JSON.stringify({ project: { repo }, tracker: { provider: 'jira', mcp_server: 'jira-v2', site: 'kotabuku.atlassian.net', states: { claimed: 'In Progress', pr_open: 'In Review' } } }));
      fs.writeFileSync(path.join(rd, 'task.json'), JSON.stringify({ key: 'KB-9', scheduled: true, scheduler_label: 'scheduled' }));
      const td = require('../ticket-direct');
      const st = await td.run(rd, 'start', { timeoutMs: 5000 });
      const cl = await td.run(rd, 'claimed', { timeoutMs: 5000 });
      const en = await td.run(rd, 'end', { timeoutMs: 5000, status: 'pr_opened' });
      const tt = fs.existsSync(path.join(rd, 'ticket.txt')) ? fs.readFileSync(path.join(rd, 'ticket.txt'), 'utf8') : '';
      check(st.ok && st.picked_up === true && /Story points: 3/.test(tt) && /Link: is blocked by KB-2/.test(tt), 'ticket-direct start on V2 writes ticket.txt and swaps the label', JSON.stringify(st));
      check(cl.ok && /moved to In Progress/.test(cl.claimed) && en.ok && /labelled conveyor-pr-open; moved to In Review/.test(en.end), 'claimed and end transition by targetStatus and relabel', JSON.stringify([cl, en]));
      check(callsOf('editJiraIssue').map(x => x.arguments.fields[0].value.join()).join(' | ') === 'conveyor-running | conveyor-pr-open', 'the label edits keep only what Conveyor changes', JSON.stringify(callsOf('editJiraIssue')));

      // A run started by hand, whose config names its Jira server only in run.mcp_servers: labelled too,
      // and its end swaps conveyor-running for conveyor-needs-help.
      reset();
      const rh = path.join(tmp, 'run-v2-hand');
      fs.mkdirSync(rh, { recursive: true });
      fs.writeFileSync(path.join(rh, 'resolved-config.json'), JSON.stringify({ project: { repo }, run: { mcp_servers: ['GitLab', 'jira-v2'] }, tracker: { provider: 'jira', site: 'kotabuku.atlassian.net', states: {} } }));
      fs.writeFileSync(path.join(rh, 'task.json'), JSON.stringify({ key: 'KB-9' }));
      const hs = await td.run(rh, 'start', { timeoutMs: 5000 });
      const he = await td.run(rh, 'end', { timeoutMs: 5000, status: 'needs_help' });
      check(hs.ok && hs.server === 'jira-v2' && hs.picked_up === null && hs.labelled === true, 'with no tracker.mcp_server, the one Jira server in run.mcp_servers is used; a hand-started run is labelled, not picked up', JSON.stringify(hs));
      check(he.ok && /labelled conveyor-needs-help/.test(he.end) && callsOf('editJiraIssue').map(x => x.arguments.fields[0].value.join()).join(' | ') === 'scheduled,conveyor-running | scheduled,conveyor-needs-help',
        'its end swaps conveyor-running for conveyor-needs-help, leaving the other labels', JSON.stringify([he, callsOf('editJiraIssue')]));
      // The final label an earlier run left is replaced, not added to.
      const edits = [];
      const stub = { session: async (o, fn) => fn({}), editLabels: async (api, key, change) => { edits.push(change); return { changed: true }; } };
      await td.run(rh, 'end', { direct: stub, status: 'needs_help' });
      await td.run(rh, 'end', { direct: stub, status: 'pr_opened' });
      check(edits[0].add.join() === 'conveyor-needs-help' && edits[0].remove.includes('conveyor-pr-open') && edits[0].remove.includes('conveyor-running')
        && edits[1].add.join() === 'conveyor-pr-open' && edits[1].remove.includes('conveyor-needs-help') && !edits.some(e => e.remove.includes('scheduled')),
        'an end removes the other final label too; a hand-started run never removes the scheduler label', JSON.stringify(edits));
    }

    process.env.CONVEYOR2_CLAUDE = saved.c;
    if (saved.d === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved.d;
    delete process.env.FAKE_SEARCH_ANSWER;
  }

  console.log('\na plan waiting for approval gives its slot back after approval_ttl_hours');
  {
    fs.writeFileSync(cfgFile, goodCfg.replace(/count: \d+/, 'count: 6'));
    const runsm = require('../runs');
    const cfgm = require('../../engine/lib/config');
    const slotState = () => JSON.parse(execFileSync(process.execPath, [path.join(__dirname, '..', '..', 'engine', 'lib', 'slots.js'), 'status', '--repo', repo], { encoding: 'utf8', env: { ...process.env, ...env } })).slots;
    const dirOf = id => path.join(HOME, 'runs', fs.readdirSync(path.join(HOME, 'runs'))[0], id);
    const H = 3600000;
    check(cfgm.withDefaults({ scm: { provider: 'github', base: 'main' } }, repo).stages.plan.approval_ttl_hours === 24, 'approval_ttl_hours defaults to 24');
    check(cfgm.problems(cfgm.withDefaults({ scm: { provider: 'github', base: 'main' }, stages: { test: { command: 'x' }, plan: { approval_ttl_hours: -1 } } }, repo)).some(p => /approval_ttl_hours/.test(p)), 'a negative approval_ttl_hours is a config problem');

    const g1 = runsm.start({ repo, task: 'gate a plan that nobody approves' });
    const d1 = await waitDone(g1.id);
    check(d1 && d1.outcome.status === 'waiting_plan_approval' && !d1.slot_released && /freed after 24h unless approved/.test(d1.slot_note || ''), 'a waiting plan keeps its slot, and the note says for how long', JSON.stringify(d1));
    let r = await c.call('conveyor_status');
    check(new RegExp(`slot:    ${d1.slot} .*held \\d+ min, freed in 2[34]h \\d+m unless approved`).test(r.text), 'conveyor_status shows how long the slot has been held and when it is freed', r.text);
    check(new RegExp(`Slots held \\(shop[^)]*\\): .*${d1.slot} ${d1.key} for \\d+ min`).test(r.text), 'conveyor_status lists the project\'s held slots with their age', r.text.slice(0, 600));

    check(runsm.expireApprovals({ now: Date.now() + 23 * H }).length === 0, 'before approval_ttl_hours nothing is freed');
    const rcFile = path.join(dirOf(g1.id), 'resolved-config.json');
    const rc = JSON.parse(fs.readFileSync(rcFile, 'utf8'));
    fs.writeFileSync(rcFile, JSON.stringify({ ...rc, stages: { ...rc.stages, plan: { ...rc.stages.plan, approval_ttl_hours: 0 } } }));
    check(runsm.expireApprovals({ now: Date.now() + 1000 * H }).length === 0, 'approval_ttl_hours: 0 keeps the slot forever');
    fs.writeFileSync(rcFile, JSON.stringify(rc));

    const done = runsm.expireApprovals({ now: Date.now() + 25 * H });
    const after = runJson(g1.id);
    check(done.length === 1 && done[0].released && after.slot_released === true && after.approval_expired_at && /freed after 24h waiting for plan approval; approving it claims a slot again/.test(after.slot_note), 'after approval_ttl_hours the slot is freed and the run\'s slot note says so', JSON.stringify(after));
    check(slotState().find(x => x.slot === d1.slot).status === 'free', 'the slot is free in the slot manager');
    check(runsm.expireApprovals({ now: Date.now() + 50 * H }).length === 0, 'an expired wait is handled once');
    r = await c.call('conveyor_status', { run_id: g1.id });
    check(/freed after 24h waiting for plan approval/.test(r.text), 'conveyor_status shows the freed slot', r.text);
    r = await c.call('conveyor_approve_plan', { run_id: g1.id });
    const a1 = await waitDone(runId(r.text));
    check(a1 && a1.outcome.status === 'pr_opened' && a1.key === d1.key && a1.slot_released, 'approving it later claims a slot again and goes on to a PR', JSON.stringify(a1));

    const g2 = runsm.start({ repo, task: 'gate a plan whose slot has work in it' });
    const d2 = await waitDone(g2.id);
    const ws2 = JSON.parse(fs.readFileSync(path.join(dirOf(g2.id), 'journal.json'), 'utf8')).workspace;
    fs.appendFileSync(path.join(ws2.path, 'package.json'), '\n');
    runsm.expireApprovals({ now: Date.now() + 25 * H });
    const after2 = runJson(g2.id);
    check(!after2.slot_released && /kept .* after 24h waiting for plan approval: it has uncommitted changes/.test(after2.slot_note) && slotState().find(x => x.slot === d2.slot).status === 'claimed', 'a slot with work in it is kept, with the reason in the slot note', JSON.stringify(after2));
    fs.writeFileSync(cfgFile, goodCfg);
  }

  console.log('\nan interrupted run continues from its last completed stage');
  {
    fs.writeFileSync(cfgFile, goodCfg.replace(/count: \d+/, 'count: 10').replace(/provider: none/, 'provider: jira'));
    Object.assign(process.env, env);
    const runsm = require('../runs');
    const dirOf = id => path.join(HOME, 'runs', fs.readdirSync(path.join(HOME, 'runs')).filter(x => x !== 'tickets')[0], id);
    const readJ = (id, f) => JSON.parse(fs.readFileSync(path.join(dirOf(id), f), 'utf8'));
    const remoteFile = (branch, f) => { try { return execFileSync('git', ['show', `${branch}:${f}`], { cwd: remote, encoding: 'utf8' }); } catch { return null; } };
    fs.writeFileSync(path.join(HOME, 'fake-modes.json'), JSON.stringify({ 'KB-77': 'halfway', 'KB-78': 'halfway', 'KB-79': 'limit' }));

    // conveyor_start on a ticket whose last run was interrupted resumes it by default.
    let r = await c.call('conveyor_start', { task: 'KB-77' });
    const h1 = runId(r.text);
    const dh1 = await waitDone(h1);
    check(dh1 && dh1.state === 'interrupted' && !dh1.slot_released, 'a run that stops half-way (work uncommitted) is interrupted and keeps its slot', JSON.stringify(dh1));
    check(Object.keys(readJ(h1, 'journal.json').checkpoints || {}).join() === 'CLASSIFY,PLAN', 'it recorded a checkpoint for each completed stage', JSON.stringify(readJ(h1, 'journal.json').checkpoints));
    r = await c.call('conveyor_status', { run_id: h1 });
    check(/resume:  conveyor_resume /.test(r.text), 'conveyor_status says how to resume it', r.text);
    r = await c.call('conveyor_start', { task: 'KB-77' });
    const h2 = runId(r.text);
    check(!r.isError && /Resuming KB-77/.test(r.text) && new RegExp(`last run ${h1} stopped at CLAIMED|last run ${h1} stopped`).test(r.text), 'conveyor_start on that ticket resumes the interrupted run instead of starting over', r.text);
    const dh2 = await waitDone(h2);
    const res2 = readJ(h2, 'fake-resume.json');
    check(dh2 && dh2.outcome.status === 'pr_opened' && dh2.resume_of === h1 && dh2.slot === dh1.slot, 'the resumed run takes the same slot to a PR', JSON.stringify(dh2));
    check(res2.resume_at === 'IMPLEMENT' && res2.kept.join() === 'CLASSIFY,PLAN' && res2.from === h1, 'it skips the completed stages and starts at the first one left (IMPLEMENT)', JSON.stringify(res2));
    check(res2.copied.includes('plan.json') && fs.existsSync(path.join(dirOf(h2), 'plan.json')) && readJ(h2, 'journal.json').plan, 'the plan is carried over, not made again', JSON.stringify(res2.copied));
    const aw = readJ(h2, 'journal.json').adopted_work;
    check(aw && aw.committed && aw.from_run === h1, 'the uncommitted work it left in the slot is adopted as its own checkpoint commit, not blocked on', JSON.stringify(aw));
    check(remoteFile(dh2.branch, 'KB-77.txt') !== null && /conveyor: KB-77 checkpoint/.test(execFileSync('git', ['log', '--format=%s', dh2.branch], { cwd: remote, encoding: 'utf8' })), 'the adopted work reaches the remote branch', dh2.branch);
    r = await c.call('conveyor_status', { run_id: h2 });
    check(new RegExp(`resumed: from ${h1} at IMPLEMENT`).test(r.text), 'conveyor_status shows the lineage: resumed from <id> at <stage>', r.text);
    r = await c.call('conveyor_status', { run_id: h1 });
    check(new RegExp(`continued: as run ${h2}`).test(r.text), 'and the earlier run shows which run continued it', r.text);
    r = await c.call('conveyor_start', { task: 'KB-77' });
    const h3 = runId(r.text);
    check(!/Resuming/.test(r.text) && /classified and planned before: this run reuses that plan/.test(r.text), 'a ticket whose last run finished starts a new run, which reuses its plan', r.text);
    await waitDone(h3);
    const res3a = readJ(h3, 'fake-resume.json');
    const t3 = readJ(h3, 'task.json');
    check(t3.reuse === 'ticket' && !t3.resume_of && res3a.resume_at === 'IMPLEMENT' && res3a.kept.join() === 'CLASSIFY,PLAN' && fs.existsSync(path.join(dirOf(h3), 'plan.json')),
      'from the ticket journal: classification and plan kept, no classify or planner, starts at IMPLEMENT', JSON.stringify({ t3, res3a }));
    r = await c.call('conveyor_status', { run_id: h3 });
    check(/reuses: CLASSIFY \+ PLAN of KB-77/.test(r.text), 'conveyor_status says what it reused', r.text);
    r = await c.call('conveyor_start', { task: 'KB-77', fresh: true });
    const h4 = runId(r.text);
    await waitDone(h4);
    check(!readJ(h4, 'task.json').reuse && !fs.existsSync(path.join(dirOf(h4), 'fake-resume.json')), 'fresh: true plans again from scratch', JSON.stringify(readJ(h4, 'task.json')));

    // fresh: true starts over; conveyor_resume continues an explicit run.
    r = await c.call('conveyor_start', { task: 'KB-78' });
    const k1 = runId(r.text); await waitDone(k1);
    fs.writeFileSync(path.join(HOME, 'fake-modes.json'), JSON.stringify({ 'KB-78': 'pr', 'KB-79': 'limit' }));
    r = await c.call('conveyor_resume', { run_id: h1 });
    check(r.isError && /cannot be resumed: it finished|already continued|not the latest/.test(r.text), 'conveyor_resume refuses a run that was already continued', r.text);
    r = await c.call('conveyor_resume', { run_id: k1 });
    const k2 = runId(r.text);
    check(!r.isError && /Resuming KB-78 as run/.test(r.text), 'conveyor_resume continues a named interrupted run', r.text);
    const dk2 = await waitDone(k2);
    check(dk2 && dk2.outcome.status === 'pr_opened' && readJ(k2, 'fake-resume.json').resume_at === 'IMPLEMENT', 'and it goes on from IMPLEMENT to a PR', JSON.stringify(dk2 && dk2.outcome));
    r = await c.call('conveyor_resume', { run_id: k2 });
    check(r.isError && /it finished \(pr_opened\)/.test(r.text), 'a finished run cannot be resumed', r.text);

    // A usage limit: interrupted with retry_after, resumed by itself once it resets.
    const resetAt = Math.floor(Date.now() / 1000) + 3600;
    process.env.FAKE_LIMIT_TEXT = `Claude AI usage limit reached|${resetAt}`;
    const lim = runsm.start({ repo, task: 'KB-79' });
    const dl = await waitDone(lim.id);
    check(dl && dl.state === 'interrupted' && dl.outcome.reason === 'usage_limit' && dl.outcome.retry_after === new Date(resetAt * 1000 + 120000).toISOString(),
      'a run stopped by a usage limit is interrupted with retry_after (the reset time + 2 min)', JSON.stringify(dl && dl.outcome));
    delete process.env.FAKE_LIMIT_TEXT;
    r = await c.call('conveyor_status', { run_id: lim.id });
    check(/resumes: by itself after /.test(r.text), 'conveyor_status says when it resumes by itself', r.text);
    let ar = runsm.autoResume({ now: resetAt * 1000 });
    check(ar.some(x => x.id === lim.id && x.waiting_until) && !ar.some(x => x.resumed_as), 'before retry_after it waits', JSON.stringify(ar));
    ar = runsm.autoResume({ now: resetAt * 1000 + 121000 });
    const lr = ar.find(x => x.id === lim.id);
    check(lr && lr.resumed_as && lr.reason === 'usage_limit', 'after retry_after it is resumed automatically', JSON.stringify(ar));
    const dl2 = await waitDone(lr.resumed_as);
    const res3 = readJ(lr.resumed_as, 'fake-resume.json');
    check(dl2 && dl2.outcome.status === 'pr_opened' && res3.resume_at === 'TESTS' && res3.kept.join() === 'CLASSIFY,PLAN,IMPLEMENT', 'it continues after IMPLEMENT (TESTS) to a PR', JSON.stringify(res3));
    check(runsm.autoResume({ now: resetAt * 1000 + 999999 }).every(x => !x.resumed_as), 'and is not resumed twice');

    // A scheduled run that was interrupted is resumed by the scheduler's next poll.
    const sch = require('../scheduler');
    const sc1 = runsm.start({ repo, task: 'halfway through a scheduled ticket', scheduled: { label: 'scheduled' } });
    const ds1 = await waitDone(sc1.id);
    check(ds1 && ds1.state === 'interrupted', 'a scheduled run stops half-way', JSON.stringify(ds1 && ds1.outcome));
    const group = { label: 'scheduled', status: 'To Do', interval_min: 15, max_parallel: 3, route_prefix: 'repo-', repos: { shop: repo } };
    const sent = [];
    const pres = await sch.tickGroup('resume-test', group, { find: async () => ({ tickets: [] }), force: true, notify: m => { sent.push(m); return true; } });
    const again = runsm.allRuns().find(x => x.resume_of === sc1.id);
    check(again && pres.resumed && pres.resumed.length === 1 && /resumed run/.test(pres.resumed[0]) && sent.some(m => /resumed/.test(m.title)), 'the scheduler resumes the interrupted scheduled run on its next poll', JSON.stringify(pres));
    const ds2 = again && await waitDone(again.id);
    check(ds2 && ds2.outcome.status === 'pr_opened' && readJ(again.id, 'task.json').scheduled === true && readJ(again.id, 'task.json').resume_reason === 'scheduled_interrupted' &&
      readJ(again.id, 'resolved-config.json').stages.plan.approval === 'auto', 'it stays a scheduled run (no plan gate) and goes on to a PR', JSON.stringify(ds2 && ds2.outcome));
    check(/Scheduler resumed:/.test(sch.describe(pres)), 'the poll result says what it resumed', sch.describe(pres));
    try { fs.unlinkSync(path.join(HOME, 'scheduler.json')); } catch { }
    fs.unlinkSync(path.join(HOME, 'fake-modes.json'));
    fs.writeFileSync(cfgFile, goodCfg);
  }

  console.log('\nthe STOP file is enforced by code');
  {
    Object.assign(process.env, env, { CONVEYOR2_STOP_GRACE_MS: '1500', CONVEYOR2_STOP_POLL_MS: '300' });
    const runsm = require('../runs');
    const stopPath = path.join(repo, '.conveyor', 'STOP');
    const dirOf = id => path.join(HOME, 'runs', fs.readdirSync(path.join(HOME, 'runs')).filter(x => x !== 'tickets')[0], id);
    const readJ = (id, f) => JSON.parse(fs.readFileSync(path.join(dirOf(id), f), 'utf8'));
    const onRemote = b => { try { execFileSync('git', ['rev-parse', '--verify', '-q', b], { cwd: remote, encoding: 'utf8' }); return true; } catch { return false; } };

    // STOP dropped mid-run (after PLAN): the next stage is refused, the run ends stopped, keeps its slot, pushes nothing.
    const m1 = runsm.start({ repo, task: 'stopmid: export orders' });
    const d1 = await waitDone(m1.id);
    check(readJ(m1.id, 'fake-stop.json').set_stage_exit === 4, 'journal.js set stage refuses the next stage while STOP exists (exit 4)', JSON.stringify(readJ(m1.id, 'fake-stop.json')));
    check(d1 && d1.state === 'interrupted' && d1.outcome.reason === 'stopped' && /STOP file/.test(d1.outcome.summary) && !d1.slot_released,
      'the run ends interrupted / stopped and keeps its slot', JSON.stringify(d1 && d1.outcome));
    check(Object.keys(readJ(m1.id, 'journal.json').checkpoints).join() === 'CLASSIFY,PLAN' && !onRemote(m1.branch),
      'it did no IMPLEMENT work (no checkpoint for it; the PLAN checkpoint already named IMPLEMENT as the next stage), kept its CLASSIFY and PLAN checkpoints, and pushed nothing', readJ(m1.id, 'journal.json').stage);
    let r = await c.call('conveyor_resume', { run_id: m1.id });
    check(r.isError && /STOP file is present/.test(r.text), 'conveyor_resume refuses while the STOP file is there', r.text);
    r = await c.call('conveyor_start', { task: 'anything new' });
    check(r.isError && /STOP file is present/.test(r.text), 'and so does conveyor_start', r.text);
    check(runsm.autoResume({ now: Date.now() }).every(x => !x.resumed_as), 'nothing resumes by itself while it is there');

    // Deleting STOP lets a resume continue from the last checkpoint to a PR.
    fs.unlinkSync(stopPath);
    r = await c.call('conveyor_resume', { run_id: m1.id });
    const m2 = runId(r.text);
    const d2 = await waitDone(m2);
    check(!r.isError && d2 && d2.outcome.status === 'pr_opened' && readJ(m2, 'fake-resume.json').resume_at === 'IMPLEMENT',
      'with STOP deleted, conveyor_resume continues at IMPLEMENT (no re-plan) to a PR', JSON.stringify({ text: r.text, out: d2 && d2.outcome }));

    // A run that ignores the refusal is ended by the launcher before it can push.
    const m3 = runsm.start({ repo, task: 'stopignore: export invoices' });
    const d3 = await waitDone(m3.id);
    check(d3 && d3.state === 'interrupted' && d3.outcome.reason === 'stopped' && /ended it after the grace period/.test(d3.outcome.summary),
      'a run that ignores STOP is ended by the launcher after the grace period, recorded stopped', JSON.stringify(d3 && d3.outcome));
    check(!onRemote(m3.branch) && !d3.slot_released, 'it pushed nothing and keeps its slot (resumable)', m3.branch);
    fs.unlinkSync(stopPath);
    delete process.env.CONVEYOR2_STOP_GRACE_MS; delete process.env.CONVEYOR2_STOP_POLL_MS;
  }

  console.log('\nlauncher died without reporting');
  {
    process.env.CONVEYOR2_HOME = HOME;
    const runsm = require('../runs');
    // Every launcher of the runs above recorded when it started, so a reused pid can be told apart.
    const launched = runsm.allRuns().filter(x => x.launcher_pid);
    check(launched.length && launched.every(x => x.launcher_started_at), 'the launcher records launcher_started_at', JSON.stringify(launched.map(x => [x.id, x.launcher_started_at])));
    check(launched.every(x => fs.existsSync(path.join(x.dir, 'launcher.alive'))), 'the launcher keeps a heartbeat file for the panel');

    // A pid that is certainly dead: a process that has exited.
    const gone = spawn(process.execPath, ['-e', '0']);
    await new Promise(res => gone.on('exit', res));
    const deadPid = gone.pid;
    const meStarted = new Date(Date.now() - process.uptime() * 1000).toISOString();
    const pdir = path.join(HOME, 'runs', 'ghosts');
    const ghost = (id, run, journal = {}) => {
      const dir = path.join(pdir, id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ id, key: `GH-${id.length}${id.charCodeAt(0)}`, repo, project: 'ghosts', started_at: meStarted, ...run }));
      fs.writeFileSync(path.join(dir, 'journal.json'), JSON.stringify(journal));
      return dir;
    };
    const disk = id => JSON.parse(fs.readFileSync(path.join(pdir, id, 'run.json'), 'utf8'));
    const cur = id => runsm.current(runsm.findRun(id));

    ghost('dead', { state: 'running', launcher_pid: deadPid, started_at: '2026-12-11T14:40:16Z', slot: null }, { stage: 'REVIEW', workspace: { slot: 'slot-1' } });
    let v = cur('dead'), d = disk('dead');
    check(v.state === 'interrupted' && v.stage === 'REVIEW', 'a running run whose launcher pid is dead reads as interrupted at its last stage', JSON.stringify(v));
    check(d.state === 'interrupted' && d.finished_at && d.outcome.status === 'interrupted' && d.outcome.reason === 'launcher_died' &&
      /launcher \(pid \d+\) stopped without reporting an outcome \(last stage: REVIEW\)/.test(d.outcome.summary), 'and is written back to run.json with finished_at and an outcome saying the launcher died', JSON.stringify(d));
    check(d.slot === 'slot-1' && d.slot_released === false && /kept slot-1/.test(d.slot_note), 'its slot is kept, not freed (work may be in it)', JSON.stringify(d));
    check(runsm.whyNotResumable(v, 'explicit') === null && runsm.whyNotResumable(v, 'start') === null, 'and it can be resumed from its last stage');
    const before = fs.readFileSync(path.join(pdir, 'dead', 'run.json'), 'utf8');
    cur('dead');
    check(fs.readFileSync(path.join(pdir, 'dead', 'run.json'), 'utf8') === before, 'a second read changes nothing');

    // conveyor_resume only: suite — a finished run with a PR can re-run its suite; nothing else can.
    const fin = (status, pr) => ({ state: 'finished', outcome: { status, ...(pr ? { pr_url: 'https://x/pr/1' } : {}) } });
    check(runsm.whyNotResumable(fin('needs_help', true), 'explicit') && runsm.whyNotResumable(fin('needs_help', true), 'suite') === null
      && runsm.whyNotResumable(fin('pr_opened', true), 'suite') === null, 'a needs_help or pr_opened run with a PR: not resumable, but its suite can re-run');
    check(/no PR/.test(runsm.whyNotResumable(fin('needs_help', false), 'suite') || '') && /needs_help or pr_opened/.test(runsm.whyNotResumable(fin('blocked', true), 'suite') || '')
      && /still running/.test(runsm.whyNotResumable({ state: 'running' }, 'suite') || ''), 'suite only refuses a run without a PR, a blocked one, a running one');
    let badOnly = ''; try { runsm.resume('dead', { only: 'review' }); } catch (e) { badOnly = e.message; }
    check(/only must be "suite" or "conflicts"/.test(badOnly), 'only accepts suite or conflicts and nothing else', badOnly);

    ghost('live', { state: 'running', launcher_pid: process.pid, launcher_started_at: meStarted });
    check(cur('live').state === 'running' && disk('live').state === 'running', 'a run whose launcher pid is alive (same start time) stays running');
    ghost('liveold', { state: 'running', launcher_pid: process.pid });
    check(cur('liveold').state === 'running' && !disk('liveold').outcome, 'a run without launcher_started_at stays running while its pid started with it');

    ghost('reused', { state: 'running', launcher_pid: process.pid, launcher_started_at: '2026-12-01T00:00:00Z' });
    check(cur('reused').state === 'interrupted' && disk('reused').outcome.reason === 'launcher_died', 'a pid reused by a newer process (start time differs) does not keep the run alive');
    ghost('reusedold', { state: 'running', launcher_pid: process.pid, started_at: '2026-12-01T00:00:00Z' });
    check(cur('reusedold').state === 'interrupted', 'without launcher_started_at, a pid that started long after the run is a reused one');

    ghost('claudeup', { state: 'running', launcher_pid: deadPid, claude_pid: process.pid });
    check(cur('claudeup').state === 'running' && disk('claudeup').state === 'running', 'a dead launcher whose claude is still working is not marked interrupted');

    ghost('shipped', { state: 'running', launcher_pid: deadPid }, { stage: 'SHIP', outcome: { status: 'pr_opened', summary: 'MR opened', pr_url: 'https://x/mr/1' } });
    d = (cur('shipped'), disk('shipped'));
    check(d.state === 'finished' && d.outcome.status === 'pr_opened' && d.outcome.pr_url && /stopped before recording/.test(d.outcome.launcher_note), 'an outcome the run itself recorded is kept (finished, not interrupted)', JSON.stringify(d));

    ghost('newborn', { state: 'starting', started_at: new Date().toISOString() });
    check(cur('newborn').state === 'starting', 'a run just started, before its launcher wrote a pid, is left alone');
    ghost('stillborn', { state: 'starting', started_at: new Date(Date.now() - 10 * 60000).toISOString() });
    check(cur('stillborn').state === 'interrupted', 'one with no launcher pid after minutes is interrupted');

    r = await c.call('conveyor_status', {});
    check(!/dead[\s\S]*REVIEW[\s\S]*running/.test(r.text) && runsm.allRuns().map(runsm.current).filter(x => x.state === 'running').every(x => ['live', 'liveold', 'claudeup'].includes(x.id)),
      'conveyor_status and every reader see only the live runs as running', r.text);
    fs.rmSync(pdir, { recursive: true, force: true });
  }

  c.close();
  try { g(['worktree', 'prune'], repo); } catch { }
  await sleep(300);
  if (!process.env.KEEP_TMP) try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { }
  console.log(`\n  ${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
