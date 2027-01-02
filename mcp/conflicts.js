'use strict';
/*
 * Merge conflicts on Conveyor's own open PRs.
 *
 * Two tickets planned apart can change the same lines. The first PR merges; the second then
 * conflicts with the base, after its run has ended. Here:
 *
 *   tick()   finds such PRs (conflicts.auto, GitHub): every poll asks `gh pr list` which open PRs
 *            are CONFLICTING and starts a conflict run for each one a run on this machine opened.
 *   fix()    is the conflict run (task.json only: "conflicts", called by the launcher instead of a
 *            run session; conveyor_resume only: "conflicts" starts one by hand):
 *              claim the PR branch -> merge the base -> one agent settles the conflicted files ->
 *              claim again (setup and prepare for the merged tree) -> REVIEW and SUITE
 *              (pipeline.js) -> push -> comment on the PR.
 *
 * Git, the push and the comment are code; the model only edits the conflicted files. Rules:
 *   - Nothing is pushed unless the merge is complete, review passed (or is off) and the suite is green.
 *   - The push is an ordinary one (no force): commits already on the PR are kept, and a branch someone
 *     moved meanwhile refuses it.
 *   - Tickets that contradict each other are not decided here: nothing is pushed, a human chooses.
 *   - At most conflicts.max_attempts failed runs per PR head; a new commit on the PR starts the count again.
 *   - A failed attempt leaves no slot behind: its diff is kept in the run folder (conflict-attempt.patch).
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { readJson, writeJson, hiddenConsole } = require('../engine/lib/common');
const slots = require('../engine/lib/slots');
const stopLib = require('../engine/lib/stop');

const MARKER = /^(<{7}|>{7})( |\r?$)/m;
const KEY_IN_TEXT = /\b[A-Z][A-Z0-9_]+-\d+\b/gi;
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

const RESOLVER_SCHEMA = {
  type: 'object', required: ['status', 'resolutions'],
  properties: {
    status: { enum: ['done', 'contradiction', 'blocked'] }, reason: { type: 'string' },
    resolutions: { type: 'array', items: { type: 'object', required: ['file', 'how'], properties: { file: { type: 'string' }, how: { type: 'string' } } } },
    decisions: { type: 'array', items: { type: 'object' } },
    notes_for_reviewer: { type: 'array', items: { type: 'string' } },
  },
};

/* gh, or a .js stand-in (tests) in CONVEYOR2_GH. */
function gh(args, cwd) {
  const bin = process.env.CONVEYOR2_GH || 'gh';
  const [cmd, argv] = /\.js$/i.test(bin) ? [process.execPath, [bin, ...args]] : [bin, args];
  const r = spawnSync(cmd, argv, hiddenConsole({ cwd, encoding: 'utf8', timeout: 60000 }));
  return { ok: r.status === 0, out: String(r.stdout || '').trim(), err: String(r.stderr || (r.error && r.error.message) || '').trim().slice(0, 300) };
}

/* Agent-written text on its way to a PR comment: mask anything that looks like a credential. */
function redact(s) {
  return String(s || '')
    .replace(/\b([A-Z0-9_]*(?:PASSWORD|SECRET|API_KEY|TOKEN)\s*[=:]\s*)\S+/gi, '$1***')
    .replace(/\b(sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})/g, '***')
    .replace(/(:\/\/[^\s:/@]+:)[^\s@]+@/g, '$1***@');
}

/* ------------------------------------------------------------------ the run */

/* Conflicted paths with git's two-letter state (UU both changed, AA both added, UD/DU one side deleted). */
function unmerged(git) {
  const r = git(['-c', 'core.quotePath=false', 'status', '--porcelain', '-z', '--untracked-files=no']);
  return r.out.split('\0').filter(l => /^(DD|AU|UD|UA|DU|AA|UU) /.test(l)).map(l => ({ state: l.slice(0, 2), file: l.slice(3) }));
}
const hasMarkers = f => { try { return MARKER.test(fs.readFileSync(f, 'utf8')); } catch { return false; } };

/* The other side's tickets: runs on this machine whose key a base commit names. Their plan and ticket go into our run folder. */
function otherTickets({ ctx, log, runs }) {
  const keys = new Set((log.match(KEY_IN_TEXT) || []).map(k => k.toUpperCase()));
  keys.delete(String(ctx.key).toUpperCase());
  const out = [];
  for (const key of [...keys].slice(0, 6)) {
    const r = runs.find(x => String(x.key).toUpperCase() === key && same(x.repo, ctx.repo) && fs.existsSync(path.join(x.dir, 'plan.json')));
    if (!r) continue;
    const files = [];
    for (const f of ['ticket.txt', 'plan.json']) {
      const from = path.join(r.dir, f), to = path.join(ctx.runDir, `other-${key}-${f}`);
      if (fs.existsSync(from)) { fs.copyFileSync(from, to); files.push(to); }
    }
    out.push({ key, files });
  }
  return out;
}

function prompt({ ctx, conflicts, log, others, baseRef, oldBase, prHead }) {
  return [
    `Conveyor run for ${ctx.key}. Workspace (your cwd): ${ctx.slot}.`,
    `You are the conflict resolver. ${baseRef} was merged into this PR's branch and git stopped on the files below. Settle them so both sides' work survives.`,
    '',
    `This PR's ticket: ${path.join(ctx.runDir, 'ticket.txt')}. Its plan: ${path.join(ctx.runDir, 'plan.json')}.`,
    ...others.map(o => `Merged meanwhile, ${o.key}: ${o.files.join(', ')}`),
    `This PR's side: git diff ${oldBase} ${prHead} -- <file>. The base's side: git diff ${oldBase} ${baseRef} -- <file>.`,
    '',
    'Conflicted files (UU both changed it, AA both added it, UD the base deleted it, DU this PR deleted it, others a rename):',
    ...conflicts.map(c => `- ${c.state} ${c.file}`),
    '',
    'Base commits that touched them:',
    log || '(none listed)',
    '',
    'When done, report the JSON of your Reporting section, with one `resolutions` entry for every file above.',
  ].join('\n');
}

function comment({ ctx, base, conflicts, answer, res, failed }) {
  const L = [];
  if (failed) {
    L.push(`**Conveyor could not resolve this PR's conflicts with \`${base}\`.** Nothing was pushed.`, '', redact(failed));
    if (answer && answer.status === 'contradiction') L.push('', 'The two changes ask for different things, so a person has to choose. Once the branch is updated, Conveyor tries again if it still conflicts.');
  } else {
    L.push(`**Conveyor merged \`${base}\` into this PR and resolved ${conflicts.length} conflicted file(s).**`, '');
    for (const r of answer.resolutions) L.push(`- \`${r.file}\`: ${redact(r.how)}`);
    const dec = (answer.decisions || []).filter(d => d && d.decision);
    if (dec.length) L.push('', '**Decisions made**', ...dec.map(d => `- ${redact(d.question || '')} ${redact(d.decision)}${d.why ? ` (${redact(d.why)})` : ''}`));
    L.push('', `Review: ${res.review_unavailable ? `not run (${redact(res.review_unavailable)})` : 'passed'}. Tests: green, including the tests merged from \`${base}\`.`);
  }
  return L.join('\n') + '\n';
}

/*
 * The conflict run. ctx is the launcher's pipeline context plus { run, pipeline?, allRuns? } (injectable for tests).
 * Resolves to { usage_limit } for the launcher, or {}; the outcome is written to the journal.
 */
async function fix(ctx) {
  const { cfg, runDir } = ctx;
  const pipeline = ctx.pipeline || require('./pipeline');
  const task = readJson(path.join(runDir, 'task.json'), {}) || {};
  const jp = path.join(runDir, 'journal.json');
  const remote = cfg.scm.remote, base = cfg.scm.base, branch = task.branch;
  const baseRef = `${remote}/${base}`;
  const log = s => ctx.log && ctx.log(`[conflicts] ${s}\n`);
  const isGithub = cfg.scm.provider === 'github';
  const prUrl = (ctx.run.conflict && ctx.run.conflict.pr_url) || null;
  Object.assign(ctx, { key: task.key, branch, repo: cfg.project.repo, notes: [] });

  const gitIn = cwd => args => {
    const r = spawnSync('git', args, hiddenConsole({ cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
    return { ok: r.status === 0, out: String(r.stdout || '').replace(/\r?\n$/, ''), err: String(r.stderr || '').trim().slice(-300) };
  };
  const repoGit = gitIn(cfg.project.repo);
  const remoteHead = () => { const r = repoGit(['ls-remote', '--heads', remote, `refs/heads/${branch}`]); return r.ok ? (r.out.split(/\s/)[0] || '') : null; };
  const journal = (...a) => {
    const r = spawnSync(process.execPath, [path.join(ctx.engineDir, 'skills', 'run', 'lib', 'journal.js'), ...a],
      hiddenConsole({ cwd: runDir, env: { ...ctx.env, CONVEYOR2_PIPELINE_RUNNER: '1' }, encoding: 'utf8' }));
    if (r.status === 4) { const e = new Error('stopped'); e.stopped = true; throw e; }
    if (r.status !== 0) throw new Error(`journal.js ${a[0]} failed: ${(r.stderr || r.stdout || '').trim().slice(-300)}`);
  };
  let slot = null, git = null, conflicts = [], answer = null, prHead = null;

  // The launcher frees the journal's slot at the end: take it out once the slot is no longer ours.
  const forgetSlot = () => { const j = readJson(jp, {}) || {}; delete j.workspace; writeJson(jp, j); slot = null; };
  // Every end but a pushed fix: keep the attempt's diff, give the slot back clean.
  const discard = () => {
    if (!slot) return;
    try {
      const d = prHead ? git(['diff', '--binary', prHead]) : { ok: false };
      if (d.ok && d.out) fs.writeFileSync(path.join(runDir, 'conflict-attempt.patch'), d.out + '\n');
      git(['merge', '--abort']);
      slots.release(cfg, slot);
      // The local branch too: a later run must start from the PR as it is on the remote.
      if (prHead) repoGit(['update-ref', `refs/heads/${branch}`, prHead]);
    } catch (e) { log(`could not free ${slot}: ${e.message}`); }
    forgetSlot();
  };
  const end = outcome => {
    const j = readJson(jp, {}) || {};
    j.outcome = { ...outcome, pr_url: prUrl, conflicts: true };
    writeJson(jp, j);
    log(`${outcome.status}: ${outcome.summary}`);
    return {};
  };
  const sayOnPr = body => {
    if (!isGithub || !prUrl) { log('no PR comment: only GitHub PRs are commented on from here'); return; }
    const f = path.join(runDir, 'conflict-comment.md');
    fs.writeFileSync(f, body);
    const r = gh(['pr', 'comment', prUrl, '--body-file', f], cfg.project.repo);
    if (!r.ok) log(`could not comment on the PR: ${r.err}`);
  };
  const giveUp = (reason, { status = 'needs_help', final = false } = {}) => {
    discard();
    if (status === 'needs_help') sayOnPr(comment({ ctx, base, conflicts, answer, failed: reason }));
    return end({ status, reason: 'conflicts', final, summary: `conflicts with ${base} not resolved: ${redact(reason)}` });
  };
  const stopped = () => { discard(); return {}; };   // the launcher records why (STOP file, time limit)

  try {
    if (!fs.existsSync(path.join(runDir, 'ticket.txt'))) {
      const src = ctx.run.resume_of && path.join(path.dirname(runDir), ctx.run.resume_of, 'ticket.txt');
      if (src && fs.existsSync(src)) fs.copyFileSync(src, path.join(runDir, 'ticket.txt'));
      else fs.writeFileSync(path.join(runDir, 'ticket.txt'), String(task.text || task.key));
    }
    const pf = spawnSync(process.execPath, [path.join(ctx.engineDir, 'skills', 'run', 'lib', 'preflight.js'), '--config', path.join(runDir, 'resolved-config.json'), '--repo', cfg.project.repo],
      hiddenConsole({ encoding: 'utf8', env: ctx.env }));
    if (pf.status !== 0) return giveUp(`preflight failed: ${(pf.stdout || pf.stderr || '').trim().slice(0, 300)}`, { status: 'env_failed' });

    const head = remoteHead();
    if (head === null) return giveUp(`could not reach ${remote}`, { status: 'env_failed' });
    if (!head) return end({ status: 'pr_opened', summary: `branch ${branch} is no longer on ${remote}: nothing to resolve` });
    // Counted per PR head (attempts()), so record it before anything can fail.
    const runFile = path.join(runDir, 'run.json');
    writeJson(runFile, { ...readJson(runFile, {}), conflict: { ...(ctx.run.conflict || {}), pr_head: head } });

    // A slot this ticket still holds: an earlier conflict run that was cut off left a half-made merge in
    // it, which the claim would commit as work. Drop that; anything else is real unpushed work.
    const held = (slots.status(cfg).slots || []).find(s => s.status === 'claimed' && s.task === task.key);
    if (held) {
      const t = (held.run_dir && readJson(path.join(held.run_dir, 'task.json'), {})) || {};
      if (t.only !== 'conflicts') return giveUp(`${held.slot} still holds unpushed work of ${task.key}; resume or finish that run first`, { status: 'blocked' });
      slots.release(cfg, held.slot);
      repoGit(['update-ref', `refs/heads/${branch}`, head]);
    }

    const claim = () => slots.claim(cfg, { task: task.key, branch, runDir });
    let c;
    try { c = claim(); } catch (e) { return giveUp(e.message, { status: e.code === 'NO_FREE_SLOT' ? 'blocked' : 'env_failed' }); }
    slot = c.slot; git = gitIn(c.path); ctx.slot = c.path;
    prHead = head;
    journal('resume');   // goals, plan and checkpoints of the run that opened the PR
    log(`claimed ${slot}: ${c.base_sync}`);
    if (!/^conflict/.test(c.base_sync || '')) {
      discard();
      return end({ status: 'pr_opened', summary: `no conflicts with ${base}: nothing was changed` });
    }
    if (ctx.stopped()) return stopped();

    const oldBase = git(['merge-base', head, baseRef]).out;
    const baseSha = git(['rev-parse', baseRef]).out;
    journal('set', 'stage', 'RESOLVE');
    const who = [];
    if (!git(['config', 'user.name']).out) who.push('-c', 'user.name=Conveyor');
    if (!git(['config', 'user.email']).out) who.push('-c', 'user.email=conveyor@localhost');
    git([...who, 'merge', '--no-commit', '--no-ff', baseSha]);
    conflicts = unmerged(git);
    if (!conflicts.length) return giveUp('git reported a conflict but lists no conflicted file');
    const binary = conflicts.filter(x => ['UU', 'AA'].includes(x.state) && !hasMarkers(path.join(c.path, x.file)));
    if (binary.length) return giveUp(`both sides changed ${binary.map(x => x.file).join(', ')}, which cannot be merged as text`, { final: true });

    const logText = git(['log', '--format=%h %s', `${oldBase}..${baseSha}`, '--', ...conflicts.map(x => x.file)]).out.split('\n').slice(0, 40).join('\n');
    const others = otherTickets({ ctx, log: logText, runs: (ctx.allRuns || require('./runs').allRuns)() });
    const r = await pipeline.callAgent(ctx, 'conflict_resolver', prompt({ ctx, conflicts, log: logText, others, baseRef: baseSha, oldBase, prHead: head }), RESOLVER_SCHEMA);
    if (ctx.stopped()) return stopped();
    if (r.usage_limit) { discard(); return { usage_limit: r.usage_limit }; }
    if (r.error) return giveUp(r.error, { status: 'env_failed' });   // no answer at all (an expired login, say): not the PR's fault
    answer = { ...r.out, resolutions: r.out.resolutions || [] };
    if (answer.status !== 'done') return giveUp(answer.reason || answer.status, { final: answer.status === 'contradiction' });

    // What the agent says is checked against the tree before anything is committed.
    const left = conflicts.filter(x => hasMarkers(path.join(c.path, x.file))).map(x => x.file);
    if (left.length) return giveUp(`conflict markers are still in ${left.join(', ')}`);
    const named = new Set(answer.resolutions.map(x => String(x.file).replace(/\\/g, '/')));
    const silent = conflicts.filter(x => !named.has(x.file)).map(x => x.file);
    if (silent.length) return giveUp(`the resolver did not say how it settled ${silent.join(', ')}`);
    if (!git(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']).ok) return giveUp('the merge was ended outside Conveyor');
    git(['add', '-A']);
    const cm = git([...who, 'commit', '-q', '-m', `conveyor: ${task.key} merge ${base} and resolve conflicts`]);
    if (!cm.ok) return giveUp(`git commit failed: ${cm.err}`);
    if (answer.decisions && answer.decisions.length) {
      const df = path.join(runDir, 'decisions.json'); const cur = readJson(df, []);
      writeJson(df, [...(Array.isArray(cur) ? cur : []), ...answer.decisions.map(d => ({ by: 'conflict_resolver', ...d }))]);
    }

    // Same slot again, now on the merged tree: its lockfiles and migrations include the base's.
    try { claim(); } catch (e) { forgetSlot(); repoGit(['update-ref', `refs/heads/${branch}`, head]); return giveUp(e.message, { status: 'env_failed' }); }

    ctx.suiteBase = oldBase;   // both sides' tests: a clean-looking merge can still break the other ticket
    const res = await pipeline.reviewAndSuite(ctx);
    if (res.status === 'stopped' || ctx.stopped()) return stopped();
    if (res.status === 'usage_limit') { discard(); return { usage_limit: res.limit }; }
    if (res.status !== 'green') return giveUp(`the merged code did not pass: ${res.reason}`);

    if (isGithub && prUrl) {
      const v = gh(['pr', 'view', prUrl, '--json', 'state'], cfg.project.repo);
      let state = null; try { state = JSON.parse(v.out).state; } catch { }
      if (state && state !== 'OPEN') { discard(); return end({ status: 'pr_opened', summary: `the PR was ${state.toLowerCase()} meanwhile: nothing was pushed` }); }
    }
    if ((cfg.scm.protected || []).includes(branch)) return giveUp(`${branch} is a protected branch`, { final: true });
    if (stopLib.stopped(cfg)) return stopped();
    if (remoteHead() !== head) return giveUp('the PR branch changed while this ran; the next poll looks at it again');
    const push = git(['push', remote, `HEAD:refs/heads/${branch}`]);
    if (!push.ok) return giveUp(`push failed: ${push.err}`);
    git(['fetch', '--quiet', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`]);   // the launcher frees the slot once it sees the work there
    // Pushed: from here nothing may turn this into a failure.
    const pushed = { status: 'pr_opened', summary: `merged ${base} and resolved conflicts in ${conflicts.map(x => x.file).slice(0, 5).join(', ')}${conflicts.length > 5 ? ` and ${conflicts.length - 5} more` : ''}` };
    end(pushed);
    try { sayOnPr(comment({ ctx, base, conflicts, answer, res })); journal('checkpoint', 'SHIP', JSON.stringify({ pr_url: prUrl })); } catch (e) { log(`after the push: ${e.message}`); }
    return end(pushed);   // again: with a STOP file present, journal.js checkpoint writes its own outcome
  } catch (e) {
    if (e.stopped) return stopped();
    return giveUp(e.message);
  }
}

/* ------------------------------------------------------------------ finding them */

/*
 * Failed conflict runs for this PR head. A usage limit is not a failure; a `final` one (a contradiction) is the last.
 * Trouble that is not the PR's (env_failed, blocked) does not count either, but waits ENV_RETRY_MS before the next try.
 */
const ENV_RETRY_MS = 6 * 3600 * 1000;
function attempts(runsOfTicket, prHead, now = Date.now()) {
  const mine = runsOfTicket.filter(r => r.only === 'conflicts' && r.conflict && r.conflict.pr_head === prHead
    && !(r.outcome && (r.outcome.retry_after || r.outcome.reason === 'stopped')));
  const env = mine.filter(r => r.outcome && ['env_failed', 'blocked'].includes(r.outcome.status));
  return { count: mine.length - env.length, waiting: env.some(r => now - Date.parse(r.finished_at || 0) < ENV_RETRY_MS), final: mine.some(r => r.outcome && r.outcome.final) };
}

function listOpenPrs(repo) {
  const r = gh(['pr', 'list', '--state', 'open', '--limit', '200', '--json', 'url,headRefName,headRefOid,baseRefName,mergeable'], repo);
  if (!r.ok) return { error: `gh pr list failed: ${r.err}` };
  try { return { prs: JSON.parse(r.out || '[]') }; } catch { return { error: 'gh pr list gave no JSON' }; }
}

/*
 * One look at a project's open PRs. Starts a conflict run for each CONFLICTING one that a run here opened.
 * GitHub works mergeable out lazily: UNKNOWN is left for the next poll.
 */
function scan({ repo, cfg, runs = require('./runs'), list = listOpenPrs, startFn = runs.start }) {
  const out = { started: [], skipped: [], error: null };
  if (stopLib.stopped(cfg)) return out;
  const found = list(repo);
  if (found.error) return { ...out, error: found.error };
  const bad = found.prs.filter(p => p.mergeable === 'CONFLICTING' && p.baseRefName === cfg.scm.base);
  if (!bad.length) return out;
  const all = runs.allRuns().filter(r => same(r.repo, repo)).map(runs.current);
  const live = all.filter(r => r.state === 'running' || r.state === 'starting').length;
  const held = (slots.status(cfg).slots || []).filter(s => s.status === 'claimed').length;
  let room = Math.min(cfg.scheduler.max_parallel - live, cfg.workspace.slots.count - held);
  for (const pr of bad) {
    const opened = all.find(r => r.branch === pr.headRefName && r.outcome && r.outcome.pr_url === pr.url);
    if (!opened) continue;   // not ours
    const ticket = all.filter(r => r.key === opened.key);
    const last = ticket[0];
    const why = runs.whyNotResumable(last, 'conflicts');
    if (why) { out.skipped.push(`${last.key} (${why})`); continue; }
    const a = attempts(ticket, pr.headRefOid);
    if (a.final || a.count >= cfg.conflicts.max_attempts) { out.skipped.push(`${last.key} (needs a person: ${a.final ? 'the tickets contradict each other' : `${a.count} failed attempts`})`); continue; }
    if (a.waiting) { out.skipped.push(`${last.key} (its last conflict run ended ${last.outcome.status}; tried again 6 hours after it)`); continue; }
    if (room <= 0) { out.skipped.push(`${last.key} (waiting for a free run)`); continue; }
    try {
      const n = startFn({ repo, resumeOf: last, reason: 'conflicts', only: 'conflicts', conflict: { pr_url: pr.url, pr_head: pr.headRefOid } });
      out.started.push(`${last.key} (run ${n.id})`); room--;
    } catch (e) { out.skipped.push(`${last.key} (${String(e.message).split('\n')[0]})`); }
  }
  return out;
}

module.exports = { fix, scan, attempts, listOpenPrs, gh, redact, unmerged, RESOLVER_SCHEMA };
