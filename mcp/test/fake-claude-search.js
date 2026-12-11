#!/usr/bin/env node
'use strict';
/*
 * Stand-in for the scheduler's `claude -p` Jira search. Records its argv (and
 * the --mcp-config file's contents, which the scheduler deletes afterwards) in
 * FAKE_SEARCH_OUT, writes a line to stderr, and answers with FAKE_SEARCH_ANSWER.
 */
const fs = require('fs');
const argv = process.argv.slice(2);
const i = argv.indexOf('--mcp-config');
const mcp = i >= 0 ? JSON.parse(fs.readFileSync(argv[i + 1], 'utf8')) : null;
fs.writeFileSync(process.env.FAKE_SEARCH_OUT, JSON.stringify({ argv, mcp, cwd: process.cwd() }));
process.stderr.write('fake-search: stderr line\n');
process.stdout.write(process.env.FAKE_SEARCH_ANSWER || '[]');
