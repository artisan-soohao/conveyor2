#!/usr/bin/env node
'use strict';
/*
 * Read a run's Jira ticket before Claude starts, with no model:
 *
 *   node ticket-prefetch.js <run-dir>
 *
 * Started by the launcher. For a ticket-key task on a Jira project with an MCP server named
 * (tracker.mcp_server, else scheduler.mcp_server), it starts that server, calls getJiraIssue
 * (jira-direct.js) and writes the ticket as plain text to <run-dir>/ticket.txt: summary, type,
 * status, labels, points, parent, links, subtasks, description and people's comments, without
 * the API's URLs, ids and icons. The run skill then works from that file instead of calling
 * getJiraIssue itself, which put ~8k characters of raw JSON into the main session and kept it
 * there for every later turn. Read fresh at every launch (also on a resume), never from the poll.
 *
 * Prints one JSON line: { ok: true, chars, server } or { ok: false, skipped?, reason }.
 * On any failure no ticket.txt is written, and the run reads the ticket with its Jira tool.
 */
const fs = require('fs');
const path = require('path');
const { readJson } = require('../engine/lib/common');

async function prefetch(runDir, { direct = require('./jira-direct'), timeoutMs } = {}) {
  const cfg = readJson(path.join(runDir, 'resolved-config.json'), {}) || {};
  const task = readJson(path.join(runDir, 'task.json'), {}) || {};
  const tracker = cfg.tracker || {};
  if (tracker.provider !== 'jira') return { ok: false, skipped: true, reason: 'not a Jira project' };
  if (!task.key || task.text || !require('./runs').KEY_RE.test(task.key)) return { ok: false, skipped: true, reason: 'not a ticket-key task' };
  const server = tracker.mcp_server || (cfg.scheduler && cfg.scheduler.mcp_server) || null;
  if (!server) return { ok: false, skipped: true, reason: 'no tracker.mcp_server (or scheduler.mcp_server) set' };
  const repo = (cfg.project && cfg.project.repo) || process.cwd();
  const def = require('./lean').mcpServerConfig(server, repo);
  if (!def) return { ok: false, reason: `MCP server "${server}" is not in ~/.claude.json or .mcp.json` };
  let r;
  try { r = await direct.getIssue({ def, cwd: repo, key: task.key, site: tracker.site, timeoutMs }); } catch (e) { r = { error: e.message }; }
  if (r.error) return { ok: false, reason: r.error, auth: !!r.auth };
  const text = direct.renderTicket(r.issue);
  fs.writeFileSync(path.join(runDir, 'ticket.txt'), text);
  return { ok: true, chars: text.length, server };
}

if (require.main === module) {
  prefetch(path.resolve(process.argv[2] || '')).then(
    r => { process.stdout.write(JSON.stringify(r) + '\n'); process.exit(0); },
    e => { process.stdout.write(JSON.stringify({ ok: false, reason: e.message }) + '\n'); process.exit(0); });
}

module.exports = { prefetch };
