'use strict';
/*
 * conveyor_doctor: is this machine and this project ready for a run? Runs
 * things rather than reading them, the way a background run will.
 * Returns { ready, items: [{ level: ok|warn|block, area, detail, fix }] }.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { which, git, sh, IS_WIN, hiddenConsole } = require('../engine/lib/common');
const config = require('../engine/lib/config');
const slots = require('../engine/lib/slots');
const standards = require('../engine/lib/standards');
const { claudeBin } = require('./runs');

function doctor({ repo, runGuardrailSuite = true }) {
  const items = [];
  const ok = (area, detail) => items.push({ level: 'ok', area, detail });
  const warn = (area, detail, fix) => items.push({ level: 'warn', area, detail, fix });
  const block = (area, detail, fix) => items.push({ level: 'block', area, detail, fix });

  // Where we are running. Cowork is an isolated VM that can't reach your machine.
  if (process.platform === 'linux' && /^\/sessions\//.test(process.cwd() + '/') && fs.existsSync(path.join(os.homedir(), 'mnt'))) {
    block('surface', 'this is the Cowork sandbox, not your machine', 'use Claude Code, or Claude Desktop chat/Code with the MCP installed locally');
  } else ok('surface', `native ${process.platform}, node ${process.version}`);

  // Tools a run needs.
  const claude = claudeBin();
  if (!claude) block('tools', 'the `claude` CLI was not found', 'install Claude Code, or set CONVEYOR2_CLAUDE to its full path');
  else {
    const v = spawnSync(claude, ['--version'], hiddenConsole({ encoding: 'utf8', timeout: 30000, shell: IS_WIN && /\.(cmd|bat)$/i.test(claude) }));
    if (v.status === 0) ok('tools', `claude ${String(v.stdout).trim()} at ${claude}`);
    else warn('tools', `claude found at ${claude} but --version failed`, 'check it runs from a terminal');
  }
  if (git(['--version'], process.cwd(), { allowFail: true })) ok('tools', 'git');
  else block('tools', 'git is not runnable', 'install git');
  {
    const b = sh('echo ok');
    if (b.status === 0) ok('tools', IS_WIN ? 'bash (Git Bash) for project commands' : 'bash for project commands');
    else block('tools', 'bash was not found', IS_WIN ? 'install Git for Windows, or set CONVEYOR2_BASH to bash.exe' : 'install bash (it ships with macOS and most Linux systems)');
  }

  if (!repo) { block('project', 'no project folder', 'pass repo, open Claude Code in the project, or set CONVEYOR_DEFAULT_REPO'); return finish(items); }
  ok('project', repo);

  let cfg;
  try { cfg = config.load(repo); } catch (e) {
    block('config', e.message, 'run conveyor_init');
    return finish(items);
  }
  const problems = config.problems(cfg);
  for (const p of problems) block('config', p, 'edit .conveyor/config.yml');
  if (!problems.length) ok('config', `base ${cfg.scm.base}, PRs into ${cfg.scm.pr.target}, protected: ${cfg.scm.protected.join(', ')}`);
  const tracked = git(['ls-files', '--error-unmatch', '.conveyor/config.yml'], repo, { allowFail: true });
  if (!tracked) warn('config', '.conveyor/config.yml is not committed', 'commit it so teammates get the same setup');

  // The coding standards runs follow.
  for (const s of standards.check(cfg, repo)) (s.level === 'ok' ? ok : warn)('standards', s.detail, s.fix);

  // The remote and the PR tool.
  const remote = cfg.scm.remote;
  if (git(['ls-remote', '--exit-code', '--heads', remote, cfg.scm.base], repo, { allowFail: true }) !== null) ok('remote', `${remote}/${cfg.scm.base} is reachable`);
  else block('remote', `cannot reach ${remote}/${cfg.scm.base}`, 'check the remote, your network and git credentials');
  const url = git(['remote', 'get-url', remote], repo, { allowFail: true }) || '';
  const hostOk = cfg.scm.provider === 'github' ? /github/i.test(url) : /gitlab/i.test(url);
  if (url && !hostOk) warn('remote', `${remote} is ${url}, which does not look like ${cfg.scm.provider}`, 'PRs are opened with gh (GitHub) or the GitLab MCP against this remote; runs will end as needs_help if that fails');
  if (cfg.scm.provider === 'github') {
    const gh = which('gh');
    if (!gh) warn('pr', 'gh (GitHub CLI) not found', 'install gh and run gh auth login, or have a GitHub MCP connected');
    else if (spawnSync(gh, ['auth', 'status'], hiddenConsole({ encoding: 'utf8', timeout: 30000 })).status === 0) ok('pr', 'gh is signed in');
    else warn('pr', 'gh is not signed in', 'run gh auth login');
  } else if (cfg.scm.provider === 'gitlab') {
    warn('pr', 'merge requests are opened through your GitLab MCP; this check cannot see it', 'make sure a GitLab MCP with create_merge_request or save_merge_request (the official GitLab server) works in Claude Code (no glab needed)');
  }
  // What a run loads (lean.js): only the listed MCP servers, or everything.
  if (Array.isArray(cfg.run.mcp_servers)) {
    const { mcpServerConfig } = require('./lean');
    const missing = cfg.run.mcp_servers.filter(n => !mcpServerConfig(n, repo));
    if (missing.length) warn('run', `run.mcp_servers names ${missing.join(', ')}, not found in ~/.claude.json or .mcp.json`, 'add the server (claude mcp add) or fix the name; runs go without it');
    else ok('run', `runs load only MCP servers ${cfg.run.mcp_servers.join(', ') || '(none)'} and the plugins of the configured skills`);
  } else warn('run', 'run.mcp_servers is not set: every run loads all your MCP servers, claude.ai connectors and plugins on every turn', 'set run.mcp_servers to the servers runs need, e.g. [atlassian-kb, GitLab]');
  if (cfg.tracker.provider === 'jira') warn('tracker', 'Jira is read through your own Jira MCP; this check cannot see it', 'make sure a Jira/Atlassian MCP works in Claude Code');

  // Slots.
  try {
    const s = slots.status(cfg);
    if (s.provider === 'slots') {
      fs.mkdirSync(s.root, { recursive: true });
      const root = path.resolve(s.root).toLowerCase(), r = path.resolve(repo).toLowerCase();
      if (root.startsWith(r + path.sep)) block('slots', `slot folder ${s.root} is inside the project`, 'set workspace.slots.root outside the repo');
      else ok('slots', `${s.count} slots under ${s.root}; ${s.created} created, ${s.free} free`);
      const broken = s.slots.filter(x => x.last_error);
      for (const b of broken) warn('slots', `${b.slot} last setup failed: ${b.last_error.slice(0, 200)}`, 'fix the setup command; it re-runs on the next claim');
      for (const f of cfg.workspace.slots.copy || []) if (!fs.existsSync(path.join(repo, f))) warn('slots', `${f} is listed in copy but does not exist in your checkout`, 'create it, or remove it from copy');
      for (const f of cfg.workspace.slots.mirror || []) if (!fs.existsSync(path.join(repo, f))) warn('slots', `${f} is listed in mirror but does not exist in your checkout`, 'install dependencies in your checkout first, or rely on setup to install them');
    } else ok('slots', 'handed to the project\'s own pool script');
  } catch (e) { block('slots', e.message); }

  // Commands that only work on one machine or one OS: the config is shared by the team.
  const ws = cfg.workspace.slots || {};
  const commands = [...(ws.setup || []), ...(ws.prepare || []), ...(cfg.notify && cfg.notify.on_pr ? [cfg.notify.on_pr] : []),
    ...(cfg.stages.test.command ? [cfg.stages.test.command] : []), ...(cfg.stages.test.probe ? [cfg.stages.test.probe] : [])];
  const nonPortable = [
    [/(^|[\s"'=(])[A-Za-z]:[\\/]/, 'a Windows drive path'],
    [/(^|[\s"'=(])\/(Users|home)\/[^/\s"']+/, 'a home folder path'],
    [/\b(robocopy|cygpath|cmd\s*\/c|powershell(\.exe)?|xcopy)\b/i, 'a Windows-only tool'],
    [/\.exe\b/i, 'a Windows .exe'],
  ];
  for (const c of commands) {
    const hit = nonPortable.find(([re]) => re.test(c));
    if (hit) warn('portable', `"${c.slice(0, 120)}" uses ${hit[1]}, so it only works on some machines`,
      'use {home} and {engine} instead of fixed paths, slots.mirror instead of robocopy/cp, and plain tool names (php, composer)');
  }
  // The tools those commands start, as a run will see them (macOS/Linux: the login shell's PATH).
  const tools = ['php', 'composer', 'npm', 'pnpm', 'yarn', 'node', 'go', 'flutter', 'fvm', 'dart', 'python3', 'pytest', 'bundle'];
  const needed = tools.filter(t => commands.some(c => new RegExp(`(^|[\\s;&|(])${t}(\\s|$)`).test(c)));
  const missing = needed.filter(t => sh(`command -v ${t}`, { timeout: 30000 }).status !== 0);
  if (missing.length) warn('tools', `not found by project commands: ${missing.join(', ')}`,
    IS_WIN ? 'install them, or add their folder to PATH for Git Bash' : 'install them, and make sure your login shell (zsh/bash profile) puts them on PATH, as a Terminal would');
  else if (needed.length) ok('tools', `found by project commands: ${needed.join(', ')}`);

  // Test harness.
  const t = cfg.stages.test;
  if (t.probe) {
    const r = sh(t.probe, { cwd: path.join(repo, t.cwd || '.'), timeout: 180000 });
    if (r.status === 0) ok('tests', `probe passed: ${t.probe}`);
    else block('tests', `test probe failed (exit ${r.status}): ${((r.stdout || '') + (r.stderr || '')).trim().slice(-300)}`, 'fix the test setup, or stages.test.probe');
  } else warn('tests', `did not try ${t.command}: no stages.test.probe`, 'set stages.test.probe to a quick command that proves the tests start (it can be the test command itself)');

  // Guardrails: every deny must deny.
  if (runGuardrailSuite) {
    const suite = path.join(__dirname, '..', 'engine', 'tests', 'guardrails', 'run.js');
    const r = spawnSync(process.execPath, [suite], hiddenConsole({ encoding: 'utf8', timeout: 300000 }));
    const m = (r.stdout || '').match(/(\d+) passed, (\d+) failed/);
    if (r.status === 0 && m) ok('guardrails', `conformance suite: ${m[1]} passed`);
    else block('guardrails', `conformance suite failed${m ? ` (${m[2]} failures)` : ''}`, 'a guardrail is not enforcing; do not run tasks until fixed');
  }
  return finish(items);
}

function finish(items) {
  const blocks = items.filter(i => i.level === 'block').length;
  const warns = items.filter(i => i.level === 'warn').length;
  return { ready: blocks === 0, blocking: blocks, warnings: warns, items };
}

function format(res) {
  const tag = { ok: '  ok   ', warn: ' warn  ', block: ' BLOCK ' };
  const lines = [res.ready ? `READY (${res.warnings} warning${res.warnings === 1 ? '' : 's'})` : `NOT READY: ${res.blocking} blocking, ${res.warnings} warning${res.warnings === 1 ? '' : 's'}`, ''];
  for (const i of res.items) {
    lines.push(`${tag[i.level]}${i.area}: ${i.detail}`);
    if (i.fix && i.level !== 'ok') lines.push(`         -> ${i.fix}`);
  }
  return lines.join('\n');
}

module.exports = { doctor, format };
