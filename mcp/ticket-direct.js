#!/usr/bin/env node
'use strict';
/*
 * A run's own Jira reads and writes, with no model:
 *
 *   node ticket-direct.js <run-dir> start     launcher, before Claude starts
 *   node ticket-direct.js <run-dir> claimed   run skill, right after it claims a slot
 *   node ticket-direct.js <run-dir> end <outcome status>   launcher, after Claude exits
 *
 * Done by the model, each of these put the whole issue (6-8k characters of JSON, from
 * getJiraIssue, editJiraIssue, getTransitionsForJiraIssue, transitionJiraIssue) into the main
 * session for every later turn. Here they go through the MCP server named by
 * tracker.mcp_server (else scheduler.mcp_server), as the scheduler's poll does (jira-direct.js).
 *
 *   start    reads the ticket into <run-dir>/ticket.txt as plain text (summary, type, status,
 *            labels, points, parent, links, subtasks, description, people's comments; no URLs,
 *            ids or icons); for a scheduled run, swaps the scheduler label for conveyor-running.
 *   claimed  transitions the ticket to tracker.states.claimed, if set.
 *   end      for a scheduled run, swaps conveyor-running for conveyor-pr-open (pr_opened) or
 *            conveyor-needs-help (any other final outcome); transitions to tracker.states.pr_open
 *            on pr_opened. An interrupted run keeps conveyor-running: it is resumed.
 *
 * What happened is kept in <run-dir>/tracker.json ({ direct: true, server, read, picked_up,
 * claimed, end }); the run skill reads it and does by hand whatever is not marked done.
 * Prints one JSON line with this step's result. Never throws, always exits 0.
 */
const fs = require('fs');
const path = require('path');
const { readJson, writeJson } = require('../engine/lib/common');

const FINAL_HELP = ['needs_help', 'needs_detail', 'plan_rejected', 'blocked', 'env_failed'];

function context(runDir) {
  const cfg = readJson(path.join(runDir, 'resolved-config.json'), {}) || {};
  const task = readJson(path.join(runDir, 'task.json'), {}) || {};
  const tracker = cfg.tracker || {};
  if (tracker.provider !== 'jira') return { skip: 'not a Jira project' };
  if (!task.key || task.text || !require('./runs').KEY_RE.test(task.key)) return { skip: 'not a ticket-key task' };
  const server = tracker.mcp_server || (cfg.scheduler && cfg.scheduler.mcp_server) || null;
  if (!server) return { skip: 'no tracker.mcp_server (or scheduler.mcp_server) set' };
  const repo = (cfg.project && cfg.project.repo) || process.cwd();
  const def = require('./lean').mcpServerConfig(server, repo);
  if (!def) return { error: `MCP server "${server}" is not in ~/.claude.json or .mcp.json` };
  const label = task.scheduled ? (task.scheduler_label || (cfg.scheduler && cfg.scheduler.label) || 'scheduled') : null;
  return { cfg, task, tracker, server, repo, def, label };
}

const stateFile = runDir => path.join(runDir, 'tracker.json');
const saveState = (runDir, patch) => { const s = { ...(readJson(stateFile(runDir), {}) || {}), ...patch }; writeJson(stateFile(runDir), s); return s; };

async function run(runDir, step, { direct = require('./jira-direct'), timeoutMs, status: given } = {}) {
  const c = context(runDir);
  if (c.skip) return { ok: false, skipped: true, reason: c.skip };
  if (c.error) return { ok: false, reason: c.error };
  const opts = { def: c.def, cwd: c.repo, site: c.tracker.site, timeoutMs };
  const key = c.task.key;

  if (step === 'start') {
    const r = await direct.session(opts, async api => {
      const out = {};
      const raw = await api.call('getJiraIssue', { issueIdOrKey: key, fields: direct.TICKET_FIELDS, responseContentFormat: 'markdown' });
      const issue = raw && (raw.fields ? raw : (direct.issuesOf(raw) || [])[0]);
      if (!issue || !issue.fields || String(issue.key).toUpperCase() !== key.toUpperCase()) throw new Error(`could not read ${key} from the getJiraIssue answer`);
      const text = direct.renderTicket(issue);
      fs.writeFileSync(path.join(runDir, 'ticket.txt'), text);
      out.chars = text.length;
      if (c.label) {
        try { await direct.editLabels(api, key, { add: ['conveyor-running'], remove: [c.label] }); out.picked_up = true; }
        catch (e) { out.picked_up = false; out.label_error = e.message; }
      }
      return out;
    });
    if (r.error) { saveState(runDir, { direct: false, server: c.server, read: false, error: r.error }); return { ok: false, reason: r.error, auth: !!r.auth }; }
    saveState(runDir, { direct: true, server: c.server, read: true, picked_up: c.label ? r.picked_up : null, label_error: r.label_error || null });
    return { ok: true, server: c.server, chars: r.chars, picked_up: c.label ? r.picked_up : null, label_error: r.label_error };
  }

  if (step === 'claimed') {
    const to = c.tracker.states && c.tracker.states.claimed;
    if (!to) { saveState(runDir, { claimed: 'not set' }); return { ok: true, claimed: 'tracker.states.claimed is not set: nothing to do' }; }
    const r = await direct.session(opts, api => direct.transitionTo(api, key, to));
    if (r.error) return { ok: false, reason: r.error };
    const note = r.done ? `moved to ${to}` : r.already ? `already ${to}` : `no "${to}" transition from here (available: ${r.available.join(', ') || 'none'}); not forced`;
    saveState(runDir, { claimed: note });
    return { ok: true, claimed: note };
  }

  if (step === 'end') {
    const st = readJson(stateFile(runDir), {}) || {};
    const outcome = (readJson(path.join(runDir, 'run.json'), {}) || {}).outcome || (readJson(path.join(runDir, 'journal.json'), {}) || {}).outcome || {};
    const status = given || outcome.status;
    const to = c.tracker.states && c.tracker.states.pr_open;
    const needLabel = c.label && (status === 'pr_opened' || FINAL_HELP.includes(status));
    const needTr = status === 'pr_opened' && to;
    if (!needLabel && !needTr) return { ok: true, end: `nothing to do for ${status || 'no outcome'}` };
    const r = await direct.session(opts, async api => {
      const done = [];
      if (needLabel) {
        const add = status === 'pr_opened' ? 'conveyor-pr-open' : 'conveyor-needs-help';
        await direct.editLabels(api, key, { add: [add], remove: ['conveyor-running', c.label] });
        done.push(`labelled ${add}`);
      }
      if (needTr) {
        const t = await direct.transitionTo(api, key, to);
        done.push(t.done ? `moved to ${to}` : t.already ? `already ${to}` : `no "${to}" transition (not forced)`);
      }
      return { done };
    });
    if (r.error) { saveState(runDir, { end: `failed: ${r.error}` }); return { ok: false, reason: r.error, direct_before: !!st.direct }; }
    saveState(runDir, { end: r.done.join('; ') });
    return { ok: true, end: r.done.join('; ') };
  }
  return { ok: false, reason: `unknown step ${step}` };
}

if (require.main === module) {
  run(path.resolve(process.argv[2] || ''), process.argv[3], { status: process.argv[4] }).then(
    r => { process.stdout.write(JSON.stringify(r) + '\n'); process.exit(0); },
    e => { process.stdout.write(JSON.stringify({ ok: false, reason: e.message }) + '\n'); process.exit(0); });
}

module.exports = { run, context };
