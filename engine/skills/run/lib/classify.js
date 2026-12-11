#!/usr/bin/env node
'use strict';
/*
 * Classify a ticket by plain rules over its text, before any model is asked.
 *
 * Same question and output shape as the conveyor-classify agent: does the
 * ticket carry acceptance criteria, a reproduction, or neither, and what blocks
 * it. Most tickets say so in a form a rule can read (an "Acceptance criteria"
 * section, Given/When/Then, numbered steps to reproduce with what happened).
 * When the rules cannot decide with confidence (a thin ticket whose criteria
 * have to be inferred, prose that only hints at a bug), the output says
 * `decided: false` and the run asks the haiku agent instead.
 *
 * Usage:
 *   node classify.js <ticket.txt> [--meta <ticket-meta.json>]
 *
 * ticket.txt: as ticket-direct.js (jira-direct.js renderTicket) writes it, or the run skill in
 * the same layout: "KEY: summary", header lines ("Parent: KB-40 \"...\" (Status)",
 * "Link: is blocked by KB-12 \"...\" (Done)", ...), then "Description:" and optionally
 * "Comments:". Plain text (a text task: summary on the first line, the rest below) works too.
 * Only the summary and the description are classified; comments are not the ticket's goal.
 * ticket-meta.json (optional, overrides the header): { "parent": "KB-40" | null,
 *   "links": [ { "key": "KB-12", "relation": "is blocked by", "status": "In Progress", "category": "indeterminate" } ] }
 *   relation is the link's wording from this ticket's side; category is Jira's
 *   status category key (new | indeterminate | done) when known.
 *
 * Prints { decided, shape, confidence, blocked_by, blockers_done, parent_key,
 * missing, inferred_criteria, reasoning, source: "rules" }. Exit 0 decided, 3 not.
 */
const fs = require('fs');

const KEY = /\b([A-Z][A-Z0-9]+-\d+)\b/g;
const DONE = /^(done|closed|resolved|released|complete(d)?|fixed|cancel+ed|won'?t (do|fix)|duplicate)$/i;

function isDone(link) {
  if (!link) return false;
  if (link.category && String(link.category).toLowerCase() === 'done') return true;
  return DONE.test(String(link.status || '').trim());
}

/* Lines that start a list item: "- x", "* x", "1. x", "1) x", "AC1: x", "AC 2 - x". */
const ITEM = /^\s*(?:[-*•]\s+|\d+[.)]\s+|#\s+|AC\s*\d+\s*[:.)-]\s*|\[[ x]\]\s+)(.+)$/i;
const AC_HEAD = /^(acceptance criteria|acceptance criterion|acceptance|ac|ac'?s|definition of done|dod|success criteria|done when|expected outcome|requirements?)$/i;
const REPRO_HEAD = /^(steps to reproduce|steps to repro|repro(duction)?( steps)?|to reproduce|how to reproduce|steps)$/i;
const ACTUAL = /^(actual( result| behaviou?r)?|what happens|current behaviou?r|observed( behaviou?r)?|result)$/i;
const EXPECTED = /^(expected( result| behaviou?r)?|what should happen|should)$/i;

const KNOWN = n => AC_HEAD.test(n) || REPRO_HEAD.test(n) || ACTUAL.test(n) || EXPECTED.test(n);

/*
 * Split the text into sections at heading lines: a known heading ("Acceptance
 * criteria", "Steps to reproduce", "Expected", "Actual", with or without a
 * colon, markdown # or bold; "Expected: x" carries its first line) or any
 * markdown heading. Text before the first heading is the body section.
 */
function sections(lines) {
  const out = [{ head: null, lines: [] }];
  for (const l of lines) {
    const md = /^\s*(#{1,6}|h\d\.)\s+/i.test(l);
    const t = l.trim().replace(/^(#{1,6}|h\d\.)\s*/i, '').replace(/\*\*|__/g, '').trim();
    const colon = /^([^:]{1,40}):\s*(.*)$/.exec(t);
    const name = (colon ? colon[1] : t).trim();
    const rest = colon ? colon[2].trim() : '';
    if (name && KNOWN(name) && (colon || md || words(t) <= 4)) out.push({ head: name, lines: rest ? [rest] : [] });
    else if (md) out.push({ head: name, lines: [] });
    else out[out.length - 1].lines.push(l);
  }
  return out;
}

const items = ls => ls.map(l => ITEM.exec(l)).filter(Boolean).map(m => m[1].trim()).filter(t => t.length > 2);
const words = s => (String(s).match(/[A-Za-z0-9]+/g) || []).length;

function gherkin(text) {
  // Line form (Scenario / Given / When / Then on their own lines) or one sentence carrying all three.
  const lineForm = /^\s*(?:[-*]\s*)?(?:scenario[^\n]*\n[\s\S]*?)?given\b[^\n]*\n(?:[\s\S]*?\n)?\s*(?:[-*]\s*)?(?:and\s+)?when\b[^\n]*\n(?:[\s\S]*?\n)?\s*(?:[-*]\s*)?then\b/im;
  const sentence = /\bgiven\b[^.;\n]{3,300}?\bwhen\b[^.;\n]{3,300}?\bthen\b[^.;\n]{3,}/i;
  return lineForm.test(text) || sentence.test(text);
}

function blockers(text, meta) {
  const links = Array.isArray(meta.links) ? meta.links : [];
  const byKey = new Map();
  for (const l of links) {
    if (!l || !l.key) continue;
    const rel = String(l.relation || l.type || '').toLowerCase();
    if (/is blocked by|blocked by|depends on|requires/.test(rel)) byKey.set(l.key, l);
  }
  // Prose: "blocked by KB-51", "blocked until KB-51 lands", "depends on KB-51", "waiting on KB-51", "after KB-51 is merged".
  const prose = /\b(?:blocked\s+(?:by|until|on)|depends\s+on|dependent\s+on|waiting\s+(?:on|for)|requires|needs)\s+((?:[A-Z][A-Z0-9]+-\d+(?:\s*(?:,|and|&)\s*)?)+)/gi;
  let m;
  while ((m = prose.exec(text))) for (const k of m[1].match(KEY) || []) if (!byKey.has(k)) byKey.set(k, { key: k, relation: 'prose' });
  // A key named in prose whose link says it is done counts as done.
  const all = new Map(links.filter(l => l && l.key).map(l => [l.key, l]));
  const open = [], done = [];
  for (const [k, l] of byKey) (isDone(all.get(k) || l) ? done : open).push(k);
  return { open, done };
}

/* The launcher's layout: header lines, "Description:", "Comments:". null if the text is not in it. */
function structured(raw) {
  const d = raw.search(/^Description:[ \t]*$/m);
  if (d < 0) return null;
  const lines = raw.slice(0, d).split('\n');
  const summary = (lines[0] || '').replace(/^[A-Z][A-Z0-9]+-\d+:\s*/, '').trim();
  let rest = raw.slice(d).replace(/^Description:[ \t]*\n?/, '');
  const c = rest.search(/^Comments:[ \t]*$/m);
  if (c >= 0) rest = rest.slice(0, c);
  rest = rest.trim() === '(none)' ? '' : rest;
  const ref = /([A-Z][A-Z0-9]+-\d+)(?:\s+"[^"\n]*")?(?:\s+\(([^)\n]+)\))?\s*$/;
  let parent = null;
  const links = [];
  for (const l of lines.slice(1)) {
    let m;
    if ((m = /^Parent:\s*(.*)$/.exec(l)) && (m = ref.exec(m[1]))) parent = m[1];
    else if ((m = /^Link:\s*(.+?)\s+([A-Z][A-Z0-9]+-\d+)(?:\s+"[^"\n]*")?(?:\s+\(([^)\n]+)\))?\s*$/.exec(l))) links.push({ key: m[2], relation: m[1], status: m[3] || null });
  }
  return { summary, body: rest, header: lines.slice(1).join('\n'), parent, links };
}

function classify(text, meta = {}) {
  const raw = String(text || '').replace(/\r\n?/g, '\n');
  const st = structured(raw);
  let summary, bodyLines;
  if (st) { summary = st.summary; bodyLines = st.body.split('\n'); }
  else {
    const lines = raw.split('\n');
    const first = lines.findIndex(l => l.trim());
    summary = first >= 0 ? lines[first].trim() : '';
    bodyLines = first >= 0 ? lines.slice(first + 1) : [];
  }
  const body = bodyLines.join('\n').trim();
  const secs = sections(bodyLines);
  const m = { parent: meta.parent !== undefined ? meta.parent : st ? st.parent : null, links: Array.isArray(meta.links) ? meta.links : st ? st.links : [] };
  const { open, done } = blockers(st ? `${summary}\n${body}` : raw, m);
  const parent = m.parent || null;
  const base = { blocked_by: open, blockers_done: done, parent_key: parent, missing: [], inferred_criteria: [], source: 'rules' };
  const out = (decided, shape, confidence, reasoning, extra = {}) => ({ decided, shape, confidence, ...base, ...extra, reasoning });

  // 1. An acceptance-criteria section with at least one item or line.
  const acSec = secs.find(s => s.head && AC_HEAD.test(s.head));
  if (acSec) {
    const its = items(acSec.lines);
    const prose = acSec.lines.map(l => l.trim()).filter(l => l && words(l) >= 4);
    if (its.length || prose.length) return out(true, 'has_ac', 'high', `an "${acSec.head}" section with ${its.length || prose.length} criteria`);
  }
  // AC1: / AC 2 - lines anywhere.
  const acLines = bodyLines.filter(l => /^\s*(?:[-*]\s*)?AC\s*\d+\s*[:.)-]\s*\S/i.test(l)).length;
  if (acLines) return out(true, 'has_ac', 'high', `${acLines} numbered AC lines`);
  // 2. Given / When / Then.
  if (gherkin(body)) return out(true, 'has_ac', 'high', 'Given/When/Then criteria');
  // 3. A reproduction: numbered steps (under a steps heading or not) and what happened or should have.
  const stepSec = secs.find(s => s.head && REPRO_HEAD.test(s.head));
  const numbered = bodyLines.filter(l => /^\s*\d+[.)]\s+\S/.test(l)).length;
  const steps = stepSec ? items(stepSec.lines).length : numbered;
  const actual = secs.some(s => s.head && ACTUAL.test(s.head) && s.lines.join(' ').trim()) || /\b(actual(ly)?|instead|error|exception|500|crash(es|ed)?|fails?|failed|throws?|blank page|nothing happens)\b/i.test(body);
  const expected = secs.some(s => s.head && EXPECTED.test(s.head) && s.lines.join(' ').trim()) || /\bexpected\b|\bshould (have )?(be|show|return|display|load|work)/i.test(body);
  if (steps >= 2 && (stepSec || actual || expected) && (actual || expected)) {
    return out(true, 'has_repro', 'high', `${steps} steps to reproduce with ${[actual && 'what happened', expected && 'what should happen'].filter(Boolean).join(' and ')}`);
  }
  // 4. Nothing but a title: no goal stated at all.
  if (!body) {
    return out(true, 'neither', 'high', 'the ticket has a title and no description', {
      missing: [`a description of what "${summary || 'this ticket'}" should change, and how someone would check it is done`],
    });
  }
  // Anything else (a thin ticket with a goal, prose that only hints at a bug): the agent decides and infers criteria.
  return out(false, null, 'low', 'no acceptance-criteria section, Given/When/Then or numbered reproduction to read; the classify agent decides');
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const file = argv[0];
  if (!file) { process.stderr.write('usage: classify.js <ticket.txt> [--meta <ticket-meta.json>]\n'); process.exit(1); }
  const mi = argv.indexOf('--meta');
  let meta = {};
  if (mi >= 0 && argv[mi + 1]) { try { meta = JSON.parse(fs.readFileSync(argv[mi + 1], 'utf8')) || {}; } catch { meta = {}; } }
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { process.stderr.write(`classify: cannot read ${file}: ${e.message}\n`); process.exit(1); }
  const r = classify(text, meta);
  process.stdout.write(JSON.stringify(r, null, 2) + '\n');
  process.exit(r.decided ? 0 : 3);
}

module.exports = { classify, isDone };
