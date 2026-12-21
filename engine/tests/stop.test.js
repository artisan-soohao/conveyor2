#!/usr/bin/env node
'use strict';
/*
 * The STOP file, enforced by code: journal.js refuses to enter a stage and
 * records the stop; checkpoints still record finished work; the guard hooks
 * deny push, PR/MR, Jira writes and new agents. Without STOP nothing changes.
 * Run: node engine/tests/stop.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor2-stop-'));
let pass = 0, fail = 0;
const check = (cond, label, extra) => { if (cond) { pass++; console.log(`  ok    ${label}`); } else { fail++; console.log(`  FAIL  ${label}${extra ? ' — ' + String(extra).slice(0, 600) : ''}`); } };
const JOURNAL = path.join(__dirname, '..', 'skills', 'run', 'lib', 'journal.js');
const GUARD = path.join(__dirname, '..', 'hooks', 'lib', 'guard.js');
const g = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

const repo = path.join(tmp, 'app');
fs.mkdirSync(path.join(repo, '.conveyor'), { recursive: true });
g(['init', '-q', '-b', 'main'], repo);
const slot = path.join(tmp, 'slot');
fs.mkdirSync(slot);
const runDir = path.join(tmp, 'run');
fs.mkdirSync(runDir);
const cfg = { project: { repo }, limits: { stop_file: '.conveyor/STOP' }, scm: { remote: 'origin', base: 'main', protected: ['main'], pr: { target: 'main' } },
  autonomy: { push: 'auto', pr: 'auto' }, store: { runs: path.join(tmp, 'runs') } };
fs.writeFileSync(path.join(runDir, 'resolved-config.json'), JSON.stringify(cfg));
fs.writeFileSync(path.join(runDir, 'task.json'), JSON.stringify({ key: 'KB-5', branch: 'conveyor/kb-5' }));
fs.writeFileSync(path.join(runDir, 'journal.json'), JSON.stringify({ guardrails_verified: 'x', stage: 'PLAN', workspace: { slot: 'slot-1', path: slot, branch: 'conveyor/kb-5' } }));
const STOP = path.join(repo, '.conveyor', 'STOP');
const env = { ...process.env, CONVEYOR2_RUN_DIR: runDir };
const J = (...a) => spawnSync(process.execPath, [JOURNAL, ...a], { encoding: 'utf8', env });
const guard = (check, input) => spawnSync(process.execPath, [GUARD, check], { input: JSON.stringify(input), encoding: 'utf8', env, cwd: slot });
const readJ = () => JSON.parse(fs.readFileSync(path.join(runDir, 'journal.json'), 'utf8'));

const cases = [
  ['bash', { tool_name: 'Bash', tool_input: { command: 'git push -u origin conveyor/kb-5' } }, 'git push of its own branch'],
  ['bash', { tool_name: 'Bash', tool_input: { command: 'gh pr create --base main --title x --body y' } }, 'gh pr create'],
  ['bash', { tool_name: 'Bash', tool_input: { command: 'glab mr create --target-branch main' } }, 'glab mr create'],
  ['bash', { tool_name: 'Bash', tool_input: { command: 'node "$E/../mcp/ticket-direct.js" "$CONVEYOR2_RUN_DIR" claimed' } }, 'the launcher\'s Jira helper'],
  ['mcp-write', { tool_name: 'mcp__atlassian-kb__editJiraIssue', tool_input: {} }, 'a Jira edit over MCP'],
  ['mcp-write', { tool_name: 'mcp__atlassian-kb__addCommentToJiraIssue', tool_input: {} }, 'a Jira comment over MCP'],
  ['mcp-write', { tool_name: 'mcp__atlassian-kb__transitionJiraIssue', tool_input: {} }, 'a Jira transition over MCP'],
  ['mcp-write', { tool_name: 'mcp__atlassian-kb-v2__addOrEditJiraIssueComment', tool_input: {} }, 'a Jira comment over MCP V2'],
  ['mcp-write', { tool_name: 'mcp__0ac93a67-dadc-4db8-be26-0687aa5e8372__executeWrite', tool_input: { name: 'addWorklogToJiraIssue' } }, 'an Atlassian V2 executeWrite'],
  ['mcp-write', { tool_name: 'mcp__atlassian-kb-v2__executeDestructive', tool_input: { name: 'deleteJiraIssue' } }, 'an Atlassian V2 executeDestructive'],
  ['mcp-write', { tool_name: 'mcp__GitLab__create_merge_request', tool_input: { target_branch: 'main', source_branch: 'conveyor/kb-5' } }, 'an MR over MCP'],
  ['mcp-write', { tool_name: 'mcp__GitLab__save_merge_request', tool_input: { target_branch: 'main', source_branch: 'conveyor/kb-5' } }, 'an MR over the official GitLab MCP'],
  ['agent', { tool_name: 'Agent', tool_input: { subagent_type: 'conveyor:conveyor-implementer' } }, 'starting an agent'],
];

console.log('\nwithout STOP: unchanged');
{
  for (const [ck, input, what] of cases) {
    const r = guard(ck, input);
    check(r.status === 0 || !/STOP file/.test(r.stderr + r.stdout), `${what}: not refused for STOP`, r.stderr);
  }
  check(guard('agent', cases[8][1]).status === 0 && guard('mcp-write', cases[4][1]).status === 0 && guard('bash', cases[3][1]).status === 0,
    'agents, Jira writes and the Jira helper are allowed as before');
  const r = J('set', 'stage', 'IMPLEMENT');
  check(r.status === 0 && readJ().stage === 'IMPLEMENT' && !readJ().outcome, 'journal.js set stage works as before', r.stderr);
  const c = J('checkpoint', 'IMPLEMENT');
  check(c.status === 0 && readJ().checkpoints.IMPLEMENT && readJ().stage === 'TESTS', 'and checkpoint (which now enters the next stage)', c.stderr);
}

console.log('\nwith STOP');
{
  fs.writeFileSync(STOP, '');
  for (const [ck, input, what] of cases) {
    const r = guard(ck, input);
    check(r.status === 2 && /STOP file present/.test(r.stderr + r.stdout), `${what}: refused`, r.status + ' ' + r.stderr);
  }
  check(guard('bash', { tool_name: 'Bash', tool_input: { command: 'git status' } }).status === 0, 'reading (git status) is still allowed, so the run can see where it is');
  check(guard('mcp-write', { tool_name: 'mcp__atlassian-kb-v2__executeRead', tool_input: { name: 'listJiraIssueTransitions' } }).status === 0, 'an Atlassian V2 executeRead is still allowed');
  const c = J('checkpoint', 'TESTS');
  const out = JSON.parse(c.stdout);
  check(c.status === 4 && out.stopped && out.checkpointed === 'TESTS' && readJ().checkpoints.TESTS, 'checkpoint records the finished stage, then exits 4 (stopped)', c.stdout);
  const s = J('set', 'stage', 'GOALS');
  const j = readJ();
  check(s.status === 4 && j.stage === 'TESTS' && j.outcome && j.outcome.status === 'interrupted' && j.outcome.reason === 'stopped' && j.stopped.before === 'GOALS',
    'set stage refuses the next stage (exit 4) and records interrupted / stopped as the outcome', s.stdout + JSON.stringify(j.outcome));
  check(J('set', 'stage', 'SHIP').status === 4, 'SHIP above all');
}

console.log('\nSTOP deleted');
{
  fs.unlinkSync(STOP);
  check(J('set', 'stage', 'GOALS').status === 0 && readJ().stage === 'GOALS', 'stages advance again');
  check(guard('agent', cases[8][1]).status === 0, 'and agents start again');
}

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { }
console.log(`\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
