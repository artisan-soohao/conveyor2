#!/usr/bin/env node
'use strict';
/*
 * open.js (the run's opening steps in one call) and journal.js checkpoint moving the
 * run into the next stage.
 * Run: node engine/tests/open.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor2-open-'));
let pass = 0, fail = 0;
const check = (cond, label, extra) => { if (cond) { pass++; console.log(`  ok    ${label}`); } else { fail++; console.log(`  FAIL  ${label}${extra ? ' — ' + String(extra).slice(0, 600) : ''}`); } };
const LIB = path.join(__dirname, '..', 'skills', 'run', 'lib');

const repo = path.join(tmp, 'app');
fs.mkdirSync(path.join(repo, '.conveyor'), { recursive: true });
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });

function newRun(name, { task, ticket, services, journal }) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'resolved-config.json'), JSON.stringify({ project: { repo }, limits: { stop_file: '.conveyor/STOP' },
    store: { runs: path.join(tmp, 'runs') }, preflight: { services: services || [] } }));
  fs.writeFileSync(path.join(dir, 'task.json'), JSON.stringify(task));
  fs.writeFileSync(path.join(dir, 'journal.json'), JSON.stringify(journal || { guardrails_verified: 'x' }));
  if (ticket) fs.writeFileSync(path.join(dir, 'ticket.txt'), ticket);
  const env = { ...process.env, CONVEYOR2_RUN_DIR: dir };
  return { dir, env, open: () => spawnSync(process.execPath, [path.join(LIB, 'open.js')], { encoding: 'utf8', env }),
    J: (...a) => spawnSync(process.execPath, [path.join(LIB, 'journal.js'), ...a], { encoding: 'utf8', env }),
    read: () => JSON.parse(fs.readFileSync(path.join(dir, 'journal.json'), 'utf8')) };
}
const TICKET = 'KB-9: Show the order total\n\nDescription:\nAcceptance criteria:\n- The order page shows the total with tax.\n- The total matches the invoice.\n';

console.log('\nopen.js: the opening steps in one call');
{
  const r = newRun('ok', { task: { key: 'KB-9', branch: 'conveyor/kb-9' }, ticket: TICKET });
  const p = r.open(); let o = {}; try { o = JSON.parse(p.stdout); } catch { }
  check(p.status === 0 && o.ok && o.ticket_ready && o.ticket_fp, 'launch check, init, preflight and fingerprint in one call', p.stdout + p.stderr);
  check(o.classify && o.classify.decided === true && fs.existsSync(path.join(r.dir, 'classify.json')), 'a ticket with criteria is classified by the rules and written to classify.json', JSON.stringify(o.classify));
  const j = r.read();
  check(j.stage === 'CLASSIFY' && j.ticket_fp === o.ticket_fp && j.classify && j.classify.shape === o.classify.shape && j.gates && j.test_runs, 'the journal is initialised, fingerprinted, classified and in CLASSIFY', JSON.stringify(j));
}
{
  const r = newRun('text', { task: { key: 'TASK-1', text: TICKET, branch: 'conveyor/task-1' } });
  const o = JSON.parse(r.open().stdout);
  check(o.ticket_ready && fs.readFileSync(path.join(r.dir, 'ticket.txt'), 'utf8') === TICKET, 'a text task is written to ticket.txt');
}
{
  const r = newRun('noticket', { task: { key: 'KB-9', branch: 'conveyor/kb-9' } });
  const p = r.open(); const o = JSON.parse(p.stdout);
  check(p.status === 0 && o.ticket_ready === false && !o.classify && r.read().stage === 'PREFLIGHT', 'no ticket.txt: stops after preflight and says so', p.stdout);
}
{
  const r = newRun('resume', { task: { key: 'KB-9', branch: 'conveyor/kb-9', resume: true, resume_of: 'x' }, ticket: TICKET });
  const o = JSON.parse(r.open().stdout);
  check(o.resume === true && !o.classify && r.read().stage === 'TASK', 'a resumed run is not classified');
}
{
  const r = newRun('pf', { task: { key: 'KB-9', branch: 'b' }, ticket: TICKET, services: [{ name: 'db', probe: 'node -e "process.exit(1)"' }] });
  const p = r.open(); const o = JSON.parse(p.stdout);
  check(p.status === 1 && o.step === 'preflight' && o.preflight.services && !fs.existsSync(path.join(r.dir, 'classify.json')), 'a failing preflight stops there (exit 1) with the report', p.stdout);
}
{
  const r = newRun('noguard', { task: { key: 'KB-9', branch: 'b' }, ticket: TICKET, journal: {} });
  const p = r.open(); const o = JSON.parse(p.stdout);
  check(p.status === 1 && o.step === 'session-check', 'no guardrail attestation: stops at the launch check', p.stdout);
}
{
  const r = newRun('stop', { task: { key: 'KB-9', branch: 'b' }, ticket: TICKET });
  fs.writeFileSync(path.join(repo, '.conveyor', 'STOP'), '');
  const p = r.open();
  check(p.status === 4 && /stopped/.test(p.stdout), 'the STOP file ends it with exit 4', p.stdout);
  fs.unlinkSync(path.join(repo, '.conveyor', 'STOP'));
}

console.log('\njournal.js checkpoint moves the run into the next stage');
{
  const r = newRun('cp', { task: { key: 'KB-9', branch: 'b' }, journal: { guardrails_verified: 'x', stage: 'CLASSIFY' } });
  const seq = ['CLASSIFY', 'PLAN', 'IMPLEMENT', 'TESTS', 'GOALS', 'REVIEW', 'SUITE'];
  const expect = ['PLAN', 'IMPLEMENT', 'TESTS', 'GOALS', 'REVIEW', 'SUITE', 'SHIP'];
  seq.forEach((s, i) => { const c = r.J('checkpoint', s, '{}'); check(c.status === 0 && r.read().stage === expect[i], `checkpoint ${s} -> ${expect[i]}`, c.stderr + r.read().stage); });
  const c = r.J('checkpoint', 'SHIP', '{}');
  check(c.status === 0 && r.read().stage === 'SHIP' && JSON.parse(c.stdout).next_stage === null, 'checkpoint SHIP leaves the stage alone');
  r.J('set', 'stage', 'NEEDS_HELP');
  check(r.read().stage === 'NEEDS_HELP', 'set stage still jumps');
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
