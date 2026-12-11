#!/usr/bin/env node
'use strict';
/*
 * The PR body's Impact and "Decisions made" sections (skills/run/lib/pr-sections.js).
 * Run: node engine/tests/pr-sections.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const LIB = path.join(__dirname, '..', 'skills', 'run', 'lib', 'pr-sections.js');
const { impactMd, decisionsMd, sections } = require(LIB);

let pass = 0, fail = 0;
const check = (cond, label, extra) => { if (cond) { pass++; console.log(`  ok    ${label}`); } else { fail++; console.log(`  FAIL  ${label}${extra ? '\n        ' + String(extra).slice(0, 600) : ''}`); } };
const plan = {
  approach: 'Add a status filter to the admin seller list.',
  touch_set: [
    { path: 'core/app/Http/Controllers/Admin/SellerController.php', why: 'filter param', kind: 'modify' },
    { path: 'core/tests/Feature/Admin/SellerFilterTest.php', why: 'AC-1', kind: 'create' },
  ],
  migrations: [],
  test_plan: [{ criterion: 'AC-1', test: 'core/tests/Feature/Admin/SellerFilterTest.php', asserts: 'only blocked sellers listed' }],
  risks: ['the list query gains a where clause'],
  impact: { affected_flows: ['admin seller list'], risk: 'low', verify: ['Admin > Sellers, filter Blocked'] },
  decisions: [{ question: 'Are the admin pages still wanted?', decision: 'Kept them unchanged', why: 'narrower reading; removing pages is not asked for', by: 'planner' }],
};

console.log('\nImpact');
const md = impactMd(plan);
check(/^## Impact/.test(md), 'starts with the Impact heading', md);
check(/SellerController\.php` \(modify\) — filter param/.test(md), 'lists the touch-set with kind and why', md);
check(/\*\*Affected flows\*\*\n- admin seller list/.test(md), 'names the affected flows', md);
check(/\*\*Risk\*\*\n- low\n- the list query gains a where clause/.test(md), 'names the risk', md);
check(/\*\*How to verify\*\*\n- Admin > Sellers, filter Blocked/.test(md), 'says how to verify', md);
const fallback = impactMd({ ...plan, impact: {} });
check(/AC-1: core\/tests\/Feature\/Admin\/SellerFilterTest\.php asserts only blocked sellers listed/.test(fallback), 'falls back to the test plan for how to verify', fallback);
check(/migration on `users`: encrypt email \(\*\*irreversible\*\*\)/.test(impactMd({ ...plan, migrations: [{ table: 'users', change: 'encrypt email', reversible: false }] })), 'flags an irreversible migration under Risk');

console.log('\nDecisions made');
const dm = decisionsMd(plan, [{ question: 'Search box: exact or partial match?', decision: 'partial, as the current page does', why: 'ticket wording vs existing behaviour; kept behaviour', by: 'implementer' }]);
check(/^## Decisions made/.test(dm) && /1\. \*\*Are the admin pages still wanted\?\*\* _\(planner\)_\n   Decision: Kept them unchanged\n   Why: narrower reading/.test(dm), 'lists the planner\'s decision with its reasoning', dm);
check(/2\. \*\*Search box: exact or partial match\?\*\* _\(implementer\)_/.test(dm), 'appends decisions taken later in the run', dm);
check(/None: the ticket left nothing open/.test(decisionsMd({}, [])), 'says so when nothing was decided');

console.log('\nCLI');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor2-prs-'));
fs.writeFileSync(path.join(tmp, 'plan.json'), JSON.stringify(plan));
fs.writeFileSync(path.join(tmp, 'dec.json'), JSON.stringify([{ question: 'Q2', decision: 'D2' }]));
const out = execFileSync(process.execPath, [LIB, '--plan', path.join(tmp, 'plan.json'), '--decisions', path.join(tmp, 'dec.json')], { encoding: 'utf8' });
check(out.trim() === sections(plan, [{ question: 'Q2', decision: 'D2' }]) && /## Impact[\s\S]*## Decisions made[\s\S]*Q2/.test(out), 'prints both sections', out.slice(0, 300));
let code = 0; try { execFileSync(process.execPath, [LIB, '--plan', path.join(tmp, 'nope.json')], { stdio: 'pipe' }); } catch (e) { code = e.status; }
check(code === 2, 'an unreadable plan exits 2');
fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
