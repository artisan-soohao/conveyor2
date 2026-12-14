#!/usr/bin/env node
'use strict';
/*
 * The pipeline runner (runner.pipeline): routing, the journal handoff at REVIEW, and
 * REVIEW ⇄ fix + SUITE driven by code with a stubbed review agent and fix agent.
 * Run: node mcp/test/pipeline.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
// Conveyor's home (settings.json) for these tests only, never the user's.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor2-pipe-home-'));
process.env.CONVEYOR2_HOME = HOME;
const SETTINGS = path.join(HOME, 'settings.json');
const setSettings = s => (s ? fs.writeFileSync(SETTINGS, JSON.stringify(s)) : fs.rmSync(SETTINGS, { force: true }));
const pipeline = require('../pipeline');

let pass = 0, fail = 0;
const check = (cond, label, extra) => { if (cond) { pass++; console.log(`  ok    ${label}`); } else { fail++; console.log(`  FAIL  ${label}${extra !== undefined ? ' — ' + String(typeof extra === 'string' ? extra : JSON.stringify(extra)).slice(0, 800) : ''}`); } };
const ENGINE_DIR = path.join(__dirname, '..', '..', 'engine');
const JOURNAL = path.join(ENGINE_DIR, 'skills', 'run', 'lib', 'journal.js');
const REVIEW_FAKE = path.join(ENGINE_DIR, 'review', 'test', 'fake-claude.js');
const AGENT_FAKE = path.join(__dirname, 'fake-agent.js');
const g = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'));

// ---------- route ----------
console.log('route');
const r = pipeline.route([
  { id: 'F1', kind: 'finding', file: 'app/Foo.php' },
  { id: 'F2', kind: 'finding', file: 'tests/Feature/FooTest.php' },
  { id: 'G1', kind: 'goal', evidence: 'harness: ran php artisan test --filter=t: failed. ...' },
  { id: 'G2', kind: 'goal', evidence: 'harness: claimed test "t" was never run.' },
  { id: 'G3', kind: 'goal', evidence: 'auditor rejected the proof: asserts nothing' },
  { id: 'G4', kind: 'goal', evidence: 'harness: test "t" was run but did not pass.' },
  { id: 'G5', kind: 'goal', evidence: 'harness: t passes on base: ..., so it does not prove the change.' },
]);
check(JSON.stringify(r.implementer.map(b => b.id)) === '["F1","G1","G4"]', 'source finding and failing goal tests go to the implementer', r.implementer.map(b => b.id));
check(JSON.stringify(r.test_author.map(b => b.id)) === '["F2","G2","G3","G5"]', 'test findings, missing/unrun/rejected/base-green proofs go to the test author', r.test_author.map(b => b.id));

// ---------- a project, its remote, a slot ----------
function setup(name, extraCfg = {}, { noTests = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `conveyor2-pipe-${name}-`));
  const remote = path.join(tmp, 'remote.git');
  g(['init', '-q', '--bare', '-b', 'main', remote], tmp);
  const slot = path.join(tmp, 'slot');
  fs.mkdirSync(slot);
  g(['init', '-q', '-b', 'main'], slot); g(['config', 'user.email', 't@t'], slot); g(['config', 'user.name', 't'], slot);
  g(['config', 'core.autocrlf', 'false'], slot);
  fs.writeFileSync(path.join(slot, 'f.js'), 'a\n'); g(['add', '.'], slot); g(['commit', '-qm', 'base'], slot);
  g(['remote', 'add', 'origin', remote], slot); g(['push', '-q', 'origin', 'main'], slot); g(['fetch', '-q', 'origin'], slot);
  g(['checkout', '-qb', 'conveyor/kb-9'], slot);
  fs.writeFileSync(path.join(slot, 'f.js'), 'b\n');
  // the task's own test: the suite step runs only test files the branch adds or changes
  if (!noTests) { fs.mkdirSync(path.join(slot, 'test')); fs.writeFileSync(path.join(slot, 'test', 'f.test.js'), 'ok\n'); }
  g(['add', '-A'], slot); g(['commit', '-qm', 'conveyor: KB-9 implement'], slot);
  const runDir = path.join(tmp, 'run'); fs.mkdirSync(runDir);
  const cfg = { project: { repo: slot }, limits: { stop_file: '.conveyor/STOP' }, store: { runs: path.join(tmp, 'runs') },
    scm: { remote: 'origin', base: 'main' }, agents: { models: { implementer: 'sonnet', test_author: 'sonnet' } },
    stages: { review: { max_fix_loops: 2, skill: null }, test: { command: 'node -e "process.exit(0)"', cwd: '.', infra_signatures: ['ECONNREFUSED'] } },
    ...extraCfg };
  fs.writeFileSync(path.join(runDir, 'resolved-config.json'), JSON.stringify(cfg));
  fs.writeFileSync(path.join(runDir, 'task.json'), JSON.stringify({ key: 'KB-9', branch: 'conveyor/kb-9' }));
  fs.writeFileSync(path.join(runDir, 'journal.json'), JSON.stringify({ stage: 'GOALS', workspace: { slot: 'slot-1', path: slot, branch: 'conveyor/kb-9' },
    checkpoints: { TESTS: { uncovered: [] } } }));
  fs.writeFileSync(path.join(runDir, 'goals.json'), JSON.stringify({ goals: [{ id: 'G1', claim: 'x', proof: { type: 'test', detail: 'test_x' } }] }));
  execFileSync(process.execPath, [path.join(ENGINE_DIR, 'review', 'engine.js'), 'goals', '--repo', slot, '--ticket', 'KB-9', '--file', path.join(runDir, 'goals.json')], { stdio: 'ignore' });
  return { tmp, slot, runDir, cfg };
}
const PASSING = [{ command: 'node --test --test-name-pattern=test_x', output: '# pass 1\n# fail 0' }];
const UNPROVEN = { verifier: { bash: [], out: { items: [{ id: 'G1', status: 'unproven', evidence: 'no test yet' }] } } };
const PROVEN = { verifier: { bash: PASSING, out: { items: [{ id: 'G1', status: 'proven', evidence: 'ran', test_ref: 'test_x' }] } },
  auditor: { out: { audits: [{ id: 'G1', verdict: 'accept', reason: 'ok' }] } } };

async function runPipeline(s, scripts, opts = {}) {
  const script = path.join(s.tmp, 'review-script.json');
  const next = path.join(s.tmp, 'review-next.json');
  fs.writeFileSync(script, JSON.stringify(scripts[0]));
  fs.writeFileSync(next, JSON.stringify(scripts[1] || scripts[0]));
  const agentLog = path.join(s.tmp, 'agents.jsonl');
  const env = { ...process.env, CONVEYOR2_RUN_DIR: s.runDir, CONVEYOR2_PIPELINE: '1', CONVEYOR_REVIEW_CLAUDE: REVIEW_FAKE,
    CONVEYOR_REVIEW_TEST_CMD: 'node --test', FAKE_CLAUDE_SCRIPT: script, FAKE_NEXT_SCRIPT: next, FAKE_AGENT_LOG: agentLog,
    ...(opts.env || {}) };
  const res = await pipeline.reviewAndSuite({ runDir: s.runDir, cfg: s.cfg, engineDir: ENGINE_DIR, claude: AGENT_FAKE, env,
    baseArgs: ['--plugin-dir', ENGINE_DIR], key: 'KB-9', onChild: () => {}, stopped: () => !!opts.stopped, detectLimit: () => null });
  const agents = fs.existsSync(agentLog) ? fs.readFileSync(agentLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  return { res, agents, j: readJson(path.join(s.runDir, 'journal.json')), out: readJson(path.join(s.runDir, 'pipeline.json')) };
}

(async () => {
  // ---------- journal handoff ----------
  console.log('journal handoff');
  {
    const s = setup('handoff');
    const J = (env, ...a) => spawnSync(process.execPath, [JOURNAL, ...a], { encoding: 'utf8', env: { ...process.env, CONVEYOR2_RUN_DIR: s.runDir, ...env } });
    const off = J({}, 'set', 'stage', 'REVIEW');
    check(off.status === 0, 'without the pipeline, entering REVIEW is ordinary', off.stderr);
    J({}, 'set', 'stage', 'GOALS');
    const h = J({ CONVEYOR2_PIPELINE: '1' }, 'checkpoint', 'GOALS');
    check(h.status === 5 && /"handoff": true/.test(h.stdout), 'checkpoint GOALS hands over (exit 5)', h.status + ' ' + h.stdout);
    const j = readJson(path.join(s.runDir, 'journal.json'));
    check(j.checkpoints.GOALS && j.stage === 'REVIEW' && j.handoff && j.handoff.at === 'REVIEW', 'GOALS recorded, stage REVIEW, handoff noted', j);
    check(J({ CONVEYOR2_PIPELINE: '1' }, 'set', 'stage', 'SUITE').status === 5, 'a resumed session entering SUITE hands over too');
    check(J({ CONVEYOR2_PIPELINE: '1', CONVEYOR2_PIPELINE_RUNNER: '1' }, 'set', 'stage', 'REVIEW').status === 0, 'the runner itself is never handed over');
    check(J({ CONVEYOR2_PIPELINE: '1' }, 'set', 'stage', 'NEEDS_HELP').status === 0, 'other stages are not affected');
  }

  // ---------- block → test author → pass → suite green ----------
  console.log('review ⇄ fix + suite');
  {
    const s = setup('green');
    const { res, agents, j, out } = await runPipeline(s, [UNPROVEN, PROVEN]);
    check(res.status === 'green', 'blocked round, one fix, then green', res);
    check(agents.length === 1 && agents[0].role === 'test_author', 'an unproven goal went to the test author, once', agents.map(a => a.role));
    const argv = (agents[0] || {}).argv || [];
    check(argv.includes('--plugin-dir') && argv.includes('--json-schema') && argv[argv.indexOf('--model') + 1] === 'sonnet', 'agent keeps the engine hooks, its model and a schema', argv);
    check(/G1/.test((agents[0] || {}).prompt || '') && /Fix ONLY/.test((agents[0] || {}).prompt || ''), 'agent prompt holds only its blockers', (agents[0] || {}).prompt);
    check(j.checkpoints.REVIEW && j.checkpoints.REVIEW.verdict === 'pass' && j.checkpoints.SUITE && j.checkpoints.SUITE.result === 'green', 'REVIEW and SUITE checkpointed by code', j.checkpoints);
    check(j.fix_loops_used === 1, 'one unit of the fix budget spent', j.fix_loops_used);
    check(fs.existsSync(path.join(s.runDir, 'review-r1.json')) && fs.existsSync(path.join(s.runDir, 'review-r2.json')) && out.review === 'review-r2.json', 'one review JSON per round; pipeline.json names the last', out);
    const dec = readJson(path.join(s.runDir, 'decisions.json'));
    check(dec.length === 1 && dec[0].by === 'test_author', 'agent decisions appended to decisions.json', dec);
    check(/fix|round 2/.test(g(['log', '-3', '--format=%s'], s.slot)), 'the fix was committed as a round', g(['log', '-3', '--format=%s'], s.slot));
    check(g(['status', '--porcelain'], s.slot) === '', 'slot left clean');
  }

  // ---------- suite scope: only the task's own tests ----------
  console.log('suite scope');
  {
    const s = setup('scope', { stages: { review: { max_fix_loops: 2 }, test: { command: 'node -e "console.log(process.argv.slice(1).join(\',\'))"' } } });
    const { res, j } = await runPipeline(s, [PROVEN]);
    const ran = fs.readFileSync(path.join(s.runDir, 'suite.out'), 'utf8');
    check(res.status === 'green' && /test\/f\.test\.js/.test(ran) && j.checkpoints.SUITE.scope === 'related'
      && JSON.stringify(j.checkpoints.SUITE.files) === '["test/f.test.js"]', 'related (default): the command gets only the branch\'s test files', { res, ran, suite: j.checkpoints.SUITE });
  }
  {
    const s = setup('scope-none', {}, { noTests: true });
    const { res } = await runPipeline(s, [PROVEN]);
    check(res.status === 'needs_help' && /no test files for this task/.test(res.reason), 'no test file on the branch: needs_help, not a green whole-suite run', res);
  }
  {
    const s = setup('scope-full', { stages: { review: { max_fix_loops: 2 }, test: { command: 'node -e "console.log(\'args:\' + process.argv.length)"', scope: 'full' } } }, { noTests: true });
    const { res, j } = await runPipeline(s, [PROVEN]);
    const ran = fs.readFileSync(path.join(s.runDir, 'suite.out'), 'utf8');
    check(res.status === 'green' && /args:1/.test(ran) && j.checkpoints.SUITE.scope === 'full', 'scope: full runs the command as configured', { res, ran });
  }

  // ---------- suite only (conveyor_resume only: suite) ----------
  {
    const s = setup('suite-only', { stages: { review: { max_fix_loops: 2 }, test: { command: 'node -e "process.exit(1)"' } } });
    const jp = path.join(s.runDir, 'journal.json');
    fs.writeFileSync(jp, JSON.stringify({ ...readJson(jp), stage: 'SUITE', suite_only: true, fix_loops_used: 2 }));
    const { res, agents } = await runPipeline(s, [PROVEN]);
    check(res.status === 'needs_help' && /suite-only re-run/.test(res.reason) && agents.length === 0 && !fs.existsSync(path.join(s.runDir, 'review-r1.json')),
      'suite only: starts at SUITE without a review, a red suite is needs_help, no agent touches the code', { res, agents: agents.length });
  }

  // ---------- out of budget ----------
  {
    const s = setup('budget', { stages: { review: { max_fix_loops: 0 }, test: { command: 'node -e "0"' } } });
    const { res, agents } = await runPipeline(s, [UNPROVEN]);
    check(res.status === 'needs_help' && /budget/.test(res.reason), 'no budget: needs_help, no agent', res);
    check(agents.length === 0, 'no fix agent called without budget');
  }

  // ---------- suite: infra and uncovered ----------
  {
    const s = setup('infra', { stages: { review: { max_fix_loops: 2 }, test: { command: 'node -e "console.log(\'ECONNREFUSED 127.0.0.1\');process.exit(1)"', infra_signatures: ['ECONNREFUSED'] } } });
    const { res, out } = await runPipeline(s, [PROVEN]);
    check(res.status === 'needs_help' && /environment/.test(res.reason) && /ECONNREFUSED/.test(out.suite_tail || ''), 'infra red suite: needs_help with its tail', out);
  }
  {
    const s = setup('uncovered');
    const jf = path.join(s.runDir, 'journal.json'); const j = readJson(jf); j.checkpoints.TESTS.uncovered = [{ criterion: 'AC2' }]; fs.writeFileSync(jf, JSON.stringify(j));
    const { res } = await runPipeline(s, [PROVEN]);
    check(res.status === 'needs_help' && /uncovered/.test(res.reason), 'green suite with uncovered criteria: needs_help', res);
  }

  // ---------- agent blocked, stop ----------
  {
    const s = setup('blocked');
    const { res } = await runPipeline(s, [UNPROVEN, PROVEN], { env: { FAKE_AGENT_OUT: JSON.stringify({ status: 'blocked', reason: 'db down' }) } });
    check(res.status === 'needs_help' && /db down/.test(res.reason), 'an agent reporting blocked ends in needs_help', res);
  }
  {
    const s = setup('stopped');
    const { res, agents } = await runPipeline(s, [UNPROVEN], { stopped: true });
    check(res.status === 'stopped' && agents.length === 0, 'STOP: nothing runs', res);
  }

  // ---------- the review switch, read live before every round ----------
  console.log('review switch');
  {
    setSettings({ review: false });
    const s = setup('review-off');
    const { res, agents, j, out } = await runPipeline(s, [UNPROVEN]);
    check(res.status === 'green' && /switched off/.test(out.review_unavailable || ''), 'review off: no review, suite runs, green with review_unavailable', out);
    check(!fs.existsSync(path.join(s.runDir, 'review-r1.json')) && agents.length === 0, 'review off: the engine and fix agents never run');
    check(j.checkpoints.REVIEW && j.checkpoints.REVIEW.verdict === 'unavailable' && j.review_unavailable && j.checkpoints.SUITE.result === 'green', 'REVIEW checkpointed unavailable, SUITE green', j.checkpoints);
    setSettings(null);
  }
  {
    setSettings({ review: false, projects: { 'shop-1': { review: true } } });
    const s = setup('review-project-on', { project: { slug: 'shop-1' } });
    const { res, out } = await runPipeline(s, [PROVEN]);
    check(res.status === 'green' && !out.review_unavailable && out.review === 'review-r1.json', "a project's own switch wins over the global one", out);
    setSettings(null);
  }
  {
    // Switched off while the first fix round runs: the next round reads it and skips review.
    setSettings({ review: true });
    const s = setup('review-off-midrun');
    const { res, agents, out } = await runPipeline(s, [UNPROVEN, UNPROVEN],
      { env: { FAKE_AGENT_WRITE: JSON.stringify({ file: SETTINGS, content: JSON.stringify({ review: false }) }) } });
    check(agents.length === 1 && fs.existsSync(path.join(s.runDir, 'review-r1.json')) && !fs.existsSync(path.join(s.runDir, 'review-r2.json')), 'first round reviewed; switched off mid-run, the fix round is not reviewed', { agents: agents.length });
    check(res.status === 'green' && /switched off/.test(out.review_unavailable || '') && out.review === 'review-r1.json', 'ends green with review_unavailable; the last review JSON is still named for the PR body', out);
    setSettings(null);
  }
  {
    // Review could not run (its environment): unproven, not stuck. The suite decides.
    const s = setup('review-env');
    const { res, agents, j, out } = await runPipeline(s, [PROVEN], { env: { CONVEYOR_REVIEW_CLAUDE: path.join(s.tmp, 'no-such-claude.js') } });
    check(res.status === 'green' && /could not run/.test(out.review_unavailable || '') && agents.length === 0, 'review engine with no verdict: green with review_unavailable, no fix round', out);
    check(j.checkpoints.REVIEW && j.checkpoints.REVIEW.verdict === 'unavailable' && !j.fix_loops_used, 'no budget spent on a broken environment', j);
  }
  {
    const s = setup('review-env-red', { stages: { review: { max_fix_loops: 2 }, test: { command: 'node -e "console.log(\'ECONNREFUSED\');process.exit(1)"', infra_signatures: ['ECONNREFUSED'] } } });
    const { res } = await runPipeline(s, [PROVEN], { env: { CONVEYOR_REVIEW_CLAUDE: path.join(s.tmp, 'no-such-claude.js') } });
    check(res.status === 'needs_help', 'review unavailable and a broken suite: still needs_help', res);
  }

  // ---------- an open PR means done ----------
  console.log('doneWithPr');
  {
    const pr = 'https://github.com/o/r/pull/1';
    const help = { status: 'needs_help', summary: 'goals unproven', pr_url: pr };
    const green = { result: 'green' };
    const opened0 = { status: 'pr_opened', pr_url: pr };
    const d = pipeline.doneWithPr(help, { review_unavailable: 'review could not run: php.bat: command not found', checkpoints: { SUITE: green } });
    check(d.status === 'pr_opened' && d.draft === true && d.pr_url === pr && /php\.bat/.test(d.review_unavailable) && /draft/.test(d.summary), 'review unavailable + green suite + PR: done (pr_opened, draft)', d);
    check(pipeline.doneWithPr(help, { review_unavailable: 'review is switched off in Conveyor', checkpoints: { SUITE: green } }).status === 'pr_opened', 'review switched off + PR: done');
    const rej = pipeline.doneWithPr(help, { checkpoints: { SUITE: green } });
    check(rej.status === 'pr_opened' && rej.draft === true && rej.open_items === 'goals unproven', 'review ran and rejected the work, PR open: done, the open items kept', rej);
    check(pipeline.doneWithPr(help, { review_unavailable: 'x', checkpoints: {} }).status === 'pr_opened', 'suite never green, PR open: done');
    const red = pipeline.doneWithPr({ ...help, reason: 'suite red and fix budget (2) spent' }, { checkpoints: { SUITE: { result: 'red' } } });
    check(red.status === 'pr_opened' && /suite red/.test(red.open_items), 'suite red, PR open: done, with why in open_items', red);
    const { message } = require('../notify');
    check(message({ key: 'TM-1', outcome: red }).title === 'Conveyor: TM-1 PR opened (open items)' && message({ key: 'TM-1', outcome: opened0 }).title === 'Conveyor: TM-1 PR opened',
      'the notification says PR opened, and (open items) when there are some');
    const env = { status: 'env_failed', summary: 'slot setup failed', pr_url: null };
    check(pipeline.doneWithPr(env, {}) === env, 'env_failed is untouched');
    check(pipeline.doneWithPr({ ...help, pr_url: null }, { review_unavailable: 'x', checkpoints: { SUITE: green } }).status === 'needs_help', 'no PR: still needs_help');
    const opened = { status: 'pr_opened', pr_url: pr };
    check(pipeline.doneWithPr(opened, {}) === opened && pipeline.doneWithPr(null, {}) === null, 'other outcomes untouched');
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
