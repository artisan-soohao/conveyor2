'use strict';
/*
 * Desktop notifications without dependencies: a Windows toast through
 * PowerShell, osascript on macOS, notify-send on Linux. Best effort: a missing
 * notifier never fails a run. CONVEYOR2_NO_NOTIFY=1 turns it off.
 */
const { spawn, spawnSync } = require('child_process');

const TITLES = {
  pr_opened: 'PR opened',
  needs_help: 'needs help (no PR)',
  needs_detail: 'needs more detail',
  plan_rejected: 'plan needs a human',
  env_failed: 'environment problem',
  waiting_plan_approval: 'plan ready for approval',
  blocked: 'stopped',
  interrupted: 'interrupted',
};

const xml = s => String(s).replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));

function message({ key, outcome }) {
  const title = `Conveyor: ${key} ${outcome.conflicts && outcome.status === 'needs_help' ? 'merge conflicts need a person' : TITLES[outcome.status] || outcome.status}${outcome.status === 'pr_opened' && outcome.open_items ? ' (open items)' : ''}`;
  const body = [outcome.summary, outcome.pr_url].filter(Boolean).join('\n').slice(0, 250);
  return { title, body, url: outcome.pr_url || null };
}

function show({ title, body, url }) {
  if (process.platform === 'win32') {
    const launch = url ? ` activationType="protocol" launch="${xml(url)}"` : '';
    const toast = `<toast${launch}><visual><binding template="ToastGeneric"><text>${xml(title)}</text><text>${xml(body)}</text></binding></visual></toast>`;
    const ps = [
      '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
      '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null',
      '$x = New-Object Windows.Data.Xml.Dom.XmlDocument',
      `$x.LoadXml('${toast.replace(/'/g, "''")}')`,
      "$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
      '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($x))',
    ].join('; ');
    return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 15000 }).status === 0;
  }
  if (process.platform === 'darwin') {
    const s = v => JSON.stringify(String(v));
    return spawnSync('osascript', ['-e', `display notification ${s(body)} with title ${s(title)}`], { timeout: 15000 }).status === 0;
  }
  return spawnSync('notify-send', [title, body], { timeout: 15000 }).status === 0;
}

function runFinished({ key, outcome, enabled = true }) {
  if (!enabled || process.env.CONVEYOR2_NO_NOTIFY === '1') return false;
  try { return show(message({ key, outcome })); } catch { return false; }
}

/*
 * notify.on_pr: a shell command run once when a run ends with a PR (a Teams
 * or Slack poster, say). It gets the details in CONVEYOR_* variables, never on
 * the command line, so nothing needs quoting. Best effort and time-limited: a
 * failing hook is recorded but never fails the run. On the time limit the
 * whole process tree is killed (on Windows, killing only cmd.exe would leave
 * the hook's own program running). Resolves to null when nothing ran.
 * {home} (your home folder) and {engine} (Conveyor's engine folder) are filled
 * in, so a committed config can name a per-user script on any machine:
 * node "{home}/.conveyor2/teams-notify/notify.js".
 */
function prHook({ command, run, outcome, cwd, timeoutMs = 30000 }) {
  if (!command || !outcome || !outcome.pr_url) return Promise.resolve(null);
  command = String(command)
    .replace(/\{home\}/g, require('os').homedir().replace(/\\/g, '/'))
    .replace(/\{engine\}/g, require('path').resolve(__dirname, '..', 'engine').replace(/\\/g, '/'));
  const env = {
    ...process.env,
    CONVEYOR_KEY: run.key || run.id || '',
    CONVEYOR_RUN_ID: run.id || '',
    CONVEYOR_PR_URL: outcome.pr_url,
    CONVEYOR_STATUS: outcome.status || '',
    CONVEYOR_SUMMARY: String(outcome.summary || '').slice(0, 1000),
    CONVEYOR_REPO: run.repo || '',
    CONVEYOR_PROJECT: run.project || '',
    CONVEYOR_BRANCH: run.branch || '',
  };
  return new Promise((resolve) => {
    let child, timedOut = false, output = '';
    const done = (res) => { clearTimeout(timer); resolve(res); };
    try {
      // detached off Windows: the hook leads its own process group, so the time limit ends all of it.
      child = spawn(command, { shell: true, cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    } catch (e) { return resolve({ ran: false, code: null, error: e.message }); }
    const keep = (d) => { output = (output + d).slice(-2000); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      else try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { } }
    }, timeoutMs);
    child.on('error', (e) => done({ ran: false, code: null, error: e.message }));
    child.on('close', (code) => {
      if (timedOut) return done({ ran: true, code, error: `stopped after ${Math.round(timeoutMs / 1000)}s` });
      done({ ran: true, code, error: code === 0 ? null : (output.trim().slice(-300) || `exit ${code}`) });
    });
  });
}

module.exports = { runFinished, prHook, message, show };
