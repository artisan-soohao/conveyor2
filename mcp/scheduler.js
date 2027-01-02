'use strict';
/*
 * Scheduler: every scheduler.interval_min, while the Conveyor MCP server is up,
 * ask Jira for tickets labelled scheduler.label, in status scheduler.status (default "To Do"), up to scheduler.max_parallel at once. Scheduled runs never
 * stop for plan approval or a human decision: the plan is posted to the ticket as a record, open questions
 * are decided and written into the MR, and the run stops at an opened PR into scm.pr.target. The run itself
 * swaps the label (scheduled -> conveyor-running -> conveyor-pr-open | conveyor-needs-help).
 *
 * Groups (one Jira project, several repos): ~/.conveyor2/scheduler.yml, see
 * the README. A ticket carries a routing label `<route_prefix><repo name>` and
 * the run starts in that repo, which keeps its own .conveyor/config.yml.
 *
 * Each poll (and the loop, every few minutes) first resumes runs that stopped part-way:
 * interrupted scheduled runs at once, usage-limited runs once their retry_after has
 * passed (runs.autoResume). They continue from their last completed stage.
 *
 * State: ~/.conveyor2/scheduler.json { last_tick, groups: { name: last_tick }, picked: { KEY: ts },
 * last_error, last_error_at, error_streak, group_health: { name: { last_error, ... } } }.
 * Several MCP servers (Code + Desktop) may be up: last_tick is claimed before
 * work, so only one polls per interval. CONVEYOR2_NO_SCHEDULER=1 disables it.
 *
 * A failed poll is never silent: its error is recorded (cleared by the next
 * good poll), shown by conveyor_status and conveyor_poll, and a desktop
 * notification goes out when FAIL_NOTIFY_AFTER polls in a row fail. The search's
 * own output is kept in ~/.conveyor2/scheduler-search.log, with the path it took.
 *
 * The search: with scheduler.mcp_server set, Conveyor starts that MCP server and calls its
 * searchJiraIssuesUsingJql tool itself (jira-direct.js): no model, no tokens. An expired
 * login fails the poll at once with a "renew the login" error (notified on the first one).
 * Any other failure, or no mcp_server, falls back to a short read-only `claude -p --model haiku`.
 *
 * Windows: the fallback `claude -p` starts every configured MCP server. It gets
 * a hidden console (hiddenConsole) that those servers share, so a poll opens no
 * terminal windows. scheduler.mcp_server (or tracker.mcp_server; mcp_server in a
 * group) names the one Atlassian server to load (--strict-mcp-config), which
 * also stops the search from reaching for the wrong Atlassian connector.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const config = require('../engine/lib/config');
const runs = require('./runs');

const { home, readJson, hiddenConsole, treeOpts, killTree } = require('../engine/lib/common');
const { resolveYaml } = require('../engine/lib/yaml');
const STATE_FILE = () => path.join(home(), 'scheduler.json');
const DONE_LABELS = ['conveyor-running', 'conveyor-pr-open', 'conveyor-needs-help'];
const REPICK_MS = 24 * 3600 * 1000;
const FIND_TIMEOUT_MS = 4 * 60 * 1000;
const FAIL_NOTIFY_AFTER = 2;
const SEARCH_LOG = () => path.join(home(), 'scheduler-search.log');

const readState = () => { try { return JSON.parse(fs.readFileSync(STATE_FILE(), 'utf8')); } catch { return {}; } };
function writeState(s) { fs.mkdirSync(path.dirname(STATE_FILE()), { recursive: true }); fs.writeFileSync(STATE_FILE(), JSON.stringify(s, null, 2)); }

function buildJql(sc) {
  const parts = [`labels = "${sc.label}"`, `status = "${sc.status}"`, `labels not in (${DONE_LABELS.map(l => `"${l}"`).join(', ')})`];
  if (sc.jql) parts.push(`(${sc.jql})`);
  return `${parts.join(' AND ')} ORDER BY priority DESC, created ASC`;
}

/* An MCP server's definition, as Claude Code would resolve it for this repo (local, project
 * .mcp.json, user); CLAUDE_CONFIG_DIR moves ~/.claude.json. Lives in lean.js: runs use it too. */
const { mcpServerConfig } = require('./lean');

/* Ask Jira for candidate tickets (key + labels). With an MCP server named (scheduler.mcp_server),
 * the scheduler speaks MCP to it directly (jira-direct.js): no claude, no tokens. The `claude -p`
 * search is the fallback: when no server is named, or the direct call fails for a reason other
 * than an expired login. Which path ran is written to the search log. */
async function findCandidates(repo, sc, site, mcpServer, { direct = require('./jira-direct'), timeoutMs } = {}) {
  const logFile = SEARCH_LOG();
  try { fs.mkdirSync(home(), { recursive: true }); fs.writeFileSync(logFile, `[scheduler] ${new Date().toISOString()} search in ${repo}${mcpServer ? ` with only MCP server ${mcpServer}` : ''}\n`); } catch { }
  const log = s => { try { fs.appendFileSync(logFile, s + '\n'); } catch { } };
  if (!mcpServer) { log('[scheduler] path: claude -p (no scheduler.mcp_server set)'); return findCandidatesClaude(repo, sc, site, null, null); }
  const def = mcpServerConfig(mcpServer, repo);
  if (!def) return { error: `MCP server "${mcpServer}" (mcp_server in the scheduler config) is not in ~/.claude.json or ${path.join(repo, '.mcp.json')}` };
  log('[scheduler] path: direct MCP');
  let r;
  try { r = await direct.search({ def, cwd: repo, jql: buildJql(sc), site, KEY_RE: runs.KEY_RE, log, timeoutMs }); } catch (e) { r = { error: `direct search crashed: ${e.message}`, fallback: true }; }
  if (!r.error) { log(`[scheduler] direct MCP found: ${JSON.stringify(r.keys)}`); return { tickets: r.tickets, keys: r.keys, path: 'direct' }; }
  if (r.auth) {
    log(`[scheduler] ${r.error}`);
    if (r.token) return { error: `${mcpServer}: ${r.error} (details: ${logFile})`, auth: true, path: 'direct' };
    return { error: `the ${mcpServer} login has to be renewed (its OAuth token expired; sign in again: claude, /mcp, ${mcpServer}, Authenticate) (details: ${logFile})`, auth: true, path: 'direct' };
  }
  log(`[scheduler] direct MCP failed: ${r.error}\n[scheduler] path: claude -p (fallback)`);
  const c = await findCandidatesClaude(repo, sc, site, mcpServer, def);
  return { ...c, path: 'claude-fallback', direct_error: r.error };
}

/* The `claude -p` search (fallback). Read-only by instruction and by tool denylist. Appends to the search log. */
function findCandidatesClaude(repo, sc, site, mcpServer, def) {
  return new Promise(resolve => {
    const claude = runs.claudeBin();
    if (!claude) return resolve({ error: 'claude CLI not found' });
    const extra = ['--model', 'haiku'];
    let mcpFile = null;
    if (mcpServer) {
      fs.mkdirSync(home(), { recursive: true });
      // It may carry tokens: private to this user, and gone when the search ends.
      mcpFile = path.join(home(), `scheduler-mcp-${process.pid}-${Date.now()}.json`);
      fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { [mcpServer]: def } }), { mode: 0o600 });
      extra.push('--strict-mcp-config', '--mcp-config', mcpFile);
    }
    // With one server loaded there is no wrong Atlassian connector to pick: skip the site check.
    const prompt = `Use the Jira search tool (the tool whose name ends in searchJiraIssuesUsingJql) to run exactly this JQL: ${buildJql(sc)}\n` +
      (site && !mcpServer ? `Several Atlassian connectors may be connected. Use the one whose accessible resources include the site ${site}; check with the tool ending in getAccessibleAtlassianResources before searching.\n` : '') +
      (site && mcpServer ? `The site is ${site}.\n` : '') +
      'Return at most 20 issues. Reply with ONLY a JSON array with one object per issue: {"key":"KB-1","labels":["a","b"]}, or [] if none. ' +
      'This is read-only: do not edit, comment on or transition anything, and do not use any other tool. If you cannot reach Jira, reply with exactly: ERROR <reason>';
    const { cmd, args, shell } = runs.claudeCommand(claude, [...extra, '--permission-mode', 'bypassPermissions', '--disallowedTools', 'Bash,Edit,Write,NotebookEdit', '-p', prompt]);
    const logFile = SEARCH_LOG();
    let errFd = null;
    try { fs.mkdirSync(home(), { recursive: true }); errFd = fs.openSync(logFile, 'a'); } catch { }
    let out = '', done = false, child = null, timer = null;
    const finish = r => {
      if (done) return;
      done = true; clearTimeout(timer);
      if (mcpFile) try { fs.unlinkSync(mcpFile); } catch { }
      try { fs.appendFileSync(logFile, `\n[scheduler] answer:\n${out}\n`); } catch { }
      if (r.error) r.error += ` (details: ${logFile})`;
      resolve(r);
    };
    // stderr goes to the log file: an inherited handle, which is also what gives
    // claude a hidden console instead of none (see hiddenConsole).
    try {
      child = spawn(cmd, args, hiddenConsole(treeOpts({ cwd: repo, shell, stdio: ['ignore', 'pipe', errFd === null ? 'ignore' : errFd], env: process.env })));
    } catch (e) { if (errFd !== null) try { fs.closeSync(errFd); } catch { } return finish({ error: e.message }); }
    if (errFd !== null) try { fs.closeSync(errFd); } catch { }
    timer = setTimeout(() => {
      // The whole tree: with a .cmd shim, killing the shell would leave claude and its MCP servers running.
      killTree(child);
      finish({ error: 'Jira search timed out' });
    }, FIND_TIMEOUT_MS);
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

/* Desktop notification, unless switched off (CONVEYOR2_NO_NOTIFY=1). */
function notifyDesktop(msg) {
  if (process.env.CONVEYOR2_NO_NOTIFY === '1') return false;
  try { return require('./notify').show({ url: null, ...msg }); } catch { return false; }
}

/* Where a scheduler's health lives in scheduler.json: top level for a repo's own, group_health[name] for a group. */
function healthOf(state, stateKey) {
  if (!stateKey) return state;
  state.group_health = state.group_health || {};
  return (state.group_health[stateKey] = state.group_health[stateKey] || {});
}

/* Record how a poll went. Returns the number of failed polls in a row. */
function recordResult(stateKey, error, now, label) {
  const s = readState();
  const h = healthOf(s, stateKey);
  if (error) {
    h.last_error = String(error).slice(0, 600);
    h.last_error_at = now;
    h.error_streak = (h.error_streak || 0) + 1;
  } else {
    delete h.last_error; delete h.last_error_at;
    h.error_streak = 0;
    h.last_ok_at = now;
  }
  if (label) h.name = label;
  writeState(s);
  return h.error_streak;
}

/* A failed poll: record it, and tell the user once it keeps failing (or at once when they asked for the poll). */
function failed({ stateKey, label, error, now, force, urgent, notify = notifyDesktop }) {
  const streak = recordResult(stateKey, error, now, label);
  // urgent (an expired login): it will not fix itself, so say so on the first failure.
  if (force || streak === FAIL_NOTIFY_AFTER || (urgent && streak === 1)) {
    notify({ title: urgent ? 'Conveyor: Jira login needs renewing' : force ? 'Conveyor: scheduler poll failed' : 'Conveyor: scheduler polls are failing',
      body: `${label}: ${String(error).slice(0, 200)}${streak > 1 ? ` (${streak} in a row)` : ''}` });
  }
  return { picked: [], skipped: [], error, error_streak: streak };
}

/* One poll of one scheduler (a repo's own, or a group). `find`, `notify` and `resumeStart` are injectable for tests. */
async function poll({ stateKey, label, sc, site, mcpServer, cwd, repoPaths, target, find, force, now, notify = notifyDesktop, resumeStart = runs.start, depCheck = null }) {
  const state = readState();
  const last = stateKey ? (state.groups || {})[stateKey] : state.last_tick;
  if (!force && last && now - last < sc.interval_min * 60000 * 0.8) return { picked: [], skipped: [], error: null, throttled: true };
  if (stateKey) { state.groups = state.groups || {}; state.groups[stateKey] = now; } else state.last_tick = now;
  writeState(state);   // claimed before the slow part

  // Interrupted scheduled runs (and usage-limited ones whose limit has reset) continue
  // from their last completed stage: their tickets are labelled conveyor-running, so
  // the Jira search would never find them again.
  let resumed = [];
  try { resumed = runs.autoResume({ now, repoPaths, startFn: resumeStart }).filter(x => x.resumed_as); } catch (e) { process.stderr.write(`conveyor: auto-resume failed: ${e.message}\n`); }

  const roots = new Set(repoPaths.map(p => path.resolve(p).toLowerCase()));
  const active = runs.allRuns().map(runs.current).filter(r => roots.has(path.resolve(r.repo).toLowerCase()) && (r.state === 'running' || r.state === 'starting'));
  const room = sc.max_parallel - active.length;
  const resumedLines = resumed.map(x => `${x.key} (resumed run ${x.id} as ${x.resumed_as})`);
  if (resumedLines.length) notify({ title: 'Conveyor: resumed', body: resumedLines.join(', ') });
  if (room <= 0) return { picked: [], skipped: [], resumed: resumedLines, error: null, full: true };

  let found;
  try { found = await find(cwd, sc, site, mcpServer); } catch (e) { found = { error: `Jira search crashed: ${(e && e.message) || e}` }; }
  if (!found || found.error) return failed({ stateKey, label, error: (found && found.error) || 'no answer from the Jira search', now, force, urgent: !!(found && found.auth), notify });
  recordResult(stateKey, null, now, label);

  const { routed, unrouted } = target(found.tickets || (found.keys || []).map(k => ({ key: k, labels: [] })));
  const picked = [], skipped = unrouted.map(u => `${u.key} (${u.reason})`);
  const st = readState(); st.picked = st.picked || {};

  // Hold tickets whose dependencies are not merged into the base yet (deps.js).
  let holds = {};
  if (depCheck && routed.length) {
    st.deps = st.deps || {};
    try {
      const r = await depCheck({ routed, cache: st.deps, now });
      holds = (r && r.holds) || {};
      for (const c of (r && r.comments) || []) { try { await (r.comment || (() => { }))(c.key, c.body); } catch (e) { process.stderr.write(`conveyor: could not comment on ${c.key}: ${e.message}\n`); } }
    } catch (e) {
      // Without an answer nothing is known about the order: hold everything this poll.
      for (const t of routed) holds[t.key] = { hold: true, reason: `dependency check failed: ${(e && e.message) || e}` };
    }
  }
  const wasHeld = st.held || {};
  st.held = {};
  for (const t of routed) {
    const h = holds[t.key];
    if (h && h.hold) {
      st.held[t.key] = { reason: h.reason, since: (wasHeld[t.key] && wasHeld[t.key].since) || now };
      skipped.push(`${t.key} (${h.reason})`);
      continue;
    }
    if (picked.length >= room) { skipped.push(`${t.key} (waiting for a free run)`); continue; }
    // A ticket whose last run stopped part-way is not held back by the 24h rule: starting it resumes that run.
    const last = st.picked[t.key] && now - st.picked[t.key] < REPICK_MS ? runs.latestFor(t.key, t.repo) : null;
    if (st.picked[t.key] && now - st.picked[t.key] < REPICK_MS && !(last && !runs.whyNotResumable(last, 'start'))) { skipped.push(`${t.key} (already picked in the last 24h)`); continue; }
    try {
      runs.start({ repo: t.repo, task: t.key, scheduled: { label: sc.label } });
      st.picked[t.key] = now; picked.push(`${t.name ? `${t.key} -> ${t.name}` : t.key}${wasHeld[t.key] ? ' (unblocked)' : ''}`);
    } catch (e) { skipped.push(`${t.key} (${String(e.message).split('\n')[0]})`); }
  }
  for (const k of Object.keys(st.picked)) if (now - st.picked[k] > 7 * 86400000) delete st.picked[k];
  for (const k of Object.keys(st.deps || {})) if (now - (st.deps[k].at || 0) > 30 * 86400000) delete st.deps[k];
  writeState(st);
  if (picked.length) notify({ title: 'Conveyor: scheduled pickup', body: picked.join(', ') });
  return { picked, skipped, resumed: resumedLines, error: null };
}

/* The dependency hold for a scheduler, or null when it is off (wait_for_dependencies: false) or
 * there is no MCP server to read tickets through. */
function depCheckFor({ sc, site, mcpServer, cwd, repos }) {
  if (sc.wait_for_dependencies === false || !mcpServer) return null;
  const def = mcpServerConfig(mcpServer, cwd);
  if (!def) return null;
  const deps = require('./deps');
  const log = s => { try { fs.appendFileSync(SEARCH_LOG(), s + '\n'); } catch { } };
  const jira = deps.jiraVia({ def, cwd, site, log });
  const judge = deps.claudeJudge({ cwd, model: sc.judge_model || 'sonnet' });
  const baseOf = repo => { try { const c = config.load(repo); return (c.scm.pr && c.scm.pr.target) || c.scm.base; } catch { return 'main'; } };
  return async ({ routed, cache, now }) => {
    const r = await deps.check({ routed, repos, routePrefix: sc.route_prefix || 'repo-', baseOf, cache, jira, judge, now });
    return { ...r, comment: (k, b) => jira.comment(k, b) };
  };
}

/* A repo's own scheduler (scheduler: in its .conveyor/config.yml). */
async function tick(repo, { find = findCandidates, force = false, now = Date.now(), notify = notifyDesktop, resumeStart, depCheck } = {}) {
  const cfg = config.load(repo);
  const sc = cfg.scheduler;
  if (!sc.enabled) return { picked: [], skipped: [], error: 'scheduler is not enabled in .conveyor/config.yml' };
  const label = path.basename(cfg.project.repo);
  const problems = config.problems(cfg);
  if (problems.length) return failed({ stateKey: null, label, error: `.conveyor/config.yml: ${problems.join('; ')}`, now, force, notify });
  const mcpServer = sc.mcp_server || cfg.tracker.mcp_server || null;
  if (depCheck === undefined) depCheck = depCheckFor({ sc, site: cfg.tracker.site, mcpServer, cwd: repo, repos: { [label]: repo } });
  return poll({ stateKey: null, label, sc, site: cfg.tracker.site, mcpServer,
    cwd: repo, repoPaths: [cfg.project.repo], find, force, now, notify, resumeStart, depCheck,
    target: tickets => ({ routed: tickets.map(t => ({ key: t.key, repo })), unrouted: [] }) });
}

/* A group: one Jira project, several repos. */
async function tickGroup(name, group, { find = findCandidates, force = false, now = Date.now(), notify = notifyDesktop, resumeStart, depCheck } = {}) {
  const first = Object.values(group.repos)[0];
  if (depCheck === undefined) depCheck = depCheckFor({ sc: group, site: group.site, mcpServer: group.mcp_server || null, cwd: first, repos: group.repos });
  return poll({ stateKey: name, label: `group ${name}`, sc: group, site: group.site, mcpServer: group.mcp_server || null,
    cwd: first, repoPaths: Object.values(group.repos), find, force, now, notify, resumeStart, depCheck,
    target: tickets => route(tickets, group) });
}

/* A project's open PRs that conflict with the base (conflicts.auto): conflicts.js starts a run for each. */
const CONFLICTS = 'conflicts ';
function tickConflicts(repo, cfg, { force = false, now = Date.now(), notify = notifyDesktop, conflictScan = require('./conflicts').scan } = {}) {
  const key = `${CONFLICTS}${cfg.project.slug}`;
  const state = readState();
  const last = (state.groups || {})[key];
  if (!force && last && now - last < cfg.scheduler.interval_min * 60000 * 0.8) return { picked: [], skipped: [], error: null, throttled: true };
  state.groups = { ...(state.groups || {}), [key]: now };
  writeState(state);
  const problems = config.problems(cfg);
  const r = problems.length ? { error: `.conveyor/config.yml: ${problems.join('; ')}` } : conflictScan({ repo: cfg.project.repo, cfg });
  if (r.error) return failed({ stateKey: key, label: key, error: r.error, now, force, notify });
  recordResult(key, null, now, key);
  if (r.started.length) notify({ title: 'Conveyor: resolving merge conflicts', body: r.started.join(', ') });
  return { picked: r.started, skipped: r.skipped, error: null };
}

/* Everything configured, once. Used by conveyor_poll. */
async function pollAll(resolveRepo, opts = {}) {
  const out = [];
  // One scheduler that throws must neither stop the others nor vanish: record it.
  const guard = async (stateKey, label, fn) => {
    try { return await fn(); } catch (e) {
      return failed({ stateKey, label, error: `poll crashed: ${(e && e.message) || e}`, now: opts.now || Date.now(), force: opts.force, notify: opts.notify });
    }
  };
  let repo = null, cfg = null;
  try { repo = resolveRepo(); cfg = config.load(repo); } catch { }
  // Before new tickets: a PR that conflicts is work already done, waiting to land.
  const conflictRepos = new Map();
  if (cfg && cfg.conflicts.auto) conflictRepos.set(path.resolve(cfg.project.repo).toLowerCase(), [repo, cfg]);
  for (const g of Object.values(loadGroups())) for (const p of Object.values(g.repos)) {
    try { const c = config.load(p); if (c.conflicts.auto) conflictRepos.set(path.resolve(p).toLowerCase(), [p, c]); } catch { }
  }
  for (const [p, c] of conflictRepos.values()) {
    const key = `${CONFLICTS}${c.project.slug}`;
    out.push([key, await guard(key, key, () => tickConflicts(p, c, opts))]);
  }
  if (cfg && cfg.scheduler.enabled) out.push(['this project', await guard(null, path.basename(cfg.project.repo), () => tick(repo, opts))]);
  for (const [name, g] of Object.entries(loadGroups())) out.push([name, await guard(name, `group ${name}`, () => tickGroup(name, g, opts))]);
  return out;
}

/* How each scheduler's polls have been going, from scheduler.json. */
function health() {
  const s = readState();
  const pick = h => ({ last_error: h.last_error || null, last_error_at: h.last_error_at || null, error_streak: h.error_streak || 0, last_ok_at: h.last_ok_at || null });
  const out = [];
  if (s.last_tick || s.last_error) out.push({ name: s.name || 'this project', last_tick: s.last_tick || null, ...pick(s) });
  const gh = s.group_health || {};
  for (const n of new Set([...Object.keys(s.groups || {}), ...Object.keys(gh)])) out.push({ name: n.startsWith(CONFLICTS) ? n : `group ${n}`, last_tick: (s.groups || {})[n] || null, ...pick(gh[n] || {}) });
  return out;
}

function age(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

/* Lines for conveyor_status / conveyor_poll; '' when no scheduler has run yet. */
function describeHealth(now = Date.now()) {
  return health().map(h => {
    const when = h.last_tick ? `last poll ${age(now - h.last_tick)} ago` : 'not polled yet';
    if (h.last_error) return `Scheduler (${h.name}): FAILING, ${when}: ${h.last_error} (${h.error_streak} failed poll(s) in a row, last ${age(now - h.last_error_at)} ago)`;
    return `Scheduler (${h.name}): OK, ${when}`;
  }).join('\n');
}

/* Starts polling in this MCP server. Quiet and harmless when nothing is configured. */
function startLoop(resolveRepo) {
  if (process.env.CONVEYOR2_NO_SCHEDULER === '1') return;
  const run = () => {
    // Plans left waiting past stages.plan.approval_ttl_hours give their slot back.
    try { runs.expireApprovals(); } catch (e) { process.stderr.write(`conveyor: approval expiry failed: ${e.message}\n`); }
    // Runs stopped by a usage limit continue once it resets; interrupted scheduled runs continue at once.
    try {
      const done = runs.autoResume().filter(x => x.resumed_as);
      if (done.length) notifyDesktop({ title: 'Conveyor: resumed', body: done.map(x => `${x.key} (${x.reason === 'usage_limit' ? 'usage limit reset' : 'interrupted'})`).join(', ') });
    } catch (e) { process.stderr.write(`conveyor: auto-resume failed: ${e.message}\n`); }
    pollAll(resolveRepo).catch(e => {
      process.stderr.write(`conveyor: scheduler poll crashed: ${e && e.stack || e}\n`);
      try { failed({ stateKey: null, label: 'scheduler', error: `poll crashed: ${(e && e.message) || e}`, now: Date.now() }); } catch { }
    });
  };
  let every = 15;
  try { const c = config.load(resolveRepo()); if (c.scheduler.enabled) every = Math.min(every, c.scheduler.interval_min); } catch { }
  for (const g of Object.values(loadGroups())) every = Math.min(every, g.interval_min);
  setTimeout(run, 30 * 1000).unref();
  setInterval(run, Math.max(5, every) * 60000 * 0.5).unref();   // poll() throttles per scheduler; checking twice per interval keeps drift small
}

function describe(r) {
  if (r.error) return `Scheduler: ${r.error}${r.error_streak > 1 ? ` (${r.error_streak} failed polls in a row)` : ''}`;
  if (r.throttled) return 'Scheduler: polled recently; try again later.';
  if (r.full) return 'Scheduler: all scheduled-run slots are busy.';
  const out = [];
  if (r.resumed && r.resumed.length) out.push(`Scheduler resumed: ${r.resumed.join(', ')}.`);
  out.push(r.picked.length ? `Scheduler picked up: ${r.picked.join(', ')}. Follow them with conveyor_status.` : 'Scheduler: no new labelled tickets.');
  if (r.skipped.length) out.push('Skipped: ' + r.skipped.join('; '));
  return out.join('\n');
}

module.exports = { findCandidatesClaude, tick, tickGroup, tickConflicts, pollAll, startLoop, buildJql, parseKeys, parseTickets, route, loadGroups, describe, describeHealth, health, age,
  findCandidates, mcpServerConfig, FAIL_NOTIFY_AFTER, DONE_LABELS };
