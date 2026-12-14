#!/usr/bin/env node
/*
 * Conveyor 2 review engine — the review loop the run skill uses.
 *
 * A review round is not "find defects, say PASS/BLOCK". It is:
 *   1. VERIFY  — a separate verifier (not the reviewer, not the fixer) must produce
 *                evidence that every open ledger item is satisfied at HEAD: earlier
 *                findings are fixed, ticket goals are delivered. Test evidence is
 *                checked against the commands the verifier actually ran (stream-json
 *                transcript), not against what it says it ran.
 *   2. AUDIT   — an independent auditor judges whether each proof produced this round is
 *                CORRECT: does the test exercise the failure scenario, would it fail with
 *                the fix reverted, did it really run and pass, does it match what the item
 *                required. A rejected proof puts the item back to unproven.
 *   3. REVIEW  — a code review, only where there is unreviewed code: the first round, or
 *                new work pushed after a PASS (or --full-review). A round after a BLOCK is
 *                a fix round: judged on its proofs, not re-reviewed for new problems.
 *   4. VERDICT — PASS only when no BLOCKING finding and no goal is left unproven.
 *
 * The ledger persists per branch under <git-common-dir>/conveyor-review/ledger/, so a
 * BLOCK in one round is carried into the next fix round, and a later PASS means
 * "every earlier blocker was proven fixed", not "nothing noticed".
 *
 * Usage:
 *   node engine.js run   --repo <dir> --base <ref> --head <ref> --key <branch>
 *                        [--ticket KB-1] [--report <file>] [--json <file>]
 *                        [--require-goals] [--strict] [--full-review]
 *                        [--test-cmd "<cmd>"] [--test-cwd <dir>] [--test-filter "<arg with {name}>"] [--skill <review skill>]
 *   node engine.js goals --repo <dir> --ticket KB-1 --file goals.json
 *   node engine.js status --repo <dir> --key <branch>
 *   node engine.js waive --repo <dir> --key <branch> --id F3 --reason "..."   (humans only)
 *   node engine.js pass-cached --repo <dir> --head <ref>    exit 0 if this tree already passed
 *   node engine.js show --json <review-rN.json> [--id F3]   one item in full (or the blockers' ids)
 *
 * Exit: 0 PASS, 1 BLOCK, 2 ERROR (no verdict / timeout / infra).
 *
 * Before VERIFY, items that already name their test (test_ref) are run by the harness itself
 * when a test filter is set (--test-filter "--filter={name}"): a red one ends the round's checks.
 * Every fresh test proof is then run with the branch's source changes undone (base check) and
 * must fail there. An accepted audit is reused while the claim and its test files are unchanged.
 *
 * Flags win over env: CONVEYOR_REVIEW_MODEL (opus), CONVEYOR_VERIFY_MODEL (= review model),
 * CONVEYOR_AUDIT_MODEL (= verify model), CONVEYOR_REVIEW_TEST_FILTER (none),
 * CONVEYOR_REVIEW_BASE_CHECK (1),
 * CONVEYOR_REVIEW_EFFORT (medium), CONVEYOR_REVIEW_TIMEOUT (900 s per agent call),
 * CONVEYOR_REVIEW_CLAUDE (claude), CONVEYOR_REVIEW_LEAN (1; 0 = agents load every MCP server and plugin and auto memory),
 * CONVEYOR_REVIEW_SETTINGS (the run's plugin settings file; the launcher sets it), CONVEYOR_REVIEW_TEST_CMD, CONVEYOR_REVIEW_TEST_CWD (.),
 * CONVEYOR_REVIEW_SKILL (none), CONVEYOR_REVIEW_STRICT (1 = SHOULD-FIX blocks).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const crypto = require('crypto');
const { parseStream } = require('../lib/claude');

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
  verifyModel: env.CONVEYOR_VERIFY_MODEL || env.CONVEYOR_REVIEW_MODEL || 'opus',
  auditModel: env.CONVEYOR_AUDIT_MODEL || env.CONVEYOR_VERIFY_MODEL || env.CONVEYOR_REVIEW_MODEL || 'opus',
  // How to run one named test: appended to the test command with {name} filled in
  // (e.g. "--filter={name}"). Set, goals that already name their test are checked by
  // running it here, with no verifier agent. Unset, the verifier agent does it.
  testFilter: (typeof args['test-filter'] === 'string' && args['test-filter']) || env.CONVEYOR_REVIEW_TEST_FILTER || '',
  baseCheck: env.CONVEYOR_REVIEW_BASE_CHECK !== '0',
  effort: env.CONVEYOR_REVIEW_EFFORT || 'medium',
  timeoutS: parseInt(env.CONVEYOR_REVIEW_TIMEOUT || '900', 10),
  claude: env.CONVEYOR_REVIEW_CLAUDE || 'claude',
  settings: env.CONVEYOR_REVIEW_SETTINGS || '',
  testCmd: (typeof args['test-cmd'] === 'string' && args['test-cmd']) || env.CONVEYOR_REVIEW_TEST_CMD || '',
  testCwd: (typeof args['test-cwd'] === 'string' && args['test-cwd']) || env.CONVEYOR_REVIEW_TEST_CWD || '.',
  skill: (typeof args.skill === 'string' && args.skill) || env.CONVEYOR_REVIEW_SKILL || '',
  strict: args.strict === true || env.CONVEYOR_REVIEW_STRICT === '1',
};
const log = (...m) => process.stderr.write('[conveyor-review] ' + m.join(' ') + '\n');
function die(msg, code = 2) { log('ERROR: ' + msg); process.exit(code); }

// ---------- git ----------
const repo = path.resolve(args.repo || process.cwd());
function git(gargs, opts = {}) {
  const r = spawnSync('git', gargs, { cwd: repo, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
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
const STATUS = ['proven', 'unproven', 'regressed', 'not_applicable'];
const PROOF = {
  type: 'object', required: ['type', 'detail'],
  properties: { type: { enum: ['test', 'code', 'either'] }, detail: { type: 'string' } },
};
const VERIFY_SCHEMA = {
  type: 'object', required: ['items'],
  properties: {
    items: { type: 'array', items: { type: 'object', required: ['id', 'status', 'evidence'], properties: {
      id: { type: 'string' }, status: { enum: STATUS }, evidence: { type: 'string' },
      evidence_files: { type: 'array', items: { type: 'string' } },
      test_ref: { type: 'string' }, env_problem: { type: 'string' },
    } } },
  },
};
const AUDIT_SCHEMA = {
  type: 'object', required: ['audits'],
  properties: {
    audits: { type: 'array', items: { type: 'object', required: ['id', 'verdict', 'reason'], properties: {
      id: { type: 'string' }, verdict: { enum: ['accept', 'reject'] }, reason: { type: 'string' },
    } } },
    notes: { type: 'array', items: { type: 'string' } },
  },
};
const REVIEW_SCHEMA = {
  type: 'object', required: ['findings', 'least_confident'],
  properties: {
    findings: { type: 'array', items: { type: 'object',
      required: ['severity', 'file', 'claim', 'failure_scenario'],
      properties: {
        severity: { enum: ['BLOCKING', 'SHOULD-FIX', 'NIT'] }, file: { type: 'string' },
        line: { type: 'integer' }, claim: { type: 'string' }, failure_scenario: { type: 'string' },
        fix: { type: 'string' }, proof: PROOF,
      } } },
    reopen: { type: 'array', items: { type: 'object', required: ['id', 'reason'],
      properties: { id: { type: 'string' }, reason: { type: 'string' } } } },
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
  const r = spawnSync(bin, binArgs, {
    cwd: repo, input: prompt, encoding: 'utf8', env: childEnv,
    timeout: CFG.timeoutS * 1000, maxBuffer: 512 * 1024 * 1024, windowsHide: true,
  });
  mkdirp(path.join(STATE, 'transcripts'));
  const tPath = path.join(STATE, 'transcripts', `${Date.now()}-${label}.jsonl`);
  fs.writeFileSync(tPath, r.stdout || '');
  if (r.error) return { error: `${label}: ${r.error.code === 'ETIMEDOUT' ? `timed out after ${CFG.timeoutS}s` : r.error.message}` };
  const { result, bash } = parseStream(r.stdout);
  if (!result || result.is_error || !result.structured_output)
    return { error: `${label}: no structured verdict (exit ${r.status}); transcript ${tPath}` };
  return { out: result.structured_output, bash, transcript: tPath };
}

// ---------- evidence checks (harness-side, not model-side) ----------
// Any common test runner counts, plus the project's own configured command.
const KNOWN_RUNNERS = /\b(artisan\s+test|phpunit|pest|jest|vitest|mocha|pytest|go\s+test|cargo\s+test|rspec|(npm|pnpm|yarn|bun)\s+(run\s+)?test|node\s+--test|dotnet\s+test|gradle\w*\s+test|mvn\w*\s+test|flutter\s+test|dart\s+test)\b/;
const isTestCmd = c => KNOWN_RUNNERS.test(c) || (!!CFG.testCmd && c.includes(CFG.testCmd));
function testRunPassed(run) {
  // `artisan test` colours its summary on Windows ("Tests: ESC[32;1m2 passed"); the ESC...m
  // sits right before the digit and breaks the \b below, so strip ANSI codes first.
  const o = (run.output || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  if (run.isError) return false;
  // Only real failure markers — "fail 0" in a summary is not a failure.
  if (/FAILURES!|ERRORS!|Tests:\s.*\b[1-9]\d*\s+failed\b|^#?\s*fail [1-9]|^not ok |^\s*FAIL\s|No tests (executed|found|ran)|Some tests failed/im.test(o)) return false;
  return /Tests:\s.*\b[1-9]\d*\s+passed\b|\bOK \([1-9]\d* tests?|\b[1-9]\d* (tests? )?passed\b|^# pass [1-9]|\+[1-9]\d*[^\n]*: All tests passed!/im.test(o);
}
function checkEvidence(item, v, bash, head) {
  if (v.status !== 'proven') return v;
  const needTest = item.proof && item.proof.type === 'test';
  const tests = bash.filter(b => isTestCmd(b.command));
  const ref = (v.test_ref || '').trim();
  // A proof may name several tests joined with ";" (e.g. "A::t1 ; B::t2"). Each test must have been
  // run in some test command, and every one of those runs must have passed. A single test is the
  // one-group case and behaves exactly as before.
  const refGroups = ref.split(';').map(g => g.split(/::|\s+/).filter(Boolean)).filter(g => g.length);
  // The verifier may fumble a command (bad quoting, wrong cwd) and then re-run the same test, so
  // among the runs that name a test prefer one that actually passed; fall back to the first match.
  const runs = refGroups.map(parts => {
    const named = tests.filter(b => parts.every(p => b.command.includes(p)));
    return named.find(testRunPassed) || named[0];
  });
  if (ref) {
    const missing = refGroups.findIndex((_, i) => !runs[i]);
    if (!refGroups.length || missing >= 0) {
      const which = refGroups.length > 1 ? refGroups[missing].join('::') : ref;
      return { ...v, status: 'unproven', evidence: `harness: claimed test "${which}" was never run. ` + v.evidence };
    }
    const failed = runs.findIndex(r => !testRunPassed(r));
    if (failed >= 0) {
      const which = refGroups.length > 1 ? refGroups[failed].join('::') : ref;
      return { ...v, status: 'unproven', evidence: `harness: test "${which}" was run but did not pass. ` + v.evidence };
    }
    const uniq = [...new Set(runs)];
    return { ...v, _observed: { command: uniq.map(r => r.command).join(' ;; '),
      output_tail: uniq.map(r => (r.output || '').slice(-1500)).join('\n---\n').slice(-3000) } };
  }
  if (needTest) return { ...v, status: 'unproven', evidence: 'harness: proof type is test but no test_ref was given. ' + v.evidence };
  const cites = (v.evidence_files || []).map(s => s.replace(/:\d+(-\d+)?$/, ''));
  const real = cites.filter(f => git(['cat-file', '-e', `${head}:${f.replace(/\\/g, '/')}`], { allowFail: true }) !== null);
  if (!real.length) return { ...v, status: 'unproven', evidence: 'harness: code proof cites no file that exists at head. ' + v.evidence };
  return v;
}

// ---------- tests run by the harness (no agent) ----------
const BASE_CRASH = /MODULE_NOT_FOUND|Cannot find module|Class "[^"]+" not found|Error: Class|ParseError|SyntaxError|Fatal error/i;
const IS_TEST_PATH = /(^|\/)(tests?|spec|__tests__|integration_test)\/|[._-](test|spec)\.[a-z]+$|Test\.php$/i;
// "A::t1 ; B::t2" -> ["t1", "t2"]: the part a filter matches on.
const refNames = ref => String(ref || '').split(';').map(g => g.trim()).filter(Boolean).map(g => g.split('::').pop().trim()).filter(Boolean);
const filterCmd = name => (CFG.testCmd && CFG.testFilter ? `${CFG.testCmd} ${CFG.testFilter.split('{name}').join(name)}` : null);
function shellRun(command) {
  const r = spawnSync(command, { cwd: path.resolve(repo, CFG.testCwd), shell: true, encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024, timeout: CFG.timeoutS * 1000, windowsHide: true });
  return { command, output: `${r.stdout || ''}${r.stderr || ''}`, isError: r.status !== 0 };
}
// Runs every test an item names. { runs, passed, noTests }.
function runNamed(item) {
  const runs = refNames(item.test_ref).map(n => shellRun(filterCmd(n)));
  const noTests = runs.some(r => /No tests (executed|found|ran)|No tests match/i.test(r.output));
  return { runs, passed: runs.length > 0 && runs.every(testRunPassed), noTests };
}
const tail = (t, n = 600) => String(t || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').slice(-n);
// The changed test files that mention one of the item's test names.
function testFilesFor(item, base, head) {
  const names = refNames(item.test_ref);
  if (!names.length) return [];
  const changed = (git(['diff', '--name-only', '--diff-filter=AM', base, head]) || '').split('\n').filter(f => f && IS_TEST_PATH.test(f));
  return changed.filter(f => { const body = git(['show', `${head}:${f}`], { allowFail: true }) || ''; return names.some(n => body.includes(n)); });
}
/*
 * Red on base: with the branch's source changes undone (its tests kept), the item's
 * tests must FAIL. Done in place (the slot has vendor/, node_modules/; a fresh worktree
 * would not) on a clean tree, and the tree is put back exactly as it was.
 * { status: 'red' | 'green' | 'skipped', note }
 */
function baseCheck(item, base, head) {
  if (!CFG.baseCheck || !filterCmd('x')) return { status: 'skipped', note: 'no test filter' };
  if ((git(['status', '--porcelain']) || '').trim()) return { status: 'skipped', note: 'working tree not clean' };
  const tests = new Set(testFilesFor(item, base, head));
  if (!tests.size) return { status: 'skipped', note: 'no changed test file names this test' };
  const changes = (git(['diff', '--name-status', '--no-renames', base, head]) || '').split('\n').filter(Boolean)
    .map(l => { const [st, f] = l.split('\t'); return { st, f }; }).filter(c => !tests.has(c.f) && !IS_TEST_PATH.test(c.f));
  if (!changes.length) return { status: 'skipped', note: 'no source change to undo' };
  const addedAtBase = [];
  try {
    for (const c of changes) {
      if (c.st === 'A') fs.rmSync(path.join(repo, c.f), { force: true });
      else { git(['checkout', base, '--', c.f]); if (c.st === 'D') addedAtBase.push(c.f); }
    }
    const r = runNamed(item);
    if (r.noTests) return { status: 'skipped', note: 'the test did not run on base' };
    const out = r.runs.map(x => x.output).join('\n');
    if (r.passed) return { status: 'green', note: `passes on base: ${tail(out, 300)}` };
    // A crash before any assertion (missing class/module, parse error) is red only when it names
    // something this branch adds; otherwise the environment, not the change, made it fail.
    if (BASE_CRASH.test(out)) {
      const added = changes.filter(c => c.st === 'A').map(c => path.basename(c.f).replace(/\.[^.]+$/, ''));
      if (!added.some(n => n && out.includes(n))) return { status: 'skipped', note: `crashed on base without naming an added file: ${tail(out, 200)}` };
    }
    return { status: 'red', note: 'fails on base, passes on the change' };
  } finally {
    git(['reset', '-q', '--hard', head]);
    for (const f of addedAtBase) fs.rmSync(path.join(repo, f), { force: true });
  }
}
// An accepted audit stays valid while the goal's claim and its test files are unchanged.
function auditKey(item, head, files) {
  const h = crypto.createHash('sha1').update(`${item.claim}\n${item.test_ref || ''}\n`);
  for (const f of [...files].sort()) h.update(`${f}\n${git(['show', `${head}:${f}`], { allowFail: true }) || ''}\n`);
  return h.digest('hex').slice(0, 16);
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
      proof: goal.proof || { type: 'either', detail: '' }, status: 'open', opened_round: ledger.round + 1, history: [] });
    else if (cur.claim !== goal.claim) Object.assign(cur, { claim: goal.claim, proof: goal.proof || cur.proof, status: 'open' });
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
  claim: i.claim, failure_scenario: i.failure_scenario, proof: i.proof, status: i.status,
  last_evidence: i.evidence || undefined });
const touched = (i, files) => [i.file, ...(i.evidence_files || []).map(s => s.replace(/:\d+(-\d+)?$/, ''))]
  .filter(Boolean).some(f => files.has(f.replace(/\\/g, '/')));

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

  // Delta since the last reviewed head, when history allows it.
  const last = ledger.last_reviewed_head;
  const linear = last && git(['merge-base', '--is-ancestor', last, head], { allowFail: true }) !== null;
  const rangeFrom = linear ? last : base;
  const deltaFiles = new Set((git(['diff', '--name-only', rangeFrom, head]) || '').split('\n').filter(Boolean));
  const reviewDiff = path.join(STATE, 'diffs', `${head}.r${R}.diff`);
  fs.writeFileSync(reviewDiff, git(['diff', '--no-color', rangeFrom, head]) + '\n');
  const rangeLabel = linear && last !== head ? `delta ${last.slice(0, 8)}..${head.slice(0, 8)} (round ${R})`
    : linear ? 'no new commits since the last round' : `full ${base.slice(0, 8)}..${head.slice(0, 8)} (round ${R})`;

  const envProblems = [];
  const freshlyProven = []; // items the verifier proved THIS round — each one goes to the proof audit
  // Code review only where there is unreviewed code: the first round, or new work pushed after a
  // PASS. A round after a BLOCK is a fix round: it is judged on its proofs, not re-reviewed.
  const prev = ledger.rounds.length ? ledger.rounds[ledger.rounds.length - 1] : null;
  // A round can skip the review (a targeted test failed, below), so "reviewed before" is its own
  // flag; older ledgers without it were reviewed on their first round.
  const reviewedBefore = ledger.code_reviewed === undefined ? !!prev : ledger.code_reviewed;
  let codeReview = args['full-review'] === true || !reviewedBefore || (prev.verdict === 'PASS' && last !== head);

  const toVerify = ledger.items.filter(i =>
    ['open', 'unproven', 'regressed'].includes(i.status) ||
    (i.status === 'proven' && (!linear || touched(i, deltaFiles) || (i.kind === 'goal' && deltaFiles.size && last !== head))));

  // 0. TARGETED TESTS — items that already name their test are run here, by the harness, with no
  //    agent. A red one ends the round's checks (stop at first failure): no verifier, audit or
  //    review is paid for while a known test fails. Greens of a red round are not recorded as
  //    proven, so the next round runs and audits them again.
  const byHarness = new Set();
  let targetedRed = false;
  const harnessProven = [];
  if (filterCmd('x')) for (const item of toVerify) {
    if (!item.test_ref || !(item.proof && ['test', 'either'].includes(item.proof.type))) continue;
    const r = runNamed(item);
    if (r.noTests) continue; // the name no longer matches a test: let the verifier map it again
    byHarness.add(item.id);
    const cmds = r.runs.map(x => x.command).join(' ;; ');
    if (r.passed) harnessProven.push({ item, observed: { command: cmds, output_tail: tail(r.runs.map(x => x.output).join('\n---\n'), 3000) },
      evidence: `harness: ran ${cmds}: passed.` });
    else {
      targetedRed = true;
      const was = item.status;
      item.status = was === 'proven' ? 'regressed' : 'unproven';
      item.evidence = `harness: ran ${cmds}: failed. ${tail(r.runs.map(x => x.output).join('\n'))}`;
      item.history = [...(item.history || []), { round: R, head: head.slice(0, 12), status: item.status }];
    }
  }
  if (targetedRed) codeReview = false;
  else for (const { item, observed, evidence } of harnessProven) {
    item.status = 'proven'; item.evidence = evidence;
    item.history = [...(item.history || []), { round: R, head: head.slice(0, 12), status: 'proven' }];
    freshlyProven.push({ item, observed });
  }

  // 1. VERIFY — an agent, only for what the harness could not run.
  const forVerifier = targetedRed ? [] : toVerify.filter(i => !byHarness.has(i.id));
  if (forVerifier.length) {
    const tc = CFG.testCmd;
    const allowed = ['Read', 'Grep', 'Glob', 'Bash(cd:*)', 'Bash(git diff:*)', 'Bash(git show:*)',
      'Bash(git log:*)', 'Bash(git rev-parse:*)', `Bash(${tc}:*)`, `Bash(cd ${CFG.testCwd} && ${tc}:*)`];
    const res = runAgent({
      label: `verify-r${R}`, model: CFG.verifyModel, tools: ['Read', 'Grep', 'Glob', 'Bash'], allowed,
      addDirs: [STATE],
      schema: VERIFY_SCHEMA,
      prompt: render(prompt('verifier'), { TICKET: ticket || key, BASE: base, HEAD: head, FULL_DIFF: fullDiff,
        TEST_CMD: tc, TEST_CWD: CFG.testCwd, ITEMS: '```json\n' + JSON.stringify(forVerifier.map(brief), null, 2) + '\n```' }),
    });
    if (res.error) die(res.error);
    for (const item of forVerifier) {
      const raw = res.out.items.find(v => v.id === item.id)
        || { id: item.id, status: 'unproven', evidence: 'harness: verifier returned no verdict for this item.' };
      const v = checkEvidence(item, raw, res.bash, head);
      if (v.env_problem) envProblems.push(`${item.id}: ${v.env_problem}`);
      const was = item.status;
      item.status = was === 'proven' && v.status === 'unproven' ? 'regressed' : v.status;
      Object.assign(item, { evidence: v.evidence, evidence_files: v.evidence_files || [], test_ref: v.test_ref || null });
      item.history = [...(item.history || []), { round: R, head: head.slice(0, 12), status: item.status }];
      if (item.status === 'proven') freshlyProven.push({ item, observed: v._observed || null });
    }
  }

  // 2a. BASE CHECK (harness) — a test proof must fail with the branch's source changes undone.
  //     A test that passes on base cannot prove the change: rejected without an agent.
  for (const fp of [...freshlyProven]) {
    const { item } = fp;
    if (!item.test_ref || targetedRed) continue;
    const bc = baseCheck(item, base, head);
    item.base_check = { round: R, ...bc };
    if (bc.status === 'green') {
      item.status = 'unproven';
      item.evidence = `harness: ${refNames(item.test_ref).join(', ')} ${bc.note}, so it does not prove the change. (was: ${item.evidence})`;
      item.history[item.history.length - 1].status = 'unproven (passes on base)';
      freshlyProven.splice(freshlyProven.indexOf(fp), 1);
    }
  }

  // 2b. PROOF AUDIT — an independent agent judges whether each fresh proof asserts what its item
  //     requires. An accepted audit is reused while the claim and its test files are unchanged.
  let auditNotes = [];
  const toAudit = [];
  for (const fp of freshlyProven) {
    const files = new Set([...testFilesFor(fp.item, base, head), ...(fp.item.evidence_files || []).map(s => s.replace(/:\d+(-\d+)?$/, ''))]);
    fp.files = files; fp.key = auditKey(fp.item, head, files);
    const prevAudit = fp.item.audit;
    if (prevAudit && prevAudit.verdict === 'accept' && prevAudit.key === fp.key) { prevAudit.reused_round = R; continue; }
    toAudit.push(fp);
  }
  if (toAudit.length) {
    const proofs = toAudit.map(({ item, observed }) => ({ ...brief(item), evidence: item.evidence,
      evidence_files: item.evidence_files, test_ref: item.test_ref || undefined, observed_run: observed || undefined,
      base_check: item.base_check || undefined }));
    // The auditor's diff: only the files its proofs touch (the full diff stays available).
    const auditFiles = [...new Set(toAudit.flatMap(fp => [...fp.files]))];
    const auditDiff = path.join(STATE, 'diffs', `${head}.r${R}.audit.diff`);
    fs.writeFileSync(auditDiff, (auditFiles.length ? git(['diff', '--no-color', base, head, '--', ...auditFiles]) : git(['diff', '--no-color', rangeFrom, head])) + '\n');
    const res = runAgent({
      label: `audit-r${R}`, model: CFG.auditModel, tools: ['Read', 'Grep', 'Glob'],
      allowed: ['Read', 'Grep', 'Glob'], addDirs: [STATE], schema: AUDIT_SCHEMA,
      prompt: render(prompt('auditor'), { TICKET: ticket || key, HEAD: head, REVIEW_DIFF: auditDiff,
        FULL_DIFF: fullDiff, PROOFS: '```json\n' + JSON.stringify(proofs, null, 2) + '\n```' }),
    });
    if (res.error) die(res.error);
    for (const { item, key: akey } of toAudit) {
      const a = res.out.audits.find(x => x.id === item.id)
        || { verdict: 'reject', reason: 'harness: auditor returned no verdict for this proof.' };
      item.audit = { round: R, verdict: a.verdict, reason: a.reason, key: akey };
      if (a.verdict === 'reject') {
        item.status = 'unproven';
        item.evidence = `auditor rejected the proof: ${a.reason} (verifier said: ${item.evidence})`;
        item.history[item.history.length - 1].status = 'unproven (proof rejected)';
      }
    }
    auditNotes = res.out.notes || [];
  }

  // 3. CODE REVIEW — only on unreviewed code (see codeReview above).
  let review = { findings: [], reopen: [], least_confident: [], test_quality: 'n/a' };
  if (codeReview && !(linear && last === head)) {
    ledger.code_reviewed = true;
    const res = runAgent({
      label: `review-r${R}`, model: CFG.model, tools: ['Read', 'Grep', 'Glob', 'Skill'],
      allowed: ['Read', 'Grep', 'Glob', 'Skill'], addDirs: [STATE], schema: REVIEW_SCHEMA,
      prompt: render(prompt('reviewer'), { TICKET: ticket || key, REVIEW_SKILL: CFG.skill || '(none configured)',
        REVIEW_DIFF: reviewDiff, FULL_DIFF: fullDiff, RANGE_LABEL: rangeLabel,
        LEDGER: ledger.items.length ? '```json\n' + JSON.stringify(ledger.items.map(brief), null, 2) + '\n```' : '(empty — first round)',
        GOALS_NOTE: hasGoals ? 'Items of kind `goal` are the ticket outcomes this change must deliver; flag anything in the diff that works against one.' : '' }),
    });
    if (res.error) die(res.error);
    review = res.out;
    for (const f of review.findings) {
      if (f.severity === 'NIT') continue;
      ledger.items.push({ id: nextFindingId(ledger), kind: 'finding', severity: f.severity, file: f.file, line: f.line,
        claim: f.claim, failure_scenario: f.failure_scenario, fix: f.fix,
        proof: f.proof || { type: 'either', detail: '' }, status: 'open', opened_round: R,
        history: [{ round: R, head: head.slice(0, 12), status: 'open' }] });
    }
    for (const ro of review.reopen || []) {
      const it = ledger.items.find(i => i.id === ro.id);
      if (it && it.status !== 'waived') { it.status = 'regressed'; it.evidence = 'reviewer reopened: ' + ro.reason; }
    }
  }

  // 4. VERDICT
  const gating = i => i.kind === 'goal' || i.severity === 'BLOCKING' || (CFG.strict && i.severity === 'SHOULD-FIX');
  const done = s => ['proven', 'waived', 'not_applicable'].includes(s);
  const blockers = ledger.items.filter(i => gating(i) && !done(i.status));
  const noGoals = !ledger.items.some(i => i.kind === 'goal');
  const pass = blockers.length === 0 && !(args['require-goals'] && noGoals);
  ledger.last_reviewed_head = head;
  ledger.rounds.push({ round: R, head, tree, at: new Date().toISOString(), verdict: pass ? 'PASS' : 'BLOCK' });
  writeJson(keyFile(key), ledger);
  if (pass) fs.writeFileSync(treePass(tree), `${key} round ${R} ${head}\n`);

  const report = renderReport({ key, ticket, R, head, rangeLabel, ledger, review, pass, blockers, noGoals, envProblems, codeReview, audited: freshlyProven.length, auditNotes });
  const reportPath = args.report ? path.resolve(args.report) : path.join(STATE, 'reports', `${keyFile(key).split(path.sep).pop().replace('.json', '')}-r${R}.md`);
  mkdirp(path.dirname(reportPath)); fs.writeFileSync(reportPath, report);
  if (args.json) writeJson(path.resolve(args.json), { verdict: pass ? 'pass' : 'blocked', round: R, head, tree,
    blockers: blockers.map(brief), items: ledger.items, nits: review.findings.filter(f => f.severity === 'NIT'),
    least_confident: review.least_confident, test_quality: review.test_quality, code_review: codeReview, audit_notes: auditNotes, env_problems: envProblems, targeted_red: targetedRed, harness_checked: [...byHarness],
    goals_present: !noGoals, report: reportPath });
  log(`${pass ? 'PASS' : 'BLOCK'} — round ${R}, ${blockers.length} unproven gating item(s). Report: ${reportPath}`);
  // stdout: the report path, then one short line per blocker. The caller acts on these lines and looks
  // up one item in full with `engine.js show --json <file> --id <ID>`, instead of reading the whole report.
  const cut = (t, n) => { const x = String(t || '').replace(/\s+/g, ' ').trim(); return x.length > n ? x.slice(0, n - 1) + '…' : x; };
  const lines = [reportPath];
  if (!pass) {
    if (envProblems && envProblems.length) lines.push(`env_problems: ${cut(envProblems.join('; '), 300)}`);
    if (args['require-goals'] && noGoals) lines.push('no goals: run engine.js goals first');
    for (const i of blockers) lines.push(`${i.id} ${i.kind === 'goal' ? 'GOAL' : i.severity} ${i.status}${i.file ? ` ${i.file}${i.line ? ':' + i.line : ''}` : ''} — ${cut(i.claim, 160)}` +
      `${i.proof ? ` | needs ${i.proof.type}: ${cut(i.proof.detail, 140)}` : ''}${i.evidence ? ` | evidence: ${cut(i.evidence, 180)}` : ''}`);
  }
  process.stdout.write(lines.join('\n') + '\n');
  process.exit(pass ? 0 : 1);
}

function renderReport({ key, ticket, R, head, rangeLabel, ledger, review, pass, blockers, noGoals, envProblems, codeReview, audited, auditNotes }) {
  const row = i => `| ${i.id} | ${i.kind === 'goal' ? 'GOAL' : i.severity} | ${i.status.toUpperCase()}${i.audit ? ` (audit r${i.audit.round}: ${i.audit.verdict})` : ''} | ${(i.file ? i.file + (i.line ? ':' + i.line : '') + ' — ' : '')}${(i.claim || '').replace(/\|/g, '\\|')} | ${(i.evidence || (i.proof && 'needs: ' + i.proof.type + ' — ' + i.proof.detail) || '').replace(/\n/g, ' ').replace(/\|/g, '\\|').slice(0, 400)} |`;
  const L = [];
  L.push(`# Review ledger — ${ticket || key}, round ${R} @ ${head.slice(0, 8)}`, '');
  L.push(`**Verdict: ${pass ? 'PASS' : 'BLOCK'}** — ${rangeLabel}. ${codeReview ? 'Code review: yes (unreviewed code).' : 'Fix round: proofs audited, code not re-reviewed.'} Proofs audited this round: ${audited}.`, '');
  if (noGoals) L.push('> No goal ledger for this ticket: findings were checked, but whether the ticket\'s end goal is met was NOT verified. Add one with `engine.js goals --ticket ...`.', '');
  if (envProblems.length) L.push('> Environment problems while verifying (not code failures):', ...envProblems.map(e => `> - ${e}`), '');
  if (blockers.length) L.push('## Still unproven (blocking)', '', ...blockers.map(i => `- **${i.id}** ${i.claim}${i.failure_scenario ? ` — scenario: ${i.failure_scenario}` : ''}${i.proof ? ` — proof required (${i.proof.type}): ${i.proof.detail}` : ''}${i.fix ? ` — fix: ${i.fix}` : ''}`), '');
  L.push('## Ledger', '', '| id | severity | status | item | evidence |', '|---|---|---|---|---|', ...ledger.items.map(row), '');
  const nits = review.findings.filter(f => f.severity === 'NIT');
  if (nits.length) L.push('## Nits (not tracked)', '', ...nits.map(f => `- ${f.file}${f.line ? ':' + f.line : ''} — ${f.claim}`), '');
  if ((auditNotes || []).length) L.push('## Proof auditor notes', '', ...auditNotes.map(s => `- ${s}`), '');
  if ((review.least_confident || []).length) L.push('## Least confident', '', ...review.least_confident.map(s => `- ${s}`), '');
  L.push('', pass ? 'VERDICT: PASS' : 'VERDICT: BLOCK');
  return L.join('\n') + '\n';
}

// ---------- small commands ----------
function cmdGoals() {
  const t = args.ticket || die('--ticket required');
  const g = readJson(path.resolve(args.file || die('--file required')), null);
  if (!g || !Array.isArray(g.goals) || !g.goals.length) die('goals file must be {"goals":[{"id","claim","proof":{"type","detail"}}]}');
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
