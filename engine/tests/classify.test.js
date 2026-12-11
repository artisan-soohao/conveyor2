#!/usr/bin/env node
'use strict';
/*
 * Deterministic classify (engine/skills/run/lib/classify.js): AC sections,
 * Given/When/Then, numbered reproductions, title-only tickets, blockers done
 * and not done, and the cases it leaves to the haiku agent.
 * Run: node engine/tests/classify.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { classify } = require('../skills/run/lib/classify');

let pass = 0, fail = 0;
const check = (cond, label, extra) => { if (cond) { pass++; console.log(`  ok    ${label}`); } else { fail++; console.log(`  FAIL  ${label}${extra ? ' — ' + JSON.stringify(extra).slice(0, 600) : ''}`); } };
const SHAPE = ['decided', 'shape', 'confidence', 'blocked_by', 'parent_key', 'missing', 'inferred_criteria', 'reasoning'];

console.log('\nacceptance criteria');
{
  const r = classify(['Add CSV export to the orders list', '', 'Sellers want their orders in a spreadsheet.', '',
    'Acceptance criteria:', '- An "Export CSV" button sits above the orders table', '- The file has one row per visible order', ''].join('\n'));
  check(r.decided && r.shape === 'has_ac' && r.confidence === 'high', 'an "Acceptance criteria:" list is has_ac, high', r);
  check(SHAPE.every(k => k in r) && r.source === 'rules', 'the output has the classify agent\'s fields, marked source: rules', Object.keys(r));
  const h = classify(['Seller status filter', '', '## Acceptance Criteria', '1. A Status dropdown filters the seller list', '2. "All" shows every seller'].join('\n'));
  check(h.decided && h.shape === 'has_ac', 'a markdown "## Acceptance Criteria" heading with a numbered list is has_ac (not a repro)', h);
  const ac = classify(['Promo expiry', '', 'AC1: an expired promo shows as expired', 'AC2: no discount is applied'].join('\n'));
  check(ac.decided && ac.shape === 'has_ac', 'AC1:/AC2: lines are has_ac', ac);
}

console.log('\nGiven / When / Then');
{
  const lines = classify(['Expired promo at checkout', '', 'Scenario: expired promo', 'Given a cart with an expired promo code',
    'When the buyer checks out', 'Then the promo shows as expired', 'And no discount is applied'].join('\n'));
  check(lines.decided && lines.shape === 'has_ac' && lines.confidence === 'high', 'Gherkin lines are has_ac, high', lines);
  const sentence = classify(['Expired promo', '', 'Given a cart with an expired promo, when the buyer checks out, then checkout shows the promo as expired and applies no discount.'].join('\n'));
  check(sentence.decided && sentence.shape === 'has_ac', 'Given/when/then in one sentence is has_ac', sentence);
}

console.log('\nreproduction');
{
  const r = classify(['Payment page 500s with a voucher', '', 'Steps to reproduce:', '1. Add any book to the cart',
    '2. Apply voucher SAVE10', '3. Click Pay', '', 'Actual: a 500 error page', 'Expected: the payment page with the discount'].join('\n'));
  check(r.decided && r.shape === 'has_repro' && r.confidence === 'high', 'numbered steps with actual and expected are has_repro, high', r);
  const bare = classify(['Invoice PDF blank', '', '1. Open any paid order', '2. Click Download invoice', '', 'The PDF opens blank instead of showing the invoice.'].join('\n'));
  check(bare.decided && bare.shape === 'has_repro', 'numbered steps and what went wrong, without headings, are has_repro', bare);
  const steps = classify(['Tidy the admin menu', '', '1. Move Reports under Sales', '2. Rename Users to Staff'].join('\n'));
  check(!steps.decided, 'a numbered to-do list with nothing that went wrong is left to the agent', steps);
}

console.log('\nneither, and what the rules leave to the agent');
{
  const r = classify('Look into checkout\n');
  check(r.decided && r.shape === 'neither' && r.missing.length === 1 && /Look into checkout/.test(r.missing[0]), 'a title with no description is neither, naming what is missing', r);
  check(classify('').decided && classify('').shape === 'neither', 'an empty ticket is neither');
  const thin = classify(['Add a status filter to the seller list', '', 'Admins keep scrolling to find suspended sellers.'].join('\n'));
  check(!thin.decided && thin.shape === null, 'a thin ticket with a goal is not decided by rules (the agent infers its criteria)', thin);
  const hint = classify(['Checkout is slow', '', 'Customers say checkout takes ages on mobile since last week.'].join('\n'));
  check(!hint.decided, 'prose that only hints at a bug goes to the agent', hint);
}

console.log('\nblockers');
{
  const text = ['Ship the new invoice layout', '', 'Blocked by KB-51 until the template lands; depends on KB-60 and KB-61.', '',
    'Acceptance criteria:', '- Invoices use the new template'].join('\n');
  const meta = { parent: 'KB-40', links: [
    { key: 'KB-12', relation: 'is blocked by', status: 'Done', category: 'done' },
    { key: 'KB-13', relation: 'is blocked by', status: 'In Progress', category: 'indeterminate' },
    { key: 'KB-14', relation: 'relates to', status: 'To Do' },
    { key: 'KB-60', relation: 'relates to', status: 'Closed' },
  ] };
  const r = classify(text, meta);
  check(r.shape === 'has_ac', 'blockers do not change the shape', r);
  check(['KB-13', 'KB-51', 'KB-61'].every(k => r.blocked_by.includes(k)) && r.blocked_by.length === 3, 'blocked_by lists the open ones: linked In Progress, prose without a status', r.blocked_by);
  check(r.blockers_done.includes('KB-12') && r.blockers_done.includes('KB-60'), 'a Done link, and a prose blocker whose link is Closed, are blockers_done', r.blockers_done);
  check(!r.blocked_by.includes('KB-14'), 'a "relates to" link is not a blocker');
  check(r.parent_key === 'KB-40', 'parent_key comes from the ticket meta');
  const none = classify('Fix typo\n\nAcceptance criteria:\n- "Recieve" reads "Receive" on the cart page');
  check(none.blocked_by.length === 0 && none.parent_key === null, 'no blockers and no parent: empty list and null');
}

console.log('\nthe launcher\'s ticket.txt (jira-direct.js renderTicket)');
{
  const { renderTicket } = require('../../mcp/jira-direct');
  const issue = { key: 'KB-418', fields: {
    summary: 'Seller payout report', issuetype: { name: 'Story' }, status: { name: 'To Do' }, labels: ['scheduled'],
    parent: { key: 'KB-400', fields: { summary: 'Payouts', status: { name: 'In Progress' } } },
    issuelinks: [
      { type: { inward: 'is blocked by', outward: 'blocks' }, inwardIssue: { key: 'KB-410', fields: { summary: 'Payout table', status: { name: 'Done' } } } },
      { type: { inward: 'is blocked by', outward: 'blocks' }, inwardIssue: { key: 'KB-411', fields: { summary: 'Bank API', status: { name: 'In Progress' } } } },
      { type: { inward: 'is blocked by', outward: 'blocks' }, outwardIssue: { key: 'KB-420', fields: { summary: 'Later work', status: { name: 'To Do' } } } },
    ],
    description: 'Finance needs a monthly payout report.\n\nAcceptance criteria:\n- A CSV per seller per month\n- Totals match the payouts table',
    comment: { comments: [{ author: { displayName: 'Ana' }, created: '2026-12-01', body: 'Steps to reproduce:\n1. open\n2. click\nActual: error' }] },
  } };
  const r = classify(renderTicket(issue));
  check(r.decided && r.shape === 'has_ac', 'its Description section is classified (has_ac), not the header or comments', r);
  check(r.parent_key === 'KB-400' && r.blocked_by.join() === 'KB-411' && r.blockers_done.join() === 'KB-410', 'parent and blockers come from its Parent:/Link: lines (Done apart; "blocks" is not a blocker)', r);
  const empty = classify(renderTicket({ key: 'KB-9', fields: { summary: 'Look into checkout', status: { name: 'To Do' } } }));
  check(empty.decided && empty.shape === 'neither', 'a Description of "(none)" is a title-only ticket: neither', empty);
}

console.log('\ncommand line');
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor2-classify-'));
  const t = path.join(tmp, 'ticket.txt');
  const m = path.join(tmp, 'ticket-meta.json');
  fs.writeFileSync(t, 'Promo\n\nAcceptance criteria:\n- expired promos are refused\n');
  fs.writeFileSync(m, JSON.stringify({ links: [{ key: 'KB-9', relation: 'is blocked by', status: 'To Do' }] }));
  const CLI = path.join(__dirname, '..', 'skills', 'run', 'lib', 'classify.js');
  const ok = spawnSync(process.execPath, [CLI, t, '--meta', m], { encoding: 'utf8' });
  const out = JSON.parse(ok.stdout);
  check(ok.status === 0 && out.shape === 'has_ac' && out.blocked_by[0] === 'KB-9', 'decided: exit 0 with the JSON', ok.stdout + ok.stderr);
  fs.writeFileSync(t, 'Make sellers happier\n\nThey complain a lot.\n');
  const no = spawnSync(process.execPath, [CLI, t], { encoding: 'utf8' });
  check(no.status === 3 && JSON.parse(no.stdout).decided === false, 'not decided: exit 3', no.stdout);
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
