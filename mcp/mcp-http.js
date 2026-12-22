'use strict';
/*
 * Direct HTTP to a remote MCP server (MCP streamable HTTP), so a Jira call needs no local
 * bridge process. target(def) says whether a server definition can be reached this way:
 *
 *   - { type: "http", url, headers: { Authorization } }: with the entry's own headers.
 *   - a local mcp-remote entry (`mcp-remote <url>`): with the login mcp-remote saved, while its
 *     access token is still valid. The token is only read, never renewed or written here:
 *     renewing it stays mcp-remote's job, so when it is about to expire the caller starts
 *     the bridge as before, which renews it.
 *
 * A saved login is found by mcp-remote's own file name, md5 of the server URL, so a token only
 * ever goes to the server it was issued for. Anything unexpected (other flags, another file
 * layout, no expiry) means the bridge. Tokens are never logged.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const CONNECT_MS = 10 * 1000;
const MARGIN_MS = 5 * 60 * 1000;

/* https anywhere; plain http only to this machine. */
function safeUrl(s) {
  try {
    const u = new URL(s);
    return u.protocol === 'https:' || (u.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname)) ? u : null;
  } catch { return null; }
}

/* ${VAR} and ${VAR:-default}, as Claude Code expands them. Throws on a variable that is not set. */
function expand(s) {
  return String(s).replace(/\$\{([A-Za-z_]\w*)(?::-([^}]*))?\}/g, (_, name, dflt) => {
    const v = process.env[name] !== undefined ? process.env[name] : dflt;
    if (v === undefined) throw new Error(`environment variable ${name} is not set`);
    return v;
  });
}

/* The URL of a plain `mcp-remote <url>` entry, or null: flags that change the login or its file
 * name (--header, --resource, ...) are the bridge's business. */
function bridgeUrl(def) {
  const args = (def.args || []).map(String);
  const i = args.findIndex(a => /^https?:\/\//i.test(a));
  if (i < 0 || !args.slice(0, i).some(a => /(^|[\\/])mcp-remote(@|[\\/]|$)/.test(a))) return null;
  for (let j = i + 1; j < args.length; j++) {
    if (/^\d+$/.test(args[j])) continue; // the callback port
    if (args[j] === '--transport' && /^http-(first|only)$/.test(args[j + 1] || '')) { j++; continue; }
    return null;
  }
  return args[i];
}

/* The access token mcp-remote saved for url, or { reason } when there is none to use. */
function savedLogin(def, url, now) {
  const base = (def.env && def.env.MCP_REMOTE_CONFIG_DIR) || process.env.MCP_REMOTE_CONFIG_DIR || path.join(os.homedir(), '.mcp-auth');
  const file = path.join(base, 'mcp-remote-v1', `${crypto.createHash('md5').update(url).digest('hex')}_tokens.json`);
  let t; try { t = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { reason: 'no saved login' }; }
  if (!t || typeof t.access_token !== 'string' || !t.access_token || !/^bearer$/i.test(t.token_type || 'bearer')) return { reason: 'the saved login has no usable token' };
  if (!Number.isFinite(t.expires_at)) return { reason: 'the saved login has no expiry time' };
  if (t.expires_at - now < MARGIN_MS) return { reason: 'the saved login has expired or is about to' };
  return { token: t.access_token };
}

/* { url, headers, login: 'entry' | 'saved' } when def can be called over HTTP, else { reason }. */
function target(def, now = Date.now()) {
  if (!def) return { reason: 'no server definition' };
  if (def.type === 'http') {
    if (!Object.keys(def.headers || {}).some(h => /^authorization$/i.test(h))) return { reason: 'the entry has no Authorization header' };
    try {
      const url = safeUrl(expand(def.url));
      if (!url) return { reason: 'the entry has no https URL' };
      return { url: url.href, headers: Object.fromEntries(Object.entries(def.headers).map(([k, v]) => [k, expand(v)])), login: 'entry' };
    } catch (e) { return { reason: e.message }; }
  }
  if (!def.command || (def.type && def.type !== 'stdio')) return { reason: `type ${def.type} is not supported` };
  const url = bridgeUrl(def);
  if (!url || !safeUrl(url)) return { reason: 'a local server' };
  const s = savedLogin(def, url, now);
  return s.token ? { url, headers: { Authorization: `Bearer ${s.token}` }, login: 'saved' } : { reason: s.reason };
}

/* The JSON-RPC messages in a response body: one JSON value, or server-sent events. */
function messages(type, body) {
  if (!/text\/event-stream/i.test(type || '')) { const v = JSON.parse(body); return Array.isArray(v) ? v : [v]; }
  return body.split(/\r?\n\r?\n/).map(ev => ev.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n')).filter(Boolean).map(d => JSON.parse(d));
}

/* Connect to t (from target()) and list the tools. Returns { rpc, tools, close }; rejects with
 * err.status on an HTTP error. deadline is when every request must be done. */
async function connect(t, deadline, clientInfo) {
  let sid = null, version = null, id = 0;
  const post = async (msg, limit) => {
    const left = Math.min(limit, deadline - Date.now());
    if (left <= 0) throw new Error('timed out');
    const r = await fetch(t.url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(left),
      headers: { ...t.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(sid ? { 'Mcp-Session-Id': sid } : {}), ...(version ? { 'MCP-Protocol-Version': version } : {}) },
      body: JSON.stringify(msg),
    });
    sid = r.headers.get('mcp-session-id') || sid;
    const body = await r.text();
    if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status });
    return { type: r.headers.get('content-type'), body };
  };
  const rpc = async (method, params, limit = Infinity) => {
    const n = ++id;
    const { type, body } = await post({ jsonrpc: '2.0', id: n, method, params }, limit);
    const m = messages(type, body).find(x => x && x.id === n && ('result' in x || 'error' in x));
    if (!m) throw new Error(`no answer to ${method}`);
    if (m.error) throw Object.assign(new Error(m.error.message || 'MCP error'), { rpc: m.error });
    return m.result;
  };
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo }, CONNECT_MS);
  version = init && init.protocolVersion;
  await post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, CONNECT_MS);
  const tools = [];
  let cursor;
  do { const r = await rpc('tools/list', cursor ? { cursor } : {}, CONNECT_MS); tools.push(...((r && r.tools) || [])); cursor = r && r.nextCursor; } while (cursor);
  const close = async () => {
    if (sid) try { await fetch(t.url, { method: 'DELETE', redirect: 'error', signal: AbortSignal.timeout(2000), headers: { ...t.headers, 'Mcp-Session-Id': sid } }); } catch { }
  };
  return { rpc: (method, params) => rpc(method, params), tools, close };
}

module.exports = { target, connect, messages };
