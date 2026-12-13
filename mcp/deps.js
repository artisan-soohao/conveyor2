'use strict';
/*
 * Dependency hold for scheduled tickets.
 *
 * A run always branches from the repo's base (scm.pr.target). A ticket that
 * builds on code another ticket adds must therefore not start until that
 * ticket's PR is merged into the base, or it builds on a branch without it.
 *
 * At pickup, for each routed candidate:
 *   1. Its dependencies are
 *      - every "is blocked by" link on it (no judgement needed), plus
 *      - what the judge decides from its sibling subtasks (same parent): a
 *        cheap `claude -p` call, cached in scheduler.json until the ticket or
 *        a sibling changes. Label `no-wait` skips both.
 *   2. A dependency counts as merged when its Jira status is Done, or a PR for
 *      it (title has the key, or branch conveyor/<key>) is merged into the base
 *      of the repo its repo-<name> label routes it to (gh).
 *   3. Any unmerged dependency, or an unsure judge, holds the ticket: it stays
 *      in To Do, unclaimed, and the poll says why. Every poll checks again, so
 *      it starts on the first poll after the merge.
 *   A new judgement that holds a ticket is commented on the ticket once.
 *
 * Everything that talks to the outside (jira, judge, prState) is injectable.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { hiddenConsole } = require('../engine/lib/common');

const NO_WAIT = 'no-wait';
const JUDGE_TIMEOUT_MS = 3 * 60000;
const DONE_RE = /^(done|closed|resolved)$/i;

/* ---------- Jira ---------- */

const str = v => (v == null ? '' : typeof v === 'string' ? v : JSON.stringify(v));
function adfText(n) {
  if (!n || typeof n !== 'object') return typeof n === 'string' ? n : '';
  if (Array.isArray(n)) return n.map(adfText).join('');
  if (n.type === 'text') return n.text || '';
  const inner = adfText(n.content || []);
  return /^(paragraph|heading|listItem|codeBlock|blockquote|rule)$/.test(n.type) ? inner + '\n' : inner;
}
const textOf = v => (v && typeof v === 'object' ? adfText(v) : str(v)).trim();

/* A ticket as the judge and the hold need it. */
function slim(issue) {
  const f = (issue && issue.fields) || {};
  const status = f.status || {};
  const links = [];
  for (const l of f.issuelinks || []) {
    const inward = String((l.type && l.type.inward) || '').toLowerCase();
    if (l.inwardIssue && /blocked by|depends on/.test(inward)) links.push(String(l.inwardIssue.key));
  }
  return {
    key: String(issue.key),
    summary: str(f.summary),
    description: textOf(f.description).slice(0, 4000),
    status: str(status.name),
    done: DONE_RE.test(String(status.name || '')) || String((status.statusCategory && status.statusCategory.key) || '') === 'done',
    labels: (f.labels || []).map(String),
    parent: f.parent && f.parent.key ? String(f.parent.key) : null,
    blocked_by: links,
    updated: str(f.updated),
  };
}

/* Default Jira access: one MCP session reads the candidates and their siblings. */
function jiraVia({ def, cwd, site, log }) {
  const direct = require('./jira-direct');
  const FIELDS = ['summary', 'description', 'status', 'labels', 'parent', 'issuelinks', 'updated'];
  const issuesOf = d => {
    const v = d && d.data && !d.issues ? d.data : d;
    const list = Array.isArray(v) ? v : v && (Array.isArray(v.issues) ? v.issues : v.issues && v.issues.nodes);
    return list || [];
  };
  return {
    async load(keys) {
      const r = await direct.session({ def, cwd, site, log }, async api => {
        const tickets = {}, siblings = {};
        for (const key of keys) {
          const props = api.props('getJiraIssue') || {};
          const args = { issueIdOrKey: key, fields: FIELDS };
          if (props.view) args.view = 'full';
          if (props.responseContentFormat) args.responseContentFormat = 'markdown';
          const d = await api.call('getJiraIssue', args);
          const issue = d && d.fields ? d : (d && d.data && d.data.fields ? d.data : issuesOf(d)[0]);
          if (issue && issue.fields) tickets[key] = slim(issue);
        }
        for (const p of new Set(Object.values(tickets).map(t => t.parent).filter(Boolean))) {
          const d = await api.call('searchJiraIssuesUsingJql', { jql: `parent = ${p} ORDER BY created ASC`, fields: FIELDS, maxResults: 50 });
          siblings[p] = issuesOf(d).filter(i => i && i.fields).map(slim);
        }
        return { tickets, siblings };
      });
      if (r && r.error) throw new Error(r.error);
      return r;
    },
    async comment(key, body) {
      const r = await direct.session({ def, cwd, site, log }, async api => {
        if (api.props('addCommentToJiraIssue')) return api.call('addCommentToJiraIssue', { issueIdOrKey: key, commentBody: body });
        if (api.props('addOrEditJiraIssueComment')) return api.call('addOrEditJiraIssueComment', { issueIdOrKey: key, commentBody: body });
        return null;
      });
      if (r && r.error) throw new Error(r.error);
    },
  };
}

/* ---------- the judge ---------- */

function judgePrompt(ticket, siblings) {
  const brief = t => ({ key: t.key, summary: t.summary, status: t.status, repo_labels: t.labels.filter(l => /^repo-/.test(l)), description: t.description });
  return [
    'You decide the build order of Jira subtasks that are worked by an automated coder.',
    'Every ticket is built on a fresh branch from the repo\'s base branch, which only holds MERGED work.',
    'A ticket DEPENDS ON a sibling when its work needs code, schema, files or behaviour that the sibling adds',
    '(even in another repo, e.g. a module it copies), so that building it before the sibling is merged would fail or duplicate that work.',
    'It does NOT depend on a sibling just because they share a parent, a topic, or the same table, or because the sibling is a later step.',
    'Siblings that are already done do not matter.',
    '',
    `TICKET:\n${JSON.stringify(brief(ticket), null, 1)}`,
    '',
    `SIBLINGS (same parent):\n${JSON.stringify(siblings.map(brief), null, 1)}`,
    '',
    'Reply with ONLY a JSON object: {"depends_on":[{"key":"TM-1","reason":"one short line"}],"unsure":false,"note":""}.',
    'depends_on lists only sibling keys. Set unsure to true (and say why in note) when the tickets do not tell you enough to decide.',
  ].join('\n');
}

function parseJudgement(text, siblingKeys) {
  const m = /\{[\s\S]*\}/.exec(String(text || ''));
  if (!m) return { error: 'the judge gave no JSON answer' };
  let j;
  try { j = JSON.parse(m[0]); } catch { return { error: 'the judge answer was not valid JSON' }; }
  const allowed = new Set(siblingKeys.map(k => k.toUpperCase()));
  const deps = (Array.isArray(j.depends_on) ? j.depends_on : [])
    .map(d => (typeof d === 'string' ? { key: d, reason: '' } : { key: String(d && d.key), reason: str(d && d.reason).slice(0, 200) }))
    .filter(d => allowed.has(d.key.toUpperCase()));
  return { depends_on: deps, unsure: j.unsure === true, note: str(j.note).slice(0, 300) };
}

/* Default judge: `claude -p`, no tools and no MCP servers, a small model. */
function claudeJudge({ cwd, model = 'sonnet', timeoutMs = JUDGE_TIMEOUT_MS } = {}) {
  const runs = require('./runs');
  return ({ ticket, siblings }) => new Promise(resolve => {
    const claude = runs.claudeBin();
    if (!claude) return resolve({ error: 'claude CLI not found' });
    const empty = path.join(os.tmpdir(), `conveyor-judge-mcp-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(empty, '{"mcpServers":{}}');
    const { cmd, args, shell } = runs.claudeCommand(claude, ['--model', model, '--strict-mcp-config', '--mcp-config', empty,
      '--disallowedTools', 'Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch,Read,Glob,Grep,Task', '-p', judgePrompt(ticket, siblings)]);
    let out = '', done = false, child;
    const finish = r => { if (done) return; done = true; clearTimeout(timer); try { fs.unlinkSync(empty); } catch { } resolve(r); };
    try { child = spawn(cmd, args, hiddenConsole({ cwd, shell, stdio: ['ignore', 'pipe', 'ignore'], env: process.env })); } catch (e) { return finish({ error: e.message }); }
    const timer = setTimeout(() => {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], hiddenConsole({}));
      else try { child.kill(); } catch { }
      finish({ error: 'the dependency judge timed out' });
    }, timeoutMs);
    child.stdout.on('data', d => { out += d; });
    child.on('error', e => finish({ error: e.message }));
    child.on('close', () => finish(parseJudgement(out, siblings.map(s => s.key))));
  });
}

/* ---------- is it merged? ---------- */

/* gh: a PR for `key` into `base` in the repo at `repo`. Returns { merged, open_url, error }. */
function ghPrState({ repo, key, base }) {
  const r = spawnSync('gh', ['pr', 'list', '--state', 'all', '--base', base, '--search', `${key} in:title`, '--json', 'number,state,url,headRefName,title', '--limit', '20'],
    hiddenConsole({ cwd: repo, encoding: 'utf8', timeout: 30000 }));
  let list = null;
  if (r.status === 0) { try { list = JSON.parse(r.stdout); } catch { } }
  const branch = `conveyor/${key.toLowerCase()}`;
  if (!list) {
    // Not GitHub, or gh missing: the branch name alone, through git.
    const g = spawnSync('git', ['branch', '-r', '--merged', `origin/${base}`, '--list', `origin/${branch}*`], hiddenConsole({ cwd: repo, encoding: 'utf8', timeout: 30000 }));
    if (g.status === 0 && g.stdout.trim()) return { merged: true };
    return { merged: false, error: `could not ask gh about ${key} (${String(r.stderr || r.error || '').trim().slice(0, 120)})` };
  }
  const re = new RegExp(`\\b${key.replace(/[-]/g, '\\-')}\\b`, 'i');
  const mine = list.filter(p => re.test(p.title || '') || String(p.headRefName || '').toLowerCase().startsWith(branch));
  if (mine.some(p => p.state === 'MERGED')) return { merged: true };
  const open = mine.find(p => p.state === 'OPEN');
  return { merged: false, open_url: open ? open.url : null, open_number: open ? open.number : null };
}

/* ---------- the check ---------- */

const sig = (t, sibs) => crypto.createHash('sha1').update(JSON.stringify([t.updated, t.summary, t.description, sibs.map(s => [s.key, s.updated, s.status])])).digest('hex').slice(0, 16);

/*
 * routed: [{ key, name?, repo }]. repos: { name: path } (for routing a dependency by its repo label).
 * cache: object kept in scheduler.json between polls (mutated).
 * Returns { holds: { key: { hold, reason, deps } }, comments: [{ key, body }] }.
 */
async function check({ routed, repos = {}, routePrefix = 'repo-', baseOf, cache = {}, jira, judge, prState = ghPrState, now = Date.now() }) {
  const holds = {}, comments = [];
  if (!routed.length) return { holds, comments };
  const { tickets, siblings } = await jira.load(routed.map(t => t.key));
  for (const t of routed) {
    const me = tickets[t.key];
    if (!me || me.labels.includes(NO_WAIT)) continue;
    const sibs = me.parent ? (siblings[me.parent] || []).filter(s => s.key !== me.key) : [];
    const known = Object.fromEntries(sibs.map(s => [s.key, s]));
    const deps = me.blocked_by.map(k => ({ key: k, reason: 'Jira link: is blocked by', link: true }));

    let judged = null, fresh = false;
    const open = sibs.filter(s => !s.done);
    if (open.length) {
      const s = sig(me, sibs);
      const c = cache[t.key];
      if (c && c.sig === s && !c.error) judged = c;
      else {
        let j;
        try { j = await judge({ ticket: me, siblings: open }); } catch (e) { j = { error: e.message }; }
        judged = { sig: s, at: now, ...j };
        cache[t.key] = judged;
        fresh = true;
      }
      if (judged.error) { holds[t.key] = { hold: true, reason: `dependency check failed: ${judged.error}`, deps: [] }; continue; }
      for (const d of judged.depends_on || []) {
        const same = deps.find(x => x.key.toUpperCase() === d.key.toUpperCase());
        if (!same) deps.push(d);
        else if (d.reason) same.reason = d.reason;   // the judge's reason says more than "Jira link"
      }
    }

    const waiting = [];
    for (const d of deps) {
      const info = known[d.key] || tickets[d.key];
      if (info && info.done) continue;
      const label = info ? info.labels.find(l => l.startsWith(routePrefix)) : null;
      const repo = (label && repos[label.slice(routePrefix.length)]) || t.repo;
      let st;
      try { st = prState({ repo, key: d.key, base: baseOf(repo) }); } catch (e) { st = { merged: false, error: e.message }; }
      if (st.merged) continue;
      waiting.push(`${d.key} (${st.open_url ? `PR #${st.open_number} open` : st.error ? st.error : 'no PR yet'}${d.reason ? `: ${d.reason}` : ''})`);
    }
    if (judged && judged.unsure && !waiting.length) waiting.push(`the judge is unsure${judged.note ? `: ${judged.note}` : ''} (add label ${NO_WAIT} to start it anyway)`);
    if (!waiting.length) { holds[t.key] = { hold: false, deps: deps.map(d => d.key) }; continue; }
    holds[t.key] = { hold: true, reason: `waiting on ${waiting.join('; ')}`, deps: deps.map(d => d.key) };
    if (fresh && (judged.depends_on || []).length) {
      comments.push({ key: t.key, body: `Conveyor is holding this ticket until the work it builds on is merged into the base branch:\n` +
        judged.depends_on.map(d => `- ${d.key}: ${d.reason || 'needs its changes'}`).join('\n') +
        `\nIt starts on the first scheduler poll after that merge. Add the label "${NO_WAIT}" to start it now instead.` });
    }
  }
  return { holds, comments };
}

module.exports = { check, slim, parseJudgement, judgePrompt, claudeJudge, ghPrState, jiraVia, NO_WAIT };
