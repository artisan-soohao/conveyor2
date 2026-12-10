'use strict';
/*
 * Scheduler: every scheduler.interval_min, while the Conveyor MCP server is up,
 * ask Jira (through a short read-only `claude -p` session that uses the Atlassian
 * connector) for tickets labelled scheduler.label,
 * and start a run for each, up
 * in status scheduler.status (default "To Do"), up to scheduler.max_parallel at once. Scheduled runs skip the plan gate and stop
 * at an opened PR into scm.pr.target. The run itself swaps the label
 * (scheduled -> conveyor-running -> conveyor-pr-open | conveyor-needs-help).
 *
 * State: ~/.conveyor2/scheduler.json { last_tick, picked: { KEY: ts } }.
 * Several MCP servers (Code + Desktop) may be up: last_tick is claimed before
 * work, so only one polls per interval. CONVEYOR2_NO_SCHEDULER=1 disables it.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const config = require('../engine/lib/config');
const runs = require('./runs');

const { home } = require('../engine/lib/common');
const STATE_FILE = () => path.join(home(), 'scheduler.json');
const DONE_LABELS = ['conveyor-running', 'conveyor-pr-open', 'conveyor-needs-help'];
const REPICK_MS = 24 * 3600 * 1000;
const FIND_TIMEOUT_MS = 4 * 60 * 1000;

const readState = () => { try { return JSON.parse(fs.readFileSync(STATE_FILE(), 'utf8')); } catch { return {}; } };
function writeState(s) { fs.mkdirSync(path.dirname(STATE_FILE()), { recursive: true }); fs.writeFileSync(STATE_FILE(), JSON.stringify(s, null, 2)); }

function buildJql(sc) {
  const parts = [`labels = "${sc.label}"`, `status = "${sc.status}"`, `labels not in (${DONE_LABELS.map(l => `"${l}"`).join(', ')})`];
  if (sc.jql) parts.push(`(${sc.jql})`);
  return `${parts.join(' AND ')} ORDER BY priority DESC, created ASC`;
}

/* Ask Jira for candidate keys. Read-only by instruction and by tool denylist. */
function findCandidates(repo, sc) {
  return new Promise(resolve => {
    const claude = runs.claudeBin();
    if (!claude) return resolve({ error: 'claude CLI not found' });
    const prompt = `Use the Jira search tool (the tool whose name ends in searchJiraIssuesUsingJql) to run exactly this JQL: ${buildJql(sc)}\n` +
      'Return at most 20 issues. Reply with ONLY a JSON array of the issue keys, for example ["KB-1","KB-2"], or [] if none. ' +
      'This is read-only: do not edit, comment on or transition anything, and do not use any other tool. If you cannot reach Jira, reply with exactly: ERROR <reason>';
    const IS_WIN = process.platform === 'win32';
    let cmd = claude, args = ['--permission-mode', 'bypassPermissions', '--disallowedTools', 'Bash,Edit,Write,NotebookEdit', '-p', prompt];
    let shell = false;
    if (/\.js$/i.test(cmd)) { args = [cmd, ...args]; cmd = process.execPath; }
    else if (IS_WIN && /\.(cmd|bat)$/i.test(cmd)) { shell = true; cmd = `"${cmd}"`; args = args.map(a => `"${String(a).replace(/"/g, '\\"')}"`); }
    let out = '', done = false;
    const finish = r => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    const child = spawn(cmd, args, { cwd: repo, shell, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    const timer = setTimeout(() => { try { child.kill(); } catch { } finish({ error: 'Jira search timed out' }); }, FIND_TIMEOUT_MS);
    child.stdout.on('data', d => { out += d; });
    child.on('error', e => finish({ error: e.message }));
    child.on('close', () => finish(parseKeys(out)));
  });
}

function parseKeys(text) {
  const t = String(text || '');
  const m = /\[[^\]]*\]/.exec(t);
  if (m) { try { const a = JSON.parse(m[0]); if (Array.isArray(a)) return { keys: a.map(String).filter(k => runs.KEY_RE.test(k)) }; } catch { } }
  return { error: (/ERROR\s+(.*)/.exec(t) || [])[1] || 'could not read a list of tickets from the Jira search' };
}

/* One poll. `find` is injectable for tests. Returns { picked, skipped, error }. */
async function tick(repo, { find = findCandidates, force = false, now = Date.now() } = {}) {
  const cfg = config.load(repo);
  const sc = cfg.scheduler;
  if (!sc.enabled) return { picked: [], skipped: [], error: 'scheduler is not enabled in .conveyor/config.yml' };
  const problems = config.problems(cfg);
  if (problems.length) return { picked: [], skipped: [], error: problems.join('; ') };

  const state = readState();
  if (!force && state.last_tick && now - state.last_tick < sc.interval_min * 60000 * 0.8) return { picked: [], skipped: [], error: null, throttled: true };
  state.last_tick = now; writeState(state);   // claimed before the slow part

  const active = runs.allRuns().map(runs.current).filter(r => r.repo === cfg.project.repo && (r.state === 'running' || r.state === 'starting'));
  const room = sc.max_parallel - active.length;
  if (room <= 0) return { picked: [], skipped: [], error: null, full: true };

  const found = await find(repo, sc);
  if (found.error) return { picked: [], skipped: [], error: found.error };

  const picked = [], skipped = [];
  const st = readState(); st.picked = st.picked || {};
  for (const key of found.keys) {
    if (picked.length >= room) { skipped.push(`${key} (waiting for a free run)`); continue; }
    if (st.picked[key] && now - st.picked[key] < REPICK_MS) { skipped.push(`${key} (already picked in the last 24h)`); continue; }
    try {
      runs.start({ repo, task: key, scheduled: true });
      st.picked[key] = now; picked.push(key);
    } catch (e) { skipped.push(`${key} (${String(e.message).split('\n')[0]})`); }
  }
  for (const k of Object.keys(st.picked)) if (now - st.picked[k] > 7 * 86400000) delete st.picked[k];
  writeState(st);
  if (picked.length) { try { require('./notify').show({ title: 'Conveyor: scheduled pickup', body: picked.join(', '), url: null }); } catch { } }
  return { picked, skipped, error: null };
}

/* Starts polling in this MCP server. Quiet and harmless when not configured. */
function startLoop(resolveRepo) {
  if (process.env.CONVEYOR2_NO_SCHEDULER === '1') return;
  let repo = null, cfg = null;
  try { repo = resolveRepo(); cfg = config.load(repo); } catch { return; }
  if (!cfg.scheduler.enabled) return;
  const run = () => { tick(repo).catch(() => { }); };
  setTimeout(run, 30 * 1000).unref();
  setInterval(run, Math.max(5, cfg.scheduler.interval_min) * 60000 * 0.5).unref();   // tick() throttles; checking twice per interval keeps drift small
}

function describe(r) {
  if (r.error) return `Scheduler: ${r.error}`;
  if (r.throttled) return 'Scheduler: polled recently; try again later.';
  if (r.full) return 'Scheduler: all scheduled-run slots are busy.';
  const out = [r.picked.length ? `Scheduler picked up: ${r.picked.join(', ')}. Follow them with conveyor_status.` : 'Scheduler: no new labelled tickets.'];
  if (r.skipped.length) out.push('Skipped: ' + r.skipped.join('; '));
  return out.join('\n');
}

module.exports = { tick, startLoop, buildJql, parseKeys, describe, DONE_LABELS };
