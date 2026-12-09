#!/usr/bin/env node
'use strict';
/* Unit test of the stream-json -> progress-log formatter. Run: node mcp/test/stream-log.test.js */
const { formatEvent, createFormatter } = require('../stream-log');

let pass = 0, fail = 0;
const check = (cond, label, extra) => { if (cond) { pass++; console.log(`  ok    ${label}`); } else { fail++; console.log(`  FAIL  ${label}${extra ? '\n        ' + String(extra).slice(0, 800) : ''}`); } };
const at = new Date(2026, 11, 9, 11, 42, 3);
const one = ev => formatEvent(ev, at);

console.log('stream-log formatter');
check(one({ type: 'system', subtype: 'init', model: 'm1' })[0] === '[11:42:03] session started (model m1)', 'init becomes a session-started line', one({ type: 'system', subtype: 'init', model: 'm1' }));

let l = one({ type: 'assistant', message: { content: [
  { type: 'tool_use', name: 'Bash', input: { command: 'php artisan test', description: 'Run tests' } },
  { type: 'tool_use', name: 'Read', input: { file_path: 'core/app/X.php' } },
  { type: 'text', text: 'Plan is\nready.' },
] } });
check(l[0] === '[11:42:03] Bash: php artisan test (Run tests)', 'a Bash call shows its command and description', l[0]);
check(l[1] === '[11:42:03] Read: core/app/X.php', 'a file tool shows its path', l[1]);
check(l[2] === '[11:42:03] says: Plan is ready.', 'assistant text is folded onto one line', l[2]);

l = one({ type: 'user', message: { content: [
  { type: 'tool_result', content: 'fine' },
  { type: 'tool_result', is_error: true, content: [{ type: 'text', text: 'exit 1' }] },
] } });
check(l.length === 1 && /tool error: exit 1/.test(l[0]), 'only failed tool results are logged', l);

l = one({ type: 'result', subtype: 'success', duration_ms: 61000, total_cost_usd: 1.234, result: 'done' });
check(/session ended: success in 61s, \$1\.23/.test(l[0]) && /final: done/.test(l[1]), 'the result line has duration, cost and final text', l);

const long = one({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'x'.repeat(500) } }] } })[0];
check(long.length === 200 && long.endsWith('…'), 'long lines are cut to 200 characters', long.length);
check(one({ type: 'stream_event' }).length === 0 && one(null).length === 0, 'unknown events log nothing');

const logged = [], raw = [];
const f = createFormatter(s => logged.push(s), s => raw.push(s));
const ev = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Grep', input: { pattern: 'foo' } }] } });
f.feed(ev.slice(0, 10)); f.feed(ev.slice(10) + '\r\nplain text line\n'); f.feed('{"type":"system","subtype":"init","model":"m"}');
check(logged.length === 2 && /Grep: foo/.test(logged[0]) && logged[1] === 'plain text line\n', 'chunks split mid-line are joined; non-JSON passes through', logged);
f.end();
check(logged.length === 3 && /session started/.test(logged[2]) && raw.length === 3, 'end() flushes a last line with no newline', logged);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
