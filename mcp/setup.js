'use strict';
/*
 * `conveyor2-mcp setup`: register the MCP server with Claude Code and/or Claude
 * Desktop, using FULL paths to node and this server, so Desktop's minimal PATH
 * can't break it. Backs up claude_desktop_config.json before changing it.
 *
 *   conveyor2-mcp setup [--code] [--desktop] [--default-repo <folder>] [--no-panel] [--dry-run]
 * With neither --code nor --desktop, does whichever apps are installed.
 * Also installs the read-only Conveyor panel plugin (panel/) for your user,
 * from this package's own marketplace file, unless --no-panel.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { which, IS_WIN } = require('../engine/lib/common');

const SERVER = path.resolve(__dirname, 'cli.js');
const PKG_ROOT = path.resolve(__dirname, '..');
const PANEL = 'conveyor-panel';

function desktopConfigPath() {
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  return path.join(os.homedir(), '.config', 'Claude', 'claude_desktop_config.json');
}

function entry(defaultRepo) {
  // Desktop starts servers with a minimal PATH: hand it ours so claude, git and gh resolve.
  const env = { PATH: process.env.PATH || '' };
  if (defaultRepo) env.CONVEYOR_DEFAULT_REPO = path.resolve(defaultRepo);
  return { command: process.execPath, args: [SERVER], env };
}

function setupDesktop({ defaultRepo, dryRun }) {
  const p = desktopConfigPath();
  if (!fs.existsSync(path.dirname(p))) return `Claude Desktop: not installed (no ${path.dirname(p)}); skipped.`;
  let cfg = {};
  if (fs.existsSync(p)) {
    try { cfg = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return `Claude Desktop: ${p} is not valid JSON (${e.message}); not changed.`; }
  }
  cfg.mcpServers = cfg.mcpServers || {};
  const existed = !!cfg.mcpServers.conveyor;
  cfg.mcpServers.conveyor = entry(defaultRepo);
  if (dryRun) return `Claude Desktop: would write mcpServers.conveyor to ${p}:\n${JSON.stringify(cfg.mcpServers.conveyor, null, 2)}`;
  if (fs.existsSync(p)) fs.copyFileSync(p, `${p}.bak-${Date.now()}`);
  fs.writeFileSync(p, JSON.stringify(cfg, null, 2));
  return `Claude Desktop: ${existed ? 'updated' : 'added'} "conveyor" in ${p} (backup saved next to it). Restart Claude Desktop.`;
}

function setupCode({ defaultRepo, dryRun }) {
  const claude = which('claude');
  if (!claude) return 'Claude Code: `claude` not found; skipped. Install Claude Code, then run setup again.';
  const e = entry(defaultRepo);
  const args = ['mcp', 'add', '-s', 'user'];
  if (defaultRepo) args.push('-e', `CONVEYOR_DEFAULT_REPO=${e.env.CONVEYOR_DEFAULT_REPO}`);
  args.push('conveyor', '--', e.command, ...e.args);
  if (dryRun) return `Claude Code: would run: claude ${args.join(' ')}`;
  const opts = { encoding: 'utf8', shell: IS_WIN && /\.(cmd|bat)$/i.test(claude) };
  spawnSync(claude, ['mcp', 'remove', '-s', 'user', 'conveyor'], opts);
  const r = spawnSync(claude, args, opts);
  if (r.status !== 0) return `Claude Code: "claude mcp add" failed: ${(r.stderr || r.stdout || '').trim()}`;
  return 'Claude Code: added "conveyor" for your user (all projects). Restart any open Claude Code sessions.';
}

/* Installs (or refreshes) the panel plugin from this package's folder, which is
 * a marketplace (.claude-plugin/marketplace.json). */
function setupPanel({ dryRun }) {
  const claude = which('claude');
  if (!claude) return 'Conveyor panel: `claude` not found; skipped.';
  const opts = { encoding: 'utf8', shell: IS_WIN && /\.(cmd|bat)$/i.test(claude) };
  const install = ['plugin', 'install', PANEL, '--marketplace', PKG_ROOT, '-s', 'user'];
  if (dryRun) return `Conveyor panel: would run: claude ${install.join(' ')}`;
  // A reinstall picks up a newer panel after an update of this package.
  spawnSync(claude, ['plugin', 'uninstall', PANEL, '-s', 'user'], opts);
  const r = spawnSync(claude, install, opts);
  if (r.status !== 0) return `Conveyor panel: install failed: ${(r.stderr || r.stdout || '').trim()}`;
  return 'Conveyor panel: installed for your user. New sessions show a read-only Conveyor pane (or type /conveyor).';
}

function setup(argv) {
  const has = f => argv.includes(f);
  const val = f => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null; };
  const opts = { defaultRepo: val('--default-repo'), dryRun: has('--dry-run') };
  const out = [];
  if (/[\\/]_npx[\\/]/.test(SERVER)) {
    out.push('Note: running from the npx cache, whose path can change. For a stable install: npm install -g <package>, then run setup again.');
  }
  const doCode = has('--code') || !has('--desktop');
  const doDesktop = has('--desktop') || !has('--code');
  if (doCode) out.push(setupCode(opts));
  if (doDesktop) out.push(setupDesktop(opts));
  if (!has('--no-panel')) out.push(setupPanel(opts));
  out.push('', 'Next: open a project and ask Claude to "set up conveyor for this project" (conveyor_init), then "check conveyor" (conveyor_doctor).');
  return out.join('\n');
}

module.exports = { setup, setupPanel, desktopConfigPath, entry };
