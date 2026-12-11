#!/usr/bin/env node
'use strict';
/*
 * Stand-in for `claude -p` in MCP tests. Does what the run skill would do, in a
 * few lines, so the server -> launcher -> slot -> push -> outcome loop can be
 * tested without a model. Behaviour comes from FAKE_MODE (or the task text):
 *   pr       claim a slot, commit a change, push the branch, record pr_opened
 *   crash    claim a slot, commit locally, exit 1 with no outcome
 *   gate     claim a slot, record waiting_plan_approval
 *   (resume) a resumed run claims the same slot, pushes, records pr_opened
 * With stages.plan.approval: by_complexity it also "plans" (a small plan, or a
 * large one when the task says "encrypt"), runs the real plan-gate.js, and
 * either waits for approval or writes pr-body.md with the Impact section.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const runDir = process.env.CONVEYOR2_RUN_DIR;
const ENGINE = process.argv[process.argv.indexOf('--plugin-dir') + 1];
fs.writeFileSync(path.join(runDir, 'fake-argv.json'), JSON.stringify(process.argv.slice(2)));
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

const mode = task.resume ? 'resume' : (/crash/.test(task.text || '') ? 'crash' : /gate/.test(task.text || '') ? 'gate' : 'pr');
const claim = JSON.parse(execFileSync(process.execPath, [path.join(ENGINE, 'lib', 'slots.js'), 'claim', '--repo', cfg.project.repo,
  '--task', task.key, '--branch', task.branch, '--run-dir', runDir], { encoding: 'utf8' }));
// slots.js claim --run-dir records the workspace itself; fail loudly if it did not.
const ws = j().workspace || {};
if (ws.path !== claim.path || ws.branch !== task.branch || j().stage !== 'CLAIMED') { console.error('claim did not record the workspace'); process.exit(3); }
save({ ...j(), guardrails_verified: 'fake' });

const gateJs = path.join(ENGINE, 'skills', 'run', 'lib', 'plan-gate.js');
const runGate = planFile => JSON.parse(execFileSync(process.execPath, [gateJs, '--plan', planFile, '--config', path.join(runDir, 'resolved-config.json')], { encoding: 'utf8' }));
const SMALL = {
  approach: 'Add one file.', touch_set: [{ path: `${task.key}.txt`, why: 'the change', kind: 'create' }, { path: 'tests/change.test.js', why: 'its test', kind: 'create' }],
  migrations: [], new_dependencies: [], new_env_keys: [], test_plan: [{ criterion: 'AC-1', test: 'tests/change.test.js', asserts: 'the file exists' }],
  risks: [], complexity: { verdict: 'small', categories: [], reasons: ['one new file'] },
  impact: { affected_flows: ['none user-facing'], risk: 'low: one new file', verify: [`Open ${task.key}.txt`] }, abstain: null,
};
const LARGE = {
  approach: 'Encrypt every PII column at rest.', touch_set: [{ path: 'database/migrations/2026_12_11_encrypt.php', why: 'convert columns', kind: 'create' }, { path: 'app/Models/User.php', why: 'casts', kind: 'modify' }],
  migrations: [{ table: 'users', change: 'encrypt email, phone', reversible: false }], new_dependencies: [], new_env_keys: [], test_plan: [],
  risks: ['existing rows must be re-encrypted in place'], complexity: { verdict: 'large', categories: ['encryption', 'data_migration', 'schema'], reasons: ['rewrites existing data'] },
  impact: { affected_flows: ['login', 'checkout'], risk: 'high', verify: ['log in'] }, abstain: null,
};
let impactMd = null;
if (cfg.stages.plan.approval === 'by_complexity' && mode !== 'resume') {
  const plan = /encrypt/.test(task.text || '') ? LARGE : SMALL;
  const planFile = path.join(runDir, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify(plan, null, 2));
  const d = runGate(planFile);
  save({ ...j(), plan, complexity: { approval: d.approval, verdict: d.verdict, gate: d.gate, reasons: d.reasons } });
  if (d.gate) {
    save({ ...j(), stage: 'PLAN_GATE', outcome: { status: 'waiting_plan_approval', summary: `large plan: ${d.reasons[0]}`, pr_url: null } });
    process.exit(0);
  }
  impactMd = d.impact_md;
}
if (mode === 'resume' && task.resume_of) {
  // The real run gets the plan back through checkpoint-in; the fake reads the earlier run's journal.
  const prev = JSON.parse(fs.readFileSync(path.join(path.dirname(runDir), task.resume_of, 'journal.json'), 'utf8'));
  if (prev.plan) {
    const planFile = path.join(runDir, 'plan.json');
    fs.writeFileSync(planFile, JSON.stringify(prev.plan));
    impactMd = runGate(planFile).impact_md + '\n\nPlan approved by a human before implementation.';
  }
}
if (impactMd) fs.writeFileSync(path.join(runDir, 'pr-body.md'), `## What changed\n\n${task.text || task.key}\n\n${impactMd}\n`);

if (mode === 'gate') {
  save({ ...j(), stage: 'PLAN_GATE', outcome: { status: 'waiting_plan_approval', summary: 'plan posted', pr_url: null } });
  process.exit(0);
}
fs.writeFileSync(path.join(claim.path, `${task.key}.txt`), `${task.text || task.key}\n`);
g(['add', '-A'], claim.path);
g(['-c', 'user.email=c@c', '-c', 'user.name=conveyor', 'commit', '-qm', `${task.key}: change`], claim.path);
if (mode === 'crash') process.exit(1);
g(['push', '-q', '-u', cfg.scm.remote, task.branch], claim.path);
save({ ...j(), outcome: { status: 'pr_opened', summary: 'did the thing', pr_url: `https://example.test/pr/${task.key}` } });
process.exit(0);
