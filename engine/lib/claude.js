'use strict';
/*
 * One headless `claude -p --output-format stream-json` call, shared by the review
 * engine and the pipeline runner.
 *
 *   parseStream(stdout) -> { result, bash: [{command, output, isError}] }
 *     result: the stream's final `result` event; bash: what the agent ACTUALLY ran,
 *     read from the transcript (not what it says it ran).
 *
 *   run({ claude, args, prompt, cwd, env, timeoutMs, onSpawn }) -> Promise<{ code, stdout, error }>
 *     Async, so the caller (the launcher) keeps its STOP watcher and hard timeout
 *     running and can kill the child (onSpawn hands it over).
 *
 * A .js "claude" (test stub) runs under this node, as everywhere else in Conveyor.
 */
const { spawn } = require('child_process');
const { IS_WIN, hiddenConsole } = require('./common');

function parseStream(stdout) {
  const uses = new Map(); const bash = []; let result = null;
  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let ev; try { ev = JSON.parse(line); } catch { continue; }
    const content = ev.message && Array.isArray(ev.message.content) ? ev.message.content : [];
    if (ev.type === 'assistant') for (const c of content)
      if (c.type === 'tool_use' && c.name === 'Bash') uses.set(c.id, String(c.input && c.input.command || ''));
    if (ev.type === 'user') for (const c of content) if (c.type === 'tool_result' && uses.has(c.tool_use_id)) {
      const text = typeof c.content === 'string' ? c.content : (c.content || []).map(x => x.text || '').join('\n');
      bash.push({ command: uses.get(c.tool_use_id), output: text, isError: !!c.is_error });
    }
    if (ev.type === 'result') result = ev;
  }
  return { result, bash };
}

function command(claude, args) {
  if (/\.js$/i.test(claude)) return { cmd: process.execPath, args: [claude, ...args], shell: false };
  if (IS_WIN && /\.(cmd|bat)$/i.test(claude)) return { cmd: `"${claude}"`, args: args.map(a => `"${String(a).replace(/"/g, '\\"')}"`), shell: true };
  return { cmd: claude, args, shell: false };
}

function run({ claude = 'claude', args, prompt, cwd, env, timeoutMs, onSpawn, onData }) {
  return new Promise(resolve => {
    const c = command(claude, args);
    let child;
    try {
      child = spawn(c.cmd, c.args, hiddenConsole({ cwd, env, shell: c.shell, stdio: ['pipe', 'pipe', 'pipe'] }));
    } catch (e) { return resolve({ code: null, stdout: '', error: e.message }); }
    if (onSpawn) onSpawn(child);
    let out = '', err = '', timedOut = false, done = false;
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; kill(child); }, timeoutMs) : null;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', d => { out += d; if (onData) onData(d); });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => { if (done) return; done = true; if (timer) clearTimeout(timer); resolve({ code: null, stdout: out, error: e.message }); });
    child.on('close', code => {
      if (done) return; done = true; if (timer) clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err, error: timedOut ? `timed out after ${Math.round(timeoutMs / 1000)}s` : null });
    });
    child.stdin.end(prompt || '');
  });
}

function kill(child) {
  if (!child || child.exitCode !== null) return;
  if (IS_WIN) require('child_process').spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], hiddenConsole({}));
  else try { child.kill('SIGTERM'); } catch { }
}

module.exports = { parseStream, run, kill, command };
