#!/usr/bin/env node
'use strict';
/* Dependency hold (deps.js) and its place in the scheduler poll. Jira, the judge and gh are stubs. */
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-deps-'));
process.env.CONVEYOR2_HOME = HOME;
process.env.CONVEYOR2_NO_NOTIFY = '1';
const deps = require('../deps');

let failed = 0;
const check = (ok, name, extra) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !extra ? '' : `  ${extra}`}`); if (!ok) failed++; };

const T = (key, o = {}) => ({ key, summary: `${key} work`, description: '', status: 'To Do', done: false, labels: [], parent: 'TM-1', blocked_by: [], updated: '1', ...o });
const fakeJira = (tickets) => {
  const byKey = Object.fromEntries(tickets.map(t => [t.key, t]));
  return { load: async keys => ({ tickets: Object.fromEntries(keys.filter(k => byKey[k]).map(k => [k, byKey[k]])), siblings: { 'TM-1': tickets } }) };
};

(async () => {
  console.log('\ndeps: reading tickets');
  {
    const s = deps.slim({ key: 'TM-5', fields: { summary: 'x', status: { name: 'Done' }, labels: ['repo-a'], parent: { key: 'TM-1' }, updated: 'u',
      description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello' }] }] },
      issuelinks: [{ type: { inward: 'is blocked by', outward: 'blocks' }, inwardIssue: { key: 'TM-4' } }, { type: { inward: 'is blocked by', outward: 'blocks' }, outwardIssue: { key: 'TM-9' } }] } });
    check(s.done && s.parent === 'TM-1' && s.description === 'hello', 'status, parent and an ADF description are read', JSON.stringify(s));
    check(s.blocked_by.join() === 'TM-4', 'only an inward "is blocked by" counts (TM-5 blocks TM-9 is not a dependency)', JSON.stringify(s.blocked_by));
    const j = deps.parseJudgement('noise {"depends_on":[{"key":"TM-2","reason":"needs the migration"},{"key":"KB-9"}],"unsure":false} end', ['TM-2', 'TM-3']);
    check(j.depends_on.length === 1 && j.depends_on[0].key === 'TM-2', 'the judge can only name siblings', JSON.stringify(j));
    check(deps.parseJudgement('no json', ['TM-2']).error, 'a judge answer without JSON is an error');
  }

  console.log('\ndeps: hold and release');
  const repos = { a: '/r/a', b: '/r/b' };
  const baseOf = () => 'staging-my';
  {
    const tickets = [T('TM-2', { labels: ['repo-a'] }), T('TM-3', { labels: ['repo-b'] }), T('TM-4', { labels: ['repo-a'] })];
    let judged = 0;
    const judge = async ({ ticket }) => { judged++; return ticket.key === 'TM-3' ? { depends_on: [{ key: 'TM-2', reason: 'copies its module' }], unsure: false } : { depends_on: [], unsure: false }; };
    const asked = [];
    const prOpen = ({ repo, key, base }) => { asked.push([repo, key, base]); return { merged: false, open_url: 'https://gh/pr/7', open_number: 7 }; };
    const cache = {};
    const routed = [{ key: 'TM-2', repo: '/r/a' }, { key: 'TM-3', repo: '/r/b' }, { key: 'TM-4', repo: '/r/a' }];
    let r = await deps.check({ routed, repos, baseOf, cache, jira: fakeJira(tickets), judge, prState: prOpen });
    check(!r.holds['TM-2'].hold && !r.holds['TM-4'].hold, 'tickets that need nothing run', JSON.stringify(r.holds));
    check(r.holds['TM-3'].hold && /TM-2 \(PR #7 open: copies its module\)/.test(r.holds['TM-3'].reason), 'a ticket whose dependency PR is open is held, with the reason', r.holds['TM-3'].reason);
    check(asked.length === 1 && asked[0][0] === '/r/a' && asked[0][2] === 'staging-my', 'the merge is checked in the dependency\'s own repo (by its repo label), against the base', JSON.stringify(asked));
    check(r.comments.length === 1 && r.comments[0].key === 'TM-3' && /TM-2: copies its module/.test(r.comments[0].body), 'a new hold is commented on the ticket once');
    const n = judged;
    r = await deps.check({ routed, repos, baseOf, cache, jira: fakeJira(tickets), judge, prState: prOpen });
    check(judged === n && r.comments.length === 0 && r.holds['TM-3'].hold, 'the next poll reuses the judgement and does not comment again');
    r = await deps.check({ routed, repos, baseOf, cache, jira: fakeJira(tickets), judge, prState: () => ({ merged: true }) });
    check(!r.holds['TM-3'].hold, 'once the dependency is merged, the ticket is released');
    tickets[1] = { ...tickets[1], updated: '2' };
    await deps.check({ routed, repos, baseOf, cache, jira: fakeJira(tickets), judge, prState: prOpen });
    check(judged === n + 3, 'an edited ticket is judged again');
  }
  {
    const tickets = [T('TM-2', { done: true, status: 'Done' }), T('TM-3', { blocked_by: ['TM-2'] })];
    const r = await deps.check({ routed: [{ key: 'TM-3', repo: '/r/a' }], repos, baseOf, cache: {}, jira: fakeJira(tickets),
      judge: async () => { throw new Error('judge must not run when every sibling is done'); }, prState: () => { throw new Error('a done ticket needs no PR check'); } });
    check(!r.holds['TM-3'].hold, 'a link to a Done ticket does not hold, and needs no judge or PR check', JSON.stringify(r.holds));
  }
  {
    const tickets = [T('TM-2'), T('TM-3', { labels: ['no-wait'], blocked_by: ['TM-2'] })];
    const r = await deps.check({ routed: [{ key: 'TM-3', repo: '/r/a' }], repos, baseOf, cache: {}, jira: fakeJira(tickets), judge: async () => ({ depends_on: [{ key: 'TM-2' }] }), prState: () => ({ merged: false }) });
    check(!r.holds['TM-3'], 'label no-wait skips the hold');
  }
  {
    const tickets = [T('TM-2'), T('TM-3')];
    let r = await deps.check({ routed: [{ key: 'TM-3', repo: '/r/a' }], repos, baseOf, cache: {}, jira: fakeJira(tickets), judge: async () => ({ depends_on: [], unsure: true, note: 'ticket is empty' }), prState: () => ({ merged: false }) });
    check(r.holds['TM-3'].hold && /unsure: ticket is empty/.test(r.holds['TM-3'].reason), 'an unsure judge holds the ticket and says why', r.holds['TM-3'].reason);
    r = await deps.check({ routed: [{ key: 'TM-3', repo: '/r/a' }], repos, baseOf, cache: {}, jira: fakeJira(tickets), judge: async () => ({ error: 'claude CLI not found' }), prState: () => ({ merged: false }) });
    check(r.holds['TM-3'].hold && /dependency check failed: claude CLI not found/.test(r.holds['TM-3'].reason), 'a failed judge holds the ticket and says why');
  }
  {
    const tickets = [T('TM-3', { parent: null })];
    const r = await deps.check({ routed: [{ key: 'TM-3', repo: '/r/a' }], repos, baseOf, cache: {}, jira: { load: async () => ({ tickets: { 'TM-3': tickets[0] }, siblings: {} }) },
      judge: async () => { throw new Error('no siblings, no judge'); }, prState: () => ({ merged: false }) });
    check(!r.holds['TM-3'].hold, 'a ticket with no parent and no links runs without a judge');
  }

  console.log('\ndeps: in the scheduler poll');
  {
    const sch = require('../scheduler');
    const runs = require('../runs');
    const started = [];
    const realStart = runs.start;
    runs.start = ({ task }) => { started.push(task); return { id: task }; };
    const group = { label: 'scheduled', status: 'To Do', interval_min: 15, max_parallel: 3, route_prefix: 'repo-', repos: { a: HOME } };
    const find = async () => ({ tickets: [{ key: 'TM-2', labels: ['repo-a'] }, { key: 'TM-3', labels: ['repo-a'] }] });
    let merged = false;
    const comments = [];
    const depCheck = async ({ routed }) => ({
      holds: Object.fromEntries(routed.map(t => [t.key, t.key === 'TM-3' && !merged ? { hold: true, reason: 'waiting on TM-2 (PR #7 open)' } : { hold: false }])),
      comments: merged ? [] : [{ key: 'TM-3', body: 'held' }], comment: async (k, b) => comments.push([k, b]),
    });
    const now = Date.parse('2026-12-13T08:00:00Z');
    let res = await sch.tickGroup('deps-test', group, { find, force: true, now, depCheck, notify: () => true });
    check(started.join() === 'TM-2' && res.skipped.some(s => /TM-3 \(waiting on TM-2 \(PR #7 open\)\)/.test(s)), 'the poll starts the free ticket and skips the held one with its reason', JSON.stringify(res));
    check(comments.length === 1 && comments[0][0] === 'TM-3', 'the hold comment is posted');
    const held = JSON.parse(fs.readFileSync(path.join(HOME, 'scheduler.json'), 'utf8')).held;
    check(held && held['TM-3'] && held['TM-3'].since === now, 'the hold is recorded in scheduler.json', JSON.stringify(held));
    merged = true;
    res = await sch.tickGroup('deps-test', group, { find: async () => ({ tickets: [{ key: 'TM-3', labels: ['repo-a'] }] }), force: true, now: now + 3600000, depCheck, notify: () => true });
    check(started.join() === 'TM-2,TM-3' && res.picked.some(p => /TM-3 -> a \(unblocked\)/.test(p)), 'after the merge the next poll starts it, marked unblocked', JSON.stringify(res));
    res = await sch.tickGroup('deps-test', group, { find: async () => ({ tickets: [{ key: 'TM-9', labels: ['repo-a'] }] }), force: true, now: now + 7200000,
      depCheck: async () => { throw new Error('jira down'); }, notify: () => true });
    check(!started.includes('TM-9') && res.skipped.some(s => /TM-9 \(dependency check failed: jira down\)/.test(s)), 'when the check itself fails, nothing starts that poll', JSON.stringify(res));
    runs.start = realStart;
  }

  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch { }
  if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
  console.log('\nall passed');
})();
