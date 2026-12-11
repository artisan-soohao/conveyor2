'use strict';
/*
 * The scheduler's Jira search without a model: start the Atlassian MCP server
 * the scheduler config names (scheduler.mcp_server) and speak MCP to it over
 * stdio ourselves — initialize, tools/list, then the tool ending in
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
 */
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { home, hiddenConsole } = require('../engine/lib/common');

const TIMEOUT_MS = 90 * 1000;
// What mcp-remote prints when its cached token no longer works and it starts a browser sign-in.
const AUTH_RE = /Authentication required|Please authorize this client|Waiting for authorization|OAuth callback server running|invalid_grant/i;
const CLOUD_IDS = () => path.join(home(), 'atlassian-cloud-ids.json');

const hostOf = s => String(s || '').replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
const readIds = () => { try { return JSON.parse(fs.readFileSync(CLOUD_IDS(), 'utf8')) || {}; } catch { return {}; } };
function saveId(site, id) {
  try { const m = readIds(); m[hostOf(site)] = id; fs.mkdirSync(home(), { recursive: true }); fs.writeFileSync(CLOUD_IDS(), JSON.stringify(m, null, 2)); } catch { }
}

/* Issues out of a searchJiraIssuesUsingJql answer: {issues:[...]}, {issues:{nodes:[...]}} or a bare array. */
function issuesOf(v) {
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

/* Start `def` (a ~/.claude.json mcpServers entry) and run fn(rpc, tools). Always shuts the server down. */
function withServer(def, cwd, log, fn, timeoutMs) {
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
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], hiddenConsole({}));
      else try { child.kill(); } catch { }
    };
    const authError = () => finish({ error: 'Jira search needs a new sign-in: the MCP server\'s OAuth login has expired', auth: true });
    try {
      child = spawn(def.command, def.args || [], hiddenConsole({ cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...(def.env || {}) }, shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(def.command) }));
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

/* One issue, read the way the run skill's tracker.get would read it. opts: { def, cwd, key, site, log, timeoutMs }.
 * Returns { issue } (the raw issue object) or { error, auth? }. */
function getIssue({ def, cwd, key, site, log = () => { }, timeoutMs = TIMEOUT_MS }) {
  return withServer(def, cwd, log, async (rpc, tools) => {
    const tool = tools.find(t => /getJiraIssue$/.test(t.name));
    if (!tool) return { error: `the MCP server has no getJiraIssue tool (it has ${tools.length} tools)` };
    const props = (tool.inputSchema && tool.inputSchema.properties) || {};
    const args = { issueIdOrKey: key };
    if (props.fields) args.fields = TICKET_FIELDS;
    if (props.responseContentFormat) args.responseContentFormat = 'markdown';
    const cid = await cloudIdFor(rpc, tools, tool, site);
    if (cid.error) return cid;
    if (cid.cloudId) args.cloudId = cid.cloudId;
    log(`[direct] ${tool.name} ${JSON.stringify(args)}`);
    const result = await rpc('tools/call', { name: tool.name, arguments: args });
    const text = textOf(result);
    if (result && result.isError) return { error: `getJiraIssue error: ${text.slice(0, 300) || 'no details'}`, auth: AUTH_RE.test(text) };
    let data = result && result.structuredContent;
    if (!data || typeof data !== 'object') { try { data = JSON.parse(text); } catch { data = null; } }
    const issue = data && (data.fields ? data : (issuesOf(data) || [])[0]);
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
const issueOf = d => d && (d.fields ? d : (issuesOf(d) || [])[0]);

/* Labels: add and remove some, keep every other label. Returns { labels, changed }. */
async function editLabels(api, key, { add = [], remove = [] }) {
  const cur = issueOf(await api.call('getJiraIssue', { issueIdOrKey: key, fields: ['labels'] }));
  if (!cur || !cur.fields) throw new Error(`could not read the labels of ${key}`);
  const before = (cur.fields.labels || []).map(String);
  const labels = Array.from(new Set([...before.filter(l => !remove.includes(l)), ...add]));
  const changed = labels.length !== before.length || labels.some(l => !before.includes(l));
  if (changed) await api.call('editJiraIssue', { issueIdOrKey: key, fields: { labels } });
  return { labels, changed };
}

/* Move the issue through the transition named `name` (matched, case ignored, by the transition's
 * name or the status it leads to). Returns { done } , { already } (no such transition but the issue is
 * already there) or { missing, available }. */
async function transitionTo(api, key, name) {
  const want = String(name).trim().toLowerCase();
  const tr = await api.call('getTransitionsForJiraIssue', { issueIdOrKey: key });
  const list = (tr && (tr.transitions || (Array.isArray(tr) ? tr : null))) || [];
  const hit = list.find(t => String(t.name || '').toLowerCase() === want) || list.find(t => String((t.to && t.to.name) || '').toLowerCase() === want);
  if (hit) { await api.call('transitionJiraIssue', { issueIdOrKey: key, transition: { id: String(hit.id) } }); return { done: hit.name }; }
  const cur = issueOf(await api.call('getJiraIssue', { issueIdOrKey: key, fields: ['status'] }));
  if (cur && cur.fields && String((cur.fields.status && cur.fields.status.name) || '').toLowerCase() === want) return { already: true };
  return { missing: true, available: list.map(t => t.name) };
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
const textField = v => (typeof v === 'string' ? v : adfText(v)).replace(/\n{3,}/g, '\n\n').trim();
const nameOf = v => (v && (v.name || v.value || v.displayName)) || '';
const briefOf = i => `${i.key} "${(i.fields && i.fields.summary) || ''}"${i.fields && i.fields.status ? ` (${nameOf(i.fields.status)})` : ''}`;

/* The issue as the plain text the run works from (ticket.txt): everything tracker.get asks for,
 * without the API's URLs, ids and icons. Conveyor's own comments (they start "**Conveyor") are left out. */
function renderTicket(issue, { maxComments = 10, maxCommentChars = 2000 } = {}) {
  const f = issue.fields || {};
  const out = [`${issue.key}: ${f.summary || ''}`];
  const meta = [['Type', nameOf(f.issuetype)], ['Status', nameOf(f.status)], ['Priority', nameOf(f.priority)],
    ['Labels', (f.labels || []).join(', ')], ['Story points', f.customfield_10016 != null ? String(f.customfield_10016) : '']];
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

module.exports = { TICKET_FIELDS, search, getIssue, session, editLabels, transitionTo, renderTicket, adfText, parseSearchResult, issuesOf, AUTH_RE, TIMEOUT_MS };
