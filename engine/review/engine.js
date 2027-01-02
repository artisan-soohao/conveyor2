#!/usr/bin/env node
/*
 * Conveyor 2 review engine — the review loop the run skill uses.
 *
 * Every round is one code review of the full branch diff base..head. The reviewer reads the
 * code (no tests are run, no proofs are required) and:
 *   - judges every open ledger item (ticket goals and earlier findings) as proven, when the
 *     code at head delivers / fixes it, or unproven, with a reason;
 *   - reports new defects not covered by the ledger.
 * VERDICT: PASS only when no BLOCKING finding and no goal is left unproven.
 *
 * The ledger persists per branch under <git-common-dir>/conveyor-review/ledger/, so a
 * BLOCK in one round is carried into the next fix round, and a later PASS means
 * "every earlier blocker was proven fixed", not "nothing noticed".
 *
 * Usage:
 *   node engine.js run   --repo <dir> --base <ref> --head <ref> --key <branch>
 *                        [--ticket KB-1] [--report <file>] [--json <file>]
 *                        [--require-goals] [--strict] [--skill <review skill>]
 *   node engine.js goals --repo <dir> --ticket KB-1 --file goals.json
 *   node engine.js status --repo <dir> --key <branch>
 *   node engine.js waive --repo <dir> --key <branch> --id F3 --reason "..."   (humans only)
 *   node engine.js pass-cached --repo <dir> --head <ref>    exit 0 if this tree already passed
 *   node engine.js show --json <review-rN.json> [--id F3]   one item in full (or the blockers' ids)
 *
 * Exit: 0 PASS, 1 BLOCK, 2 ERROR (no verdict / timeout / infra).
 *
 * Flags win over env: CONVEYOR_REVIEW_MODEL (opus),
 * CONVEYOR_REVIEW_EFFORT (medium), CONVEYOR_REVIEW_TIMEOUT (900 s per agent call),
 * CONVEYOR_REVIEW_CLAUDE (claude), CONVEYOR_REVIEW_LEAN (1; 0 = agents load every MCP server and plugin and auto memory),
 * CONVEYOR_REVIEW_SETTINGS (the run's plugin settings file; the launcher sets it),
 * CONVEYOR_REVIEW_SKILL (none), CONVEYOR_REVIEW_STRICT (1 = SHOULD-FIX blocks).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { parseStream } = require('../lib/claude');
const { hiddenConsole } = require('../lib/common');

// ---------- args / env ----------
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const nxt = argv[i + 1];
      if (nxt === undefined || nxt.startsWith('--')) out[k] = true;
      else { out[k] = nxt; i++; }
    } else out._.push(a);
  }
  return out;
}
const args = parseArgs(process.argv.slice(2));
const cmd = args._[0];
const env = process.env;
// Lean agents (default): no MCP servers, the run's plugin settings, no auto memory.
// CONVEYOR_REVIEW_LEAN=0 starts them the old way (everything the user has loaded).
const LEAN = env.CONVEYOR_REVIEW_LEAN !== '0';
const CFG = {
  model: env.CONVEYOR_REVIEW_MODEL || 'opus',
  effort: env.CONVEYOR_REVIEW_EFFORT || 'medium',
  timeoutS: parseInt(env.CONVEYOR_REVIEW_TIMEOUT || '900', 10),
  claude: env.CONVEYOR_REVIEW_CLAUDE || 'claude',
  settings: env.CONVEYOR_REVIEW_SETTINGS || '',
  skill: (typeof args.skill === 'string' && args.skill) || env.CONVEYOR_REVIEW_SKILL || '',
  strict: args.strict === true || env.CONVEYOR_REVIEW_STRICT === '1',
};
const log = (...m) => process.stderr.write('[conveyor-review] ' + m.join(' ') + '\n');
function die(msg, code = 2) { log('ERROR: ' + msg); process.exit(code); }

// ---------- git ----------
const repo = path.resolve(args.repo || process.cwd());
function git(gargs, opts = {}) {
  const r = spawnSync('git', gargs, hiddenConsole({ cwd: repo, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }));
  if (r.status !== 0 && !opts.allowFail) die(`git ${gargs.join(' ')} failed: ${(r.stderr || '').trim()}`);
  return r.status === 0 ? r.stdout.trim() : null;
}
function stateDir() {
  if (args['state-dir']) return path.resolve(args['state-dir']);
  const common = git(['rev-parse', '--git-common-dir']);
  return path.join(path.resolve(repo, common), 'conveyor-review');
}
const STATE = stateDir();
const mkdirp = d => fs.mkdirSync(d, { recursive: true });
const keyFile = k => path.join(STATE, 'ledger', String(k).replace(/[^A-Za-z0-9._-]/g, '__') + '.json');
const goalsFile = t => path.join(STATE, 'goals', String(t).toUpperCase() + '.json');
const treePass = tree => path.join(STATE, tree + '.tree.pass');
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJson = (f, o) => { mkdirp(path.dirname(f)); fs.writeFileSync(f, JSON.stringify(o, null, 2)); };

// ---------- claude ----------
const REVIEW_SCHEMA = {
  type: 'object', required: ['findings', 'least_confident'],
  properties: {
    findings: { type: 'array', items: { type: 'object',
      required: ['severity', 'file', 'claim', 'failure_scenario'],
      properties: {
        severity: { enum: ['BLOCKING', 'SHOULD-FIX', 'NIT'] }, file: { type: 'string' },
        line: { type: 'integer' }, claim: { type: 'string' }, failure_scenario: { type: 'string' },
        fix: { type: 'string' },
      } } },
    reopen: { type: 'array', items: { type: 'object', required: ['id', 'reason'],
      properties: { id: { type: 'string' }, reason: { type: 'string' } } } },
    resolved: { type: 'array', items: { type: 'object', required: ['id', 'status', 'reason'],
      properties: { id: { type: 'string' }, status: { enum: ['proven', 'unproven'] }, reason: { type: 'string' } } } },
    test_quality: { enum: ['adequate', 'weak', 'absent', 'n/a'] },
    least_confident: { type: 'array', items: { type: 'string' } },
  },
};

// Runs one headless agent. Returns { out, bash: [{command, output, isError}] } — bash is
// what the agent ACTUALLY ran, read from the stream-json transcript.
function runAgent({ prompt, schema, model, tools, allowed, label, addDirs }) {
  const childEnv = { ...env };
  delete childEnv.CONVEYOR2_RUN_DIR; // never let a nested agent write into a Conveyor run journal
  if (LEAN) childEnv.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  const a = ['-p', '--model', model, '--effort', CFG.effort,
    '--tools', tools.join(','), '--allowedTools', ...allowed,
    '--permission-mode', 'dontAsk', '--max-turns', '60',
    '--json-schema', JSON.stringify(schema),
    '--output-format', 'stream-json', '--verbose'];
  if (LEAN) a.push('--strict-mcp-config', ...(CFG.settings ? ['--settings', CFG.settings] : []));
  for (const d of addDirs || []) a.push('--add-dir', d);
  log(`${label}: running ${model} (${CFG.effort})...`);
  // A .js "claude" (test stub) runs under this node.
  const [bin, binArgs] = /\.js$/i.test(CFG.claude) ? [process.execPath, [CFG.claude, ...a]] : [CFG.claude, a];
  const r = spawnSync(bin, binArgs, hiddenConsole({
    cwd: repo, input: prompt, encoding: 'utf8', env: childEnv,
    timeout: CFG.timeoutS * 1000, maxBuffer: 512 * 1024 * 1024,
  }));
  mkdirp(path.join(STATE, 'transcripts'));
  const tPath = path.join(STATE, 'transcripts', `${Date.now()}-${label}.jsonl`);
  fs.writeFileSync(tPath, r.stdout || '');
  if (r.error) return { error: `${label}: ${r.error.code === 'ETIMEDOUT' ? `timed out after ${CFG.timeoutS}s` : r.error.message}` };
  const { result, bash } = parseStream(r.stdout);
  if (!result || result.is_error || !result.structured_output)
    return { error: `${label}: no structured verdict (exit ${r.status}); transcript ${tPath}` };
  return { out: result.structured_output, bash, transcript: tPath };
}

// ---------- ledger ----------
function loadLedger(key) {
  return readJson(keyFile(key), { key, round: 0, last_reviewed_head: null, items: [], rounds: [] });
}
function mergeGoals(ledger, ticket) {
  if (!ticket) return false;
  const g = readJson(goalsFile(ticket), null);
  if (!g || !Array.isArray(g.goals)) return false;
  for (const goal of g.goals) {
    const id = goal.id && /^G/.test(goal.id) ? goal.id : `G${goal.id}`;
    const cur = ledger.items.find(i => i.id === id);
    if (!cur) ledger.items.push({ id, kind: 'goal', severity: 'GOAL', claim: goal.claim,
      status: 'open', opened_round: ledger.round + 1, history: [] });
    else if (cur.claim !== goal.claim) Object.assign(cur, { claim: goal.claim, status: 'open' });
  }
  return true;
}
function nextFindingId(ledger) {
  const n = ledger.items.filter(i => i.kind === 'finding').map(i => parseInt(i.id.slice(1), 10) || 0);
  return 'F' + ((n.length ? Math.max(...n) : 0) + 1);
}

// ---------- run ----------
function render(tpl, vars) { return tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] ?? '')); }
const prompt = name => fs.readFileSync(path.join(__dirname, 'prompts', name + '.md'), 'utf8');
const brief = i => ({ id: i.id, kind: i.kind, severity: i.severity, file: i.file, line: i.line,
  claim: i.claim, failure_scenario: i.failure_scenario, fix: i.fix, status: i.status,
  last_evidence: i.evidence || undefined });

function cmdRun() {
  const key = args.key || die('--key required');
  const ticket = args.ticket || null;
  const base = git(['rev-parse', args.base || die('--base required')]);
  const head = git(['rev-parse', args.head || 'HEAD']);
  const tree = git(['rev-parse', `${head}^{tree}`]);
  const ledger = loadLedger(key);
  const hasGoals = mergeGoals(ledger, ticket);
  ledger.round += 1;
  const R = ledger.round;
  mkdirp(path.join(STATE, 'diffs'));

  const fullDiff = path.join(STATE, 'diffs', `${head}.full.diff`);
  fs.writeFileSync(fullDiff, git(['diff', '--no-color', base, head]) + '\n');

  const last = ledger.last_reviewed_head;
  const linear = last && git(['merge-base', '--is-ancestor', last, head], { allowFail: true }) !== null;
  const rangeLabel = `full ${base.slice(0, 8)}..${head.slice(0, 8)} (round ${R}${linear && last === head ? ', no new commits since the last round' : ''})`;

  // CODE REVIEW — every round: the full branch diff, judged against the goals and the ledger.
  let review = { findings: [], reopen: [], least_confident: [], test_quality: 'n/a' };
  {
    const res = runAgent({
      label: `review-r${R}`, model: CFG.model, tools: ['Read', 'Grep', 'Glob', 'Skill'],
      allowed: ['Read', 'Grep', 'Glob', 'Skill'], addDirs: [STATE], schema: REVIEW_SCHEMA,
      prompt: render(prompt('reviewer'), { TICKET: ticket || key, REVIEW_SKILL: CFG.skill || '(none configured)',
        REVIEW_DIFF: fullDiff, RANGE_LABEL: rangeLabel,
        LEDGER: ledger.items.length ? '```json\n' + JSON.stringify(ledger.items.map(brief), null, 2) + '\n```' : '(empty — first round)',
        GOALS_NOTE: hasGoals ? 'Items of kind `goal` are the ticket outcomes this change must deliver; flag anything in the diff that works against one.' : '' }),
    });
    if (res.error) die(res.error);
    review = res.out;
    for (const f of review.findings) {
      if (f.severity === 'NIT') continue;
      ledger.items.push({ id: nextFindingId(ledger), kind: 'finding', severity: f.severity, file: f.file, line: f.line,
        claim: f.claim, failure_scenario: f.failure_scenario, fix: f.fix,
        status: 'open', opened_round: R,
        history: [{ round: R, head: head.slice(0, 12), status: 'open' }] });
    }
    for (const rv of review.resolved || []) {
      const it = ledger.items.find(i => i.id === rv.id);
      if (!it || ['waived', 'not_applicable'].includes(it.status)) continue;
      it.status = rv.status; it.evidence = 'reviewer: ' + rv.reason;
      it.history = [...(it.history || []), { round: R, head: head.slice(0, 12), status: it.status }];
    }
    for (const ro of review.reopen || []) {
      const it = ledger.items.find(i => i.id === ro.id);
      if (it && it.status !== 'waived') { it.status = 'regressed'; it.evidence = 'reviewer reopened: ' + ro.reason; }
    }
  }

  // VERDICT
  const gating = i => i.kind === 'goal' || i.severity === 'BLOCKING' || (CFG.strict && i.severity === 'SHOULD-FIX');
  const done = s => ['proven', 'waived', 'not_applicable'].includes(s);
  const blockers = ledger.items.filter(i => gating(i) && !done(i.status));
  const noGoals = !ledger.items.some(i => i.kind === 'goal');
  const pass = blockers.length === 0 && !(args['require-goals'] && noGoals);
  ledger.last_reviewed_head = head;
  ledger.rounds.push({ round: R, head, tree, at: new Date().toISOString(), verdict: pass ? 'PASS' : 'BLOCK' });
  writeJson(keyFile(key), ledger);
  if (pass) fs.writeFileSync(treePass(tree), `${key} round ${R} ${head}\n`);

  const report = renderReport({ key, ticket, R, head, rangeLabel, ledger, review, pass, blockers, noGoals });
  const reportPath = args.report ? path.resolve(args.report) : path.join(STATE, 'reports', `${keyFile(key).split(path.sep).pop().replace('.json', '')}-r${R}.md`);
  mkdirp(path.dirname(reportPath)); fs.writeFileSync(reportPath, report);
  if (args.json) writeJson(path.resolve(args.json), { verdict: pass ? 'pass' : 'blocked', round: R, head, tree,
    blockers: blockers.map(brief), items: ledger.items, nits: review.findings.filter(f => f.severity === 'NIT'),
    least_confident: review.least_confident, test_quality: review.test_quality,
    goals_present: !noGoals, report: reportPath });
  log(`${pass ? 'PASS' : 'BLOCK'} — round ${R}, ${blockers.length} unproven gating item(s). Report: ${reportPath}`);
  // stdout: the report path, then one short line per blocker. The caller acts on these lines and looks
  // up one item in full with `engine.js show --json <file> --id <ID>`, instead of reading the whole report.
  const cut = (t, n) => { const x = String(t || '').replace(/\s+/g, ' ').trim(); return x.length > n ? x.slice(0, n - 1) + '…' : x; };
  const lines = [reportPath];
  if (!pass) {
    if (args['require-goals'] && noGoals) lines.push('no goals: run engine.js goals first');
    for (const i of blockers) lines.push(`${i.id} ${i.kind === 'goal' ? 'GOAL' : i.severity} ${i.status}${i.file ? ` ${i.file}${i.line ? ':' + i.line : ''}` : ''} — ${cut(i.claim, 160)}` +
      `${i.fix ? ` | fix: ${cut(i.fix, 140)}` : ''}${i.evidence ? ` | evidence: ${cut(i.evidence, 180)}` : ''}`);
  }
  process.stdout.write(lines.join('\n') + '\n');
  process.exit(pass ? 0 : 1);
}

function renderReport({ key, ticket, R, head, rangeLabel, ledger, review, pass, blockers, noGoals }) {
  const row = i => `| ${i.id} | ${i.kind === 'goal' ? 'GOAL' : i.severity} | ${i.status.toUpperCase()} | ${(i.file ? i.file + (i.line ? ':' + i.line : '') + ' — ' : '')}${(i.claim || '').replace(/\|/g, '\\|')} | ${(i.evidence || '').replace(/\n/g, ' ').replace(/\|/g, '\\|').slice(0, 400)} |`;
  const L = [];
  L.push(`# Review ledger — ${ticket || key}, round ${R} @ ${head.slice(0, 8)}`, '');
  L.push(`**Verdict: ${pass ? 'PASS' : 'BLOCK'}** — ${rangeLabel}. Code review of the diff against the goals.`, '');
  if (noGoals) L.push('> No goal ledger for this ticket: findings were checked, but whether the ticket\'s end goal is met was NOT verified. Add one with `engine.js goals --ticket ...`.', '');
  if (blockers.length) L.push('## Still open (blocking)', '', ...blockers.map(i => `- **${i.id}** ${i.claim}${i.failure_scenario ? ` — scenario: ${i.failure_scenario}` : ''}${i.fix ? ` — fix: ${i.fix}` : ''}`), '');
  L.push('## Ledger', '', '| id | severity | status | item | evidence |', '|---|---|---|---|---|', ...ledger.items.map(row), '');
  const nits = review.findings.filter(f => f.severity === 'NIT');
  if (nits.length) L.push('## Nits (not tracked)', '', ...nits.map(f => `- ${f.file}${f.line ? ':' + f.line : ''} — ${f.claim}`), '');
  if ((review.least_confident || []).length) L.push('## Least confident', '', ...review.least_confident.map(s => `- ${s}`), '');
  L.push('', pass ? 'VERDICT: PASS' : 'VERDICT: BLOCK');
  return L.join('\n') + '\n';
}

// ---------- small commands ----------
function cmdGoals() {
  const t = args.ticket || die('--ticket required');
  const g = readJson(path.resolve(args.file || die('--file required')), null);
  if (!g || !Array.isArray(g.goals) || !g.goals.length) die('goals file must be {"goals":[{"id","claim"}]}');
  for (const x of g.goals) if (!x.id || !x.claim) die('every goal needs id and claim');
  writeJson(goalsFile(t), { ticket: t.toUpperCase(), source: g.source || null, goals: g.goals });
  log(`stored ${g.goals.length} goal(s) for ${t.toUpperCase()} at ${goalsFile(t)}`);
}
function cmdStatus() {
  const l = loadLedger(args.key || die('--key required'));
  process.stdout.write(JSON.stringify({ round: l.round, last_reviewed_head: l.last_reviewed_head,
    items: l.items.map(i => ({ id: i.id, kind: i.kind, severity: i.severity, status: i.status, claim: i.claim })) }, null, 2) + '\n');
}
function cmdWaive() {
  const key = args.key || die('--key required'); const l = loadLedger(key);
  const it = l.items.find(i => i.id === args.id) || die(`no item ${args.id}`);
  if (!args.reason || args.reason === true) die('--reason required');
  Object.assign(it, { status: 'waived', evidence: `waived by human: ${args.reason}` });
  it.history = [...(it.history || []), { round: l.round, status: 'waived' }];
  writeJson(keyFile(key), l); log(`${args.id} waived.`);
}
function cmdPassCached() {
  const tree = git(['rev-parse', `${git(['rev-parse', args.head || 'HEAD'])}^{tree}`]);
  process.exit(fs.existsSync(treePass(tree)) ? 0 : 1);
}

/* One item of a round's JSON in full (show --json review-rN.json --id F3), or the blockers' ids with no --id. */
function cmdShow() {
  const file = args.json && path.resolve(String(args.json));
  let r; try { r = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { die(`cannot read --json ${file}: ${e.message}`); }
  if (!args.id || args.id === true) { process.stdout.write(JSON.stringify({ verdict: r.verdict, round: r.round, blockers: (r.blockers || []).map(b => b.id) }) + '\n'); return; }
  const it = (r.items || []).find(i => i.id === args.id) || (r.blockers || []).find(i => i.id === args.id);
  if (!it) die(`no item ${args.id} in ${file}`);
  process.stdout.write(JSON.stringify(it, null, 2) + '\n');
}

({ run: cmdRun, goals: cmdGoals, status: cmdStatus, waive: cmdWaive, 'pass-cached': cmdPassCached, show: cmdShow }[cmd]
  || (() => die('usage: engine.js run|goals|status|waive|pass-cached|show ...')))();
