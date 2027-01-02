#!/usr/bin/env node
// Stub of a pipeline fix agent (`claude -p ... --json-schema`): logs its argv, makes a change in
// its cwd, swaps the review engine's fake script for the next round (FAKE_NEXT_SCRIPT), and
// reports the structured output in FAKE_AGENT_OUT (default: done, one decision, one note).
'use strict';
const fs = require('fs');
const path = require('path');
let prompt = '';
process.stdin.on('data', d => (prompt += d)).on('end', () => {
  const log = process.env.FAKE_AGENT_LOG;
  // FAKE_RESOLVE ({ "file": "content" }): the conflict resolver writes these and nothing else.
  const resolver = /You are the conflict resolver/.test(prompt);
  const role = resolver ? 'conflict_resolver' : /test author/.test(prompt) ? 'test_author' : 'implementer';
  if (log) fs.appendFileSync(log, JSON.stringify({ role, argv: process.argv.slice(2), prompt: prompt.slice(0, resolver ? 6000 : 2000) }) + '\n');
  if (resolver) {
    for (const [f, c] of Object.entries(JSON.parse(process.env.FAKE_RESOLVE || '{}'))) fs.writeFileSync(path.join(process.cwd(), f), c);
    process.stdout.write(JSON.stringify({ type: 'result', is_error: false, structured_output: JSON.parse(process.env.FAKE_RESOLVE_OUT) }) + '\n');
    return;
  }
  fs.appendFileSync(path.join(process.cwd(), `fixed-by-${role}.txt`), 'x\n');
  // FAKE_AGENT_WRITE ({ "file", "content" }): something else happens while the agent works (the user flips a switch).
  if (process.env.FAKE_AGENT_WRITE) { const w = JSON.parse(process.env.FAKE_AGENT_WRITE); fs.writeFileSync(w.file, w.content); }
  if (process.env.FAKE_NEXT_SCRIPT && process.env.FAKE_CLAUDE_SCRIPT) fs.copyFileSync(process.env.FAKE_NEXT_SCRIPT, process.env.FAKE_CLAUDE_SCRIPT);
  const out = process.env.FAKE_AGENT_OUT ? JSON.parse(process.env.FAKE_AGENT_OUT)
    : { status: 'done', decisions: [{ question: 'q', decision: 'd', why: 'w' }], notes_for_reviewer: [`${role} note`] };
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, structured_output: out }) + '\n');
});
