#!/usr/bin/env node
'use strict';
/*
 * Stand-in for `claude -p` in MCP tests. Does what the run skill would do, in a
 * few lines, so the server -> launcher -> slot -> push -> outcome loop can be
 * tested without a model. Behaviour comes from FAKE_MODE (or the task text):
 *   pr       claim a slot, commit a change, push the branch, record pr_opened
 *   crash    claim a slot, commit locally, exit 1 with no outcome
 *   gate     claim a slot, record waiting_plan_approval
 *   halfway  claim, checkpoint CLASSIFY + PLAN, leave work uncommitted, exit 1 with no outcome
 *   limit    claim, checkpoint CLASSIFY + PLAN + IMPLEMENT, then stop on a usage limit (FAKE_LIMIT_TEXT)
 *   stopmid  claim, checkpoint CLASSIFY + PLAN, then a human drops the STOP file: the next
 *            journal.js set stage refuses (exit 4) and the fake ends like the skill says
 *   stopignore  like stopmid, but ignores the refusal and tries to carry on to a push after
 *            a while: the launcher must end it first
 *   (resume) a resumed run claims the same slot, runs journal.js resume (kept in
 *            fake-resume.json), checkpoints what is left, pushes, records pr_opened
 * The mode of a ticket-key task comes from $CONVEYOR2_HOME/fake-modes.json { "KB-1": "halfway" }.
 * A scheduled (or resumed) run also writes plan.json and pr-body.md, with the
 * real pr-sections.js rendering Impact and Decisions made.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// runner.pipeline: a fix agent is started with --json-schema (fake-agent.js plays it), and the
// SHIP session's prompt names its section (handled below, after the stream starts).
if (process.argv.includes('--json-schema')) { require('./fake-agent'); return; }
const runDir = process.env.CONVEYOR2_RUN_DIR;
const ENGINE = process.argv[process.argv.indexOf('--plugin-dir') + 1];
fs.writeFileSync(path.join(runDir, 'fake-argv.json'), JSON.stringify(process.argv.slice(2)));
fs.writeFileSync(path.join(runDir, 'fake-env.json'), JSON.stringify({ CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS || null,
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY || null, CONVEYOR_REVIEW_MODEL: process.env.CONVEYOR_REVIEW_MODEL || null }));
// The lean run's --mcp-config and --settings files, as claude saw them (the launcher removes them at the end).
const argAfter = n => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
const ticketBefore = fs.existsSync(path.join(runDir, 'ticket.txt')) ? fs.readFileSync(path.join(runDir, 'ticket.txt'), 'utf8') : null;
fs.writeFileSync(path.join(runDir, 'fake-ticket-before.json'), JSON.stringify({ text: ticketBefore }));
const leanFiles = { mcp: argAfter('--mcp-config'), settings: argAfter('--settings') };
fs.writeFileSync(path.join(runDir, 'fake-lean.json'), JSON.stringify(Object.fromEntries(Object.entries(leanFiles).map(([k, f]) => [k, f && { path: f, body: JSON.parse(fs.readFileSync(f, 'utf8')) }]))));
// Speak stream-json like the real thing, so the launcher's progress log is exercised.
const emit = ev => process.stdout.write(JSON.stringify(ev) + String.fromCharCode(10));
emit({ type: 'system', subtype: 'init', model: 'fake-model' });
emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'git status', description: 'Check the slot' } }] } });
const task = JSON.parse(fs.readFileSync(path.join(runDir, 'task.json'), 'utf8'));
const cfg = JSON.parse(fs.readFileSync(path.join(runDir, 'resolved-config.json'), 'utf8'));
const jp = path.join(runDir, 'journal.json');
const j = () => JSON.parse(fs.readFileSync(jp, 'utf8') || '{}');
const save = o => fs.writeFileSync(jp, JSON.stringify(o, null, 2));
const g = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

let modes = {};
try { modes = JSON.parse(fs.readFileSync(path.join(process.env.CONVEYOR2_HOME, 'fake-modes.json'), 'utf8')); } catch { }
const t = task.text || '';
const mode = task.resume ? 'resume' : modes[task.key] || (/stopignore/.test(t) ? 'stopignore' : /stopmid/.test(t) ? 'stopmid' : null) || (/crash/.test(t) ? 'crash' : /halfway/.test(t) ? 'halfway' : /limit/.test(t) ? 'limit' : /gate/.test(t) ? 'gate' : 'pr');
const J = (...a) => execFileSync(process.execPath, [path.join(ENGINE, 'skills', 'run', 'lib', 'journal.js'), ...a.filter(x => x !== undefined)], { encoding: 'utf8' });
// The pipeline's SHIP session: REVIEW and SUITE were done in code; push and open the PR.
if (/Pipeline: SHIP session/.test(process.argv[process.argv.length - 1])) {
  const ws0 = j().workspace;
  const pj = JSON.parse(fs.readFileSync(path.join(runDir, 'pipeline.json'), 'utf8'));
  fs.writeFileSync(path.join(runDir, 'fake-ship.json'), JSON.stringify({ pipeline: pj, argv: process.argv.slice(2) }));
  g(['push', '-q', '-u', cfg.scm.remote, task.branch], ws0.path);
  const green = pj.status === 'green';
  J('checkpoint', 'SHIP', JSON.stringify({ pr_url: `https://example.test/pr/${task.key}` }));
  save({ ...j(), outcome: { status: green ? 'pr_opened' : 'needs_help', summary: `shipped after the pipeline (${pj.status})`, pr_url: `https://example.test/pr/${task.key}` } });
  process.exit(0);
}

const claim = JSON.parse(execFileSync(process.execPath, [path.join(ENGINE, 'lib', 'slots.js'), 'claim', '--repo', cfg.project.repo,
  '--task', task.key, '--branch', task.branch, '--run-dir', runDir], { encoding: 'utf8' }));
// slots.js claim --run-dir records the workspace itself; fail loudly if it did not.
const ws = j().workspace || {};
if (ws.path !== claim.path || ws.branch !== task.branch || j().stage !== 'CLAIMED') { console.error('claim did not record the workspace'); process.exit(3); }
save({ ...j(), guardrails_verified: 'fake' });
// As the run skill does after its slot claim: with the launcher handling Jira, the claimed transition goes through ticket-direct.js.
try { if (JSON.parse(fs.readFileSync(path.join(runDir, 'tracker.json'), 'utf8')).direct) fs.writeFileSync(path.join(runDir, 'fake-claimed.json'), execFileSync(process.execPath, [path.join(ENGINE, '..', 'mcp', 'ticket-direct.js'), runDir, 'claimed'], { encoding: 'utf8' })); } catch { }
fs.writeFileSync(path.join(runDir, 'ticket.txt'), `${task.key}\n${process.env.FAKE_TICKET_TEXT || t || 'the ticket'}\n`);
J('ticket', path.join(runDir, 'ticket.txt'));
if (mode === 'resume') fs.writeFileSync(path.join(runDir, 'fake-resume.json'), J('resume'));
const resumed = mode === 'resume' ? JSON.parse(fs.readFileSync(path.join(runDir, 'fake-resume.json'), 'utf8')) : null;
const done = st => resumed && resumed.kept.includes(st);

// Every run plans; a scheduled one records an open question as a decision instead of
// asking, and its PR body gets the Impact and Decisions made sections (pr-sections.js).
const PLAN = {
  approach: 'Add one file.', touch_set: [{ path: `${task.key}.txt`, why: 'the change', kind: 'create' }, { path: 'tests/change.test.js', why: 'its test', kind: 'create' }],
  migrations: [], new_dependencies: [], new_env_keys: [], test_plan: [{ criterion: 'AC-1', test: 'tests/change.test.js', asserts: 'the file exists' }],
  risks: ['the ticket wording and the current behaviour differ'],
  impact: { affected_flows: ['none user-facing'], risk: 'low: one new file', verify: [`Open ${task.key}.txt`] },
  decisions: [{ question: 'Are the existing admin pages still wanted?', decision: 'Kept them unchanged', why: 'the narrower reading; the ticket does not ask to remove them', by: 'planner' }],
  abstain: null,
};
if (!done('CLASSIFY')) { save({ ...j(), classify: { shape: 'has_ac' } }); J('checkpoint', 'CLASSIFY', '{"shape":"has_ac"}'); }
if ((task.scheduled || mode !== 'pr') && !done('PLAN')) {
  const planFile = path.join(runDir, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify(PLAN, null, 2));
  save({ ...j(), plan: PLAN });
  const body = execFileSync(process.execPath, [path.join(ENGINE, 'skills', 'run', 'lib', 'pr-sections.js'), '--plan', planFile, '--decisions', path.join(runDir, 'decisions.json')], { encoding: 'utf8' });
  fs.writeFileSync(path.join(runDir, 'pr-body.md'), `## What changed\n\n${task.text || task.key}\n\n${body}`);
  J('checkpoint', 'PLAN', '{"aligned":true}');
}

if (mode === 'stopmid' || mode === 'stopignore') {
  fs.writeFileSync(path.join(cfg.project.repo, cfg.limits.stop_file), 'stop\n');
  let code = 0;
  try { J('set', 'stage', 'IMPLEMENT'); } catch (e) { code = e.status; }
  fs.writeFileSync(path.join(runDir, 'fake-stop.json'), JSON.stringify({ set_stage_exit: code }));
  if (mode === 'stopmid') process.exit(0);
  // Ignores it: writes code, waits, then pushes. The launcher must have ended it by then.
  fs.writeFileSync(path.join(claim.path, `${task.key}.txt`), 'ignored the stop\n');
  const until = Date.now() + 15000; while (Date.now() < until) { }
  g(['add', '-A'], claim.path); g(['-c', 'user.email=c@c', '-c', 'user.name=conveyor', 'commit', '-qm', 'late'], claim.path);
  g(['push', '-q', '-u', cfg.scm.remote, task.branch], claim.path);
  save({ ...j(), outcome: { status: 'pr_opened', summary: 'should never get here', pr_url: 'https://example.test/pr/late' } });
  process.exit(0);
}
if (mode === 'gate') {
  save({ ...j(), stage: 'PLAN_GATE', outcome: { status: 'waiting_plan_approval', summary: 'plan posted', pr_url: null } });
  process.exit(0);
}
const commit = msg => { g(['add', '-A'], claim.path); if (g(['status', '--porcelain'], claim.path)) g(['-c', 'user.email=c@c', '-c', 'user.name=conveyor', 'commit', '-qm', msg], claim.path); };
if (!done('IMPLEMENT')) fs.writeFileSync(path.join(claim.path, `${task.key}.txt`), `${task.text || task.key}\n`);
if (mode === 'halfway') process.exit(1);   // work left uncommitted, no outcome
commit(mode === 'resume' || mode === 'limit' ? `conveyor: ${task.key} implement` : `${task.key}: change`);
if (mode === 'crash') process.exit(1);
if (mode === 'limit') {
  J('checkpoint', 'IMPLEMENT');
  const text = process.env.FAKE_LIMIT_TEXT || "You've hit your 5-hour limit · resets 9:50pm (Asia/Kuala_Lumpur)";
  emit({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
  emit({ type: 'result', subtype: 'success', is_error: true, result: text });
  process.exit(1);
}
if (process.env.CONVEYOR2_PIPELINE === '1') {
  // The test author's test: SUITE runs only the task's own test files.
  fs.mkdirSync(path.join(claim.path, 'test'), { recursive: true });
  fs.writeFileSync(path.join(claim.path, 'test', `${task.key}.test.js`), "require('node:test')('ok', () => {});\n");
  commit(`conveyor: ${task.key} tests`);
  // Goals for the review engine, then hand over at GOALS as the skill says (journal.js exits 5).
  const goals = path.join(runDir, 'goals.json');
  fs.writeFileSync(goals, JSON.stringify({ goals: [{ id: 'G1', claim: 'the file exists', proof: { type: 'test', detail: 'test_x' } }] }));
  execFileSync(process.execPath, [path.join(ENGINE, 'review', 'engine.js'), 'goals', '--repo', claim.path, '--ticket', task.key, '--file', goals], { stdio: 'ignore' });
  for (const st of ['IMPLEMENT', 'TESTS']) if (!done(st)) J('checkpoint', st, st === 'TESTS' ? '{"uncovered":[]}' : undefined);
  let code = 0;
  try { J('checkpoint', 'GOALS'); } catch (e) { code = e.status; }
  fs.writeFileSync(path.join(runDir, 'fake-handoff.json'), JSON.stringify({ exit: code }));
  process.exit(0);
}
for (const st of ['IMPLEMENT', 'TESTS', 'GOALS', 'REVIEW', 'SUITE']) if (!done(st)) J('checkpoint', st);
g(['push', '-q', '-u', cfg.scm.remote, task.branch], claim.path);
J('checkpoint', 'SHIP', JSON.stringify({ pr_url: `https://example.test/pr/${task.key}` }));
save({ ...j(), outcome: { status: 'pr_opened', summary: 'did the thing', pr_url: `https://example.test/pr/${task.key}` } });
process.exit(0);
