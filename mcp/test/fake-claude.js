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
