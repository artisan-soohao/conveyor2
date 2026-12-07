'use strict';
/*
 * Desktop notifications without dependencies: a Windows toast through
 * PowerShell, osascript on macOS, notify-send on Linux. Best effort: a missing
 * notifier never fails a run. CONVEYOR2_NO_NOTIFY=1 turns it off.
 */
const { spawnSync } = require('child_process');

const TITLES = {
  pr_opened: 'PR opened',
  needs_help: 'needs help (draft PR)',
  needs_detail: 'needs more detail',
  plan_rejected: 'plan needs a human',
  env_failed: 'environment problem',
  waiting_plan_approval: 'plan ready for approval',
  blocked: 'stopped',
  interrupted: 'interrupted',
};

const xml = s => String(s).replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));

function message({ key, outcome }) {
  const title = `Conveyor: ${key} ${TITLES[outcome.status] || outcome.status}`;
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

module.exports = { runFinished, message, show };
