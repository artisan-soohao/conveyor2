#!/usr/bin/env node
'use strict';
/*
 * settings.json: the review switch (engine/lib/settings.js), read fresh on every call
 * so runs in flight see a change; its CLI is what the run skill and the pane use.
 * Run: node engine/tests/settings.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor2-settings-'));
process.env.CONVEYOR2_HOME = HOME;
const settings = require('../lib/settings');
const CLI = path.join(__dirname, '..', 'lib', 'settings.js');
const cli = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', env: { ...process.env, CONVEYOR2_HOME: HOME } });
let pass = 0, fail = 0;
const check = (cond, label, extra) => { if (cond) { pass++; console.log(`  ok    ${label}`); } else { fail++; console.log(`  FAIL  ${label}${extra !== undefined ? ' — ' + JSON.stringify(extra) : ''}`); } };
const write = s => fs.writeFileSync(path.join(HOME, 'settings.json'), typeof s === 'string' ? s : JSON.stringify(s));

check(settings.reviewEnabled('p') === true, 'no settings file: review on');
write('{not json'); check(settings.reviewEnabled('p') === true, 'unreadable settings: review on');
write({ review: false }); check(settings.reviewEnabled('p') === false && settings.reviewEnabled() === false, 'review: false switches it off for every project');
write({ review: { enabled: false } }); check(settings.reviewEnabled('p') === false, '{ enabled: false } too');
write({ review: false, projects: { p: { review: true } } });
check(settings.reviewEnabled('p') === true && settings.reviewEnabled('q') === false, "a project's own setting wins");
write({ review: true }); check(settings.reviewEnabled('p') === true, 'read fresh: a change is seen on the next call');

fs.rmSync(path.join(HOME, 'settings.json'));
let r = cli('review', 'p'); check(r.status === 0 && r.stdout.trim() === 'on', 'CLI: on, exit 0', r);
r = cli('set', 'review', 'off'); check(r.status === 0 && JSON.parse(r.stdout).review === false, 'CLI set review off', r);
r = cli('review', 'p'); check(r.status === 3 && r.stdout.trim() === 'off', 'CLI: off, exit 3', r);
r = cli('set', 'review', 'on', 'p'); check(r.status === 0 && cli('review', 'p').status === 0 && cli('review', 'q').status === 3, 'CLI set per project');
check(cli('set', 'review', 'maybe').status === 2, 'CLI rejects a bad value');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
