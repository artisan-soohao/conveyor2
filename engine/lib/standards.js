'use strict';
/*
 * The project's coding standards: a skill named in .conveyor/config.yml
 * (stages.implement.skill, and stages.review.skill for the reviewer).
 *
 * A run cannot ask anybody about a missing skill, so conveyor_init, conveyor_doctor and
 * conveyor_start say it up front, and suggest one set of standards kept in the repo
 * (.claude/skills/<name>/SKILL.md): committed there, every teammate and every slot has
 * the same one, with no plugin to install.
 *
 *   findSkill(name, repo) -> { where: project|user|plugin, path, plugin? } | null
 *   check(cfg, repo)      -> [{ level: ok|warn, detail, fix? }]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readJson, git } = require('./common');

const PROJECT_SKILL = 'project-standards';
const PROJECT_SKILL_FILE = `.claude/skills/${PROJECT_SKILL}/SKILL.md`;
const SUGGEST = `add one project-wide standards skill for the whole team: write your rules in ${PROJECT_SKILL_FILE} ` +
  `(ask Claude to draft it from the codebase), set stages.implement.skill and stages.review.skill to ${PROJECT_SKILL}, and commit both`;

const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const dirs = d => { try { return fs.readdirSync(d).map(n => path.join(d, n)); } catch { return []; } };

/* Plugin folders on this machine: installed ones, and those claude.ai syncs. */
function pluginDirs() {
  const base = path.join(claudeDir(), 'plugins');
  const inst = (readJson(path.join(base, 'installed_plugins.json'), {}) || {}).plugins || {};
  const out = [];
  for (const [id, v] of Object.entries(inst)) for (const e of [].concat(v)) if (e && e.installPath) out.push({ name: id.split('@')[0], dir: e.installPath });
  for (const org of dirs(path.join(base, 'synced'))) for (const d of dirs(org)) {
    const m = readJson(path.join(d, '.claude-plugin', 'plugin.json'), null);
    if (m) out.push({ name: m.name || path.basename(d).replace(/~g\d+$/, ''), dir: d });
  }
  return out;
}

function findSkill(name, repo) {
  const [plugin, skill] = String(name).includes(':') ? String(name).split(':') : [null, String(name)];
  const file = dir => { const p = path.join(dir, 'skills', skill, 'SKILL.md'); return fs.existsSync(p) ? p : null; };
  if (!plugin) {
    const project = file(path.join(repo, '.claude'));
    if (project) return { where: 'project', path: project };
    const user = file(claudeDir());
    if (user) return { where: 'user', path: user };
  }
  const hits = pluginDirs().filter(p => (!plugin || p.name === plugin) && file(p.dir));
  const hit = hits.find(p => p.name === skill) || hits[0];
  return hit ? { where: 'plugin', plugin: hit.name, path: file(hit.dir) } : null;
}

function check(cfg, repo) {
  const st = cfg.stages || {};
  const impl = st.implement && st.implement.skill, review = st.review && st.review.skill;
  const out = [];
  if (!impl) out.push({ level: 'warn', detail: 'no coding standards set (stages.implement.skill): runs only follow the patterns they see in the code', fix: SUGGEST });
  for (const [key, name] of [['implement', impl], ['review', review]]) {
    if (!name) continue;
    const at = `stages.${key}.skill`;
    const f = findSkill(name, repo);
    if (!f) out.push({ level: 'warn', detail: `${at} names "${name}", which is not on this machine: runs go without it`, fix: `install it, or ${SUGGEST}` });
    else if (f.where === 'project' && git(['ls-files', '--error-unmatch', path.relative(repo, f.path)], repo, { allowFail: true }) === null) {
      out.push({ level: 'warn', detail: `${at}: ${name} is in the project but not committed`, fix: 'commit it so slots and teammates get the same standards (git add -f if .gitignore covers .claude)' });
    } else if (f.where === 'plugin' && !String(name).includes(':') && f.plugin !== name && Array.isArray(cfg.run && cfg.run.mcp_servers) && !((cfg.run.plugins) || []).includes(f.plugin)) {
      // lean.js keeps only the plugins the config names
      out.push({ level: 'warn', detail: `${at}: ${name} comes from the plugin ${f.plugin}, which runs switch off`, fix: `write it as ${f.plugin}:${name}` });
    } else out.push({ level: 'ok', detail: `${at}: ${name} (${f.where === 'project' ? 'in the project' : `from your ${f.where === 'plugin' ? 'plugins' : 'user skills'}; each teammate needs it too`})` });
  }
  return out;
}

module.exports = { findSkill, check, SUGGEST, PROJECT_SKILL, PROJECT_SKILL_FILE };
