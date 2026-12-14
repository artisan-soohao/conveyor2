#!/usr/bin/env node
'use strict';
/*
 * User settings that apply to every run, live: <home>/settings.json
 * (~/.conveyor2/settings.json). Written by the Conveyor pane's switches (through
 * this file's CLI) and read fresh by a run every time it needs one, so a change
 * reaches runs already in flight, not only the next one.
 *
 *   { "review": false,                          // every project
 *     "projects": { "<slug>": { "review": true } } }  // a project's own, when set
 *
 * CLI:
 *   node settings.js review [<project-slug>]           prints on|off; exit 0 on, 3 off
 *   node settings.js set review on|off [<project-slug>] writes it, prints the settings
 *   node settings.js show                              prints the settings
 */
const path = require('path');
const { home, readJson, writeJson } = require('./common');

const file = () => path.join(home(), 'settings.json');
const read = () => { const s = readJson(file(), {}); return s && typeof s === 'object' ? s : {}; };

/* true/false from a setting value; undefined when unset or unreadable. */
function flag(v) {
  if (typeof v === 'boolean') return v;
  if (v && typeof v === 'object' && typeof v.enabled === 'boolean') return v.enabled;
  if (v === 'on') return true;
  if (v === 'off') return false;
  return undefined;
}

/* Is the review stage on for this project right now? On unless switched off. */
function reviewEnabled(project) {
  const s = read();
  const own = project && s.projects && s.projects[project] ? flag(s.projects[project].review) : undefined;
  if (own !== undefined) return own;
  const all = flag(s.review);
  return all === undefined ? true : all;
}

function setReview(on, project) {
  const s = read();
  if (project) {
    s.projects = s.projects || {};
    s.projects[project] = { ...(s.projects[project] || {}), review: !!on };
  } else s.review = !!on;
  s.updated_at = new Date().toISOString();
  writeJson(file(), s);
  return s;
}

module.exports = { file, read, reviewEnabled, setReview };

if (require.main === module) {
  const [cmd, a, b, c] = process.argv.slice(2);
  if (cmd === 'review') {
    const on = reviewEnabled(a);
    console.log(on ? 'on' : 'off');
    process.exit(on ? 0 : 3);
  } else if (cmd === 'set' && a === 'review' && (b === 'on' || b === 'off')) {
    console.log(JSON.stringify(setReview(b === 'on', c)));
  } else if (cmd === 'show') {
    console.log(JSON.stringify(read()));
  } else {
    console.error('usage: settings.js review [<project>] | set review on|off [<project>] | show');
    process.exit(2);
  }
}
