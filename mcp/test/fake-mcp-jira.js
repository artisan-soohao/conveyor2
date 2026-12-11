#!/usr/bin/env node
'use strict';
/*
 * A stand-in Atlassian MCP server (stdio) for the scheduler's direct Jira search.
 * FAKE_MCP_MODE: ok | empty | error | hang | auth | cloudid. Every tools/call is
 * appended to FAKE_MCP_OUT as a JSON line.
 */
const fs = require('fs');
const mode = process.env.FAKE_MCP_MODE || 'ok';
const out = process.env.FAKE_MCP_OUT;
const rec = o => { if (out) fs.appendFileSync(out, JSON.stringify(o) + '\n'); };
rec({ started: process.pid, mode });

if (mode === 'auth') {
  // What mcp-remote prints when its token is gone, before it opens a browser.
  process.stderr.write('[123] Authentication required. Initializing auth...\n');
}
const cloudDesc = mode === 'cloudid' ? 'Cloud ID (UUID)' : 'Cloud ID (UUID or site URL)';
const tools = [
  { name: 'getAccessibleAtlassianResources', inputSchema: { type: 'object', properties: {} } },
  { name: 'searchJiraIssuesUsingJql', inputSchema: { type: 'object', properties: { cloudId: { type: 'string', description: cloudDesc }, jql: { type: 'string' }, fields: { type: 'array' }, maxResults: { type: 'number' } }, required: ['cloudId', 'jql'] } },
  { name: 'editJiraIssue', inputSchema: { type: 'object', properties: { cloudId: { type: 'string', description: cloudDesc } } } },
  { name: 'getTransitionsForJiraIssue', inputSchema: { type: 'object', properties: { cloudId: { type: 'string', description: cloudDesc } } } },
  { name: 'transitionJiraIssue', inputSchema: { type: 'object', properties: { cloudId: { type: 'string', description: cloudDesc } } } },
  { name: 'getJiraIssue', inputSchema: { type: 'object', properties: { cloudId: { type: 'string', description: cloudDesc }, issueIdOrKey: { type: 'string' }, fields: { type: 'array' }, responseContentFormat: { type: 'string' } }, required: ['cloudId', 'issueIdOrKey'] } },
];
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
const text = t => ({ content: [{ type: 'text', text: typeof t === 'string' ? t : JSON.stringify(t) }] });
let buf = '';
process.stdin.on('data', d => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.id === undefined) continue;   // notifications
    if (mode === 'hang' || mode === 'auth') continue;
    if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake-jira', version: '1' } } });
    else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools } });
    else if (m.method === 'tools/call') {
      rec({ call: m.params.name, arguments: m.params.arguments });
      if (m.params.name === 'getAccessibleAtlassianResources') send({ jsonrpc: '2.0', id: m.id, result: text([{ id: 'other-id', url: 'https://other.atlassian.net' }, { id: 'kb-cloud-id', url: 'https://kotabuku.atlassian.net' }]) });
      else if (m.params.name === 'editJiraIssue' && mode !== 'error') send({ jsonrpc: '2.0', id: m.id, result: text({ issues: { nodes: [{ key: m.params.arguments.issueIdOrKey, fields: { labels: m.params.arguments.fields.labels, padding: 'x'.repeat(6000) } }] } }) });
      else if (m.params.name === 'getTransitionsForJiraIssue' && mode !== 'error') send({ jsonrpc: '2.0', id: m.id, result: text({ expand: 'transitions', transitions: [
        { id: '21', name: 'Start work', to: { name: 'In Progress', self: 'https://x' } }, { id: '31', name: 'In Review', to: { name: 'In Review' } }] }) });
      else if (m.params.name === 'transitionJiraIssue' && mode !== 'error') send({ jsonrpc: '2.0', id: m.id, result: text({ ok: true, padding: 'x'.repeat(6000) }) });
      else if (m.params.name === 'getJiraIssue' && mode !== 'error') {
        const key = m.params.arguments.issueIdOrKey;
        const url = 'https://api.atlassian.com/ex/jira/x/rest/api/3';
        send({ jsonrpc: '2.0', id: m.id, result: text({ issues: { nodes: [{ expand: 'renderedFields,names', id: '1', self: url + '/issue/1', key, fields: {
          summary: 'Add a changelog file', issuetype: { self: url, iconUrl: url, name: 'Story', id: '10035' }, status: { self: url, name: 'To Do', statusCategory: { self: url, key: 'new' } },
          priority: { name: 'Medium', iconUrl: url }, labels: ['scheduled'], customfield_10016: 3,
          parent: { key: 'KB-1', self: url, fields: { summary: 'The epic', status: { name: 'To Do', self: url } } },
          issuelinks: [{ id: '9', self: url, type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks', self: url }, inwardIssue: { key: 'KB-2', self: url, fields: { summary: 'First this', status: { name: 'Done', self: url } } } }],
          subtasks: [],
          description: '## Outcome\n\nA CHANGELOG.md exists.\n\n## Acceptance criteria\n\n* AC-1 the file lists this release',
          comment: { comments: [
            { author: { displayName: 'Pat' }, created: '2026-12-01T10:00:00.000+0800', body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Use Keep a Changelog.' }] }] } },
            { author: { displayName: 'Bot' }, created: '2026-12-02T10:00:00.000+0800', body: '**Conveyor plan for KB-9**\n\nlong plan' },
          ] } } }] } }) });
      }
      else if (mode === 'error') send({ jsonrpc: '2.0', id: m.id, result: { isError: true, ...text('Jira is down (503)') } });
      else if (mode === 'empty') send({ jsonrpc: '2.0', id: m.id, result: text({ issues: { nodes: [] } }) });
      else send({ jsonrpc: '2.0', id: m.id, result: text({ issues: { nodes: [
        { key: 'KB-501', fields: { labels: ['scheduled', 'repo-api'] } },
        { key: 'KB-502', fields: { labels: ['scheduled'] } },
        { key: 'not a key', fields: {} },
      ] } }) });
    } else send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no such method' } });
  }
});
process.stdin.on('end', () => process.exit(0));
