#!/usr/bin/env node
'use strict';
/*
 * A stand-in Atlassian MCP server (stdio) for the scheduler's direct Jira search.
 * FAKE_MCP_MODE: ok | empty | error | hang | auth | cloudid | v2 | v2lite | v2bare. Every
 * tools/call is appended to FAKE_MCP_OUT as a JSON line.
 *
 * v2* modes stand in for Atlassian's V2 MCP (/v2/mcp), with the tool schemas and answer shapes
 * measured against the real server: no getTransitionsForJiraIssue or addCommentToJiraIssue;
 * every answer inside { data }; getJiraIssue has view presets (compact unless asked) and puts
 * custom fields under fields.customFields; editJiraIssue takes fields as a list of { id, value };
 * transitionJiraIssue takes transition { id | name } or targetStatus { name } and refuses a
 * status no transition leads to; executeRead runs listJiraIssueTransitions.
 *   v2lite  getJiraIssue's full view counts the comments without carrying them (listJiraIssueComments has them)
 *   v2bare  no executeRead: the transition list cannot be read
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
const V2 = /^v2/.test(mode);
const cid2 = { type: 'string', description: 'Atlassian site UUID, hostname, URL, or site prefix such as "acme". If unknown, list accessible resources.' };
const v2tools = [
  { name: 'getAccessibleAtlassianResources', inputSchema: { type: 'object', properties: {} } },
  { name: 'searchJiraIssuesUsingJql', inputSchema: { type: 'object', properties: { cloudId: cid2, jql: { type: 'string' }, fields: { type: 'array' }, maxResults: { type: 'number' }, view: { type: 'string', enum: ['compact', 'evidence', 'full'] } }, required: ['cloudId', 'jql'] } },
  { name: 'getJiraIssue', inputSchema: { type: 'object', properties: { cloudId: cid2, issueIdOrKey: { type: 'string' }, fields: { type: 'array' }, responseContentFormat: { type: 'string' }, view: { type: 'string', enum: ['compact', 'evidence', 'full'] } }, required: ['cloudId', 'issueIdOrKey'] } },
  { name: 'listJiraIssueComments', inputSchema: { type: 'object', properties: { cloudId: cid2, issueIdOrKey: { type: 'string' }, maxResults: { type: 'integer' }, orderBy: { type: 'string' }, responseContentFormat: { type: 'string' } }, required: ['cloudId', 'issueIdOrKey'] } },
  { name: 'editJiraIssue', inputSchema: { type: 'object', properties: { cloudId: cid2, issueIdOrKey: { type: 'string' }, fields: { type: 'array', items: { type: 'object' } } } } },
  { name: 'transitionJiraIssue', inputSchema: { type: 'object', properties: { cloudId: cid2, issueIdOrKey: { type: 'string' }, transition: { type: 'object' }, targetStatus: { type: 'object' } } } },
  { name: 'addOrEditJiraIssueComment', inputSchema: { type: 'object', properties: { cloudId: cid2, issueIdOrKey: { type: 'string' }, commentBody: { type: 'string' }, commentId: { type: 'string' } } } },
  ...(mode === 'v2bare' ? [] : [{ name: 'executeRead', inputSchema: { type: 'object', properties: { cloudId: { type: 'string', description: 'Atlassian site UUID, hostname, or URL. If unknown, list accessible resources.' }, name: { type: 'string' }, inputs: { type: 'object' } }, required: ['name'] } }]),
  { name: 'executeWrite', inputSchema: { type: 'object', properties: { cloudId: cid2, name: { type: 'string' }, inputs: { type: 'object' } } } },
  { name: 'discover', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
];
const V2_TRANSITIONS = [{ id: '21', name: 'Start work', to: { id: '3', name: 'In Progress' } }, { id: '31', name: 'Send to review', to: { id: '4', name: 'In Review' } }];
const V2_COMMENTS = [
  { id: '1', author: { displayName: 'Pat' }, created: '2026-12-01T10:00+0800', body: 'Use Keep a Changelog.' },
  { id: '2', author: { displayName: 'Bot' }, created: '2026-12-02T10:00+0800', body: '**Conveyor plan for KB-9**\n\nlong plan' },
];
/* A V2 tools/call answer: { result } or { error: <tool error text> }. */
function v2call(name, a) {
  const data = d => ({ result: text({ data: d }) });
  if (name === 'searchJiraIssuesUsingJql') return data({ isLast: true, appliedContentFormat: 'markdown', issues: [{ id: '1', key: 'KB-501', fields: { labels: ['scheduled', 'repo-api'] } }, { id: '2', key: 'KB-502', fields: { labels: ['scheduled'] } }] });
  if (name === 'getJiraIssue') {
    const key = a.issueIdOrKey;
    const all = {
      summary: 'Add a changelog file', issuetype: { id: '10035', name: 'Story' }, status: { name: 'To Do', statusCategory: { key: 'new' } }, priority: { name: 'Medium' },
      labels: ['scheduled'], parent: { key: 'KB-1', fields: { summary: 'The epic', status: { name: 'To Do' } } },
      issuelinks: [{ id: '9', type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }, inwardIssue: { key: 'KB-2', fields: { summary: 'First this', status: { name: 'Done' } } } }],
      description: '## Outcome\n\nA CHANGELOG.md exists.\n\n## Acceptance criteria\n\n* AC-1 the file lists this release',
      comment: mode === 'v2lite' ? { total: 2 } : { comments: V2_COMMENTS, maxResults: 2, total: 2, startAt: 0 },
      customFields: { 'Story point estimate': { id: 'customfield_10016', value: 3 } },
    };
    // compact (the default) keeps only these, as the real server does, whatever `fields` asks for.
    const compact = ['summary', 'description', 'status', 'priority', 'labels', 'customFields'];
    const asked = Array.isArray(a.fields) ? a.fields : null;
    const keep = Object.keys(all).filter(k => (a.view === 'full' || compact.includes(k)) && (!asked || asked.includes(k) || (k === 'customFields' && asked.some(f => /^customfield_/.test(f)))));
    return data({ appliedContentFormat: 'markdown', id: '1', key, fields: Object.fromEntries(keep.map(k => [k, all[k]])) });
  }
  if (name === 'listJiraIssueComments') return data({ startAt: 0, maxResults: a.maxResults || 100, total: 2, isLast: true, comments: a.orderBy === '-created' ? V2_COMMENTS.slice().reverse() : V2_COMMENTS });
  if (name === 'editJiraIssue') {
    if (!Array.isArray(a.fields)) return { error: 'fields: Expected array, received object' };
    const l = a.fields.find(f => f.id === 'labels');
    return data({ key: a.issueIdOrKey, fields: { labels: l ? l.value : [] } });
  }
  if (name === 'transitionJiraIssue') {
    if (!!a.transition === !!a.targetStatus) return { error: 'Provide exactly one of transition or targetStatus' };
    const hit = a.targetStatus ? V2_TRANSITIONS.find(t => t.to.name === a.targetStatus.name || t.id === a.targetStatus.id)
      : V2_TRANSITIONS.find(t => t.name === a.transition.name || t.id === a.transition.id);
    if (!hit) return { error: `No transition ${a.targetStatus ? `leads to status "${a.targetStatus.name}"` : `named "${a.transition.name}"`} from To Do` };
    return data({ issueKey: a.issueIdOrKey, transition: { id: hit.id, name: hit.name }, status: { name: hit.to.name } });
  }
  if (name === 'executeRead') {
    if (a.name !== 'listJiraIssueTransitions') return { error: `Unknown operation ${a.name}` };
    return data({ transitions: V2_TRANSITIONS });
  }
  if (name === 'addOrEditJiraIssueComment') return data({ commentId: a.commentId || '10999' });
  return { error: `no tool ${name}` };
}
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
    else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: V2 ? v2tools : tools } });
    else if (m.method === 'tools/call' && V2) {
      rec({ call: m.params.name, arguments: m.params.arguments });
      const r = v2call(m.params.name, m.params.arguments || {});
      send({ jsonrpc: '2.0', id: m.id, result: r.error ? { isError: true, ...text(JSON.stringify({ error: true, message: r.error })) } : r.result });
    }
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
