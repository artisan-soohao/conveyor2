#!/usr/bin/env node
'use strict';
/*
 * The coding-standards check (engine/lib/standards.js), and that the implementer can load the skill.
 * Run: node engine/tests/standards.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

let pass = 0, fail = 0;
const check = (cond, label, extra) => { if (cond) { pass++; console.log(`  ok    ${label}`); } else { fail++; console.log(`  FAIL  ${label}${extra ? ' — ' + JSON.stringify(extra).slice(0, 600) : ''}`); } };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-standards-'));
const repo = path.join(tmp, 'repo'), claude = path.join(tmp, 'claude');
process.env.CLAUDE_CONFIG_DIR = claude; // before the module looks
const st = require('../lib/standards');
const put = (p, s = 'x') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
fs.mkdirSync(repo, { recursive: true });
g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
const cfg = (implement, review = null, run = {}) => ({ stages: { implement: { skill: implement }, review: { skill: review } }, run });

console.log('\ncoding standards');
let r = st.check(cfg(null), repo);
check(r.length === 1 && r[0].level === 'warn' && r[0].fix.includes(st.PROJECT_SKILL_FILE), 'none set: suggests one project-wide standards skill', r);
r = st.check(cfg('gone', 'gone-too'), repo);
check(r.length === 2 && r.every(x => x.level === 'warn' && /not on this machine/.test(x.detail) && x.fix.includes(st.PROJECT_SKILL_FILE)), 'named but missing: says so for both stages, with the same suggestion', r);

put(path.join(repo, st.PROJECT_SKILL_FILE));
r = st.check(cfg(st.PROJECT_SKILL), repo);
check(r[0].level === 'warn' && /not committed/.test(r[0].detail), 'in the project but not committed: warns', r);
g('add', '-A'); g('commit', '-qm', 'standards');
r = st.check(cfg(st.PROJECT_SKILL, st.PROJECT_SKILL), repo);
check(r.length === 2 && r.every(x => x.level === 'ok' && /in the project/.test(x.detail)), 'committed in the project: ok', r);

put(path.join(claude, 'skills', 'mine', 'SKILL.md'));
check(st.findSkill('mine', repo).where === 'user', 'a user skill is found');
const synced = path.join(claude, 'plugins', 'synced', 'org', 'laravel~g3');
put(path.join(synced, '.claude-plugin', 'plugin.json'), '{"name":"laravel"}');
put(path.join(synced, 'skills', 'house-style', 'SKILL.md'));
const inst = path.join(tmp, 'inst');
put(path.join(inst, 'skills', 'other', 'SKILL.md'));
put(path.join(claude, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'other@market': [{ installPath: inst }] } }));
check(st.findSkill('laravel:house-style', repo).plugin === 'laravel' && st.findSkill('nope:house-style', repo) === null, 'plugin:skill is found in that plugin only');
check(st.findSkill('other', repo).plugin === 'other', 'an installed plugin\'s skill is found');
r = st.check(cfg('house-style', null, { mcp_servers: [] }), repo);
check(r[0].level === 'warn' && /laravel:house-style/.test(r[0].fix), 'a skill whose plugin the run would switch off: says how to name it', r);
check(st.check(cfg('house-style'), repo)[0].level === 'ok', '... but not when runs keep every plugin');

console.log('\nthe implementer');
const { agentDef } = require('../../mcp/pipeline');
const def = agentDef(path.join(__dirname, '..'), 'implementer');
check(def.tools.includes('Skill'), 'can use the Skill tool', def.tools);
const cmd = (def.body.match(/^node -p "(.+)"$/m) || [])[1];
put(path.join(tmp, 'run', 'resolved-config.json'), JSON.stringify(cfg('house-style')));
const ask = () => execFileSync(process.execPath, ['-p', cmd], { encoding: 'utf8', env: { ...process.env, CONVEYOR2_RUN_DIR: path.join(tmp, 'run') } }).trim();
check(cmd && ask() === 'house-style', 'its command prints the configured skill');
put(path.join(tmp, 'run', 'resolved-config.json'), JSON.stringify(cfg(null)));
check(ask() === 'none', '... and "none" when there is none');

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
