// Stub of `claude -p --output-format stream-json` for engine tests. Replays the reviewer's scripted
// answer from FAKE_CLAUDE_SCRIPT (JSON: { reviewer: { out: <structured_output> } }).
'use strict';
const fs = require('fs');
let prompt = '';
process.stdin.on('data', d => (prompt += d)).on('end', () => {
  const script = JSON.parse(fs.readFileSync(process.env.FAKE_CLAUDE_SCRIPT, 'utf8'));
  const role = 'reviewer';
  fs.appendFileSync(process.env.FAKE_CLAUDE_SCRIPT + '.calls', role + '\n');
  fs.appendFileSync(process.env.FAKE_CLAUDE_SCRIPT + '.argv', JSON.stringify({ role, argv: process.argv.slice(2), env: { mem: process.env.CONVEYOR2_RUN_DIR || null, auto: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY || null } }) + '\n');
  const s = script[role] || { out: { findings: [], least_confident: [] } };
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, structured_output: s.out }) + '\n');
});
