#!/usr/bin/env node
'use strict';
/*
 * Conveyor run — the PR body's Impact and "Decisions made" sections.
 *
 * Runs never stop to ask a human (scheduled runs above all): every open
 * question is decided by the agent that met it and written down. This renders
 * those decisions, and the change's impact, from the plan JSON plus any
 * decisions taken later (implementer, review fixes) kept in the journal, so the
 * MR is where a reviewer sees what was assumed and why.
 *
 * Decision: { "question": "...", "decision": "...", "why": "...", "by": "planner" }
 *
 * Usage: node pr-sections.js --plan <plan.json> [--decisions <decisions.json>]
 * Prints markdown and exits 0, or exits 2 when the plan cannot be read.
 */
const fs = require('fs');

const norm = p => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');

/* Touch-set, affected flows, risk, how to verify. */
function impactMd(plan) {
  const p = plan || {};
  const im = p.impact || {};
  const L = ['## Impact', '', '**Touch-set**'];
  const touch = (p.touch_set || []).map(t => (typeof t === 'string' ? { path: t } : t || {})).filter(t => t.path);
  for (const t of touch) L.push(`- \`${norm(t.path)}\`${t.kind ? ` (${t.kind})` : ''}${t.why ? ` — ${t.why}` : ''}`);
  if (!touch.length) L.push('- (none predicted)');
  L.push('', '**Affected flows**');
  const flows = im.affected_flows || [];
  for (const f of flows) L.push(`- ${f}`);
  if (!flows.length) L.push('- (none named by the planner)');
  L.push('', '**Risk**');
  const risks = [...(im.risk ? [im.risk] : []), ...(p.risks || [])];
  for (const r of risks) L.push(`- ${r}`);
  if (!risks.length) L.push('- low: no risks named by the planner');
  for (const m of p.migrations || []) L.push(`- migration on \`${m.table}\`: ${m.change}${m.reversible === false ? ' (**irreversible**)' : ''}`);
  L.push('', '**How to verify**');
  const verify = im.verify || [];
  for (const v of verify) L.push(`- ${v}`);
  if (!verify.length) for (const t of p.test_plan || []) L.push(`- ${t.criterion ? `${t.criterion}: ` : ''}${t.test || ''}${t.asserts ? ` asserts ${t.asserts}` : ''}`);
  if (!verify.length && !(p.test_plan || []).length) L.push('- (see the tests in this PR)');
  return L.join('\n');
}

/* Every question the run decided on its own, with the reasoning. */
function decisionsMd(plan, extra) {
  const all = [...(((plan || {}).decisions) || []), ...(extra || [])].filter(d => d && (d.question || d.decision));
  const L = ['## Decisions made', ''];
  if (!all.length) { L.push('None: the ticket left nothing open.'); return L.join('\n'); }
  L.push('Open questions this run decided itself instead of stopping to ask. Check these first.', '');
  all.forEach((d, i) => {
    L.push(`${i + 1}. **${d.question || 'Unstated question'}**${d.by ? ` _(${d.by})_` : ''}`);
    L.push(`   Decision: ${d.decision || '(none recorded)'}`);
    if (d.why) L.push(`   Why: ${d.why}`);
  });
  return L.join('\n');
}

function sections(plan, extra) { return `${impactMd(plan)}\n\n${decisionsMd(plan, extra)}`; }

module.exports = { impactMd, decisionsMd, sections };

if (require.main === module) {
  const args = process.argv.slice(2);
  const argOf = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
  let plan, extra = [];
  try { plan = JSON.parse(fs.readFileSync(argOf('--plan'), 'utf8')); } catch (e) { process.stderr.write(`pr-sections: cannot read --plan: ${e.message}\n`); process.exit(2); }
  if (argOf('--decisions')) { try { extra = JSON.parse(fs.readFileSync(argOf('--decisions'), 'utf8')) || []; } catch { extra = []; } }
  process.stdout.write(sections(plan, Array.isArray(extra) ? extra : []) + '\n');
}
