'use strict';
/*
 * The scheduler's Jira search without a model: start the Atlassian MCP server
 * the scheduler config names (scheduler.mcp_server) and speak MCP to it over
 * HTTP (mcp-http.js) or stdio ourselves — initialize, tools/list, then the tool ending in
 * searchJiraIssuesUsingJql. No `claude` process, no tokens.
 *
 * A small hand-written JSON-RPC client (newline-delimited JSON, as the MCP stdio
 * transport defines it): Conveyor has no dependencies, and this needs four requests.
 *
 * Result: { tickets, keys } like scheduler.parseTickets, or { error, auth?, fallback? }:
 *   auth: true      the server wants an interactive sign-in (mcp-remote's OAuth); the
 *                   poll fails with a "renew the login" error, no fallback.
 *   fallback: true  anything else went wrong; the scheduler may try `claude -p` instead.
 *
 * The cloudId: when the search tool's cloudId accepts a site URL, the site is passed
 * as is; otherwise it is resolved once through getAccessibleAtlassianResources and
 * cached in ~/.conveyor2/atlassian-cloud-ids.json.
 *
 * Atlassian's remote MCP V1 (/v1/mcp, removed 2027-03-01) and V2 (/v2/mcp) both work. The
 * version is read from the server's own tool schemas, never from its URL (isV2 below):
 *   - V2 wraps every answer in { data: ... }: issuesOf/issueOf unwrap it.
 *   - getJiraIssue: V2 answers a "compact" view unless asked; ticketArgs adds view: "full" (which
 *     with `fields` returns them all, story points under fields.customFields).
 *   - editJiraIssue: V2 takes fields as a list of { id, value }, V1 as an object.
 *   - transitions: V2 has no getTransitionsForJiraIssue; transitionTo moves by targetStatus, and
 *     reads the list through executeRead listJiraIssueTransitions when it has to.
 */
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { home, hiddenConsole, treeOpts, killTree } = require('../engine/lib/common');
const http = require('./mcp-http');

const TIMEOUT_MS = 90 * 1000;
// What mcp-remote prints when its cached token no longer works and it starts a browser sign-in.
const AUTH_RE = /Authentication required|Please authorize this client|Waiting for authorization|OAuth callback server running|invalid_grant/i;
const CLOUD_IDS = () => path.join(home(), 'atlassian-cloud-ids.json');

const hostOf = s => String(s || '').replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
const readIds = () => { try { return JSON.parse(fs.readFileSync(CLOUD_IDS(), 'utf8')) || {}; } catch { return {}; } };
function saveId(site, id) {
  try { const m = readIds(); m[hostOf(site)] = id; fs.mkdirSync(home(), { recursive: true }); fs.writeFileSync(CLOUD_IDS(), JSON.stringify(m, null, 2)); } catch { }
}

/* V2 answers { data: <the answer> }; V1 answers the answer itself. */
function unwrap(v) {
  return v && typeof v === 'object' && !Array.isArray(v) && v.data && typeof v.data === 'object' && !v.fields && !v.issues ? v.data : v;
}
/* Issues out of a searchJiraIssuesUsingJql answer: {issues:[...]}, {issues:{nodes:[...]}} or a bare array
 * (each possibly inside V2's { data }). */
function issuesOf(v) {
  v = unwrap(v);
  if (Array.isArray(v)) return v;
  if (!v || typeof v !== 'object') return null;
  if (Array.isArray(v.issues)) return v.issues;
  if (v.issues && Array.isArray(v.issues.nodes)) return v.issues.nodes;
  if (Array.isArray(v.nodes)) return v.nodes;
  return null;
}
function textOf(result) {
  return ((result && result.content) || []).filter(c => c && c.type === 'text').map(c => c.text).join('\n');
}
/* A tools/call result -> { tickets, keys } or { error }. KEY_RE filters out anything that is not a ticket key. */
function parseSearchResult(result, KEY_RE) {
  const text = textOf(result);
  if (result && result.isError) return { error: `Jira search tool error: ${text.slice(0, 300) || 'no details'}` };
  let data = result && result.structuredContent;
  if (!issuesOf(data)) { try { data = JSON.parse(text); } catch { data = null; } }
  const list = issuesOf(data);
  if (!list) return { error: `could not read issues from the Jira search answer: ${text.slice(0, 200)}` };
  const tickets = list.map(i => ({ key: String(i && i.key), labels: Array.isArray(i && i.fields && i.fields.labels) ? i.fields.labels.map(String) : [] }))
    .filter(t => KEY_RE.test(t.key));
  return { tickets, keys: tickets.map(t => t.key) };
}

/* Connect to `def` (an mcpServers entry) and run fn(rpc, tools): over HTTP when the entry has its own
 * Authorization header or a saved mcp-remote login that is still valid (mcp-http.js), else by starting
 * the local server. An HTTP problem before fn has run falls back to the local server; once fn has
 * started it does not, because fn may already have changed the ticket. */
async function withServer(def, cwd, log, fn, timeoutMs) {
  const t = http.target(def);
  if (!t.url) {
    if (def && def.type === 'http') return { error: `cannot call the MCP server over HTTP: ${t.reason}`, fallback: true };
    return withLocalServer(def, cwd, log, fn, timeoutMs);
  }
  let conn;
  try {
    conn = await http.connect(t, Date.now() + timeoutMs, { name: 'conveyor-scheduler', version: '2' });
  } catch (e) {
    const rejected = e.status === 401 || e.status === 403;
    if (t.login === 'saved') {
      log(`[direct] HTTP failed (${e.message}); starting the local server`);
      return withLocalServer(def, cwd, log, fn, timeoutMs);
    }
    if (rejected) return { error: `the MCP server refused the entry's Authorization header (${e.message}): renew its token`, auth: true, token: true };
    return { error: `Jira search (direct MCP over HTTP) failed: ${e.message}`, fallback: true };
  }
  log(`[direct] over HTTP to ${hostOf(t.url)} (${t.login === 'saved' ? 'saved mcp-remote login' : 'the entry\'s own header'})`);
  try { return await fn(conn.rpc, conn.tools); }
  catch (e) { return { error: `Jira search (direct MCP over HTTP) failed: ${e.message}`, fallback: true }; }
  finally { await conn.close(); }
}

/* Start `def` (a stdio mcpServers entry) and run fn(rpc, tools). Always shuts the server down. */
function withLocalServer(def, cwd, log, fn, timeoutMs) {
  return new Promise(resolve => {
    if (!def || !def.command || (def.type && def.type !== 'stdio')) return resolve({ error: `MCP server is not a stdio server (type ${def && def.type})`, fallback: true });
    let child, done = false, buf = '', stderr = '', id = 0, timer = null;
    const waiting = new Map();
    const finish = r => {
      if (done) return;
      done = true; clearTimeout(timer);
      for (const w of waiting.values()) w.reject(new Error('server stopped'));
      waiting.clear();
      stop();
      resolve(r);
    };
    const stop = () => {
      if (!child || child.exitCode !== null) return;
      try { child.stdin.end(); } catch { }
      // The whole tree: node + mcp-remote may have children of its own (and a browser launcher).
      killTree(child);
    };
    const authError = () => finish({ error: 'Jira search needs a new sign-in: the MCP server\'s OAuth login has expired', auth: true });
    try {
      child = spawn(def.command, def.args || [], hiddenConsole(treeOpts({ cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...(def.env || {}) }, shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(def.command) })));
    } catch (e) { return finish({ error: `could not start the MCP server: ${e.message}`, fallback: true }); }
    timer = setTimeout(() => {
      log(`[direct] timed out after ${timeoutMs} ms`);
      if (AUTH_RE.test(stderr)) authError();
      else finish({ error: `Jira search (direct MCP) timed out after ${Math.round(timeoutMs / 1000)}s`, fallback: true });
    }, timeoutMs);
    child.on('error', e => finish({ error: `MCP server failed: ${e.message}`, fallback: true }));
    child.on('exit', code => {
      if (AUTH_RE.test(stderr)) return authError();
      finish({ error: `MCP server exited (code ${code}) before answering`, fallback: true });
    });
    child.stderr.on('data', d => {
      const s = String(d);
      stderr = (stderr + s).slice(-20000);
      log(s.replace(/\s+$/, ''));
      // Don't wait for a browser sign-in nobody will finish: stop the server before it opens one.
      if (AUTH_RE.test(s)) authError();
    });
    child.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let m; try { m = JSON.parse(line); } catch { log(`[direct] not JSON: ${line.slice(0, 200)}`); continue; }
        if (m.id !== undefined && m.method && !('result' in m) && !('error' in m)) {
          // A request from the server (roots/list, ping, ...): we offer nothing.
          send({ jsonrpc: '2.0', id: m.id, ...(m.method === 'ping' ? { result: {} } : { error: { code: -32601, message: 'not supported' } }) });
          continue;
        }
        const w = waiting.get(m.id); if (!w) continue;
        waiting.delete(m.id);
        if (m.error) w.reject(Object.assign(new Error(m.error.message || 'MCP error'), { rpc: m.error })); else w.resolve(m.result);
      }
    });
    const send = msg => { try { child.stdin.write(JSON.stringify(msg) + '\n'); } catch { } };
    const rpc = (method, params) => new Promise((res, rej) => { const n = ++id; waiting.set(n, { resolve: res, reject: rej }); send({ jsonrpc: '2.0', id: n, method, params }); });
    const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
    (async () => {
      await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'conveyor-scheduler', version: '2' } });
      notify('notifications/initialized', {});
      const tools = [];
      let cursor;
      do { const r = await rpc('tools/list', cursor ? { cursor } : {}); tools.push(...((r && r.tools) || [])); cursor = r && r.nextCursor; } while (cursor);
      return fn(rpc, tools);
    })().then(finish, e => {
      if (done) return;
      if (AUTH_RE.test(stderr) || AUTH_RE.test(e.message)) return authError();
      finish({ error: `Jira search (direct MCP) failed: ${e.message}`, fallback: true });
    });
  });
}

/* The cloudId a tool wants, if it takes one: the site itself when its description says it accepts a
 * site URL, else resolved once through getAccessibleAtlassianResources and cached. */
async function cloudIdFor(rpc, tools, tool, site) {
  const props = (tool.inputSchema && tool.inputSchema.properties) || {};
  if (!props.cloudId) return {};
  const takesSite = /site|url/i.test(props.cloudId.description || '');
  let cloudId = site && takesSite ? hostOf(site) : (site && readIds()[hostOf(site)]);
  if (cloudId) return { cloudId };
  const res = tools.find(t => /getAccessibleAtlassianResources$/.test(t.name));
  if (!res) return { error: 'the Jira tool needs a cloudId and the server has no getAccessibleAtlassianResources tool', fallback: true };
  const r = await rpc('tools/call', { name: res.name, arguments: {} });
  let list; try { list = JSON.parse(textOf(r)); } catch { list = null; }
  list = Array.isArray(list) ? list : [];
  const hit = site ? list.find(x => hostOf(x.url) === hostOf(site)) : (list.length === 1 ? list[0] : null);
  if (!hit || !hit.id) return { error: site ? `site ${site} is not among this login's Atlassian sites (${list.map(x => hostOf(x.url)).join(', ') || 'none'})` : 'several Atlassian sites: set tracker.site', fallback: true };
  if (site) saveId(site, hit.id);
  return { cloudId: hit.id };
}

/* The search itself. opts: { def, cwd, jql, site, KEY_RE, log, timeoutMs }. */
function search({ def, cwd, jql, site, KEY_RE, log = () => { }, timeoutMs = TIMEOUT_MS }) {
  return withServer(def, cwd, log, async (rpc, tools) => {
    const tool = tools.find(t => /searchJiraIssuesUsingJql$/.test(t.name));
    if (!tool) return { error: `the MCP server has no searchJiraIssuesUsingJql tool (it has ${tools.length} tools)`, fallback: true };
    const args = { jql, fields: ['labels'], maxResults: 20 };
    const cid = await cloudIdFor(rpc, tools, tool, site);
    if (cid.error) return cid;
    if (cid.cloudId) args.cloudId = cid.cloudId;
    log(`[direct] ${tool.name} ${JSON.stringify(args)}`);
    const result = await rpc('tools/call', { name: tool.name, arguments: args });
    const parsed = parseSearchResult(result, KEY_RE);
    log(`[direct] answer: ${parsed.error ? parsed.error : JSON.stringify(parsed.tickets)}`);
    if (parsed.error && AUTH_RE.test(parsed.error)) return { error: 'Jira search needs a new sign-in: the MCP server\'s OAuth login has expired', auth: true };
    return parsed.error ? { ...parsed, fallback: true } : parsed;
  }, timeoutMs);
}

const TICKET_FIELDS = ['summary', 'description', 'status', 'issuetype', 'priority', 'labels', 'parent', 'issuelinks', 'subtasks', 'comment', 'customfield_10016'];

/* The server is Atlassian's V2 MCP: told by its schemas (getJiraIssue has view presets,
 * transitionJiraIssue takes a targetStatus, or getTransitionsForJiraIssue/addCommentToJiraIssue are gone). */
const propsOf = (tools, suffix) => { const t = (tools || []).find(x => x.name.endsWith(suffix)); return t ? ((t.inputSchema && t.inputSchema.properties) || {}) : null; };
function isV2(tools) {
  const get = propsOf(tools, 'getJiraIssue'), tr = propsOf(tools, 'transitionJiraIssue');
  return !!((get && get.view) || (tr && tr.targetStatus) || (tr && !propsOf(tools, 'getTransitionsForJiraIssue') && !propsOf(tools, 'addCommentToJiraIssue')));
}
/* getJiraIssue arguments for the whole ticket, as this server takes them. */
function ticketArgs(props, key) {
  const args = { issueIdOrKey: key };
  if (!props || props.fields) args.fields = TICKET_FIELDS;
  if (!props || props.responseContentFormat) args.responseContentFormat = 'markdown';
  // V2: `fields` overrides the fetch, but the default "compact" view still drops type, parent,
  // links, subtasks and comments from the answer; "full" keeps what was asked for.
  if (props && props.view) args.view = 'full';
  return args;
}

/* One issue, read the way the run skill's tracker.get would read it. opts: { def, cwd, key, site, log, timeoutMs }.
 * Returns { issue } (the raw issue object) or { error, auth? }. */
function getIssue({ def, cwd, key, site, log = () => { }, timeoutMs = TIMEOUT_MS }) {
  return withServer(def, cwd, log, async (rpc, tools) => {
    const tool = tools.find(t => /getJiraIssue$/.test(t.name));
    if (!tool) return { error: `the MCP server has no getJiraIssue tool (it has ${tools.length} tools)` };
    const props = (tool.inputSchema && tool.inputSchema.properties) || {};
    const args = ticketArgs(props, key);
    const cid = await cloudIdFor(rpc, tools, tool, site);
    if (cid.error) return cid;
    if (cid.cloudId) args.cloudId = cid.cloudId;
    log(`[direct] ${tool.name} ${JSON.stringify(args)}`);
    const result = await rpc('tools/call', { name: tool.name, arguments: args });
    const text = textOf(result);
    if (result && result.isError) return { error: `getJiraIssue error: ${text.slice(0, 300) || 'no details'}`, auth: AUTH_RE.test(text) };
    let data = result && result.structuredContent;
    if (!data || typeof data !== 'object') { try { data = JSON.parse(text); } catch { data = null; } }
    const issue = issueOf(data);
    if (!issue || !issue.fields || String(issue.key).toUpperCase() !== String(key).toUpperCase()) return { error: `could not read ${key} from the getJiraIssue answer: ${text.slice(0, 200)}` };
    return { issue };
  }, timeoutMs);
}

/* Several Jira calls on one started server. fn(api) gets api.call(toolSuffix, args): it finds the tool
 * whose name ends in toolSuffix, adds the cloudId, and returns the answer's JSON (throws on a tool error).
 * Returns fn's result, or { error, auth? } when the server, the login or a call fails. */
function session({ def, cwd, site, log = () => { }, timeoutMs = TIMEOUT_MS }, fn) {
  return withServer(def, cwd, log, async (rpc, tools) => {
    const api = {
      tools,
      v2: isV2(tools),
      /* The input properties of the tool ending in suffix, or null when the server has none. */
      props: suffix => propsOf(tools, suffix),
      async call(suffix, args) {
        const tool = tools.find(t => t.name.endsWith(suffix));
        if (!tool) throw new Error(`the MCP server has no ${suffix} tool`);
        const a = { ...args };
        const cid = await cloudIdFor(rpc, tools, tool, site);
        if (cid.error) throw new Error(cid.error);
        if (cid.cloudId) a.cloudId = cid.cloudId;
        log(`[direct] ${tool.name} ${JSON.stringify(a).slice(0, 300)}`);
        const result = await rpc('tools/call', { name: tool.name, arguments: a });
        const text = textOf(result);
        if (result && result.isError) throw Object.assign(new Error(`${suffix} error: ${text.slice(0, 300) || 'no details'}`), { auth: AUTH_RE.test(text) });
        if (result && result.structuredContent) return result.structuredContent;
        try { return JSON.parse(text); } catch { return { text }; }
      },
    };
    try { return await fn(api); } catch (e) { return { error: e.message, auth: !!e.auth }; }
  }, timeoutMs);
}
function issueOf(d) { d = unwrap(d); return d && (d.fields ? d : (issuesOf(d) || [])[0]); }

/* The whole ticket through a session: getJiraIssue as this server takes it; on a server whose issue
 * answer counts the comments without carrying them (V2's lighter views), they are read with
 * listJiraIssueComments. Returns the issue object. */
async function readTicket(api, key) {
  const issue = issueOf(await api.call('getJiraIssue', ticketArgs(api.props('getJiraIssue'), key)));
  if (!issue || !issue.fields || String(issue.key).toUpperCase() !== String(key).toUpperCase()) throw new Error(`could not read ${key} from the getJiraIssue answer`);
  const c = issue.fields.comment;
  if (c && !Array.isArray(c.comments) && !Array.isArray(c.nodes) && c.total > 0 && api.props('listJiraIssueComments')) {
    const r = unwrap(await api.call('listJiraIssueComments', { issueIdOrKey: key, maxResults: 20, orderBy: '-created', responseContentFormat: 'markdown' }));
    issue.fields.comment = { ...c, comments: ((r && r.comments) || []).slice().reverse() };
  }
  return issue;
}

/* editJiraIssue's fields for a new label list: V2 takes a list of { id, value } (a list value
 * replaces the whole multi-select), V1 an object keyed by field. */
function labelFields(api, labels) {
  const f = api.props ? (api.props('editJiraIssue') || {}).fields : null;
  return f && f.type === 'array' ? [{ id: 'labels', value: labels }] : { labels };
}

/* Labels: add and remove some, keep every other label. Returns { labels, changed }. */
async function editLabels(api, key, { add = [], remove = [] }) {
  const cur = issueOf(await api.call('getJiraIssue', { issueIdOrKey: key, fields: ['labels'] }));
  if (!cur || !cur.fields) throw new Error(`could not read the labels of ${key}`);
  const before = (cur.fields.labels || []).map(String);
  const labels = Array.from(new Set([...before.filter(l => !remove.includes(l)), ...add]));
  const changed = labels.length !== before.length || labels.some(l => !before.includes(l));
  if (changed) await api.call('editJiraIssue', { issueIdOrKey: key, fields: labelFields(api, labels) });
  return { labels, changed };
}

/* Move the issue through the transition named `name` (matched, case ignored, by the transition's
 * name or the status it leads to). Returns { done } , { already } (no such transition but the issue is
 * already there) or { missing, available }. With dryRun nothing changes: { would: <the
 * transitionJiraIssue arguments>, via } stands in for { done }.
 *
 * V1 (getTransitionsForJiraIssue): read the list, match, transition by id.
 * V2 (transitionJiraIssue takes targetStatus; no getTransitionsForJiraIssue): unless the issue is
 * already there, move by targetStatus: { name }, then by transition: { name } (`name` may be the
 * transition's own name). The list (executeRead listJiraIssueTransitions) is read only to say what
 * is available when neither works, and for a dry run. */
async function transitionTo(api, key, name, { dryRun = false } = {}) {
  const want = String(name).trim().toLowerCase();
  const exact = String(name).trim();
  const trProps = (api.props && api.props('transitionJiraIssue')) || {};
  const status = async () => { const cur = issueOf(await api.call('getJiraIssue', { issueIdOrKey: key, fields: ['status'] })); return String((cur && cur.fields && cur.fields.status && cur.fields.status.name) || ''); };
  const move = async (args, label) => {
    const a = { issueIdOrKey: key, ...args };
    if (dryRun) return { would: a, via: label };
    await api.call('transitionJiraIssue', a);
    return { done: label };
  };
  const match = list => list.find(t => String(t.name || '').toLowerCase() === want) || list.find(t => String((t.to && t.to.name) || '').toLowerCase() === want);
  const listOf = tr => { tr = unwrap(tr); return (tr && (tr.transitions || (Array.isArray(tr) ? tr : null))) || []; };

  if (!api.props || api.props('getTransitionsForJiraIssue') || !trProps.targetStatus) {
    const list = listOf(await api.call('getTransitionsForJiraIssue', { issueIdOrKey: key }));
    const hit = match(list);
    if (hit) return move({ transition: { id: String(hit.id) } }, hit.name);
    if ((await status()).toLowerCase() === want) return { already: true };
    return { missing: true, available: list.map(t => t.name) };
  }

  const v2List = async () => {
    if (!api.props('executeRead')) return null;
    try { return listOf(await api.call('executeRead', { name: 'listJiraIssueTransitions', inputs: { issueIdOrKey: key } })); }
    catch (e) { if (e.auth) throw e; return null; }
  };
  if ((await status()).toLowerCase() === want) return { already: true };
  if (dryRun) {
    const list = await v2List();
    if (!list) return { would: { issueIdOrKey: key, targetStatus: { name: exact } }, via: exact, unconfirmed: true };
    const hit = match(list);
    if (!hit) return { missing: true, available: list.map(t => t.name) };
    const byStatus = String((hit.to && hit.to.name) || '').toLowerCase() === want;
    return move(byStatus ? { targetStatus: { name: hit.to.name } } : { transition: { name: hit.name } }, hit.name);
  }
  let first;
  for (const args of [{ targetStatus: { name: exact } }, { transition: { name: exact } }]) {
    try { return await move(args, exact); }
    catch (e) { if (e.auth) throw e; first = first || e; }
  }
  const list = await v2List();
  return { missing: true, available: list ? list.map(t => t.name) : [], reason: first && first.message };
}

/* An ADF document (description or comment not in markdown) as plain text. */
function adfText(n) {
  if (n == null) return '';
  if (typeof n === 'string') return n;
  if (Array.isArray(n)) return n.map(adfText).join('');
  if (n.type === 'text') return n.text || '';
  if (n.type === 'hardBreak') return '\n';
  if (n.type === 'mention') return (n.attrs && n.attrs.text) || '@someone';
  const inner = adfText(n.content || []);
  if (n.type === 'listItem') return `- ${inner.trim()}\n`;
  if (/^(paragraph|heading|codeBlock|blockquote|rule|table|tableRow|mediaSingle|panel)$/.test(n.type)) return inner + '\n\n';
  return inner;
}
/* An HTML body as the same markdown-ish text: V2 sends a description or comment as HTML when it
 * holds what markdown cannot carry (panels, media, mentions), even when markdown was asked for. */
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#039': "'" };
function htmlText(h) {
  return String(h)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (m, n, t) => `\n\n${'#'.repeat(+n)} ${t}\n\n`)
    .replace(/<ol[^>]*>([\s\S]*?)<\/ol>/gi, (m, t) => { let n = 0; return '\n\n' + t.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (x, b) => `\n${++n}. ${b.replace(/<\/?p[^>]*>/gi, ' ').trim()}\n`) + '\n\n'; })
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (m, t) => `\n- ${t.replace(/<\/?p[^>]*>/gi, ' ').trim()}\n`)
    .replace(/<\/?em>/gi, '_')
    .replace(/<\/?(p|div|ul|ol|table|tr|blockquote|pre|hr)[^>]*>/gi, '\n\n')
    .replace(/<\/?(strong|b)>/gi, '**').replace(/<\/?code>/gi, '`')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (m, e) => e[0] === '#' ? (e === '#039' ? "'" : String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1))) : (ENT[e.toLowerCase()] ?? m))
    .replace(/[ \t]+\n/g, '\n').replace(/(?<=\n(- |\d+\. )[^\n]*)\n{2,}(?=- |\d+\. )/g, '\n');
}
const isHtml = v => typeof v === 'string' && /^\s*<(p|h[1-6]|ul|ol|div|table|blockquote|pre)\b[^>]*>/i.test(v);
const textField = v => (typeof v === 'string' ? (isHtml(v) ? htmlText(v) : v) : adfText(v)).replace(/\n{3,}/g, '\n\n').trim();
const nameOf = v => (v && (v.name || v.value || v.displayName)) || '';
const briefOf = i => `${i.key} "${(i.fields && i.fields.summary) || ''}"${i.fields && i.fields.status ? ` (${nameOf(i.fields.status)})` : ''}`;

/* Story points: V1 has customfield_10016 on the fields; V2 lists custom fields under
 * fields.customFields, keyed by display name, as { id, value }. */
function storyPoints(f) {
  if (f.customfield_10016 != null) return String(f.customfield_10016);
  const cf = f.customFields && typeof f.customFields === 'object' ? Object.entries(f.customFields) : [];
  const hit = cf.find(([, v]) => v && v.id === 'customfield_10016') || cf.find(([k]) => /story point/i.test(k));
  const v = hit && hit[1] && typeof hit[1] === 'object' ? hit[1].value : hit && hit[1];
  return v != null && typeof v !== 'object' ? String(v) : '';
}

/* The issue as the plain text the run works from (ticket.txt): everything tracker.get asks for,
 * without the API's URLs, ids and icons. Conveyor's own comments (they start "**Conveyor") are left out. */
function renderTicket(issue, { maxComments = 10, maxCommentChars = 2000 } = {}) {
  const f = issue.fields || {};
  const out = [`${issue.key}: ${f.summary || ''}`];
  const meta = [['Type', nameOf(f.issuetype)], ['Status', nameOf(f.status)], ['Priority', nameOf(f.priority)],
    ['Labels', (f.labels || []).join(', ')], ['Story points', storyPoints(f)]];
  for (const [k, v] of meta) if (v) out.push(`${k}: ${v}`);
  if (f.parent && f.parent.key) out.push(`Parent: ${briefOf(f.parent)}`);
  for (const l of f.issuelinks || []) {
    const t = l.type || {};
    if (l.inwardIssue) out.push(`Link: ${t.inward || 'relates to'} ${briefOf(l.inwardIssue)}`);
    if (l.outwardIssue) out.push(`Link: ${t.outward || 'relates to'} ${briefOf(l.outwardIssue)}`);
  }
  for (const st of f.subtasks || []) out.push(`Subtask: ${briefOf(st)}`);
  out.push('', 'Description:', textField(f.description) || '(none)');
  const comments = ((f.comment && (f.comment.comments || f.comment.nodes)) || [])
    .map(c => ({ who: nameOf(c.author) || 'someone', when: String(c.created || '').slice(0, 10), body: textField(c.body) }))
    .filter(c => c.body && !/^\**Conveyor\b/i.test(c.body)).slice(-maxComments);
  if (comments.length) {
    out.push('', 'Comments:');
    for (const c of comments) out.push(`- ${c.who}, ${c.when}: ${c.body.length > maxCommentChars ? c.body.slice(0, maxCommentChars) + ' [...]' : c.body}`);
  }
  return out.join('\n') + '\n';
}

module.exports = { htmlText, TICKET_FIELDS, search, getIssue, session, readTicket, ticketArgs, isV2, editLabels, transitionTo, renderTicket, adfText, parseSearchResult, issuesOf, issueOf, unwrap, AUTH_RE, TIMEOUT_MS };
