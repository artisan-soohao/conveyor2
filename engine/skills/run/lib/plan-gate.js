#!/usr/bin/env node
'use strict';
/*
 * Conveyor run — the plan gate decision.
 *
 * Given the planner's plan JSON and the resolved config, decide whether this
 * run stops for plan approval, and render the PR body's Impact section.
 *
 *   stages.plan.approval: auto           never gate
 *   stages.plan.approval: gated          always gate
 *   stages.plan.approval: by_complexity  gate only a LARGE plan (below)
 *
 * Scheduled runs use scheduler.plan_approval instead (default by_complexity).
 *
 * A plan is LARGE when any of these hold (stages.plan.complexity configures them):
 *   - the planner's own verdict is "large", or it gave no verdict at all
 *   - the planner names a category listed in gate_categories
 *     (default: schema, data_migration, security, encryption, auth, payments, infra)
 *   - the plan lists any migration (schema change), or any irreversible one
 *   - the touch-set has more than max_files non-test files (default 8)
 *   - a touch-set path matches risky_paths (migrations, CI, Docker, infra)
 * Otherwise it is SMALL. The rules only ever escalate: a planner "small" never
 * overrides a hard signal, and a hard signal never needs the planner to agree.
 *
 * Pure decision, no side effects: the run skill records the result in the
 * journal and acts on it.
 *
 * Usage: node plan-gate.js --plan <plan.json> --config <resolved-config.json>
 * Prints { approval, gate, verdict, reasons[], impact_md } and exits 0, or
 * exits 2 with a message when the inputs cannot be read.
 */
const fs = require('fs');

const DEFAULTS = {
  max_files: 8,
  gate_categories: ['schema', 'data_migration', 'security', 'encryption', 'auth', 'payments', 'infra'],
  risky_paths: [
    '**/migrations/**', '**/*.sql',
    '.github/**', '.gitlab-ci.yml', '**/.gitlab-ci.yml', '**/Dockerfile', '**/docker-compose*.yml',
    '**/terraform/**', '**/k8s/**', '**/helm/**', '**/deploy/**',
  ],
};

/* A small glob: ** spans folders, * stays in one, ? one character. Case-insensitive. */
function globRe(glob) {
  let re = '';
  const g = String(glob).replace(/\\/g, '/');
  for (let i = 0; i < g.length; i++) {
    const ch = g[i];
    if (ch === '*' && g[i + 1] === '*') {
      if (g[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
    } else if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

const norm = p => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');

/* Test files don't make a change riskier: they are left out of the file count. */
const isTest = p => /(^|\/)(tests?|__tests__|spec)\//i.test(p) || /\.(test|spec)\.[a-z]+$/i.test(p) || /Test\.php$/.test(p);

function settings(cfg) {
  const c = (((cfg || {}).stages || {}).plan || {}).complexity || {};
  return {
    max_files: Number.isFinite(c.max_files) ? c.max_files : DEFAULTS.max_files,
    gate_categories: Array.isArray(c.gate_categories) ? c.gate_categories.map(String) : DEFAULTS.gate_categories,
    risky_paths: Array.isArray(c.risky_paths) ? c.risky_paths.map(String) : DEFAULTS.risky_paths,
  };
}

/* The decision itself. Pure: (plan, cfg) -> result. */
function decide(plan, cfg) {
  const p = plan || {};
  const approval = (((cfg || {}).stages || {}).plan || {}).approval || 'auto';
  const s = settings(cfg);
  const reasons = [];

  const files = Array.from(new Set((p.touch_set || []).map(t => norm(typeof t === 'string' ? t : t && t.path)).filter(Boolean)));
  const source = files.filter(f => !isTest(f));
  const cx = p.complexity || null;
  const cats = (cx && Array.isArray(cx.categories) ? cx.categories : []).map(c => String(c).toLowerCase());

  if (!cx || !['small', 'large'].includes(cx.verdict)) reasons.push('the planner gave no complexity verdict');
  else if (cx.verdict === 'large') reasons.push(`the planner judged it large${(cx.reasons || []).length ? `: ${cx.reasons.join('; ')}` : ''}`);
  const hit = cats.filter(c => s.gate_categories.map(x => x.toLowerCase()).includes(c));
  if (hit.length) reasons.push(`touches ${hit.join(', ')}`);
  const migs = Array.isArray(p.migrations) ? p.migrations : [];
  if (migs.length) reasons.push(`${migs.length} migration(s): a schema/data change`);
  if (migs.some(m => m && m.reversible === false)) reasons.push('an irreversible migration');
  if (source.length > s.max_files) reasons.push(`${source.length} non-test files in the touch-set (more than ${s.max_files})`);
  const res = s.risky_paths.map(g => [g, globRe(g)]);
  const risky = files.filter(f => res.some(([, r]) => r.test(f)));
  if (risky.length) reasons.push(`risky paths: ${risky.slice(0, 5).join(', ')}${risky.length > 5 ? ', …' : ''}`);

  const verdict = reasons.length ? 'large' : 'small';
  const gate = approval === 'gated' || (approval === 'by_complexity' && verdict === 'large');
  if (verdict === 'small' && cx && (cx.reasons || []).length) reasons.push(...cx.reasons.map(r => `small: ${r}`));
  return { approval, gate, verdict, reasons, files, impact_md: impactMd(p, verdict, reasons, files) };
}

/* The PR body's Impact section: touch-set, affected flows, risk, how to verify. */
function impactMd(p, verdict, reasons, files) {
  const im = p.impact || {};
  const L = ['## Impact', ''];
  L.push(`**Complexity:** ${verdict}${verdict === 'large' ? ` (${reasons.join('; ')})` : ''}`, '');
  L.push('**Touch-set**');
  const byPath = new Map((p.touch_set || []).map(t => typeof t === 'string' ? [norm(t), {}] : [norm(t.path), t]));
  for (const f of files) { const t = byPath.get(f) || {}; L.push(`- \`${f}\`${t.kind ? ` (${t.kind})` : ''}${t.why ? ` — ${t.why}` : ''}`); }
  if (!files.length) L.push('- (none predicted)');
  L.push('', '**Affected flows**');
  const flows = im.affected_flows || im.flows || [];
  for (const f of flows) L.push(`- ${f}`);
  if (!flows.length) L.push('- (none named by the planner)');
  L.push('', '**Risk**');
  const risks = [...(im.risk ? [im.risk] : []), ...(p.risks || [])];
  for (const r of risks) L.push(`- ${r}`);
  if (!risks.length) L.push('- low: no risks named by the planner');
  L.push('', '**How to verify**');
  const verify = im.verify || [];
  for (const v of verify) L.push(`- ${v}`);
  if (!verify.length) for (const t of p.test_plan || []) L.push(`- ${t.criterion ? `${t.criterion}: ` : ''}${t.test || ''}${t.asserts ? ` asserts ${t.asserts}` : ''}`);
  if (!verify.length && !(p.test_plan || []).length) L.push('- (see the tests in this PR)');
  return L.join('\n');
}

module.exports = { decide, impactMd, globRe, isTest, settings, DEFAULTS };

if (require.main === module) {
  const args = process.argv.slice(2);
  const argOf = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
  let plan, cfg;
  try { plan = JSON.parse(fs.readFileSync(argOf('--plan'), 'utf8')); } catch (e) { process.stderr.write(`plan-gate: cannot read --plan: ${e.message}\n`); process.exit(2); }
  try { cfg = JSON.parse(fs.readFileSync(argOf('--config'), 'utf8')); } catch (e) { process.stderr.write(`plan-gate: cannot read --config: ${e.message}\n`); process.exit(2); }
  process.stdout.write(JSON.stringify(decide(plan, cfg), null, 2) + '\n');
}
