#!/usr/bin/env node
'use strict';
/*
 * Implementer batches (engine/skills/run/lib/batches.js) and the PR body's
 * "What was proven" section (pr-sections.js --review).
 * Run: node engine/tests/batches.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const b = require('../skills/run/lib/batches');
const { provenMd } = require('../skills/run/lib/pr-sections');

let pass = 0, fail = 0;
const check = (cond, label, extra) => { if (cond) { pass++; console.log(`  ok    ${label}`); } else { fail++; console.log(`  FAIL  ${label}${extra ? ' — ' + String(extra).slice(0, 600) : ''}`); } };
const names = r => r.groups.map(g => g.map(f => f.path.split('/').pop()));

// A KB-418-like touch-set: 6 views, 5 scripts, a controller, a service, a migration, a model, a test.
const KB = [
  ...[...Array(6)].map((_, i) => ({ path: `resources/views/seller/v${i}.blade.php`, kind: 'modify' })),
  ...[...Array(5)].map((_, i) => ({ path: `resources/js/maps/m${i}.js`, kind: 'modify' })),
  { path: 'app/Http/Controllers/SellerController.php' }, { path: 'app/Services/MapService.php' },
  { path: 'database/migrations/2026_add_lat.php' }, { path: 'app/Models/Seller.php' }, { path: 'tests/Feature/MapTest.php' },
];

console.log('\ngrouping');
{
  const small = b.group(KB.slice(11), 8);
  check(!small.batched && small.groups.length === 1 && small.groups[0].length === 4, 'a small touch-set is one group (as before), test files left out', JSON.stringify(names(small)));
  const r = b.group(KB, 8);
  const flat = r.groups.flat().map(f => f.path);
  check(r.batched && r.groups.every(g => g.length <= 8) && flat.length === 15 && !flat.some(p => /tests\//.test(p)), 'a large one: groups of at most 8, every source file once, no tests', JSON.stringify(names(r)));
  const pos = p => r.groups.findIndex(g => g.some(f => f.path.endsWith(p)));
  check(pos('2026_add_lat.php') <= pos('Seller.php') && pos('Seller.php') <= pos('SellerController.php') && pos('SellerController.php') <= pos('v0.blade.php'),
    'in dependency order: migration, model, service, controller before views', JSON.stringify(names(r)));
  const planned = KB.map((f, i) => ({ ...f, group: i < 6 ? 3 : i < 11 ? 2 : 1 }));
  const p = b.group(planned, 8);
  check(p.groups.length === 3 && p.groups[0].every(f => !/resources/.test(f.path)) && p.groups[2].every(f => /views/.test(f.path)), 'the planner\'s own group numbers win', JSON.stringify(names(p)));
  check(!b.group(KB, 0).batched, 'batch_files: 0 never splits');
}

console.log('\nresuming: committed groups are done');
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor2-batches-'));
  const g = (args) => execFileSync('git', args, { cwd: tmp, encoding: 'utf8' }).trim();
  g(['init', '-q', '-b', 'main']); g(['config', 'user.email', 't@t']); g(['config', 'user.name', 't']);
  fs.writeFileSync(path.join(tmp, 'a'), '1'); g(['add', '-A']); g(['commit', '-qm', 'conveyor: KB-1 implement group 1/3']);   // before the plan: an older attempt
  const planHead = g(['rev-parse', 'HEAD']);
  let r = b.plan({ touchSet: KB, limit: 8, slot: tmp, key: 'KB-1', since: planHead });
  check(r.next === 1 && r.groups.every(x => !x.done) && r.commit_message_for_next === `conveyor: KB-1 implement group 1/${r.groups.length}`, 'nothing committed since the plan: start at group 1', JSON.stringify(r.groups.map(x => x.done)));
  fs.writeFileSync(path.join(tmp, 'a'), '2'); g(['add', '-A']); g(['commit', '-qm', `conveyor: KB-1 implement group 1/${r.groups.length}`]);
  r = b.plan({ touchSet: KB, limit: 8, slot: tmp, key: 'KB-1', since: planHead });
  check(r.groups[0].done && !r.groups[1].done && r.next === 2, 'group 1 committed after the plan: a resume goes on at group 2', JSON.stringify(r.groups.map(x => x.done)));
  check(!b.plan({ touchSet: KB, limit: 8, slot: tmp, key: 'KB-2', since: planHead }).groups[0].done, 'another ticket\'s commits never count');

  // The CLI in a run dir.
  const run = path.join(tmp, 'run'); fs.mkdirSync(run);
  fs.writeFileSync(path.join(run, 'plan.json'), JSON.stringify({ touch_set: KB }));
  fs.writeFileSync(path.join(run, 'task.json'), JSON.stringify({ key: 'KB-1' }));
  fs.writeFileSync(path.join(run, 'resolved-config.json'), JSON.stringify({ stages: { implement: { batch_files: 6 } } }));
  fs.writeFileSync(path.join(run, 'journal.json'), JSON.stringify({ workspace: { path: tmp }, checkpoints: { PLAN: { head: planHead } } }));
  const cli = spawnSync(process.execPath, [path.join(__dirname, '..', 'skills', 'run', 'lib', 'batches.js')], { encoding: 'utf8', env: { ...process.env, CONVEYOR2_RUN_DIR: run } });
  const out = JSON.parse(cli.stdout);
  check(cli.status === 0 && out.limit === 6 && out.groups.every(x => x.files.length <= 6) && out.batched, 'the CLI reads plan.json, stages.implement.batch_files and the slot from the run dir', cli.stdout.slice(0, 300) + cli.stderr);
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('\nWhat was proven (pr-sections.js --review)');
{
  const md = provenMd({ verdict: 'pass', round: 3, least_confident: ['the cache key on locale'], items: [
    { id: 'G1', kind: 'goal', status: 'proven', claim: 'blocked sellers are hidden', evidence: 'tests/Feature/SellerTest.php::test_hidden passed' },
    { id: 'F2', kind: 'finding', severity: 'BLOCKING', status: 'proven', claim: 'N+1 | in the list', evidence: 'eager load added' },
    { id: 'F3', kind: 'finding', severity: 'NIT', status: 'open', claim: 'naming' },
  ] });
  check(/## What was proven/.test(md) && /round 3: \*\*PASS\*\*/.test(md) && /\| G1 \| goal \| proven \|/.test(md) && /\| F2 \| BLOCKING/.test(md), 'a table of goals and gating findings with status and evidence', md);
  check(!/F3/.test(md) && /N\+1 \\\| in the list/.test(md) && /Least confident[\s\S]*cache key on locale/.test(md), 'NITs left out, pipes escaped, least_confident listed', md);
}

console.log(`\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
