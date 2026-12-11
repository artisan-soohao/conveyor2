#!/usr/bin/env node
'use strict';
/*
 * The plan gate decision (skills/run/lib/plan-gate.js): which plans stop for
 * approval under by_complexity, and what the PR's Impact section says.
 * Run: node engine/tests/plan-gate.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const GATE = path.join(__dirname, '..', 'skills', 'run', 'lib', 'plan-gate.js');
const { decide, globRe, isTest } = require(GATE);

let pass = 0, fail = 0;
const check = (cond, label, extra) => { if (cond) { pass++; console.log(`  ok    ${label}`); } else { fail++; console.log(`  FAIL  ${label}${extra ? '\n        ' + String(extra).slice(0, 600) : ''}`); } };
const cfg = (approval, complexity) => ({ stages: { plan: { approval, ...(complexity ? { complexity } : {}) } } });
const small = (over = {}) => ({
  approach: 'Add a status filter to the admin seller list.',
  touch_set: [
    { path: 'core/app/Http/Controllers/Admin/SellerController.php', why: 'filter param', kind: 'modify' },
    { path: 'core/resources/views/admin/sellers/index.blade.php', why: 'dropdown', kind: 'modify' },
    { path: 'core/tests/Feature/Admin/SellerFilterTest.php', why: 'AC-1', kind: 'create' },
  ],
  migrations: [], new_dependencies: [], new_env_keys: [],
  test_plan: [{ criterion: 'AC-1', test: 'core/tests/Feature/Admin/SellerFilterTest.php', asserts: 'only blocked sellers listed' }],
  risks: ['the list query gains a where clause'],
  complexity: { verdict: 'small', categories: [], reasons: ['one controller and its view'] },
  impact: { affected_flows: ['admin seller list'], risk: 'low', verify: ['Admin > Sellers, filter Blocked'] },
  abstain: null, ...over,
});

console.log('\nmodes');
check(decide(small(), cfg('auto')).gate === false, 'auto never gates');
check(decide(small(), cfg('gated')).gate === true, 'gated always gates, even a small plan');
const s = decide(small(), cfg('by_complexity'));
check(s.gate === false && s.verdict === 'small', 'by_complexity lets a small, narrow plan through', JSON.stringify(s));

console.log('\nwhat makes a plan large');
const enc = decide(small({
  approach: 'Encrypt the database at rest.',
  touch_set: [{ path: 'core/database/migrations/2026_12_11_encrypt_pii.php', kind: 'create' }, { path: 'core/app/Models/User.php', kind: 'modify' }],
  migrations: [{ table: 'users', change: 'encrypt email', reversible: false }],
  complexity: { verdict: 'large', categories: ['encryption', 'data_migration'], reasons: ['rewrites every row'] },
}), cfg('by_complexity'));
check(enc.gate && enc.verdict === 'large', '"encrypt the database" gates');
check(enc.reasons.some(r => /planner judged it large/.test(r)) && enc.reasons.some(r => /encryption/.test(r)) && enc.reasons.some(r => /irreversible/.test(r)) && enc.reasons.some(r => /risky paths/.test(r)), 'and says every reason', enc.reasons.join(' | '));
check(decide(small({ migrations: [{ table: 'orders', change: 'add column', reversible: true }] }), cfg('by_complexity')).gate, 'any migration gates even if the planner said small');
check(decide(small({ complexity: { verdict: 'small', categories: ['payments'], reasons: [] } }), cfg('by_complexity')).gate, 'a gated category gates even if the planner said small');
check(decide(small({ complexity: { verdict: 'small', categories: ['cross_module'], reasons: [] } }), cfg('by_complexity')).gate === false, 'a category not in gate_categories does not gate by itself');
check(decide(small({ complexity: undefined }), cfg('by_complexity')).gate, 'no verdict from the planner gates (fail safe)');
const many = Array.from({ length: 9 }, (_, i) => ({ path: `core/app/Services/S${i}.php` }));
check(decide(small({ touch_set: many }), cfg('by_complexity')).gate, 'more than 8 source files gates');
const manyTests = [...small().touch_set, ...Array.from({ length: 12 }, (_, i) => ({ path: `core/tests/Feature/T${i}Test.php` }))];
check(decide(small({ touch_set: manyTests }), cfg('by_complexity')).gate === false, 'test files do not count toward the file limit');
check(decide(small({ touch_set: [{ path: '.gitlab-ci.yml' }] }), cfg('by_complexity')).gate, 'a CI file is a risky path');
check(decide(small({ touch_set: [{ path: 'docker/php/Dockerfile' }] }), cfg('by_complexity')).gate, 'a Dockerfile is a risky path');

console.log('\nconfigurable');
check(decide(small({ touch_set: many }), cfg('by_complexity', { max_files: 20 })).gate === false, 'max_files raises the limit');
check(decide(small({ complexity: { verdict: 'small', categories: ['payments'], reasons: [] } }), cfg('by_complexity', { gate_categories: ['schema'] })).gate === false, 'gate_categories replaces the default list');
check(decide(small(), cfg('by_complexity', { risky_paths: ['**/Admin/**'] })).gate, 'risky_paths replaces the default globs');

console.log('\nImpact section');
const md = s.impact_md;
check(/^## Impact/.test(md) && /\*\*Complexity:\*\* small/.test(md), 'starts with Impact and the verdict', md);
check(/SellerController\.php` \(modify\) — filter param/.test(md), 'lists the touch-set with kind and why', md);
check(/\*\*Affected flows\*\*\n- admin seller list/.test(md), 'names the affected flows', md);
check(/\*\*Risk\*\*\n- low\n- the list query gains a where clause/.test(md), 'names the risk', md);
check(/\*\*How to verify\*\*\n- Admin > Sellers, filter Blocked/.test(md), 'says how to verify', md);
const noVerify = decide(small({ impact: {} }), cfg('by_complexity')).impact_md;
check(/AC-1: core\/tests\/Feature\/Admin\/SellerFilterTest\.php asserts only blocked sellers listed/.test(noVerify), 'falls back to the test plan for how to verify', noVerify);

console.log('\nhelpers and CLI');
check(globRe('**/migrations/**').test('core/database/migrations/x.php') && !globRe('**/migrations/**').test('core/app/Migrations.php'), 'glob ** spans folders');
check(isTest('core/tests/Unit/FooTest.php') && isTest('src/a.test.js') && !isTest('core/app/Foo.php'), 'test paths are recognised');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor2-gate-'));
fs.writeFileSync(path.join(tmp, 'plan.json'), JSON.stringify(small()));
fs.writeFileSync(path.join(tmp, 'cfg.json'), JSON.stringify(cfg('by_complexity')));
const out = JSON.parse(execFileSync(process.execPath, [GATE, '--plan', path.join(tmp, 'plan.json'), '--config', path.join(tmp, 'cfg.json')], { encoding: 'utf8' }));
check(out.gate === false && out.approval === 'by_complexity' && /## Impact/.test(out.impact_md), 'the CLI prints the decision as JSON', JSON.stringify(out).slice(0, 300));
let code = 0; try { execFileSync(process.execPath, [GATE, '--plan', path.join(tmp, 'nope.json'), '--config', path.join(tmp, 'cfg.json')], { stdio: 'pipe' }); } catch (e) { code = e.status; }
check(code === 2, 'an unreadable plan exits 2');
fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
