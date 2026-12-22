import { expect, test } from 'claude-code/testing'

import { HEARTBEAT_STALE_MS, UPDATE_LOCK_MS, browserCommand, installedLabel, lostReason, outcomeLabel, prName, reviewOn, settingsScript, slotStatus, updateStatus } from './register'

const PANE = {
  plugin: 'conveyor-panel',
  component: 'Pane',
  requestId: 'conveyor-runs',
  props: {
    title: 'Conveyor',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const ROOT = 'C:/Users/me/.conveyor2/runs'
const P = `${ROOT}/shop-1`
const LOG = '[launcher] start\n[12:05:03] session started (model m)\n[12:05:04] Skill: conveyor2:run\n[12:05:05] Bash: git status\n[12:05:09] Read: a.blade.php\n'

const FILES: Record<string, string> = {
  [`${P}/run-a/run.json`]: JSON.stringify({ id: 'run-a', key: 'KB-783', branch: 'agmo/kb-783', repo: 'C:/repo', state: 'running', started_at: '2026-12-09T04:04:56Z' }),
  [`${P}/run-a/journal.json`]: JSON.stringify({ stage: 'IMPLEMENT', workspace: { slot: 'slot-1' } }),
  [`${P}/run-a/claude.log`]: LOG,
  [`${P}/run-b/run.json`]: JSON.stringify({ id: 'run-b', key: 'KB-900', branch: 'agmo/kb-900', repo: 'C:/repo', state: 'finished', started_at: '2026-12-09T03:00:00Z', outcome: { status: 'waiting_plan_approval', summary: 'plan posted' } }),
  [`${P}/run-b/journal.json`]: JSON.stringify({ stage: 'PLAN_GATE', plan: { summary: 'Add a banner', steps: ['edit index.blade.php'] } }),
  [`${P}/run-b/claude.log`]: '',
  [`${P}/run-c/run.json`]: JSON.stringify({ id: 'run-c', key: 'KB-700', branch: 'agmo/kb-700', repo: 'C:/repo', state: 'finished', started_at: '2026-12-08T03:00:00Z', finished_at: '2026-12-08T04:00:00Z', outcome: { status: 'env_failed', summary: 'vendor copy timed out' } }),
}
// run-a's launcher is alive (fresh heartbeat). run-d's was killed: still `running` in run.json, heartbeat long stale.
FILES[`${P}/run-a/launcher.alive`] = 'x'
FILES[`${P}/run-d/run.json`] = JSON.stringify({ id: 'run-d', key: 'KB-418', branch: 'agmo/kb-418', repo: 'C:/repo', state: 'running', launcher_pid: 29760, started_at: '2026-12-07T14:40:16Z' })
FILES[`${P}/run-d/journal.json`] = JSON.stringify({ stage: 'REVIEW', workspace: { slot: 'slot-4' } })
FILES[`${P}/run-d/launcher.alive`] = 'x'
const MTIME: Record<string, () => number> = { [`${P}/run-a/launcher.alive`]: () => Date.now(), [`${P}/run-d/launcher.alive`]: () => Date.parse('2026-12-07T15:10:00Z') }
const SL = 'C:/Users/me/.conveyor2/slots/shop-1'
FILES[`${P}/run-c/resolved-config.json`] = JSON.stringify({ workspace: { slots: { count: 4 } } })
FILES[`${SL}/state.json`] = JSON.stringify({ slots: {
  'slot-1': { status: 'claimed', task: 'KB-783', branch: 'agmo/kb-783', run_dir: `${P}/run-a`, claimed_at: '2026-12-09T04:05:00Z' },
  'slot-2': { status: 'claimed', task: 'KB-900', branch: 'agmo/kb-900', run_dir: `${P}/run-b`, claimed_at: '2026-12-09T03:01:00Z' },
  'slot-3': { status: 'claimed', task: 'KB-700', branch: 'agmo/kb-700', run_dir: `${P}/run-c`, claimed_at: '2026-12-08T03:01:00Z' },
  'slot-4': { status: 'claimed', task: 'KB-418', branch: 'agmo/kb-418', run_dir: `${P}/run-d`, claimed_at: '2026-12-07T14:41:00Z' },
  'slot-5': { status: 'free', last_task: 'KB-1' },
} })
const DIRS: Record<string, string[]> = { [ROOT]: ['shop-1'], [P]: ['run-a', 'run-b', 'run-c', 'run-d', 'tickets'], 'C:/Users/me/.conveyor2/slots': ['shop-1'] }

const norm = (p: string) => p.replace(/\\/g, '/')

function fakeDisk(on: any, approved: string[] = [], uiOpen: (...a: any[]) => any = () => ({ value: { isPlaced: true } })) {
  on('env.get', (_: any, e: any) => ({ value: e.name === 'USERPROFILE' ? 'C:/Users/me' : undefined }))
  on('fs.exists', (_: any, e: any) => ({ value: norm(e.path) in DIRS || norm(e.path) in FILES }))
  on('fs.list', (_: any, e: any) => ({
    value: (DIRS[norm(e.path)] || []).map(name => ({ name, kind: 'dir', size: 0, mtimeMs: 0, isLink: false })),
  }))
  on('fs.read', (_: any, e: any) => {
    if (!(norm(e.path) in FILES)) throw new Error('ENOENT')
    const text = FILES[norm(e.path)] ?? ''
    return { value: e.offset !== undefined ? text.slice(e.offset, e.offset + (e.length ?? text.length)) : text }
  })
  on('fs.stat', (_: any, e: any) => {
    if (!(norm(e.path) in FILES)) throw new Error('ENOENT')
    const m = MTIME[norm(e.path)]
    return { value: { kind: 'file', size: (FILES[norm(e.path)] || '').length, mtimeMs: m ? m() : 0, isLink: false, version: 1 } }
  })
  on('command.register', () => ({ value: { command: 'conveyor' } }))
  on('ui.open', uiOpen)
  on('clock.every', () => ({ value: undefined }))
  on('mcp.call', (_: any, e: any) => {
    approved.push(e.args?.run_id ?? e.tool)
    return { value: { content: [{ type: 'text', text: 'Plan approved. KB-900 continues.' }], isError: false } }
  })
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
}

test('the pane shows a running run with its stage and latest actions', async ($, on) => {
  fakeDisk(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'conveyor', args: '' } as any)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /^KB-783/ }))?.text).toBe('KB-783')
    expect(await ui.find({ type: 'Text', text: /slot-1/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /▸ Build/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /✓ Plan/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /Read: a\.blade\.php/ })).toBeTruthy()
    // only the last three log lines unless expanded
    expect(await ui.find({ type: 'Text', text: /session started/ })).toBeFalsy()
    expect(await ui.find({ type: 'Text', text: /vendor copy timed out/ })).toBeTruthy()
    await ui.unmount()
  }
})

test('the runs pane sums up each project\'s slots in one line', async ($, on) => {
  fakeDisk(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'conveyor', args: '' } as any)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^repo$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /1 of 5 free · 1 busy · 1 held · 2 stuck/ })).toBeTruthy()
  expect(await ui.find({ type: 'Button', text: /^All slots$/ } as any)).toBeTruthy()
  await ui.unmount()
})

test('/conveyor-slots opens a pane with every slot of every project', async ($, on) => {
  fakeDisk(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'conveyor-slots', args: '' } as any)

  const ui = await $.ui.mount({ ...PANE, requestId: 'conveyor-slots', props: { ...PANE.props, title: 'Conveyor slots' }, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /1 project · 1 of 5 slots free/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^repo$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /1 of 5 free/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /slot-1 · KB-783 · IMPLEMENT/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^Busy$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^Held$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^Stuck$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^Free$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /was not released/ })).toBeTruthy()
  await ui.unmount()
})

test('slotStatus tells busy, held and stuck slots apart', async () => {
  expect(slotStatus({ status: 'free' }, null).status).toBe('free')
  expect(slotStatus({ status: 'claimed' }, { state: 'running' }).status).toBe('busy')
  expect(slotStatus({ status: 'claimed' }, { state: 'finished', outcome: { status: 'waiting_plan_approval' } }).status).toBe('held')
  expect(slotStatus({ status: 'claimed' }, { state: 'interrupted' }).status).toBe('stale')
  expect(slotStatus({ status: 'claimed' }, null).status).toBe('stale')
})

test('lostReason: a run whose launcher stopped reporting is over; a live or recent one is not', async () => {
  const now = Date.parse('2026-12-12T02:00:00Z')
  const run = { state: 'running', started_at: '2026-12-12T01:00:00Z' }
  expect(lostReason(run, now - 30000, 120, now)).toBe(null)
  expect(lostReason(run, now - HEARTBEAT_STALE_MS - 1000, 120, now)).toMatch(/launcher stopped .* without recording an outcome/)
  expect(lostReason({ ...run, state: 'finished' }, now - 86400000, 120, now)).toBe(null)
  // launched before heartbeats: only past its hard limit (plus a margin) is it certainly over
  expect(lostReason(run, null, 120, now)).toBe(null)
  expect(lostReason({ ...run, started_at: '2026-12-11T14:40:16Z' }, null, 120, now)).toMatch(/Past its 120-minute limit/)
})

test('a run whose launcher died shows as interrupted at its last stage, and its slot as stuck, not busy', async ($, on) => {
  const writes: string[] = []
  fakeDisk(on, writes)
  on('fs.write', (_: any, e: any) => { writes.push(e.path); return { value: undefined } })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'conveyor', args: '' } as any)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^KB-783/ }))?.text).toBe('KB-783')
  expect(await ui.find({ type: 'Text', text: /launcher stopped .* without recording an outcome/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /▸ Review/ })).toBeFalsy()
  await ui.unmount()

  await $.command.run({ command: 'conveyor-slots', args: '' } as any)
  const slots = await $.ui.mount({ ...PANE, requestId: 'conveyor-slots', props: { ...PANE.props, title: 'Conveyor slots' }, surface: 'desktop' })
  expect(await slots.find({ type: 'Text', text: /slot-4 · KB-418 · IMPLEMENT|slot-4 · KB-418 · REVIEW/ })).toBeFalsy()
  expect(await slots.find({ type: 'Text', text: /was interrupted \(interrupted\) but the slot was not released/ })).toBeTruthy()
  await slots.unmount()
  expect(writes).toEqual([])
})

test('the pane is read-only: a waiting plan can be read, not approved, and nothing is written', async ($, on) => {
  const writes: string[] = []
  fakeDisk(on, writes)
  on('fs.write', (_: any, e: any) => { writes.push(e.path); return { value: undefined } })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'conveyor', args: '' } as any)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Plan ready/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /Approve it from a chat/ })).toBeTruthy()
  expect(await ui.find({ type: 'Button', text: /Approve/ } as any)).toBeFalsy()
  expect(await ui.find({ type: 'Button', text: /^Stop$/ } as any)).toBeFalsy()
  await ui.press({ type: 'Button', key: 'plan-run-b' } as any)
  expect(await ui.find({ type: 'Text', text: /Add a banner/ })).toBeTruthy()
  expect(writes).toEqual([])
  await ui.unmount()
})

test('the pane opens once the desktop app attaches, after a no-surface open at session start', async ($, on) => {
  let attached = false
  const opens: boolean[] = []
  fakeDisk(on, [], () => {
    opens.push(attached)
    if (!attached) throw new Error('no-surface: no surface is attached')
    return { value: { isPlaced: true } }
  })
  on('session.attach', (_: any, e: any) => { attached = true; return { clientId: e.clientId } })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' } as any)
  expect(opens).toEqual([false, true])
})

test('a Refresh button re-reads runs and slots on demand and writes nothing', async ($, on) => {
  const writes: string[] = []
  fakeDisk(on, writes)
  on('fs.write', (_: any, e: any) => { writes.push(e.path); return { value: undefined } })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'conveyor', args: '' } as any)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Button', text: /^Refresh$/ } as any)).toBeTruthy()
  await ui.press({ type: 'Button', key: 'refresh' } as any)
  expect(await ui.find({ type: 'Text', text: /checked \d\d:\d\d:\d\d/ })).toBeTruthy()
  expect(writes).toEqual([])
  await ui.unmount()
})

const UPD = 'C:/Users/me/.conveyor2/update.json'
const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const RUNNER = { node: 'C:/node/node.exe', script: 'C:/npm/conveyor2-mcp/mcp/autoupdate.js' }

test('updateStatus: installing, then restart, then available, else current', async () => {
  const now = 1_000_000_000
  expect(updateStatus({}, now)).toBe('current')
  expect(updateStatus({ installed_sha: A, available_sha: A }, now)).toBe('current')
  expect(updateStatus({ installed_sha: A, available_sha: B }, now)).toBe('available')
  // an installed sha nobody recorded (a hand install) cannot be confirmed current
  expect(updateStatus({ available_sha: B }, now)).toBe('available')
  expect(updateStatus({ installed_sha: A, available_sha: B, installing_at: now - 1000 }, now)).toBe('installing')
  // a lock left by a dead installer expires
  expect(updateStatus({ installed_sha: A, available_sha: B, installing_at: now - UPDATE_LOCK_MS - 1 }, now)).toBe('available')
  expect(updateStatus({ installed_sha: B, available_sha: B, updated_at: now - 10, loaded_at: now - 100 }, now)).toBe('restart')
  expect(updateStatus({ installed_sha: B, available_sha: B, updated_at: now - 100, loaded_at: now - 10 }, now)).toBe('current')
})

test('installedLabel: the version when recorded, else the short hash', async () => {
  expect(installedLabel({ installedVersion: '2.2.0', installedSha: A })).toBe('v2.2.0')
  expect(installedLabel({ installedVersion: null, installedSha: A })).toBe('aaaaaaa')
  expect(installedLabel({ installedVersion: null, installedSha: null })).toBe('unknown')
})

test('an available update shows an Update button that starts the installer the server recorded', async ($, on) => {
  const ran: string[][] = []
  const toasts: string[] = []
  FILES[UPD] = JSON.stringify({ installed_sha: A, available_sha: B, checked_at: Date.now(), runner: RUNNER })
  try {
    fakeDisk(on)
    on('process.run', (_: any, e: any) => {
      ran.push([...e.argv])
      FILES[UPD] = JSON.stringify({ installed_sha: A, available_sha: B, installing_at: Date.now(), runner: RUNNER })
      return { value: { exitCode: 0, stdout: JSON.stringify({ started: true, sha: B }) + '\n', stderr: '' } }
    })
    on('ui.toast', (_: any, e: any) => { toasts.push(e.text); return { value: undefined } })
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    await $.command.run({ command: 'conveyor', args: '' } as any)

    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    expect(await ui.find({ type: 'Text', text: /Conveyor aaaaaaa · update available/ })).toBeTruthy()
    await ui.press({ type: 'Button', key: 'update-install' } as any)
    expect(ran).toEqual([[RUNNER.node, RUNNER.script, 'install']])
    expect(toasts.some(t => /Installing Conveyor update…/.test(t))).toBe(true)
    expect(await ui.find({ type: 'Text', text: /Installing Conveyor update…/ })).toBeTruthy()
    expect(await ui.find({ type: 'Button', key: 'update-install' } as any)).toBeFalsy()
    await ui.unmount()
  } finally { delete FILES[UPD] }
})

test('after an install the pane asks for a restart', async ($, on) => {
  const now = Date.now()
  FILES[UPD] = JSON.stringify({ installed_sha: B, installed_version: '2.3.0', available_sha: B, updated_at: now - 1000, loaded_at: now - 60000, runner: RUNNER })
  try {
    fakeDisk(on)
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    await $.command.run({ command: 'conveyor', args: '' } as any)
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    expect(await ui.find({ type: 'Text', text: /Conveyor v2\.3\.0 installed/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /Restart to load it/ })).toBeTruthy()
    expect(await ui.find({ type: 'Button', key: 'update-install' } as any)).toBeFalsy()
    await ui.unmount()
  } finally { delete FILES[UPD] }
})

test('up to date: a quiet line with a Check button', async ($, on) => {
  FILES[UPD] = JSON.stringify({ installed_sha: A, installed_version: '2.2.0', available_sha: A, checked_at: Date.now(), runner: RUNNER })
  try {
    fakeDisk(on)
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    await $.command.run({ command: 'conveyor', args: '' } as any)
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    expect(await ui.find({ type: 'Text', text: /Conveyor v2\.2\.0 · up to date · checked \d\d:\d\d/ })).toBeTruthy()
    expect(await ui.find({ type: 'Button', key: 'update-check' } as any)).toBeTruthy()
    await ui.unmount()
  } finally { delete FILES[UPD] }
})

test('review switch: on unless settings.json switches it off', () => {
  expect(reviewOn(null)).toBe(true)
  expect(reviewOn({})).toBe(true)
  expect(reviewOn({ review: false })).toBe(false)
  expect(reviewOn({ review: { enabled: false } })).toBe(false)
  expect(reviewOn({ review: true })).toBe(true)
})

test('the settings CLI sits beside the updater in the package', () => {
  expect(settingsScript('C:\\npm\\node_modules\\@artisan\\conveyor2-mcp\\mcp\\autoupdate.js'))
    .toBe('C:/npm/node_modules/@artisan/conveyor2-mcp/engine/lib/settings.js')
})

test('outcomeLabel, prName and browserCommand', () => {
  expect(outcomeLabel('needs_help')).toBe('Needs help')
  expect(outcomeLabel('some_new_state')).toBe('Some new state')
  expect(prName('https://gitlab.com/a/b/-/merge_requests/12')).toEqual({ kind: 'MR', ref: 'MR !12' })
  expect(prName('https://github.com/a/b/pull/7')).toEqual({ kind: 'PR', ref: 'PR #7' })
  const url = 'https://github.com/a/b/pull/7?x=1&y=2'
  expect(browserCommand(url, 'windows')).toEqual(['rundll32.exe', 'url.dll,FileProtocolHandler', url])
  expect(browserCommand(url, 'macos')).toEqual(['open', url])
  expect(browserCommand(url, 'linux')).toEqual(['xdg-open', url])
  expect(browserCommand('file:///C:/Windows/system32/calc.exe', 'windows')).toBe(null)
  expect(browserCommand('--help', 'linux')).toBe(null)
})

const RECENT_MR = 'https://gitlab.com/a/shop/-/merge_requests/12'

/* Adds finished runs to the fake disk; returns what takes them off again. */
function addRuns(runs: [id: string, key: string, started: string, outcome: any][]) {
  for (const [id, key, started, outcome] of runs) {
    FILES[`${P}/${id}/run.json`] = JSON.stringify({ id, key, repo: 'C:/code/shop', state: 'finished', started_at: started, finished_at: started, outcome })
    DIRS[P]!.push(id)
  }
  return () => {
    for (const [id] of runs) delete FILES[`${P}/${id}/run.json`]
    DIRS[P] = DIRS[P]!.filter(d => !runs.some(([id]) => id === d))
  }
}

test('Recent: grouped, one row per ticket however often it was retried', async ($, on) => {
  const removeRuns = addRuns([
    ['run-e', 'KB-1', '2026-12-10T05:00:00Z', { status: 'pr_opened', summary: 'cart fixed', pr_url: RECENT_MR }],
    // with run-e, more runs than the list has rows
    ...[0, 1, 2, 3, 4].map((i): [string, string, string, any] => [`run-f${i}`, 'KB-1', `2026-12-10T04:0${i}:00Z`, { status: 'interrupted', summary: `crash ${i}` }]),
    // the newest try failed; the PR an earlier one opened stays reachable
    ['run-g', 'KB-2', '2026-12-10T03:00:00Z', { status: 'needs_help', summary: 'stuck' }],
    ['run-h', 'KB-2', '2026-12-10T02:00:00Z', { status: 'pr_opened', summary: 'first go', pr_url: 'https://github.com/a/shop/pull/7' }],
  ])
  try {
    fakeDisk(on)
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    await $.command.run({ command: 'conveyor', args: '' } as any)

    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    expect(await ui.find({ type: 'Text', text: /^Pull requests · 2$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^No pull request · 2$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^shop · .* ago · 6 tries$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /crash/ })).toBeFalsy()
    expect(await ui.find({ type: 'Text', text: /^Needs help$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /vendor copy timed out/ })).toBeTruthy()
    expect(await ui.find({ type: 'Button', key: 'open-pr-run-g' } as any)).toBeTruthy()
    expect(await ui.find({ type: 'Button', key: 'open-pr-run-c' } as any)).toBeFalsy()
    await ui.unmount()
  } finally { removeRuns() }
})

test('Recent: the Open MR button opens the MR in the default browser, and says so when it cannot', async ($, on) => {
  const removeRuns = addRuns([['run-e', 'KB-1', '2026-12-10T05:00:00Z', { status: 'pr_opened', summary: 'cart fixed', pr_url: RECENT_MR }]])
  const ran: string[][] = []
  const toasts: string[] = []
  let exitCode = 0
  try {
    fakeDisk(on)
    on('session.info', () => ({ value: { platform: 'windows' } }) as any)
    on('process.run', (_: any, e: any) => { ran.push([...e.argv]); return { value: { exitCode, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } } })
    on('ui.toast', (_: any, e: any) => { toasts.push(e.text); return { value: undefined } })
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    await $.command.run({ command: 'conveyor', args: '' } as any)

    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await ui.press({ type: 'Button', key: 'open-pr-run-e' } as any)
    expect(ran).toEqual([['rundll32.exe', 'url.dll,FileProtocolHandler', RECENT_MR]])
    expect(toasts).toEqual([])
    exitCode = 1
    await ui.press({ type: 'Button', key: 'open-pr-run-e' } as any)
    expect(toasts.some(t => t.includes(RECENT_MR))).toBe(true)
    await ui.unmount()
  } finally { removeRuns() }
})
