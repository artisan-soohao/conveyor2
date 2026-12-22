#!/usr/bin/env node
'use strict';
/* Direct HTTP to a remote MCP server (mcp-http.js), and when the local server is used instead. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const nodeHttp = require('http');
const crypto = require('crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-http-'));
const HOME = path.join(tmp, 'home'), CLAUDE = path.join(tmp, 'claude');
for (const d of [HOME, CLAUDE]) fs.mkdirSync(d, { recursive: true });
Object.assign(process.env, { CONVEYOR2_HOME: HOME, CLAUDE_CONFIG_DIR: CLAUDE });
const jd = require('../jira-direct');
const http = require('../mcp-http');
const lean = require('../lean');

let failed = 0;
const check = (ok, name, detail) => { if (!ok) failed++; console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${!ok && detail ? `\n       ${detail}` : ''}`); };

const TOOLS = ['searchJiraIssuesUsingJql', 'editJiraIssue'].map(name => ({ name, inputSchema: { type: 'object', properties: { cloudId: { description: 'site URL' } } } }));
let mode = {}, seen = [];
const server = nodeHttp.createServer((req, res) => {
  let b = ''; req.on('data', d => { b += d; }); req.on('end', () => {
    const m = b ? JSON.parse(b) : {};
    seen.push({ http: req.method, method: m.method, tool: m.params && m.params.name, auth: req.headers.authorization, sid: req.headers['mcp-session-id'] });
    if (mode.redirect) { res.writeHead(307, { location: '/elsewhere' }); return res.end(); }
    if (req.method === 'DELETE') { res.writeHead(200); return res.end(); }
    if (req.headers.authorization !== 'Bearer good') { res.writeHead(401); return res.end(); }
    if (m.id === undefined) { res.writeHead(202); return res.end(); }
    if (m.method === 'tools/call' && mode.callFails) { res.writeHead(500); return res.end(); }
    const result = m.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: {} } : m.method === 'tools/list' ? { tools: TOOLS }
      : { content: [{ type: 'text', text: JSON.stringify({ data: { issues: [{ key: 'KB-1', fields: { labels: ['http'] } }] } }) }] };
    const out = JSON.stringify({ jsonrpc: '2.0', id: m.id, result });
    if (mode.sse) { res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 's1' }); return res.end(`event: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/x"}\r\n\r\nevent: message\r\ndata: ${out}\r\n\r\n`); }
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's1' }); res.end(out);
  });
});

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/v2/mcp`;
  // A stand-in for mcp-remote: the fake Jira stdio server, answering KB-501 and KB-502.
  const bridge = path.join(tmp, 'mcp-remote', 'proxy.js'), started = path.join(tmp, 'bridge.jsonl');
  fs.mkdirSync(path.dirname(bridge), { recursive: true });
  fs.writeFileSync(bridge, `require(${JSON.stringify(path.join(__dirname, 'fake-mcp-jira.js'))});\n`);
  const auth = path.join(tmp, 'auth'), store = path.join(auth, 'mcp-remote-v1');
  fs.mkdirSync(store, { recursive: true });
  const file = path.join(store, `${crypto.createHash('md5').update(url).digest('hex')}_tokens.json`);
  const login = (o = {}) => fs.writeFileSync(file, JSON.stringify({ access_token: 'good', refresh_token: 'keep', token_type: 'bearer', expires_at: Date.now() + 3600e3, ...o }));
  const def = (extra = []) => ({ type: 'stdio', command: process.execPath, args: [bridge, url, '--transport', 'http-first', ...extra], env: { MCP_REMOTE_CONFIG_DIR: auth, FAKE_MCP_MODE: 'ok', FAKE_MCP_OUT: started } });
  let logs = '';
  const search = d => { seen = []; logs = ''; try { fs.unlinkSync(started); } catch { } return jd.search({ def: d, cwd: tmp, jql: 'x', site: 'kb.atlassian.net', KEY_RE: /^[A-Z]+-\d+$/, timeoutMs: 8000, log: s => { logs += s + '\n'; } }); };
  const usedBridge = () => fs.existsSync(started);
  const viaHttp = r => r.keys && r.keys.join() === 'KB-1' && !usedBridge();
  const viaBridge = r => r.keys && r.keys.join() === 'KB-501,KB-502' && usedBridge();

  console.log('a saved mcp-remote login');
  login(); const before = fs.readFileSync(file, 'utf8');
  let r = await search(def());
  check(viaHttp(r), 'a valid login is used over HTTP and no local server starts', JSON.stringify(r) + logs);
  check(!/good|keep/.test(logs) && /saved mcp-remote login/.test(logs), 'the log says so without the token', logs);
  check(fs.readFileSync(file, 'utf8') === before, 'the login file is not changed');
  check(seen.some(x => x.http === 'DELETE' && x.sid === 's1'), 'the HTTP session is closed');
  mode = { sse: true }; r = await search(def()); mode = {};
  check(viaHttp(r), 'answers sent as server-sent events are read', JSON.stringify(r));

  console.log('\nback to the local server');
  login({ expires_at: Date.now() + 60e3 }); r = await search(def());
  check(viaBridge(r) && !seen.length, 'a login about to expire is left to mcp-remote', JSON.stringify(r));
  login({ expires_at: undefined }); r = await search(def());
  check(viaBridge(r) && !seen.length, 'so is one with no expiry time', JSON.stringify(r));
  fs.writeFileSync(file, '{broken'); r = await search(def());
  check(viaBridge(r) && !seen.length, 'and one that cannot be read', JSON.stringify(r));
  login({ access_token: 'revoked' }); r = await search(def());
  check(viaBridge(r) && seen.length === 1, 'a refused token falls back once', JSON.stringify(r));
  login(); r = await search(def(['--header', 'X: y']));
  check(viaBridge(r) && !seen.length, 'an entry with other mcp-remote flags is not called over HTTP', JSON.stringify(r));
  mode = { redirect: true }; r = await search(def()); mode = {};
  check(viaBridge(r) && seen.length === 1, 'a redirect is not followed with the token', JSON.stringify(seen));

  console.log('\nno change is made twice');
  mode = { callFails: true }; seen = []; try { fs.unlinkSync(started); } catch { }
  r = await jd.session({ def: def(), cwd: tmp, site: 'kb.atlassian.net', timeoutMs: 8000 }, api => api.call('editJiraIssue', {})); mode = {};
  check(r.error && !usedBridge() && seen.filter(x => x.method === 'tools/call').length === 1, 'a call that fails after it was sent is not repeated on the local server', JSON.stringify(r));

  console.log('\ntype: http entries');
  process.env.JIRA_T = 'good';
  r = await search({ type: 'http', url, headers: { Authorization: 'Bearer ${JIRA_T}' } });
  check(viaHttp(r), 'the entry\'s own header is used, with ${VAR} filled in', JSON.stringify(r));
  r = await search({ type: 'http', url, headers: { Authorization: 'Bearer old' } });
  check(r.auth && r.token && /renew its token/.test(r.error), 'a refused header asks for a new token', JSON.stringify(r));
  r = await search({ type: 'http', url });
  check(r.error && r.fallback && !seen.length, 'without a header the caller may fall back', JSON.stringify(r));
  check(!http.target({ type: 'http', url: 'http://example.com/mcp', headers: { Authorization: 'x' } }).url, 'plain http to another machine is refused');

  console.log('\n~/.conveyor2/mcp.json');
  fs.writeFileSync(path.join(CLAUDE, '.claude.json'), JSON.stringify({ mcpServers: { jira: { type: 'http', url }, other: { command: 'o' } } }));
  check(lean.mcpServerConfig('jira', tmp).type === 'http', 'without it Claude Code\'s entry is used');
  fs.writeFileSync(path.join(HOME, 'mcp.json'), JSON.stringify({ mcpServers: { jira: def() } }));
  check(lean.mcpServerConfig('jira', tmp).command === process.execPath && lean.mcpServerConfig('other', tmp).command === 'o', 'its entries win, and the rest still come from Claude Code');
  const runDir = path.join(tmp, 'run'); fs.mkdirSync(runDir);
  lean.plan({ run: { mcp_servers: ['jira'] } }, { repo: tmp, runDir });
  check(JSON.parse(fs.readFileSync(path.join(runDir, 'run-mcp.json'), 'utf8')).mcpServers.jira.command === process.execPath, 'a run is given the local server, not the HTTP entry');

  server.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { }
  console.log(failed ? `\n${failed} FAILED` : '\nall ok');
  process.exitCode = failed ? 1 : 0;
})().catch(e => { console.error(e); process.exit(1); });
