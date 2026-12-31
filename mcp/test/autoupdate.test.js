#!/usr/bin/env node
'use strict';
/* The user-driven update (autoupdate.js): what the panel shows, and when the Update button may install. No network. */
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-update-'));
process.env.CONVEYOR2_HOME = HOME;
process.env.CONVEYOR2_NO_NOTIFY = '1';
const au = require('../autoupdate');

let failed = 0;
const check = (ok, name, extra) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !extra ? '' : `  ${extra}`}`); if (!ok) failed++; };
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const FILE = path.join(HOME, 'update.json');
const put = s => fs.writeFileSync(FILE, JSON.stringify(s));
const now = Date.now();

console.log('\nautoupdate: status');
check(au.status({}, now) === 'current', 'nothing recorded: current');
check(au.status({ installed_sha: A, available_sha: A }, now) === 'current', 'installed is the newest: current');
check(au.status({ installed_sha: A, available_sha: B }, now) === 'available', 'a newer main: available');
check(au.status({ available_sha: B }, now) === 'available', 'installed sha unknown (hand install): available');
check(au.status({ installed_sha: A, available_sha: B, installing_at: now - 1000 }, now) === 'installing', 'installer running: installing');
check(au.status({ installed_sha: A, available_sha: B, installing_at: now - au.LOCK_MS - 1 }, now) === 'available', 'a stale installer lock expires');
check(au.status({ installed_sha: B, available_sha: B, updated_at: now - 10, loaded_at: now - 100 }, now) === 'restart', 'installed after the server started: restart');
check(au.status({ installed_sha: B, available_sha: B, updated_at: now - 100, loaded_at: now - 10 }, now) === 'current', 'server started after the install: current');

console.log('\nautoupdate: decide');
check(au.decide({ state: {}, remote: null, now, runActive: false }) === 'skip', 'no remote: skip');
check(au.decide({ state: { installed_sha: B }, remote: B, now, runActive: false }) === 'skip', 'already installed: skip');
check(au.decide({ state: { installed_sha: A }, remote: B, now, runActive: true }) === 'skip', 'a run is active: skip');
check(au.decide({ state: { installed_sha: A }, remote: B, now, runActive: false }) === 'install', 'newer and idle: install');

console.log('\nautoupdate: startInstall (the Update button)');
{
  const spawned = [];
  put({ installed_sha: A, available_sha: B });
  const r = au.startInstall({ runActive: () => false, remote: () => B, spawnInstaller: sha => spawned.push(sha) });
  check(r.started && r.sha === B && spawned.join() === B, 'starts the installer for the newest main', JSON.stringify(r));
  check(au.status(au.read(), Date.now()) === 'installing', 'and the panel then shows installing');

  const again = au.startInstall({ runActive: () => false, remote: () => B, spawnInstaller: sha => spawned.push(sha) });
  check(!again.started && /already installing/.test(again.reason) && spawned.length === 1, 'a second press while installing starts nothing', JSON.stringify(again));
}
{
  const spawned = [];
  put({ installed_sha: A, available_sha: B });
  const r = au.startInstall({ runActive: () => true, remote: () => B, spawnInstaller: sha => spawned.push(sha) });
  check(!r.started && /run is active/.test(r.reason) && !spawned.length, 'refuses while a run is active, saying why', JSON.stringify(r));
}
{
  const spawned = [];
  put({ installed_sha: A, available_sha: B });
  const r = au.startInstall({ runActive: () => false, remote: () => null, spawnInstaller: sha => spawned.push(sha) });
  check(r.started && r.sha === B, 'offline: installs the sha the last check found', JSON.stringify(r));
}
{
  put({ installed_sha: B, available_sha: B });
  const r = au.startInstall({ runActive: () => false, remote: () => B, spawnInstaller: () => { throw new Error('must not spawn'); } });
  check(!r.started && /up to date/.test(r.reason), 'up to date: nothing to install', JSON.stringify(r));
}
{
  put({ installed_sha: B, available_sha: B, checked_at: 5 });
  const r = au.startInstall({ runActive: () => false, remote: () => null, spawnInstaller: () => { throw new Error('must not spawn'); } });
  check(!r.started && /Could not reach/.test(r.reason) && au.read().checked_at === 5, 'offline on the last commit seen: says it could not check, not that it is up to date', JSON.stringify(r));
}
{
  put({ installed_sha: A, available_sha: A, last_error: 'Could not reach the update repository.' });
  const spawned = [];
  const r = au.startInstall({ runActive: () => false, remote: () => B, spawnInstaller: sha => spawned.push(sha) });
  check(r.started && spawned.join() === B && !au.read().last_error, 'a commit nobody had seen yet is found and installed in one press', JSON.stringify(r));
}

console.log('\nautoupdate: server start');
{
  process.env.CONVEYOR2_NO_AUTOUPDATE = '1'; // no network in tests
  put({ installed_sha: B, available_sha: B, updated_at: now - 5000, loaded_at: now - 60000 });
  check(au.status(au.read(), Date.now()) === 'restart', 'before the restart: restart prompt');
  au.onServerStart();
  const s = au.read();
  check(s.runner && s.runner.node === process.execPath && /autoupdate\.js$/.test(s.runner.script), 'records how the panel runs the updater', JSON.stringify(s.runner));
  check(s.loaded_sha === B && au.status(s, Date.now()) === 'current', 'after the restart: the prompt clears', JSON.stringify(s));
}

console.log('\nautoupdate: install prefix (update replaces the copy Claude loads)');
check(au.installPrefix('C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@artisan\\conveyor2-mcp', 'win32') === 'C:\\Users\\u\\AppData\\Roaming\\npm', 'windows global install: its own prefix, not the current npm\'s');
check(au.installPrefix('/usr/local/lib/node_modules/@artisan/conveyor2-mcp', 'linux') === '/usr/local', 'posix global install: prefix above lib');
check(au.installPrefix('/home/u/.nvm/versions/node/v22/lib/node_modules/@artisan/conveyor2-mcp', 'darwin') === '/home/u/.nvm/versions/node/v22', 'version-manager prefix kept');
check(au.installPrefix('C:\\Users\\u\\conveyor2', 'win32') === null, 'git checkout: no prefix (npm decides)');
check(au.installPrefix('/home/u/proj/node_modules/@artisan/conveyor2-mcp', 'linux') === null, 'local (non-global) install: no prefix');

fs.rmSync(HOME, { recursive: true, force: true });
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
