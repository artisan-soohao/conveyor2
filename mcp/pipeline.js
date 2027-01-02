'use strict';
/*
 * The pipeline runner: REVIEW ⇄ fix and SUITE in code (runner.pipeline: true).
 *
 * The run session does everything up to GOALS, then hands over (journal.js exits 5 on
 * entering REVIEW). The launcher calls reviewAndSuite(), which:
 *
 *   REVIEW  commit the round, run review/engine.js, and on a BLOCK route each blocker to
 *           the agent that owns it (route(), a pure function) — one fresh `claude -p` call
 *           per agent per round, with only that agent's blockers in its prompt.
 *   SUITE   run the suite here (observed, not self-reported), classify a red with
 *           classify-red.js; an assertion red goes to the implementer and back to REVIEW.
 *
 * Budget, checkpoints, the STOP file and stage order are code; the model only fixes.
 * It returns { status: 'green' } or 'needs_help' (with reason), 'stopped', 'usage_limit'
 * (with limit), and writes pipeline.json, which the SHIP session reads.
 *
 * Decided here (DECISIONS.md, "The pipeline runner"):
 * - Every engine/agent child is async and handed to ctx.onChild, so the launcher's STOP
 *   watcher and hard timeout keep working and can kill it.
 * - Agents keep the run's guardrail hooks: they run with --plugin-dir <engine> and
 *   CONVEYOR2_RUN_DIR set, exactly like the run session.
 */
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { readJson, writeJson, hiddenConsole, treeOpts, bash } = require('../engine/lib/common');
const claudeLib = require('../engine/lib/claude');
const settings = require('../engine/lib/settings');
const suiteCmd = require('../engine/skills/run/lib/suite-cmd');

const IS_TEST_PATH = /(^|[\\/])(tests?|spec|__tests__|integration_test)[\\/]|[._-](test|spec)\.[a-z]+$|Test\.php$/i;

/*
 * Which agent owns a blocker (the rule of SKILL.md step 8): the review judges code only, so
 * a finding on a test path goes to the test author; every other finding, and every goal the
 * code does not deliver yet, goes to the implementer.
 */
function owner(b) {
  return b.kind !== 'goal' && b.file && IS_TEST_PATH.test(b.file) ? 'test_author' : 'implementer';
}
function route(blockers) {
  const out = { implementer: [], test_author: [] };
  for (const b of blockers || []) out[owner(b)].push(b);
  return out;
}

const AGENT_FILES = { implementer: 'conveyor-implementer', test_author: 'conveyor-test-author', conflict_resolver: 'conveyor-conflict-resolver' };
const AGENT_SCHEMA = {
  type: 'object', required: ['status'],
  properties: {
    status: { type: 'string' }, reason: { type: 'string' },
    files_changed: { type: 'array', items: { type: 'string' } },
    notes_for_reviewer: { type: 'array', items: { type: 'string' } },
    decisions: { type: 'array', items: { type: 'object' } },
    uncovered: { type: 'array', items: { type: 'object' } },
  },
};

function agentDef(engineDir, role) {
  const text = fs.readFileSync(path.join(engineDir, 'agents', AGENT_FILES[role] + '.md'), 'utf8');
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  const front = m ? m[1] : ''; const body = m ? m[2] : text;
  const tools = ((front.match(/^tools:\s*(.+)$/m) || [])[1] || 'Read, Grep, Glob, Edit, Write, Bash').split(',').map(s => s.trim()).filter(Boolean);
  return { body, tools };
}

function fixPrompt(ctx, role, items, extra) {
  const lines = [
    `Conveyor run for ${ctx.key}. Workspace (your cwd): ${ctx.slot}. Task: ${path.join(ctx.runDir, 'ticket.txt')}. Plan: ${path.join(ctx.runDir, 'plan.json')}.`,
    `You are the ${role === 'implementer' ? 'implementer' : 'test author'} in a fix round. Fix ONLY the items below; nothing else.`,
    'Each item says what is wrong and what the reviewer found. Do not commit; the run commits.',
    '',
  ];
  for (const b of items) lines.push('```json', JSON.stringify({ id: b.id, kind: b.kind, severity: b.severity, file: b.file, line: b.line,
    claim: b.claim, failure_scenario: b.failure_scenario, fix: b.fix, status: b.status,
    evidence: String(b.evidence || '').slice(0, 1500) }, null, 2), '```');
  if (extra) lines.push('', extra);
  lines.push('', 'When done, report the JSON of your Reporting section.');
  return lines.join('\n');
}

// Runs a node script asynchronously (engine.js can take many minutes): { code, out }.
function nodeAsync(ctx, script, args, opts = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [script, ...args], hiddenConsole(treeOpts({ cwd: opts.cwd || ctx.slot, env: ctx.env, stdio: ['ignore', 'pipe', 'pipe'] })));
    ctx.onChild(child);
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; if (ctx.log) ctx.log(String(d)); });
    child.on('error', e => resolve({ code: null, out, err: e.message }));
    child.on('close', code => resolve({ code, out, err }));
  });
}
/* withBash: run through bash (Git Bash on Windows), for commands built in sh syntax. */
function shellAsync(ctx, command, cwd, outFile, { withBash = false } = {}) {
  return new Promise(resolve => {
    const fd = fs.openSync(outFile, 'w');
    const opts = hiddenConsole(treeOpts({ cwd, env: ctx.env, stdio: ['ignore', fd, fd], ...(withBash ? {} : { shell: true }) }));
    const child = withBash ? spawn(bash(), ['-c', command], opts) : spawn(command, opts);
    ctx.onChild(child);
    child.on('error', e => { fs.closeSync(fd); resolve({ code: null, error: e.message }); });
    child.on('close', code => { fs.closeSync(fd); resolve({ code }); });
  });
}

function journal(ctx, ...args) {
  const r = spawnSync(process.execPath, [path.join(ctx.engineDir, 'skills', 'run', 'lib', 'journal.js'), ...args],
    hiddenConsole({ cwd: ctx.slot, env: { ...ctx.env, CONVEYOR2_PIPELINE_RUNNER: '1' }, encoding: 'utf8' }));
  if (r.status === 4) { const e = new Error('stopped'); e.stopped = true; throw e; }
  if (r.status !== 0) throw new Error(`journal.js ${args[0]} ${args[1] || ''} failed: ${(r.stderr || r.stdout || '').trim().slice(-300)}`);
  return r.stdout;
}
const git = (ctx, args) => {
  const r = spawnSync('git', args, hiddenConsole({ cwd: ctx.slot, encoding: 'utf8' }));
  return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
};
function commitIfDirty(ctx, msg) {
  if (!git(ctx, ['status', '--porcelain']).out) return false;
  git(ctx, ['add', '-A']);
  const c = git(ctx, ['commit', '-q', '-m', msg]);
  if (!c.ok) throw new Error(`git commit failed: ${c.err}`);
  return true;
}
function appendJsonArray(file, items) {
  if (!items || !items.length) return;
  const cur = readJson(file, []);
  writeJson(file, [...(Array.isArray(cur) ? cur : []), ...items]);
}

/*
 * One agent call. { ok, out } | { usage_limit } | { error }.
 */
async function callAgent(ctx, role, prompt, schema = AGENT_SCHEMA) {
  const def = agentDef(ctx.engineDir, role);
  const model = (ctx.cfg.agents && ctx.cfg.agents.models && ctx.cfg.agents.models[role]) || 'sonnet';
  // The run's own --tools (lean.js) is for the session; an agent gets its frontmatter's tools instead.
  const base = [];
  for (let i = 0; i < ctx.baseArgs.length; i++) { if (ctx.baseArgs[i] === '--tools') { i++; continue; } base.push(ctx.baseArgs[i]); }
  const args = [...base, '--model', model, '--tools', def.tools.join(','),
    '--append-system-prompt', def.body, '--json-schema', JSON.stringify(schema),
    '--permission-mode', 'bypassPermissions', '--output-format', 'stream-json', '--verbose', '-p'];
  if (ctx.log) ctx.log(`[pipeline] ${role} (${model}): ${prompt.split('\n')[1] || ''}\n`);
  const r = await claudeLib.run({ claude: ctx.claude, args, prompt, cwd: ctx.slot, env: ctx.env,
    onSpawn: ctx.onChild, onData: ctx.onAgentData });
  const { result } = claudeLib.parseStream(r.stdout);
  if (result && !result.is_error && result.structured_output) return { ok: true, out: result.structured_output };
  const limit = ctx.detectLimit ? ctx.detectLimit(r.stdout || '') : null;
  if (limit) return { usage_limit: limit };
  const said = result && result.is_error && typeof result.result === 'string' ? `: ${result.result.trim().slice(0, 300)}` : '';
  return { error: `${role} returned no report (exit ${r.code}${r.error ? `, ${r.error}` : ''})${said}` };
}

function writeOutcome(ctx, o) {
  writeJson(path.join(ctx.runDir, 'pipeline.json'), { ...o, notes_for_reviewer: ctx.notes, at: new Date().toISOString() });
  return o;
}

async function reviewAndSuite(ctx) {
  const cfg = ctx.cfg;
  const j0 = readJson(path.join(ctx.runDir, 'journal.json'), {});
  const ws = j0.workspace || {};
  if (!ws.path) return writeOutcome(ctx, { status: 'needs_help', reason: 'pipeline: no workspace in the journal' });
  Object.assign(ctx, { slot: ws.path, branch: ws.branch, notes: [] });
  ctx.key = ctx.key || (readJson(path.join(ctx.runDir, 'task.json'), {}) || {}).key;
  const remote = (cfg.scm && cfg.scm.remote) || 'origin';
  const baseRef = `${remote}/${cfg.scm && cfg.scm.base}`;
  const test = (cfg.stages && cfg.stages.test) || {};
  const maxLoops = (cfg.stages && cfg.stages.review && cfg.stages.review.max_fix_loops) ?? 2;
  let used = j0.fix_loops_used || 0;
  const decisions = path.join(ctx.runDir, 'decisions.json');
  const spend = () => { used += 1; journal(ctx, 'set', 'fix_loops_used', String(used)); return used <= maxLoops; };
  const engine = path.join(ctx.engineDir, 'review', 'engine.js');
  // Review the user switched off, or that could not run (its environment): unproven, not stuck.
  // The suite still runs; a green suite ships a draft PR that says so, and the run ends done.
  let unavailable = j0.review_unavailable || null;
  const reviewUnavailable = (reason) => {
    unavailable = reason;
    journal(ctx, 'set', 'review_unavailable', reason);
    journal(ctx, 'checkpoint', 'REVIEW', JSON.stringify({ verdict: 'unavailable', reason, by: 'pipeline' }));
    return 'SUITE';
  };
  const take = (role, res) => {
    if (res.usage_limit) return { status: 'usage_limit', limit: res.usage_limit };
    if (res.error) return { status: 'needs_help', reason: res.error };
    const o = res.out;
    appendJsonArray(decisions, (o.decisions || []).map(d => ({ by: role, ...d })));
    ctx.notes.push(...(o.notes_for_reviewer || []));
    if (['blocked', 'needs_env'].includes(o.status)) return { status: 'needs_help', reason: `${role}: ${o.reason || o.status}` };
    return null;
  };

  try {
    // A suite-only re-run (conveyor_resume only: suite) starts at SUITE even with no REVIEW checkpoint (review was off).
    let stage = j0.stage === 'SUITE' && ((j0.checkpoints && j0.checkpoints.REVIEW) || j0.suite_only) ? 'SUITE' : 'REVIEW';
    let lastReview = null, lastFile = null;
    for (;;) {
      if (ctx.stopped()) return writeOutcome(ctx, { status: 'stopped' });
      if (stage === 'REVIEW') {
        // Read live before every round (first and each fix round): the pane's switch applies to runs in flight.
        if (!settings.reviewEnabled(cfg.project && cfg.project.slug)) { stage = reviewUnavailable('review is switched off in Conveyor'); continue; }
        journal(ctx, 'set', 'stage', 'REVIEW');
        const n = fs.readdirSync(ctx.runDir).filter(f => /^review-r\d+\.json$/.test(f)).length + 1;
        commitIfDirty(ctx, `conveyor: ${ctx.key} round ${n}`);
        const mb = git(ctx, ['merge-base', 'HEAD', baseRef]);
        if (!mb.ok) return writeOutcome(ctx, { status: 'needs_help', reason: `no merge-base with ${baseRef}: ${mb.err}` });
        const jsonFile = path.join(ctx.runDir, `review-r${n}.json`);
        const r = await nodeAsync(ctx, engine, ['run', '--repo', ctx.slot, '--base', mb.out, '--head', 'HEAD',
          '--key', ctx.branch, '--ticket', ctx.key, '--require-goals',
          '--skill', (cfg.stages.review && cfg.stages.review.skill) || '', '--json', jsonFile]);
        if (ctx.stopped()) return writeOutcome(ctx, { status: 'stopped' });
        lastReview = readJson(jsonFile, null); lastFile = path.basename(jsonFile);
        if (r.code === 0) {
          if (unavailable) { unavailable = null; journal(ctx, 'set', 'review_unavailable', 'null'); }
          journal(ctx, 'checkpoint', 'REVIEW', JSON.stringify({ verdict: 'pass', review: path.basename(jsonFile), by: 'pipeline' }));
          stage = 'SUITE'; continue;
        }
        if (r.code !== 1 || !lastReview) {
          stage = reviewUnavailable(`review could not run: ${(r.err || `exit ${r.code}`).trim().slice(-400)}`);
          continue;
        }
        if (unavailable) { unavailable = null; journal(ctx, 'set', 'review_unavailable', 'null'); }
        if (!spend()) return writeOutcome(ctx, { status: 'needs_help', reason: `fix budget (${maxLoops}) spent; still blocked: ${(lastReview.blockers || []).map(b => b.id).join(', ')}`, review: path.basename(jsonFile) });
        const byOwner = route(lastReview.blockers);
        for (const role of ['implementer', 'test_author']) {
          if (!byOwner[role].length) continue;
          const bad = take(role, await callAgent(ctx, role, fixPrompt(ctx, role, byOwner[role])));
          if (bad) return writeOutcome(ctx, { ...bad, review: path.basename(jsonFile) });
          if (ctx.stopped()) return writeOutcome(ctx, { status: 'stopped' });
        }
        continue;
      }

      // SUITE: run it here, so green is observed by code.
      journal(ctx, 'set', 'stage', 'SUITE');
      // Only the task's own tests (stages.test.scope: related), chosen by rule; CI runs the whole suite.
      const smb = git(ctx, ['merge-base', 'HEAD', baseRef]);
      if (!smb.ok) return writeOutcome(ctx, { status: 'needs_help', reason: `no merge-base with ${baseRef}: ${smb.err}` });
      const suite = suiteCmd.build({ repo: ctx.slot, base: ctx.suiteBase || smb.out, test, goals: readJson(path.join(ctx.runDir, 'goals.json'), null) });
      if (!suite.command) return writeOutcome(ctx, { status: 'needs_help', reason: 'no test files for this task (stages.test.scope: related found none on the branch or in goals)' });
      if (suite.note && !ctx.notes.includes(suite.note)) ctx.notes.push(suite.note);
      const outFile = path.join(ctx.runDir, 'suite.out');
      // the related command is built in sh syntax (quoting, a for loop): bash, also on Windows
      const s = await shellAsync(ctx, suite.command, path.resolve(ctx.slot, suite.cwd || '.'), outFile, { withBash: suite.scope === 'related' });
      if (ctx.stopped()) return writeOutcome(ctx, { status: 'stopped' });
      const output = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '';
      const cr = spawnSync(process.execPath, [path.join(ctx.engineDir, 'skills', 'run', 'lib', 'classify-red.js'),
        '--exit-code', String(s.code == null ? 1 : s.code), '--config', path.join(ctx.runDir, 'resolved-config.json')], hiddenConsole({ input: output, encoding: 'utf8' }));
      const verdict = (JSON.parse(cr.stdout || '{}') || {}).verdict || 'assertion';
      const suiteTail = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').slice(-3000);
      if (verdict === 'infra') return writeOutcome(ctx, { status: 'needs_help', reason: 'the suite failed for an environment reason (infra signature)', suite_tail: suiteTail });
      if (verdict === 'assertion') {
        if (j0.suite_only) return writeOutcome(ctx, { status: 'needs_help', reason: 'suite red on the PR branch (suite-only re-run: no fixes)', suite_tail: suiteTail });
        if (!spend()) return writeOutcome(ctx, { status: 'needs_help', reason: `suite red and fix budget (${maxLoops}) spent`, suite_tail: suiteTail });
        const bad = take('implementer', await callAgent(ctx, 'implementer', fixPrompt(ctx, 'implementer', [],
          `The ${suite.scope === 'full' ? 'full test suite' : "task's own tests"} (${suite.command}) are red after the review passed. Make it green without weakening a test. Its output ends:\n\`\`\`\n${suiteTail}\n\`\`\``)));
        if (bad) return writeOutcome(ctx, { ...bad, suite_tail: suiteTail });
        stage = 'REVIEW'; continue;
      }
      // green is necessary, not sufficient.
      const j = readJson(path.join(ctx.runDir, 'journal.json'), {});
      const uncovered = (j.checkpoints && j.checkpoints.TESTS && j.checkpoints.TESTS.uncovered) || [];
      // A conflict run (conflicts.js) answers for the merge, not for criteria the PR already lists as open.
      if (uncovered.length && !j0.conflict_fix) return writeOutcome(ctx, { status: 'needs_help', reason: `suite green, but the test author left criteria uncovered: ${JSON.stringify(uncovered).slice(0, 300)}` });
      journal(ctx, 'checkpoint', 'SUITE', JSON.stringify({ result: 'green', scope: suite.scope, files: suite.files, by: 'pipeline' }));
      return writeOutcome(ctx, { status: 'green', review: lastFile, ...(unavailable ? { review_unavailable: unavailable } : {}) });
    }
  } catch (e) {
    if (e.stopped) return writeOutcome(ctx, { status: 'stopped' });
    return writeOutcome(ctx, { status: 'needs_help', reason: `pipeline: ${e.message}` });
  }
}

/*
 * The run's last word, given an open PR. When review was switched off or could not run
 * (journal review_unavailable) and the suite was green, a needs_help with a PR is done:
 * the draft PR and the Jira comment carry the unproven goals for the human reviewer.
 * A review that ran and rejected the work, or a red suite, keeps needs_help.
 */
/*
 * An open PR means done. A run that ended needs_help but has its PR open is recorded as pr_opened:
 * the PR (a draft) carries what is still open, and a human reviews it. needs_help is left for runs
 * with no PR (the push or the PR itself failed); env_failed and the rest are untouched.
 * What was still open is kept on the outcome as `open_items`.
 */
function doneWithPr(outcome, j) {
  // A conflict run's needs_help stays: its PR was open before, and still conflicts.
  if (!outcome || outcome.status !== 'needs_help' || !outcome.pr_url || outcome.conflicts) return outcome;
  const why = (j && j.review_unavailable) ? `review not run: ${j.review_unavailable}` : (outcome.reason || outcome.summary || null);
  return { ...outcome, status: 'pr_opened', draft: true, open_items: why,
    ...(j && j.review_unavailable ? { review_unavailable: j.review_unavailable } : {}),
    summary: `${outcome.summary || 'PR opened'} (draft; open items are in the PR for a human to review)` };
}

module.exports = { doneWithPr, reviewAndSuite, callAgent, route, owner, fixPrompt, agentDef, AGENT_SCHEMA };
