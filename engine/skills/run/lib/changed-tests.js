#!/usr/bin/env node
/*
 * The test command narrowed to the test files this branch changed (added, modified or renamed
 * since the merge-base and still present at HEAD). The suite stage runs only these.
 *
 *   node changed-tests.js --repo <slot> --base <ref> --command "<stages.test.command>" [--cwd <stages.test.cwd>]
 *
 * Prints JSON { files: [...], command: "<command> <files>" | null }. command is null when the
 * diff changes no test file: there is nothing to run.
 */
'use strict';
const path = require('path');
const { spawnSync } = require('child_process');

const IS_TEST_PATH = /(^|[\\/])(tests?|spec|__tests__|integration_test)[\\/]|[._-](test|spec)\.[a-z]+$|Test\.php$/i;
const quote = f => (/^[\w./@:+-]+$/.test(f) ? f : `"${f.replace(/(["\\$`])/g, '\\$1')}"`);

function changedTests({ repo, base, command, cwd = '.' }) {
  const g = a => spawnSync('git', a, { cwd: repo, encoding: 'utf8' });
  const mb = g(['merge-base', 'HEAD', base]);
  const from = mb.status === 0 ? mb.stdout.trim() : base;
  const d = g(['diff', '--name-only', '--diff-filter=AMR', from, 'HEAD']);
  if (d.status !== 0) throw new Error(`git diff failed: ${(d.stderr || '').trim()}`);
  const root = path.resolve(repo, cwd);
  const files = d.stdout.split('\n').filter(f => f && IS_TEST_PATH.test(f))
    .map(f => path.relative(root, path.resolve(repo, f)).replace(/\\/g, '/'))
    .filter(f => f && !f.startsWith('..'));
  return { files, command: files.length ? `${command} ${files.map(quote).join(' ')}` : null };
}

if (require.main === module) {
  const a = {}; const v = process.argv.slice(2);
  for (let i = 0; i < v.length; i += 2) a[v[i].replace(/^--/, '')] = v[i + 1];
  if (!a.repo || !a.base || !a.command) { process.stderr.write('usage: changed-tests.js --repo <dir> --base <ref> --command "<cmd>" [--cwd <dir>]\n'); process.exit(2); }
  process.stdout.write(JSON.stringify(changedTests(a)) + '\n');
}
module.exports = { changedTests, IS_TEST_PATH };
