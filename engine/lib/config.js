'use strict';
/*
 * Loads a project's .conveyor/config.yml, fills in defaults, and checks the few
 * things a run cannot do without. Everything downstream (hooks, slots, the run
 * skill, the MCP server) reads the resolved JSON this produces, never the YAML.
 */
const fs = require('fs');
const path = require('path');
const { resolveYaml } = require('./yaml');
const { home, expand, projectSlug, git } = require('./common');

const CONFIG_REL = path.join('.conveyor', 'config.yml');
/* auto: never stop for the plan. gated: stop until conveyor_approve_plan. Scheduled runs are always auto. */
const APPROVALS = ['auto', 'gated'];
/*
 * The model each engine agent runs on, overridable per project as agents.models
 * in .conveyor/config.yml. Agent frontmatter is fixed by the plugin, so a run
 * applies these through the Agent tool's `model` parameter (which wins over the
 * frontmatter) and, for the review engine, CONVEYOR_REVIEW_MODEL. Why these
 * defaults: DECISIONS.md, "Agent models".
 */
const AGENT_MODELS = { run: 'sonnet', classify: 'haiku', planner: 'opus', plan_reviewer: 'sonnet', reviewer: 'opus', verifier: 'sonnet', auditor: 'sonnet', implementer: 'sonnet', test_author: 'sonnet', conflict_resolver: 'opus' };
const MODEL_ALIASES = ['haiku', 'sonnet', 'opus', 'fable'];

function repoRoot(dir) {
  try { return path.resolve(git(['rev-parse', '--show-toplevel'], dir)); } catch { return null; }
}

function configPath(repo) { return path.join(repo, CONFIG_REL); }

function load(repo) {
  const p = configPath(repo);
  if (!fs.existsSync(p)) {
    const e = new Error(`no ${CONFIG_REL.replace(/\\/g, '/')} in ${repo}. Run conveyor_init for this project first.`);
    e.code = 'NO_CONFIG';
    throw e;
  }
  const raw = resolveYaml(fs.readFileSync(p, 'utf8')) || {};
  return withDefaults(raw, repo);
}

function withDefaults(c, repo) {
  const out = JSON.parse(JSON.stringify(c || {}));
  const project = projectSlug(repo);
  out.version = out.version || 2;
  out.project = { slug: project, repo: path.resolve(repo), ...(out.project || {}) };

  out.tracker = { provider: 'none', ...(out.tracker || {}) };
  out.tracker.states = { claimed: null, pr_open: null, needs_human: null, ...(out.tracker.states || {}) };

  const scm = out.scm = { remote: 'origin', ...(out.scm || {}) };
  scm.protected = Array.from(new Set([...(scm.protected || []), scm.base].filter(Boolean)));
  scm.branch_template = scm.branch_template || 'conveyor/{task}';
  scm.pr = { target: scm.base, reviewers: [], draft: true, open_items_label: 'open-items', ...(scm.pr || {}) };

  const ws = out.workspace = { provider: 'slots', ...(out.workspace || {}) };
  if (ws.provider === 'slots') {
    ws.slots = { count: 3, copy: [], mirror: [], setup: [], prepare: [], lockfiles: [], stack: null, stack_migrate: null, ...(ws.slots || {}) };
    ws.slots.root = expand(ws.slots.root || path.join(home(), 'slots', project));
  }

  out.stages = out.stages || {};
  out.stages.plan = { approval: 'auto', approval_ttl_hours: 24, ...(out.stages.plan || {}) };
  out.stages.implement = { skill: null, ...(out.stages.implement || {}) };
  out.stages.review = { skill: null, max_fix_loops: 2, ...(out.stages.review || {}) };
  out.stages.test = { infra_signatures: [], filter: null, scope: 'related', files_per_run: null, ...(out.stages.test || {}) };
  out.runner = { pipeline: false, ...(out.runner || {}) };

  out.scheduler = { enabled: false, label: 'scheduled', status: 'To Do', interval_min: 15, max_parallel: 3, ...(out.scheduler || {}) };
  out.conflicts = { auto: false, max_attempts: 2, ...(out.conflicts || {}) };
  out.run = { mcp_servers: null, plugins: [], tools: null, ...(out.run || {}) };
  out.agents = { ...(out.agents || {}) };
  out.agents.models = { ...AGENT_MODELS, ...(out.agents.models || {}) };
  out.autonomy = { push: 'auto', pr: 'auto', ...(out.autonomy || {}) };
  out.notify = { desktop: true, tracker_comment: true, on_pr: null, ...(out.notify || {}) };
  out.limits = { stop_file: '.conveyor/STOP', ...(out.limits || {}) };
  out.store = { runs: path.join(home(), 'runs', project), ...(out.store || {}) };
  out.store.runs = expand(out.store.runs);
  return out;
}

/* The things a run genuinely cannot proceed without. Returns a list of problems. */
function problems(c) {
  const p = [];
  if (!c.scm || !c.scm.base) p.push('scm.base is not set (the branch tasks start from and PRs target)');
  if (c.scm && !['github', 'gitlab'].includes(c.scm.provider)) p.push('scm.provider must be github or gitlab');
  if (!c.stages.test.command) p.push('stages.test.command is not set (how to run the test suite)');
  const ws = c.workspace;
  if (!['slots', 'script'].includes(ws.provider)) p.push(`workspace.provider must be slots or script, not "${ws.provider}"`);
  if (ws.provider === 'slots' && !(ws.slots.count >= 1 && ws.slots.count <= 10)) p.push('workspace.slots.count must be 1-10');
  if (ws.provider === 'slots' && ws.slots.stack) {
    try { require('./stack').load(ws.slots.stack, c); } catch (e) { p.push(`workspace.slots.stack: ${e.message}`); }
  }
  if (ws.provider === 'script' && !(ws.script && ws.script.claim && ws.script.release)) p.push('workspace.script needs claim and release commands');
  if (!['none', 'jira'].includes(c.tracker.provider)) p.push('tracker.provider must be none or jira');
  if (c.scm && c.scm.pr && c.scm.pr.target && c.scm.protected.indexOf(c.scm.pr.target) < 0) {
    // PRs into a non-protected branch are allowed, just unusual enough to mention.
  }
  if (!APPROVALS.includes(c.stages.plan.approval)) p.push(`stages.plan.approval must be ${APPROVALS.join(', ')}, not "${c.stages.plan.approval}"`);
  const ttl = c.stages.plan.approval_ttl_hours;
  if (!(typeof ttl === 'number' && ttl >= 0)) p.push('stages.plan.approval_ttl_hours must be a number of hours (0 = a waiting plan keeps its slot forever)');
  const rn = c.run || {};
  const strList = v => Array.isArray(v) && v.every(x => typeof x === 'string' && x.trim());
  if (rn.mcp_servers != null && !strList(rn.mcp_servers)) p.push('run.mcp_servers must be a list of MCP server names');
  if (rn.tools != null && rn.tools !== 'all' && !(Array.isArray(rn.tools) && rn.tools.length && strList(rn.tools))) p.push("run.tools must be a list of built-in tool names, or 'all'");
  if (rn.plugins != null && !(Array.isArray(rn.plugins) && (!rn.plugins.length || strList(rn.plugins)))) p.push('run.plugins must be a list of plugin names');
  const bf = c.stages.implement && c.stages.implement.batch_files;
  if (bf != null && !(Number.isInteger(bf) && bf >= 0)) p.push('stages.implement.batch_files must be a whole number of files (0 = never split the implementer)');
  const models = (c.agents && c.agents.models) || {};
  for (const [k, v] of Object.entries(models)) {
    if (!(k in AGENT_MODELS)) p.push(`agents.models.${k} is not an engine agent (${Object.keys(AGENT_MODELS).join(', ')})`);
    else if (!MODEL_ALIASES.includes(v)) p.push(`agents.models.${k} must be one of ${MODEL_ALIASES.join(', ')}, not "${v}"`);
  }
  const sc = c.scheduler;
  if (sc && sc.enabled) {
    if (c.tracker.provider !== 'jira') p.push('scheduler.enabled needs tracker.provider: jira');
    if (!sc.label || /\s/.test(sc.label)) p.push('scheduler.label must be a single Jira label with no spaces');
    if (!(sc.interval_min >= 5 && sc.interval_min <= 1440)) p.push('scheduler.interval_min must be 5-1440');
    if (!(sc.max_parallel >= 1 && sc.max_parallel <= 10)) p.push('scheduler.max_parallel must be 1-10');
    if (c.workspace.provider === 'slots' && sc.max_parallel > c.workspace.slots.count) p.push('scheduler.max_parallel is more than workspace.slots.count');
  }
  const cf = c.conflicts;
  if (cf && typeof cf.auto !== 'boolean') p.push('conflicts.auto must be true or false');
  if (cf && cf.auto === true) {
    if (!(Number.isInteger(cf.max_attempts) && cf.max_attempts >= 1 && cf.max_attempts <= 5)) p.push('conflicts.max_attempts must be 1-5');
    if (c.scm.provider !== 'github') p.push('conflicts.auto needs scm.provider: github (on GitLab, use conveyor_resume only: "conflicts")');
    if (ws.provider !== 'slots') p.push('conflicts.auto needs workspace.provider: slots');
    if (c.scm.pr && c.scm.pr.target !== c.scm.base) p.push('conflicts.auto needs scm.pr.target to be scm.base');
  }
  return p;
}

module.exports = { CONFIG_REL, APPROVALS, AGENT_MODELS, MODEL_ALIASES, repoRoot, configPath, load, withDefaults, problems };
