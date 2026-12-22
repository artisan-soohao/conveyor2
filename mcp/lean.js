'use strict';
/*
 * What a run's Claude Code loads besides the engine.
 *
 * Left alone, `claude -p` in the project repo loads every MCP server the user has
 * (every claude.ai connector, every plugin's servers), every enabled plugin with its
 * skills and agents, and the user's auto-memory for that repo. All of it rides on
 * every turn of every run. With run.mcp_servers set in the project config, a run gets:
 *
 *   - only those MCP servers: a --mcp-config file plus --strict-mcp-config, which
 *     also keeps the claude.ai connectors out (checked against system:init);
 *   - only the plugins it needs: the engine (--plugin-dir), the plugins of the skills
 *     the config names (stages.*.skill, preflight `skill:` services) and run.plugins.
 *     Every other plugin is switched off with a --settings file of enabledPlugins
 *     overrides; user settings (permissions, hooks, env) still load as before.
 *
 *   - only the built-in tools runs use (--tools): run.tools, else RUN_TOOLS. The rest
 *     (cron, worktrees, PowerShell, notebooks, web search...) cost ~17k tokens of tool
 *     definitions on every turn (measured: 44.2k -> 26.8k at the first turn).
 *     run.tools: all keeps every built-in tool. This applies with or without mcp_servers.
 *   - Claude Code's own built-in plugins that do nothing for a run (spinner words,
 *     plugin authoring, plugin telemetry, notices) are switched off; AGENTS.md and
 *     privacy stay on.
 *
 * Auto-memory is off for every run (CLAUDE_CODE_DISABLE_AUTO_MEMORY): it is the
 * user's personal notes for the repo, not the project's instructions.
 *
 * Both files can carry secrets (an MCP server's env or headers): mode 0600, in the
 * run dir, removed when the run ends (cleanup).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readJson, home } = require('../engine/lib/common');

/* Built-in tools a run uses: the stages and agents need Read/Grep/Glob/Edit/Write/Bash,
 * Task for subagents, Skill for the stage skills, ToolSearch for deferred MCP tools,
 * Monitor/TaskStop for long commands. */
const RUN_TOOLS = ['Task', 'Bash', 'Read', 'Grep', 'Glob', 'Edit', 'Write', 'Skill', 'ToolSearch', 'Monitor', 'TaskStop'];
const OFF_BUILTIN_PLUGINS = ['cc-plugin-plugin-authoring@builtin', 'cc-plugin-verbs@builtin', 'cc-plugin-telemetry@builtin', 'cc-plugin-you-should-know@builtin'];

/* The --tools arguments for run.tools (null: RUN_TOOLS; 'all': none). */
function toolArgs(cfg) {
  const t = cfg.run && cfg.run.tools;
  if (t === 'all') return [];
  const list = Array.isArray(t) && t.length ? t.map(String) : RUN_TOOLS;
  return ['--tools', list.join(',')];
}

const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const claudeJson = () => path.join(process.env.CLAUDE_CONFIG_DIR || os.homedir(), '.claude.json');

/* One MCP server's definition: Conveyor's own (~/.conveyor2/mcp.json, for servers it should reach
 * another way than your sessions do), else the way Claude Code resolves it for `repo`:
 * local scope (~/.claude.json projects[repo]), then the project's .mcp.json, then user scope. */
function mcpServerConfig(name, repo) {
  const own = readJson(path.join(home(), 'mcp.json'), {}) || {};
  if (own.mcpServers && own.mcpServers[name]) return own.mcpServers[name];
  const cj = readJson(claudeJson(), {}) || {};
  const norm = p => path.resolve(p).replace(/\\/g, '/').toLowerCase();
  if (repo) {
    for (const [p, v] of Object.entries(cj.projects || {})) if (norm(p) === norm(repo) && v && v.mcpServers && v.mcpServers[name]) return v.mcpServers[name];
    const mj = readJson(path.join(repo, '.mcp.json'), {}) || {};
    if (mj.mcpServers && mj.mcpServers[name]) return mj.mcpServers[name];
  }
  return (cj.mcpServers && cj.mcpServers[name]) || null;
}

/* Plugin names a run needs: the plugin part of every skill the config names, and run.plugins. */
function neededPlugins(cfg) {
  const skills = [];
  const st = cfg.stages || {};
  for (const s of ['implement', 'review']) if (st[s] && st[s].skill) skills.push(st[s].skill);
  for (const svc of ((cfg.preflight && cfg.preflight.services) || [])) if (/^skill:/.test(svc.start || '')) skills.push(svc.start.slice(6));
  const names = skills.map(s => String(s).split(':')[0].trim()).filter(Boolean);
  return Array.from(new Set([...names, ...((cfg.run && cfg.run.plugins) || []).map(String)]));
}

/* Every plugin id this user could have switched on: installed plugins, the enabledPlugins of
 * the user, project and local settings, and the plugins claude.ai syncs (ids end in @synced). */
function knownPluginIds(repo) {
  const ids = new Set();
  const inst = readJson(path.join(claudeDir(), 'plugins', 'installed_plugins.json'), {}) || {};
  for (const id of Object.keys(inst.plugins || {})) ids.add(id);
  for (const f of [path.join(claudeDir(), 'settings.json'), repo && path.join(repo, '.claude', 'settings.json'), repo && path.join(repo, '.claude', 'settings.local.json')].filter(Boolean)) {
    const s = readJson(f, {}) || {};
    for (const id of Object.keys(s.enabledPlugins || {})) ids.add(id);
  }
  const synced = path.join(claudeDir(), 'plugins', 'synced');
  let orgs = [];
  try { orgs = fs.readdirSync(synced, { withFileTypes: true }).filter(d => d.isDirectory()); } catch { }
  for (const o of orgs) {
    let dirs = [];
    try { dirs = fs.readdirSync(path.join(synced, o.name), { withFileTypes: true }).filter(d => d.isDirectory()); } catch { }
    for (const d of dirs) {
      const m = readJson(path.join(synced, o.name, d.name, '.claude-plugin', 'plugin.json'), {}) || {};
      ids.add(`${m.name || d.name.replace(/~g\d+$/, '')}@synced`);
    }
  }
  // A synced plugin that is also installed shows under its marketplace id but stays on
  // until its @synced id is switched off too (measured with Claude Code 2.1.341).
  for (const id of Array.from(ids)) ids.add(`${id.split('@')[0]}@synced`);
  return Array.from(ids).sort();
}

/* The extra claude arguments, environment and files for one run.
 * Returns { args, env, files, notes } where notes are lines for claude.log. */
function plan(cfg, { repo, runDir }) {
  const env = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
  const tools = toolArgs(cfg);
  const servers = cfg.run && cfg.run.mcp_servers;
  if (!Array.isArray(servers)) {
    return { args: tools, env, files: [], notes: ['run.mcp_servers is not set in .conveyor/config.yml: this run loads every MCP server, claude.ai connector and plugin you have, on every turn. ' +
      'List the servers runs need (e.g. run: { mcp_servers: [atlassian-kb, GitLab] }) to load only those and the plugins of the configured skills.'] };
  }
  const notes = [];
  const defs = {};
  for (const n of servers) {
    const d = mcpServerConfig(String(n), repo);
    if (d) defs[n] = d; else notes.push(`MCP server "${n}" (run.mcp_servers) is not in ~/.claude.json or ${path.join(repo, '.mcp.json')}; the run goes without it`);
  }
  const mcpFile = path.join(runDir, 'run-mcp.json');
  fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: defs }, null, 2), { mode: 0o600 });

  const keep = new Set(neededPlugins(cfg));
  const enabledPlugins = {};
  for (const id of knownPluginIds(repo)) if (!keep.has(id.split('@')[0]) && !keep.has(id)) enabledPlugins[id] = false;
  for (const id of OFF_BUILTIN_PLUGINS) if (!keep.has(id.split('@')[0])) enabledPlugins[id] = false;
  const settingsFile = path.join(runDir, 'run-settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({ enabledPlugins }, null, 2), { mode: 0o600 });

  notes.push(`lean run: MCP servers ${Object.keys(defs).join(', ') || '(none)'}; plugins kept: engine${keep.size ? ', ' + Array.from(keep).join(', ') : ''}; ${Object.keys(enabledPlugins).length} plugin ids switched off; built-in tools: ${tools.length ? tools[1] : 'all'}; auto-memory off`);
  env.CONVEYOR_REVIEW_SETTINGS = settingsFile; // the review engine's agents start with the same plugin settings
  return { args: ['--strict-mcp-config', '--mcp-config', mcpFile, '--settings', settingsFile, ...tools], env, files: [mcpFile, settingsFile], notes };
}

function cleanup(files) {
  for (const f of files || []) { try { fs.unlinkSync(f); } catch { } }
}

module.exports = { plan, cleanup, toolArgs, RUN_TOOLS, OFF_BUILTIN_PLUGINS, mcpServerConfig, neededPlugins, knownPluginIds };
