'use strict';
/*
 * conveyor_init: work out a project's .conveyor/config.yml from the repo itself,
 * take any answers the user gave, write it, and say what was guessed and what
 * still needs a human answer.
 */
const fs = require('fs');
const path = require('path');
const { git, which } = require('../engine/lib/common');
const standards = require('../engine/lib/standards');
const config = require('../engine/lib/config');

const exists = (...p) => fs.existsSync(path.join(...p));
const readText = (...p) => { try { return fs.readFileSync(path.join(...p), 'utf8'); } catch { return ''; } };
// Where a tool is installed, or null. Tests replace it to control what is "installed".
let findTool = name => which(name);

// The FVM pin of a Flutter app folder: { file, version }, version '' when unreadable; null when not pinned.
function fvmPin(dir) {
  for (const [file, key] of [['.fvmrc', 'flutter'], [path.join('.fvm', 'fvm_config.json'), 'flutterSdkVersion']]) {
    if (!fs.existsSync(path.join(dir, file))) continue;
    let version = '';
    try { version = String(JSON.parse(readText(dir, file))[key] || ''); } catch { /* pinned, version unknown */ }
    return { file: file.replace(/\\/g, '/'), version };
  }
  return null;
}

function detect(repo) {
  const guessed = [], questions = [];
  const remoteUrl = git(['remote', 'get-url', 'origin'], repo, { allowFail: true }) || '';
  const provider = /github/i.test(remoteUrl) ? 'github' : /gitlab/i.test(remoteUrl) ? 'gitlab' : null;
  if (provider) guessed.push(`scm.provider: ${provider} (from the origin remote)`);
  else questions.push('Is this project on GitHub or GitLab? (set scm.provider)');

  let base = (git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], repo, { allowFail: true }) || '').replace(/^origin\//, '');
  const remoteBranches = (git(['branch', '-r', '--format=%(refname:short)'], repo, { allowFail: true }) || '')
    .split('\n').map(s => s.trim().replace(/^origin\//, '')).filter(b => b && b !== 'HEAD' && b !== 'origin');
  if (!base) base = ['main', 'master', 'develop'].find(b => remoteBranches.includes(b)) || '';
  if (base) guessed.push(`scm.base: ${base} (the remote's default branch)`);
  else questions.push('Which branch should tasks start from and PRs target? (set scm.base)');
  const protectedB = Array.from(new Set([base, ...remoteBranches.filter(b => /^(main|master|develop|dev|production|prod|staging|release)([-_/].*)?$/i.test(b) || /^(production|dev)_/i.test(b))].filter(Boolean)));

  // Where the app lives: the root, or a single subfolder holding the manifest.
  const manifests = ['composer.json', 'package.json', 'go.mod', 'pubspec.yaml', 'pyproject.toml', 'requirements.txt', 'Gemfile', 'Cargo.toml'];
  let app = '.';
  if (!manifests.some(m => exists(repo, m))) {
    const sub = fs.readdirSync(repo, { withFileTypes: true }).filter(d => d.isDirectory() && !d.name.startsWith('.'))
      .find(d => manifests.some(m => exists(repo, d.name, m)));
    if (sub) { app = sub.name; guessed.push(`app folder: ${app}/`); }
  }
  const inApp = (...p) => path.join(repo, app, ...p);
  const cd = app === '.' ? '' : `cd ${app} && `;

  let testCmd = null, filter = null, setup = [], lockfiles = [], stack = 'unknown';
  if (fs.existsSync(inApp('artisan'))) { stack = 'laravel'; testCmd = 'php artisan test'; }
  else if (fs.existsSync(inApp('composer.json'))) { stack = 'php'; testCmd = 'vendor/bin/phpunit'; }
  if (fs.existsSync(inApp('composer.lock'))) { setup.push(`${cd}composer install --no-interaction --no-progress`); lockfiles.push(path.posix.join(app, 'composer.lock')); }
  if (fs.existsSync(inApp('package.json'))) {
    const pkg = JSON.parse(readText(repo, app, 'package.json') || '{}');
    const pm = fs.existsSync(inApp('pnpm-lock.yaml')) ? 'pnpm' : fs.existsSync(inApp('yarn.lock')) ? 'yarn' : 'npm';
    const lock = { pnpm: 'pnpm-lock.yaml', yarn: 'yarn.lock', npm: 'package-lock.json' }[pm];
    if (fs.existsSync(inApp(lock))) {
      setup.push(`${cd}${{ pnpm: 'pnpm install --frozen-lockfile', yarn: 'yarn install --frozen-lockfile', npm: 'npm ci' }[pm]}`);
      lockfiles.push(path.posix.join(app, lock));
    }
    if (!testCmd && pkg.scripts && pkg.scripts.test && !/no test specified/.test(pkg.scripts.test)) { stack = 'node'; testCmd = `${pm} test`; }
  }
  if (!testCmd && fs.existsSync(inApp('go.mod'))) { stack = 'go'; testCmd = 'go test ./...'; setup.push(`${cd}go mod download`); lockfiles.push(path.posix.join(app, 'go.sum')); }
  if (!testCmd && fs.existsSync(inApp('pubspec.yaml'))) {
    // Flutter app/package (depends on the flutter SDK), or plain Dart. A project pinned with FVM
    // (.fvmrc, or the older .fvm/fvm_config.json) runs its own Flutter version through `fvm`,
    // but only where fvm is installed: otherwise every setup and test command would fail.
    const isFlutter = /^\s*flutter:\s*\r?\n\s+sdk:\s*flutter\b/m.test(readText(repo, app, 'pubspec.yaml'));
    const pin = isFlutter ? fvmPin(path.join(repo, app)) : null;
    const fvm = !!pin && !!findTool('fvm');
    const tool = isFlutter ? `${fvm ? 'fvm ' : ''}flutter` : 'dart';
    const version = pin && pin.version ? `Flutter ${pin.version}` : 'a Flutter version';
    stack = isFlutter ? 'flutter' : 'dart';
    testCmd = `${tool} test`;
    // One named test, for the review engine's own runs. Double quotes work in sh and cmd alike.
    filter = '--plain-name "{name}"';
    setup.push(`${cd}${tool} pub get`);
    if (fs.existsSync(inApp('pubspec.lock'))) lockfiles.push(path.posix.join(app, 'pubspec.lock'));
    if (fvm) guessed.push(`${version} pinned with FVM (${pin.file}): commands run through \`fvm flutter\``);
    else if (pin) {
      guessed.push(`${pin.file} pins ${version}, but fvm is not installed: commands use the flutter on PATH`);
      questions.push(`${pin.file} pins ${version}, but fvm is not installed, so runs use whatever \`flutter\` is on PATH. Install fvm and run conveyor_init again (overwrite: true) to use the pinned version, or keep the flutter on PATH.`);
    }
    if (!fs.existsSync(inApp('test'))) questions.push(`No ${app === '.' ? '' : `${app}/`}test/ folder: \`${testCmd}\` has nothing to run. Add tests, or set stages.test.command.`);
  }
  if (!testCmd && (fs.existsSync(inApp('pyproject.toml')) || fs.existsSync(inApp('requirements.txt')))) { stack = 'python'; testCmd = 'pytest'; }
  const probe = { laravel: 'php vendor/bin/phpunit --list-tests', php: 'php vendor/bin/phpunit --list-tests', go: 'go test -run ^$ ./...', python: 'pytest --collect-only -q' }[stack] || testCmd;
  if (testCmd) guessed.push(`test probe (doctor runs it): ${probe}`);
  if (testCmd) guessed.push(`test command: ${testCmd}${app !== '.' ? ` (run from ${app}/)` : ''}`);
  else questions.push('How do you run the test suite? (set stages.test.command)');
  if (setup.length) guessed.push(`slot setup: ${setup.join('; ')}`);
  // Dependencies already installed in your checkout are copied into each slot first (each OS's
  // fast copy), so setup only has to catch up instead of downloading everything again.
  const mirror = ['vendor', 'node_modules'].map(d => path.posix.join(app, d)).filter(d => exists(repo, d));
  if (mirror.length) guessed.push(`slot mirror (copied from your checkout before setup): ${mirror.join(', ')}`);

  // Each slot gets a copy of your .env, with its own database if the tests use one.
  const envRel = [path.posix.join(app, '.env'), '.env'].find(p => exists(repo, p));
  const copy = envRel ? [envRel] : [];
  let envSet = null;
  if (envRel) {
    const envText = readText(repo, envRel);
    const db = (envText.match(/^DB_DATABASE\s*=\s*"?([^"\r\n]*)"?/m) || [])[1];
    const phpunit = (readText(repo, app, 'phpunit.xml') + readText(repo, app, 'phpunit.xml.dist')).replace(/<!--[\s\S]*?-->/g, '');
    const sqliteMemory = /DB_CONNECTION"\s+value="sqlite"/.test(phpunit) && /DB_DATABASE"\s+value=":memory:"/.test(phpunit);
    const testingEnv = exists(repo, app, '.env.testing');
    if (db && !sqliteMemory && !testingEnv) {
      envSet = { file: envRel, set: { DB_DATABASE: `${db}_slot{n}` } };
      guessed.push(`each slot uses its own database: ${db}_slot1, ${db}_slot2, ...`);
      questions.push(`Create the slot databases (${db}_slot1, ${db}_slot2) or point DB_DATABASE somewhere else, so tests never touch "${db}".`);
    } else if (sqliteMemory) guessed.push('tests use SQLite in memory, so slots need no database of their own');
    else if (testingEnv) guessed.push('tests use .env.testing; check it does not point at your dev database');
  }
  return { provider, base, protected: protectedB, app, stack, testCmd, filter, probe, setup, mirror, lockfiles, copy, envSet, guessed, questions };
}

const q = v => (v === null || v === undefined ? 'null' : /^[A-Za-z0-9_./-]+$/.test(String(v)) && !/^(true|false|null|\d+)$/.test(String(v)) ? String(v) : JSON.stringify(String(v)));
const list = a => `[${(a || []).map(q).join(', ')}]`;

function toYaml(c) {
  const L = [];
  L.push('# Conveyor 2 project config. Commit this file.');
  L.push('# Written by conveyor_init; edit anything it guessed wrong.');
  L.push('version: 2', '');
  L.push('tracker:', `  provider: ${c.tracker}          # jira, or none (tasks given as text)`);
  if (c.tracker === 'jira') {
    L.push('  states:                 # Jira transition names; leave null to skip a transition');
    L.push('    claimed: "In Progress"', '    pr_open: "In Review"', '    needs_human: null');
  }
  L.push('', 'scm:', `  provider: ${q(c.provider || 'github')}`, '  remote: origin', `  base: ${q(c.base)}               # tasks start here; PRs target it`);
  L.push(`  protected: ${list(c.protected)}   # a run can never push to these`);
  L.push(`  branch_template: ${q(c.branchTemplate)}`, '  pr:', `    target: ${q(c.base)}`, '    reviewers: []');
  L.push('', 'workspace:', '  provider: slots          # or script, to hand slots to your own pool script', '  slots:');
  L.push(`    count: ${c.slots}                 # how many tasks can run at once`);
  L.push(`    copy: ${list(c.copy)}       # copied from your checkout into each new slot`);
  L.push(`    mirror: ${list(c.mirror || [])}     # folders copied from your checkout before setup (robocopy / APFS clone / rsync)`);
  if (c.envSet) {
    L.push('    env:', `      file: ${q(c.envSet.file)}`, '      set:');
    for (const [k, v] of Object.entries(c.envSet.set)) L.push(`        ${k}: ${q(v)}`);
  }
  if (c.setup.length) {
    L.push('    setup:                  # run when a slot is created, and again when a lockfile changes');
    for (const s of c.setup) L.push(`      - ${q(s)}`);
  } else L.push('    setup: []               # commands to install dependencies in a new slot');
  L.push(`    lockfiles: ${list(c.lockfiles)}`);
  L.push('    prepare: []             # run on every claim, on the task branch: e.g. create + migrate the slot DB');
  L.push('', 'stages:', '  plan:', `    approval: ${c.planApproval}         # auto, or gated (wait for conveyor_approve_plan); scheduled runs are always auto`);
  L.push('  implement:', '    skill: null             # a skill with your coding standards; one for the whole team: .claude/skills/project-standards');
  L.push('  review:', '    skill: null             # a skill with your review standards, if you have one', '    max_fix_loops: 2');
  L.push('  test:', `    command: ${q(c.testCmd)}`, `    cwd: ${q(c.app)}`, ...(c.filter ? [`    filter: ${q(c.filter)}     # runs one named test ({name}); the review checks a goal's own test itself`] : []), ...(c.probe ? [`    probe: ${q(c.probe)}     # conveyor_doctor runs this to prove the tests start`] : []), '    infra_signatures: []    # regexes that mean "environment broken", not "test failed"');
  L.push('', 'notify:', '  desktop: true', '  tracker_comment: true', '');
  return L.join('\n');
}

function init({ repo, answers = {}, overwrite = false }) {
  const p = config.configPath(repo);
  if (fs.existsSync(p) && !overwrite) {
    const cfg = config.load(repo);
    return { written: false, path: p, exists: true, problems: config.problems(cfg),
      message: 'This project already has a .conveyor/config.yml. Pass overwrite: true to regenerate it.' };
  }
  const d = detect(repo);
  const a = answers || {};
  const c = {
    tracker: a.tracker || 'none',
    provider: a.scm_provider || d.provider,
    base: a.base || d.base,
    protected: Array.from(new Set([...(d.protected || []), ...(a.protected || []), a.base].filter(Boolean))),
    branchTemplate: a.branch_template || 'conveyor/{task}',
    slots: a.slots || 3,
    copy: a.copy || d.copy,
    envSet: a.no_slot_database ? null : d.envSet,
    setup: a.setup || d.setup,
    mirror: a.mirror || d.mirror,
    lockfiles: d.lockfiles,
    planApproval: a.plan_approval || 'auto',
    testCmd: a.test_command || d.testCmd,
    probe: a.test_probe || (a.test_command && a.test_command !== d.testCmd ? a.test_command : d.probe),
    // The detected filter belongs to the detected command: a different test command drops it.
    filter: a.test_filter || (a.test_command && a.test_command !== d.testCmd ? null : d.filter),
    app: a.test_cwd || d.app,
  };
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, toYaml(c));
  const gi = path.join(repo, '.gitignore');
  const giText = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
  if (!/^\.conveyor\/STOP$/m.test(giText)) fs.writeFileSync(gi, giText.replace(/\n?$/, '\n') + '.conveyor/STOP\n');
  const cfg = config.load(repo);
  const answered = Object.keys(a);
  return {
    written: true, path: p, stack: d.stack, guessed: d.guessed, answers: a,
    questions: d.questions.filter(x => !answered.some(k => x.includes(k) || x.includes(k.replace('_', '.')))),
    problems: config.problems(cfg),
    suggest: standards.check(cfg, repo).filter(s => s.level === 'warn').map(s => `${s.detail}. Suggestion: ${s.fix}.`),
    next: 'Review the file, commit .conveyor/config.yml, then run conveyor_doctor.',
  };
}

module.exports = { init, detect, toYaml, fvmPin, _setFindTool: f => { findTool = f; } };
