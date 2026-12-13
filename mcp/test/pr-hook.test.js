#!/usr/bin/env node
'use strict';
/* notify.on_pr: runs once when a run ends with a PR, passes the details in
 * CONVEYOR_* variables, and never throws. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { prHook } = require('../notify');
const { withDefaults } = require('../../engine/lib/config');

let failed = 0;
const check = (ok, name, extra) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !extra ? '' : `  ${extra}`}`); if (!ok) failed++; };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-prhook-'));
const out = path.join(tmp, 'env.json');
const script = path.join(tmp, 'dump.js');
fs.writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('CONVEYOR_')))))`);
const node = JSON.stringify(process.execPath);
const run = { id: 'tm-1-20260101-abcd', key: 'TM-1', repo: tmp, project: 'demo-123', branch: 'conveyor/tm-1' };

(async () => {
console.log('\nnotify.on_pr');

check(withDefaults({ scm: { base: 'main' } }, tmp).notify.on_pr === null, 'on_pr defaults to null');

check(await prHook({ command: `${node} ${JSON.stringify(script)}`, run, outcome: { status: 'blocked', pr_url: null }, cwd: tmp }) === null,
  'no PR: the hook does not run');
check(!fs.existsSync(out), 'no PR: nothing written');

check(await prHook({ command: null, run, outcome: { status: 'pr_opened', pr_url: 'https://x/pr/1' }, cwd: tmp }) === null,
  'no command: nothing runs');

const summary = `it's "quoted" & has $VARS and %VARS%`;
const r = await prHook({ command: `${node} ${JSON.stringify(script)}`, run, outcome: { status: 'pr_opened', pr_url: 'https://x/pr/1', summary }, cwd: tmp });
check(r && r.ran && r.code === 0 && r.error === null, 'PR: the hook runs and succeeds', JSON.stringify(r));
const env = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : {};
check(env.CONVEYOR_KEY === 'TM-1' && env.CONVEYOR_PR_URL === 'https://x/pr/1' && env.CONVEYOR_STATUS === 'pr_opened'
  && env.CONVEYOR_PROJECT === 'demo-123' && env.CONVEYOR_BRANCH === 'conveyor/tm-1' && env.CONVEYOR_RUN_ID === run.id,
'PR: details arrive in CONVEYOR_* variables', JSON.stringify(env));
check(env.CONVEYOR_SUMMARY === summary, 'summary arrives unmangled (no shell quoting)', JSON.stringify(env.CONVEYOR_SUMMARY));

const bad = await prHook({ command: `${node} -e "process.stderr.write('boom'); process.exit(3)"`, run, outcome: { status: 'needs_help', pr_url: 'https://x/pr/2' }, cwd: tmp });
check(bad && bad.code === 3 && /boom/.test(bad.error || ''), 'a failing hook is reported, not thrown', JSON.stringify(bad));

const slow = await prHook({ command: `${node} -e "setTimeout(()=>{}, 5000)"`, run, outcome: { status: 'pr_opened', pr_url: 'https://x/pr/3' }, cwd: tmp, timeoutMs: 300 });
check(slow && slow.error, 'a hung hook is stopped at the time limit', JSON.stringify(slow));

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { }
if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log('\nall passed');
})();
