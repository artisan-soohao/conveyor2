#!/usr/bin/env node
// Stand-in for gh (CONVEYOR2_GH): logs its arguments and the comment body to FAKE_GH_LOG, answers
// `pr view` with FAKE_GH_STATE (default OPEN) and `pr list` with FAKE_GH_LIST.
'use strict';
const fs = require('fs');
const a = process.argv.slice(2);
const i = a.indexOf('--body-file');
if (process.env.FAKE_GH_LOG) fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ args: a, body: i >= 0 ? fs.readFileSync(a[i + 1], 'utf8') : null }) + '\n');
if (a[1] === 'view') process.stdout.write(JSON.stringify({ state: process.env.FAKE_GH_STATE || 'OPEN' }));
if (a[1] === 'list') process.stdout.write(process.env.FAKE_GH_LIST || '[]');
