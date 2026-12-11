'use strict';
/*
 * Scheduler: every scheduler.interval_min, while the Conveyor MCP server is up,
 * ask Jira (through a short read-only `claude -p` session that uses the Atlassian
 * connector) for tickets labelled scheduler.label,
 * and start a run for each, up
 * in status scheduler.status (default "To Do"), up to scheduler.max_parallel at once. Scheduled runs use
 * scheduler.plan_approval (default by_complexity): a small plan goes straight to an opened PR into
 * scm.pr.target; a large or risky one posts the plan and waits for conveyor_approve_plan. The run itself
 * swaps the label (scheduled -> conveyor-running -> conveyor-pr-open | conveyor-needs-help | conveyor-needs-approval).
 *
 * Groups (one Jira project, several repos): ~/.conveyor2/scheduler.yml, see
 * the README. A ticket carries a routing label `<route_prefix><repo name>` and
 * the run starts in that repo, which keeps its own .conveyor/config.yml.
 *
 * State: ~/.conveyor2/scheduler.json { last_tick, groups: { name: last_tick }, picked: { KEY: ts } }.
 * Several MCP servers (Code + Desktop) may be up: last_tick is claimed before
 * work, so only one polls per interval. CONVEYOR2_NO_SCHEDULER=1 disables it.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const config = require('../engine/lib/config');
const runs = require('./runs');

const { home } = require('../engine/lib/common');
const { resolveYaml } = require('../engine/lib/yaml');
const STATE_FILE = () => path.join(home(), 'scheduler.json');
const DONE_LABELS = ['conveyor-running', 'conveyor-pr-open', 'conveyor-needs-help', 'conveyor-needs-approval'];
const REPICK_MS = 24 * 3600 * 1000;
const FIND_TIMEOUT_MS = 4 * 60 * 1000;

const readState = () => { try { return JSON.parse(fs.readFileSync(STATE_FILE(), 'utf8')); } catch { return {}; } };
function writeState(s) { fs.mkdirSync(path.dirname(STATE_FILE()), { recursive: true }); fs.writeFileSync(STATE_FILE(), JSON.stringify(s, null, 2)); }

function buildJql(sc) {
  const parts = [`labels = "${sc.label}"`, `status = "${sc.status}"`, `labels not in (${DONE_LABELS.map(l => `"${l}"`).join(', ')})`];
  if (sc.jql) parts.push(`(${sc.jql})`);
  return `${parts.join(' AND ')} ORDER BY priority DESC, created ASC`;
}

/* Ask Jira for candidate tickets (key + labels). Read-only by instruction and by tool denylist. */
function findCandidates(repo, sc, site) {
  return new Promise(resolve => {
    const claude = runs.claudeBin();
    if (!claude) return resolve({ error: 'claude CLI not found' });
    const prompt = `Use the Jira search tool (the tool whose name ends in searchJiraIssuesUsingJql) to run exactly this JQL: ${buildJql(sc)}\n` +
      (site ? `Several Atlassian connectors may be connected. Use the one whose accessible resources include the site ${site}; check with the tool ending in getAccessibleAtlassianResources before searching.\n` : '') +
      'Return at most 20 issues. Reply with ONLY a JSON array with one object per issue: {"key":"KB-1","labels":["a","b"]}, or [] if none. ' +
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
    child.on('close', () => finish(parseTickets(out)));
  });
}

/* Accepts ["KB-1"] or [{"key":"KB-1","labels":[...]}]. */
function parseTickets(text) {
  const t = String(text || '');
  const m = /\[[\s\S]*\]/.exec(t);
  if (m) {
    try {
      const a = JSON.parse(m[0]);
      if (Array.isArray(a)) {
        const tickets = a.map(x => typeof x === 'string' ? { key: x, labels: [] } : { key: String(x && x.key), labels: Array.isArray(x && x.labels) ? x.labels.map(String) : [] })
          .filter(x => runs.KEY_RE.test(x.key));
        return { tickets, keys: tickets.map(x => x.key) };
      }
    } catch { }
  }
  return { error: (/ERROR\s+(.*)/.exec(t) || [])[1] || 'could not read a list of tickets from the Jira search' };
}
const parseKeys = parseTickets;

/* Which repo does each ticket go to? Label `<route_prefix><repo name>`. Pure. */
function route(tickets, group) {
  const prefix = group.route_prefix || 'repo-';
  const repos = group.repos || {};
  const routed = [], unrouted = [];
  for (const t of tickets) {
    const names = (t.labels || []).filter(l => l.startsWith(prefix)).map(l => l.slice(prefix.length));
    if (names.length === 0) { unrouted.push({ key: t.key, reason: `no ${prefix}<repo> label` }); continue; }
    if (names.length > 1) { unrouted.push({ key: t.key, reason: `more than one repo label (${names.join(', ')})` }); continue; }
    if (!repos[names[0]]) { unrouted.push({ key: t.key, reason: `unknown repo "${names[0]}" (known: ${Object.keys(repos).join(', ')})` }); continue; }
    routed.push({ key: t.key, name: names[0], repo: repos[names[0]] });
  }
  return { routed, unrouted };
}

/* ~/.conveyor2/scheduler.yml -> { groupName: group }. Missing or broken file = no groups. */
function loadGroups() {
  try {
    const y = resolveYaml(fs.readFileSync(path.join(home(), 'scheduler.yml'), 'utf8')) || {};
    const out = {};
    for (const [name, g] of Object.entries(y.groups || {})) {
      if (!g || !g.repos || g.enabled === false) continue;
      const repos = {};
      for (const [n, p] of Object.entries(g.repos)) repos[n] = require('../engine/lib/common').expand(String(p));
      out[name] = { label: 'scheduled', status: 'To Do', interval_min: 15, max_parallel: 3, route_prefix: 'repo-', ...g, repos };
    }
    return out;
  } catch { return {}; }
}

/* One poll of one scheduler (a repo's own, or a group). `find` is injectable for tests. */
async function poll({ stateKey, sc, site, cwd, repoPaths, target, find, force, now }) {
  const state = readState();
  const last = stateKey ? (state.groups || {})[stateKey] : state.last_tick;
  if (!force && last && now - last < sc.interval_min * 60000 * 0.8) return { picked: [], skipped: [], error: null, throttled: true };
  if (stateKey) { state.groups = state.groups || {}; state.groups[stateKey] = now; } else state.last_tick = now;
  writeState(state);   // claimed before the slow part

  const roots = new Set(repoPaths.map(p => path.resolve(p).toLowerCase()));
  const active = runs.allRuns().map(runs.current).filter(r => roots.has(path.resolve(r.repo).toLowerCase()) && (r.state === 'running' || r.state === 'starting'));
  const room = sc.max_parallel - active.length;
  if (room <= 0) return { picked: [], skipped: [], error: null, full: true };

  const found = await find(cwd, sc, site);
  if (found.error) return { picked: [], skipped: [], error: found.error };

  const { routed, unrouted } = target(found.tickets || (found.keys || []).map(k => ({ key: k, labels: [] })));
  const picked = [], skipped = unrouted.map(u => `${u.key} (${u.reason})`);
  const st = readState(); st.picked = st.picked || {};
  for (const t of routed) {
    if (picked.length >= room) { skipped.push(`${t.key} (waiting for a free run)`); continue; }
    if (st.picked[t.key] && now - st.picked[t.key] < REPICK_MS) { skipped.push(`${t.key} (already picked in the last 24h)`); continue; }
    try {
      runs.start({ repo: t.repo, task: t.key, scheduled: { label: sc.label, plan_approval: sc.plan_approval } });
      st.picked[t.key] = now; picked.push(t.name ? `${t.key} -> ${t.name}` : t.key);
    } catch (e) { skipped.push(`${t.key} (${String(e.message).split('\n')[0]})`); }
  }
  for (const k of Object.keys(st.picked)) if (now - st.picked[k] > 7 * 86400000) delete st.picked[k];
  writeState(st);
  if (picked.length) { try { require('./notify').show({ title: 'Conveyor: scheduled pickup', body: picked.join(', '), url: null }); } catch { } }
  return { picked, skipped, error: null };
}

/* A repo's own scheduler (scheduler: in its .conveyor/config.yml). */
async function tick(repo, { find = findCandidates, force = false, now = Date.now() } = {}) {
  const cfg = config.load(repo);
  const sc = cfg.scheduler;
  if (!sc.enabled) return { picked: [], skipped: [], error: 'scheduler is not enabled in .conveyor/config.yml' };
  const problems = config.problems(cfg);
  if (problems.length) return { picked: [], skipped: [], error: problems.join('; ') };
  return poll({ stateKey: null, sc, site: cfg.tracker.site, cwd: repo, repoPaths: [cfg.project.repo], find, force, now,
    target: tickets => ({ routed: tickets.map(t => ({ key: t.key, repo })), unrouted: [] }) });
}

/* A group: one Jira project, several repos. */
async function tickGroup(name, group, { find = findCandidates, force = false, now = Date.now() } = {}) {
  const first = Object.values(group.repos)[0];
  return poll({ stateKey: name, sc: group, site: group.site, cwd: first, repoPaths: Object.values(group.repos), find, force, now,
    target: tickets => route(tickets, group) });
}

/* Everything configured, once. Used by conveyor_poll. */
async function pollAll(resolveRepo, opts = {}) {
  const out = [];
  let repo = null, cfg = null;
  try { repo = resolveRepo(); cfg = config.load(repo); } catch { }
  if (cfg && cfg.scheduler.enabled) out.push(['this project', await tick(repo, opts)]);
  for (const [name, g] of Object.entries(loadGroups())) out.push([name, await tickGroup(name, g, opts)]);
  return out;
}

/* Starts polling in this MCP server. Quiet and harmless when nothing is configured. */
function startLoop(resolveRepo) {
  if (process.env.CONVEYOR2_NO_SCHEDULER === '1') return;
  const run = () => { pollAll(resolveRepo).catch(() => { }); };
  let every = 15;
  try { const c = config.load(resolveRepo()); if (c.scheduler.enabled) every = Math.min(every, c.scheduler.interval_min); } catch { }
  for (const g of Object.values(loadGroups())) every = Math.min(every, g.interval_min);
  setTimeout(run, 30 * 1000).unref();
  setInterval(run, Math.max(5, every) * 60000 * 0.5).unref();   // poll() throttles per scheduler; checking twice per interval keeps drift small
}

function describe(r) {
  if (r.error) return `Scheduler: ${r.error}`;
  if (r.throttled) return 'Scheduler: polled recently; try again later.';
  if (r.full) return 'Scheduler: all scheduled-run slots are busy.';
  const out = [r.picked.length ? `Scheduler picked up: ${r.picked.join(', ')}. Follow them with conveyor_status.` : 'Scheduler: no new labelled tickets.'];
  if (r.skipped.length) out.push('Skipped: ' + r.skipped.join('; '));
  return out.join('\n');
}

module.exports = { tick, tickGroup, pollAll, startLoop, buildJql, parseKeys, parseTickets, route, loadGroups, describe, DONE_LABELS };
