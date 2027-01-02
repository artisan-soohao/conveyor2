'use strict';
/*
 * Conveyor 2 MCP server: the front door. Stdio JSON-RPC (newline-delimited),
 * no dependencies. Works the same whether Claude Code or Claude Desktop starts it.
 *
 * Tools: conveyor_start, conveyor_status, conveyor_resume, conveyor_approve_plan, conveyor_init,
 * conveyor_doctor. The actual work happens in a detached background Claude Code
 * run (see launcher.js); these tools return immediately.
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const config = require('../engine/lib/config');
const runs = require('./runs');
const { init } = require('./init');
const { doctor, format } = require('./doctor');
const standards = require('../engine/lib/standards');
const slots = require('../engine/lib/slots');
const { readJson } = require('../engine/lib/common');
const scheduler = require('./scheduler');
const pkg = require('../package.json');

const PROTOCOL = '2025-06-18';

/* Which project? The tool's repo argument, else the folder the server was
 * started in (Claude Code starts it in the project), else CONVEYOR_DEFAULT_REPO
 * (Claude Desktop chat has no project folder). */
function resolveRepo(arg) {
  const tries = [arg, process.cwd(), process.env.CONVEYOR_DEFAULT_REPO].filter(Boolean);
  for (const t of tries) {
    const p = path.resolve(String(t).replace(/^~(?=$|[\\/])/, require('os').homedir()));
    if (!fs.existsSync(p)) { if (t === arg) throw new Error(`folder not found: ${arg}`); continue; }
    const root = config.repoRoot(p);
    if (root) return root;
    if (t === arg) throw new Error(`${arg} is not inside a git repository`);
  }
  throw new Error('which project? Pass repo (the project folder), open Claude Code inside the project, or set CONVEYOR_DEFAULT_REPO in the MCP config.');
}

const TOOLS = [
  {
    name: 'conveyor_start',
    description: 'Start working on a task in the background, all the way to an open pull request: plan, implement, tests, code review, push, PR. ' +
      'Use when the user names a task to work on ("work on KB-123", "start task: add CSV export to orders"). Returns at once with a run id; ' +
      'the user gets a desktop notification (and a Jira comment) when the PR is open or the run needs help. ' +
      'ONE task per call: if the user names several tickets, call this once per ticket (in parallel), never several tickets in one call. ' +
      'Each run is its own session with its own slot, branch and PR, and its review is done by a separate, independent reviewer agent. ' +
      'If the ticket\'s last run stopped part-way (interrupted, or env_failed after claiming its slot), this continues that run from its last completed stage instead of starting over; pass fresh: true to start over.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'A ticket key (e.g. KB-123) or a plain-text description of the work.' },
        fresh: { type: 'boolean', description: 'Start over from the beginning even if the ticket\'s last run could be resumed.' },
        repo: { type: 'string', description: 'The project folder. Optional in Claude Code (defaults to the current project).' },
      },
      required: ['task'],
    },
  },
  {
    name: 'conveyor_status',
    description: 'Show a Conveyor run: its stage, outcome, PR link, slot and recent log. With no run_id, list recent runs on this machine.',
    inputSchema: { type: 'object', properties: { run_id: { type: 'string' } } },
  },
  {
    name: 'conveyor_poll',
    description: 'Run every configured scheduler once now: this project\'s (scheduler.enabled in .conveyor/config.yml) and any groups in ~/.conveyor2/scheduler.yml. ' +
      'Each picks up Jira tickets with the scheduler label in the configured status (default To Do) and starts a run for each, up to max_parallel. ' +
      'They also run by themselves every interval_min while Claude is open. ' +
      'With conflicts.auto set, each poll also starts a run for every open Conveyor PR that conflicts with the base branch.',
    inputSchema: { type: 'object', properties: { repo: { type: 'string' } } },
  },
  {
    name: 'conveyor_resume',
    description: 'Continue a run that stopped part-way (interrupted: usage limit, app closed, Claude exited; or env_failed/blocked after claiming its slot) from its last completed stage. ' +
      'Completed stages are skipped unless their inputs changed (the branch moved, the ticket was edited, or the config changed); work left in its slot is kept. ' +
      'only: "suite" instead re-runs just the test suite on the PR branch of a run that ended needs_help or pr_opened, and updates that PR: no planning, no code changes; a red suite is listed in the PR as an open item. ' +
      'only: "conflicts" merges the base branch into that PR branch, resolves the merge conflicts, reviews and tests the result, and pushes it; use it when a PR conflicts because another one was merged.',
    inputSchema: { type: 'object', properties: { run_id: { type: 'string' }, only: { type: 'string', enum: ['suite', 'conflicts'], description: 'suite: re-run only the suite on the PR branch. conflicts: merge the base into it and resolve the conflicts.' } }, required: ['run_id'] },
  },
  {
    name: 'conveyor_approve_plan',
    description: 'Approve the plan of a run that is waiting for plan approval (only runs you start yourself, in projects that set stages.plan.approval: gated; scheduled runs never wait), and continue it.',
    inputSchema: { type: 'object', properties: { run_id: { type: 'string' } }, required: ['run_id'] },
  },
  {
    name: 'conveyor_init',
    description: 'Set up Conveyor for a project: work out its .conveyor/config.yml from the repo (test command, base branch, slot setup) and write it. ' +
      'Returns what was guessed and any questions for the user; call again with answers and overwrite: true to apply them.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        overwrite: { type: 'boolean', description: 'Replace an existing config.' },
        answers: {
          type: 'object',
          description: 'Values to use instead of guesses.',
          properties: {
            tracker: { type: 'string', enum: ['none', 'jira'] },
            scm_provider: { type: 'string', enum: ['github', 'gitlab'] },
            base: { type: 'string' },
            protected: { type: 'array', items: { type: 'string' } },
            branch_template: { type: 'string' },
            slots: { type: 'integer', minimum: 1, maximum: 10 },
            test_command: { type: 'string' },
            test_cwd: { type: 'string' },
            test_filter: { type: 'string', description: 'Appended to the test command to run one named test, with {name} filled in, e.g. --filter={name}.' },
            setup: { type: 'array', items: { type: 'string' } },
            mirror: { type: 'array', items: { type: 'string' }, description: 'Folders copied from the checkout into each slot before setup, e.g. vendor, node_modules.' },
            copy: { type: 'array', items: { type: 'string' } },
            no_slot_database: { type: 'boolean' },
            plan_approval: { type: 'string', enum: ['auto', 'gated'] },
          },
        },
      },
    },
  },
  {
    name: 'conveyor_doctor',
    description: 'Check that this machine and project are ready for Conveyor runs: claude CLI, git, PR tool sign-in, config, slots, test probe, guardrails.',
    inputSchema: { type: 'object', properties: { repo: { type: 'string' } } },
  },
];

/* The current project's claimed slots and how long each has been held. '' if none or unknown. */
function slotHolders() {
  try {
    const cfg = config.load(resolveRepo());
    if (cfg.workspace.provider !== 'slots') return '';
    const held = (slots.status(cfg).slots || []).filter(x => x.status === 'claimed');
    if (!held.length) return '';
    return `Slots held (${cfg.project.slug}): ` + held.map(x => `${x.slot} ${x.task}${x.claimed_at ? ` for ${scheduler.age(Date.now() - Date.parse(x.claimed_at))}` : ''}`).join('; ');
  } catch { return ''; }
}

function describeRun(r, detail) {
  const o = r.outcome || {};
  const lines = [
    `Run ${r.id}`,
    `  task:    ${r.key}${r.text ? ` — ${r.text.slice(0, 120)}` : ''}`,
    `  project: ${r.repo}`,
    `  branch:  ${r.branch}`,
    `  state:   ${r.state}${r.stage ? ` (stage ${r.stage})` : ''}`,
  ];
  if (r.resume_of) {
    const j = r.journal_resume || {};
    const at = j.resume_at || r.resume_from_stage;
    const why = { usage_limit: 'after the usage limit reset', plan_approved: 'plan approved', scheduled_interrupted: 'scheduled run, interrupted', suite_only: 'suite only', conflicts: 'resolving merge conflicts' }[r.resume_reason] || '';
    let s = `  resumed: from ${r.resume_of}${at ? ` at ${at}` : ''}${why ? ` (${why})` : ''}`;
    if (j.redo && j.redo.length && j.redo[0].reason !== 'not completed') s += `; redoing ${j.redo[0].stage} on: ${j.redo[0].reason}`;
    lines.push(s);
  }
  if (r.reuse === 'ticket') {
    const j = r.journal_resume || {};
    lines.push(j.resume_at ? `  reuses: ${(j.kept || []).join(' + ') || 'nothing'} of ${r.key} from ${j.from || 'its ticket journal'}; starts at ${j.resume_at}${j.redo && j.redo[0] && j.redo[0].stage !== 'IMPLEMENT' ? ` (${j.redo[0].reason})` : ''}`
      : `  reuses: ${r.key}'s earlier classification and plan, unless the ticket text changed`);
  }
  if (o.status) lines.push(`  outcome: ${o.status}${o.summary ? ` — ${o.summary}` : ''}`);
  if (r.resumed_by) lines.push(`  continued: as run ${r.resumed_by}`);
  else if (o.retry_after && r.state === 'interrupted') lines.push(`  resumes: by itself after ${o.retry_after} (while Conveyor's MCP server is running), or now with conveyor_resume ${r.id}`);
  else if (r.resumable) lines.push(`  resume:  conveyor_resume ${r.id} (or conveyor_start ${r.key}) continues it from its last completed stage`);
  if (o.pr_url) lines.push(`  PR:      ${o.pr_url}`);
  if (r.slot || (r.workspace && r.workspace.slot)) {
    let s = `  slot:    ${r.slot || r.workspace.slot}${r.slot_released ? (r.slot_note ? ` (${r.slot_note})` : ' (freed)') : r.slot_note ? ` (${r.slot_note})` : ''}`;
    // A plan waiting for approval holds its slot: how long so far, and until when.
    if (r.slot_held_since) {
      const held = Date.now() - Date.parse(r.slot_held_since);
      s += `, held ${scheduler.age(held)}`;
      if (r.approval_ttl_hours > 0) s += held >= r.approval_ttl_hours * 3600000 ? ', past its approval wait: freed at the next check' : `, freed in ${scheduler.age(r.approval_ttl_hours * 3600000 - held)} unless approved`;
    }
    lines.push(s);
  }
  if (r.state === 'running' || r.state === 'starting') {
    const ago = r.active_at ? Math.round((Date.now() - Date.parse(r.active_at)) / 60000) : null;
    lines.push(`  progress: ${r.reviews ? `review round ${r.reviews}, ` : ''}${r.test_runs} test run(s)${ago !== null ? `, last activity ${ago} min ago` : ''}`);
    // The run list has no log section, so show what a running run did last.
    if (!detail) {
      const now = runs.logTail(r.dir, 3);
      if (now) lines.push('  latest:', ...now.split('\n').map(l => `    ${l}`));
    }
  }
  lines.push(`  started: ${r.started_at}${r.finished_at ? `, finished ${r.finished_at}` : ''}`);
  if (detail) {
    const rev = runs.lastReview(r.dir);
    if (rev && Array.isArray(rev.items)) {
      lines.push('', 'Review ledger:');
      for (const i of rev.items) lines.push(`  ${i.id} ${String(i.status).padEnd(10)} ${String(i.title || i.claim || '').slice(0, 90)}`);
    }
    const tail = runs.logTail(r.dir);
    if (tail) lines.push('', 'Recent log:', tail);
    lines.push('', `Run folder: ${r.dir}`);
  }
  return lines.join('\n');
}

/* Said when a run starts, for projects nobody has run conveyor_doctor on. Never stops a start. */
function standardsHint(root) {
  try {
    const w = standards.check(config.load(root), root).find(s => s.level === 'warn');
    return w ? `\n\nTell the user: ${w.detail}. Suggestion: ${w.fix}.` : '';
  } catch { return ''; }
}

const handlers = {
  conveyor_start({ task, repo, fresh }) {
    const root = resolveRepo(repo);
    const r = runs.start({ repo: root, task, fresh: !!fresh });
    if (r.resume_of) {
      return `Resuming ${r.key} in the background as run ${r.id}: its last run ${r.resume_of} stopped${r.resume_from_stage ? ` at ${r.resume_from_stage}` : ''}, ` +
        'so completed stages are skipped (unless the branch, ticket or config changed) and work in its slot is kept. Pass fresh: true to start over instead. ' +
        'Use conveyor_status to follow it.';
    }
    const reuse = r.reuse === 'ticket' ? `${r.key} was classified and planned before: this run reuses that plan unless the ticket text changed (fresh: true plans again).\n` : '';
    return `Started ${r.key} in the background (run ${r.id}).\n` + reuse +
      `Branch ${r.branch}, project ${r.repo}.\n` +
      'It will plan, implement, test, review and open a PR on its own. You will get a desktop notification when it finishes; ' +
      'use conveyor_status to follow it.' + standardsHint(root);
  },
  conveyor_resume({ run_id, only }) {
    if (!run_id) throw new Error('name the run to resume (run_id); conveyor_status lists recent runs.');
    const r = runs.resume(run_id, { only: only || null });
    if (only === 'suite') return `Re-running only the suite of ${r.key} as run ${r.id}, on the PR branch of run ${run_id}. ` +
      'No planning and no code changes: the PR is updated, and a red suite is listed there as an open item. Follow it with conveyor_status.';
    if (r.only === 'conflicts') return `Resolving the merge conflicts of ${r.key} as run ${r.id}, on the PR branch of run ${run_id}. ` +
      'It pushes only if the merged code passes review and tests, and says on the PR what it did. Follow it with conveyor_status.';
    return `Resuming ${r.key} as run ${r.id}, from run ${run_id}${r.resume_from_stage ? ` (stopped at ${r.resume_from_stage})` : ''}. ` +
      'Completed stages are skipped unless the branch, ticket or config changed. Follow it with conveyor_status.';
  },
  conveyor_status({ run_id }) {
    try { runs.expireApprovals(); } catch { }
    const all = runs.allRuns();
    if (run_id) return describeRun(runs.withLineage(runs.current(runs.findRun(run_id)), all), true);
    const head = [scheduler.describeHealth(), slotHolders()].filter(Boolean);
    const list = all.slice(0, 10).map(runs.current).map(r => runs.withLineage(r, all));
    if (!list.length) return [...head, 'No Conveyor runs on this machine yet. Start one with conveyor_start.'].join('\n\n');
    return [...head, ...list.map(r => describeRun(r, false))].join('\n\n');
  },
  conveyor_approve_plan({ run_id }) {
    const r = runs.approvePlan(run_id);
    return `Plan approved. ${r.key} continues in the background as run ${r.id}.`;
  },
  conveyor_poll({ repo }) {
    if (repo) resolveRepo(repo);
    const before = scheduler.describeHealth();
    // pollAll records any failure itself; a forced poll also notifies on failure.
    scheduler.pollAll(() => resolveRepo(repo), { force: true }).catch(e => process.stderr.write(`conveyor: poll crashed: ${e && e.stack || e}\n`));
    return 'Polling Jira for scheduled tickets in the background (about a minute). New runs show up in conveyor_status and a desktop notification; ' +
      'so does a failed poll (conveyor_status shows its error).' + (before ? `\n\nUntil now:\n${before}` : '');
  },
  conveyor_init({ repo, overwrite, answers }) {
    const root = resolveRepo(repo);
    const res = init({ repo: root, overwrite: !!overwrite, answers: answers || {} });
    if (!res.written) return `${res.message}\n${res.problems.length ? 'Problems:\n- ' + res.problems.join('\n- ') : 'It has no problems.'}`;
    const out = [`Wrote ${res.path} (${res.stack} project).`, '', 'Worked out from the repo:', ...res.guessed.map(g => `- ${g}`)];
    const given = Object.entries(res.answers || {});
    if (given.length) out.push('', 'Your answers (these win over the guesses above):', ...given.map(([k, v]) => `- ${k}: ${JSON.stringify(v)}`));
    if (res.questions.length) out.push('', 'Needs an answer from you:', ...res.questions.map(x => `- ${x}`));
    if (res.problems.length) out.push('', 'Still missing (runs will refuse until fixed):', ...res.problems.map(x => `- ${x}`));
    if (res.suggest.length) out.push('', 'Coding standards (suggest this to the user):', ...res.suggest.map(x => `- ${x}`));
    out.push('', res.next);
    return out.join('\n');
  },
  conveyor_doctor({ repo }) {
    let root = null;
    try { root = resolveRepo(repo); } catch (e) { if (repo) throw e; }
    return format(doctor({ repo: root }));
  },
};

function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }

function handle(msg) {
  const { id, method, params } = msg;
  const reply = result => { if (id !== undefined && id !== null) send({ jsonrpc: '2.0', id, result }); };
  const error = (code, message) => { if (id !== undefined && id !== null) send({ jsonrpc: '2.0', id, error: { code, message } }); };
  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: (params && params.protocolVersion) || PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'conveyor', version: pkg.version },
        instructions: 'Conveyor works a task in the background through to an open pull request. When the user names a task to work on, call conveyor_start. ' +
          'When the user names several tickets in one message, call conveyor_start once per ticket, in parallel: every ticket gets its own background session ' +
          '(own slot, branch and PR; one agent carries it from implement to tests, and a separate independent reviewer agent reviews it). Never fold several tickets into one run, and do not implement them in this chat. ' +
          'If there are more tickets than free slots, the extra runs end as blocked (all slots busy): tell the user which, and start them once a slot frees. ' +
          'If scheduler.enabled is set in the project config or a group is set in ~/.conveyor2/scheduler.yml, Conveyor also picks up labelled To Do Jira tickets by itself (conveyor_poll runs that once now). ' +
          'A project needs a .conveyor/config.yml first (conveyor_init). Runs report back by desktop notification; conveyor_status shows progress.',
      });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: TOOLS });
    case 'tools/call': {
      const name = params && params.name;
      const h = handlers[name];
      if (!h) return error(-32602, `unknown tool ${name}`);
      try {
        return reply({ content: [{ type: 'text', text: h((params && params.arguments) || {}) }] });
      } catch (e) {
        return reply({ content: [{ type: 'text', text: `Conveyor: ${e.message}` }], isError: true });
      }
    }
    case 'resources/list': return reply({ resources: [] });
    case 'prompts/list': return reply({ prompts: [] });
    default:
      if (method && method.startsWith('notifications/')) return undefined;
      return error(-32601, `method not found: ${method}`);
  }
}

function serve() {
  scheduler.startLoop(() => resolveRepo());
  try { require('./autoupdate').onServerStart(); } catch { }
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', line => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }
    for (const m of Array.isArray(msg) ? msg : [msg]) handle(m);
  });
  rl.on('close', () => process.exit(0));
}

module.exports = { serve, handlers, TOOLS, resolveRepo };
if (require.main === module) serve();
