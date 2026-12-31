import { expect, test } from 'claude-code/testing'

import { HEARTBEAT_STALE_MS, UPDATE_LOCK_MS, browserCommand, dayText, lostReason, outcomeLabel, pageOf, prName, reviewOn, settingsScript, slotStatus, stuckCause, ticketTitle, updateStatus } from './register'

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

/* For tests that press and look many times: the usual 5 s runs out when the computer is busy. */
const SLOW = { timeoutMs: 15000 }

/* Every Text of a drawn tree, in order: one look at the pane instead of a lookup per text. */
const kidsOf = (n: any): any[] => [n?.children ?? n?.props?.children].flat(Infinity).filter(c => c != null && typeof c !== 'boolean')
const textOf = (n: any): string => typeof n === 'object' ? kidsOf(n).map(textOf).join('') : String(n)
const textsOf = (n: any): string[] => typeof n !== 'object' ? [] : n.type === 'Text' ? [textOf(n)] : kidsOf(n).flatMap(textsOf)

/* One look at a mounted pane: its texts, and any element by key. */
const look = async (ui: any) => {
  const tree = await ui.drawn()
  return { texts: textsOf(tree), node: (key: string) => nodeOf(tree, key) }
}

/* The element with this key in a drawn tree, props and all. */
const nodeOf = (n: any, key: string): any => n?.props?.key === key || n?.key === key ? n
  : [n?.props?.children, n?.children].flat(Infinity).reduce((hit: any, c: any) => hit ?? (c && typeof c === 'object' ? nodeOf(c, key) : undefined), undefined)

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

test('the pane shows a running run with its stage and latest actions', SLOW, async ($, on) => {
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
    // a run that ended without a PR is counted, and shown on demand
    expect(await ui.find({ type: 'Button', key: 'no-pr' } as any)).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /vendor copy timed out/ })).toBeFalsy()
    await ui.press({ type: 'Button', key: 'no-pr' } as any)
    expect(await ui.find({ type: 'Text', text: /vendor copy timed out/ })).toBeTruthy()
    await ui.press({ type: 'Button', key: 'no-pr' } as any)
    await ui.unmount()
  }
})

test('the runs pane sums up each project\'s PRs and slots in one line', async ($, on) => {
  fakeDisk(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'conveyor', args: '' } as any)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Button', text: /^▸ repo$/ } as any)).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^No PRs yet · 1 busy · 1 held · 2 stuck$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Button', text: /^All slots$/ } as any)).toBeFalsy()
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
  expect((await ui.findAll({ type: 'Text', text: /^Root cause$/ })).length).toBe(2)
  await ui.unmount()
})

test('/conveyor-slots lists stuck slots first and free ones last', async ($, on) => {
  fakeDisk(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'conveyor-slots', args: '' } as any)

  const ui = await $.ui.mount({ ...PANE, requestId: 'conveyor-slots', props: { ...PANE.props, title: 'Conveyor slots' }, surface: 'desktop' })
  const order = textsOf(await ui.drawn()).filter(t => /^(Busy|Held|Stuck|Free)$/.test(t))
  expect(order).toEqual(['Stuck', 'Stuck', 'Held', 'Busy', 'Free'])
  await ui.unmount()
})

test('a stuck slot has a line at the top that opens its project, where its slots show', async ($, on) => {
  fakeDisk(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'conveyor', args: '' } as any)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const closed = textsOf(await ui.drawn())
  expect(closed).toContain('2 slots stuck · KB-700, KB-418')
  expect(closed).not.toContain('Slots')
  await ui.press({ type: 'Button', key: 'see-why-repo' } as any)
  const tree = await ui.drawn()
  const opened = textsOf(tree)
  expect(opened).toContain('Root cause')
  expect(opened).toContain('●●●●● 1 free · 1 busy · 1 held · 2 stuck')
  expect(opened).toContain('slot-1 · KB-783 · Build') // at work: named, with its step
  expect(opened).toContain('Waiting for approval')
  expect(nodeOf(tree, 'see-why-repo').props.label).toBe('Close')
  await ui.press({ type: 'Button', key: 'see-why-repo' } as any)
  expect(textsOf(await ui.drawn())).not.toContain('Root cause')
  await ui.unmount()
})

test('no line shows at the top while no slot is stuck', async ($, on) => {
  const state = FILES[`${SL}/state.json`]!
  FILES[`${SL}/state.json`] = JSON.stringify({ slots: { 'slot-1': JSON.parse(state).slots['slot-1'], 'slot-5': { status: 'free' } } })
  try {
    fakeDisk(on)
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    await $.command.run({ command: 'conveyor', args: '' } as any)
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    const tree = await ui.drawn()
    expect(nodeOf(tree, 'project-repo')).toBeTruthy()
    expect(nodeOf(tree, 'see-why-repo')).toBeFalsy()
    expect(textsOf(tree).some(t => /stuck/.test(t))).toBe(false)
    await ui.unmount()
  } finally { FILES[`${SL}/state.json`] = state }
})

test('a stuck slot shows its root cause inside its opened project', async ($, on) => {
  fakeDisk(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'conveyor', args: '' } as any)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const causes = async () => (await ui.findAll({ type: 'Text', text: /^Root cause$/ })).length
  expect(await causes()).toBe(0)
  await ui.press({ type: 'Button', key: 'project-repo' } as any)
  expect(await causes()).toBe(2) // slot-3's setup failed, slot-4's run died; the busy and held slots have none
  expect(await ui.find({ type: 'Text', text: /^slot-3 · KB-700$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^Setup failed/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^Interrupted · at the Review step/ })).toBeTruthy()
  await ui.unmount()
})

test('stuckCause says what stopped the run, or what blocks the slot, and what to do', async () => {
  const now = Date.parse('2026-12-31T00:00:00Z')
  const help = stuckCause('KB-817', { state: 'finished', finished_at: '2026-12-21T10:56:34Z', slot_note: 'kept slot-3 (needs_help: work may be in it)', outcome: { status: 'needs_help', summary: 'no MR opened: GitLab timed out' } }, 'NEEDS_HELP', now)
  expect(help).toEqual({ why: 'no MR opened: GitLab timed out', ended: 'Needs help · at the MR step', endedAt: '2026-12-21T10:56:34Z', next: 'Finish what is left, then ask Claude to free the slot.' })
  // a run that ended well, whose slot holds work: the slot's reason, not the run's
  const dirty = stuckCause('KB-1', { state: 'finished', slot_note: 'kept slot-1: it has 2 commit(s) not on the remote', outcome: { status: 'pr_opened', summary: 'PR is up' } }, 'SHIP', now)
  expect(dirty.why).toMatch(/could not be freed: it has 2 commit\(s\) not on the remote$/)
  expect(dirty.next).toMatch(/^Save or discard/)
  expect(stuckCause('KB-1', { state: 'finished', slot_note: 'could not free slot-1: EBUSY', outcome: { status: 'pr_opened' } }, null, now).next).toMatch(/^Fix that/)
  // a usage limit clears by itself, unless its restart time has passed
  const limit = (retry_after: string) => stuckCause('KB-2', { state: 'interrupted', outcome: { status: 'interrupted', reason: 'usage_limit', summary: 'stopped by the usage limit', retry_after } }, 'REVIEW', now).next
  expect(limit('2026-12-31T02:00:00Z')).toMatch(/^Nothing: it resumes by itself/)
  expect(limit('2026-12-30T02:00:00Z')).toMatch(/^Ask Claude to resume KB-2/)
  expect(stuckCause('KB-3', { state: 'interrupted', outcome: { status: 'interrupted', reason: 'stopped', summary: 'stopped by the STOP file' } }, null, now).next).toMatch(/^Delete the STOP file/)
  expect(stuckCause('KB-4', { state: 'interrupted' }, null, now).why).toBe('The run ended without saying why.')
  expect(stuckCause('KB-5', null, null, now).why).toMatch(/record .* is missing/)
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

test('a run whose launcher died shows as interrupted at its last stage, and its slot as stuck, not busy', SLOW, async ($, on) => {
  const writes: string[] = []
  fakeDisk(on, writes)
  on('fs.write', (_: any, e: any) => { writes.push(e.path); return { value: undefined } })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'conveyor', args: '' } as any)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^KB-783/ }))?.text).toBe('KB-783')
  await ui.press({ type: 'Button', key: 'no-pr' } as any)
  expect(await ui.find({ type: 'Text', text: /launcher stopped .* without recording an outcome/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /▸ Review/ })).toBeFalsy()
  await ui.unmount()

  await $.command.run({ command: 'conveyor-slots', args: '' } as any)
  const slots = await $.ui.mount({ ...PANE, requestId: 'conveyor-slots', props: { ...PANE.props, title: 'Conveyor slots' }, surface: 'desktop' })
  expect(await slots.find({ type: 'Text', text: /slot-4 · KB-418 · IMPLEMENT|slot-4 · KB-418 · REVIEW/ })).toBeFalsy()
  expect(await slots.find({ type: 'Text', text: /launcher stopped .* without recording an outcome/ })).toBeTruthy()
  expect(await slots.find({ type: 'Text', text: /^Ask Claude to resume KB-418/ })).toBeTruthy()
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

test('neither pane has a Refresh button: the poll keeps them current', async ($, on) => {
  fakeDisk(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'conveyor', args: '' } as any)
  for (const requestId of ['conveyor-runs', 'conveyor-slots']) {
    const ui = await $.ui.mount({ ...PANE, requestId, surface: 'desktop' } as any)
    expect(await ui.find({ type: 'Text', text: /checked \d\d:\d\d:\d\d/ })).toBeTruthy()
    expect(await ui.find({ type: 'Button', text: /Refresh/ } as any)).toBeFalsy()
    await ui.unmount()
  }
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
    expect(await ui.find({ type: 'Text', text: /Conveyor update available: bbbbbbb/ })).toBeTruthy()
    await ui.press({ type: 'Button', key: 'update-install' } as any)
    expect(ran).toEqual([[RUNNER.node, RUNNER.script, 'install']])
    expect(toasts.some(t => /Installing Conveyor bbbbbbb/.test(t))).toBe(true)
    expect(await ui.find({ type: 'Text', text: /Installing Conveyor bbbbbbb/ })).toBeTruthy()
    expect(await ui.find({ type: 'Button', key: 'update-install' } as any)).toBeFalsy()
    expect(await ui.find({ type: 'Button', text: /Check/ } as any)).toBeFalsy()
    await ui.unmount()
  } finally { delete FILES[UPD] }
})

test('after an install the pane asks for a restart', async ($, on) => {
  const now = Date.now()
  FILES[UPD] = JSON.stringify({ installed_sha: B, available_sha: B, updated_at: now - 1000, loaded_at: now - 60000, runner: RUNNER })
  try {
    fakeDisk(on)
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    await $.command.run({ command: 'conveyor', args: '' } as any)
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    expect(await ui.find({ type: 'Text', text: /Conveyor bbbbbbb installed/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /Restart to load it/ })).toBeTruthy()
    expect(await ui.find({ type: 'Button', key: 'update-install' } as any)).toBeFalsy()
    await ui.unmount()
  } finally { delete FILES[UPD] }
})

test('up to date: the same Update button checks, and says so when there is nothing newer', async ($, on) => {
  const ran: string[][] = []
  const toasts: string[] = []
  let answer: any = { started: false, reason: 'Already up to date.', sha: A }
  FILES[UPD] = JSON.stringify({ installed_sha: A, available_sha: A, checked_at: Date.now(), runner: RUNNER })
  try {
    fakeDisk(on)
    on('process.run', (_: any, e: any) => { ran.push([...e.argv]); return { value: { exitCode: 0, stdout: JSON.stringify(answer) + '\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } } })
    on('ui.toast', (_: any, e: any) => { toasts.push(e.text); return { value: undefined } })
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    await $.command.run({ command: 'conveyor', args: '' } as any)
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    expect(await ui.find({ type: 'Text', text: /Conveyor aaaaaaa · up to date/ })).toBeTruthy()
    expect(await ui.find({ type: 'Button', text: /Check/ } as any)).toBeFalsy()
    await ui.press({ type: 'Button', key: 'update-install' } as any)
    expect(ran).toEqual([[RUNNER.node, RUNNER.script, 'install']])
    expect(toasts).toEqual(['Conveyor is up to date.'])
    answer = { started: false, reason: 'Could not reach the update repository.', sha: A }
    await ui.press({ type: 'Button', key: 'update-install' } as any)
    expect(toasts[1]).toBe('Conveyor update not started: Could not reach the update repository.')
    await ui.unmount()
  } finally { delete FILES[UPD] }
})

test('reviewOn: a project\'s own setting, else the one for every project, else on', () => {
  expect(reviewOn(null, 'shop-1')).toBe(true)
  expect(reviewOn({}, 'shop-1')).toBe(true)
  expect(reviewOn({ review: false }, 'shop-1')).toBe(false)
  expect(reviewOn({ review: { enabled: false } }, 'shop-1')).toBe(false)
  expect(reviewOn({ review: 'off' }, 'shop-1')).toBe(false)
  const own = { review: false, projects: { 'shop-1': { review: true } } }
  expect(reviewOn(own, 'shop-1')).toBe(true)
  expect(reviewOn(own, 'admin-2')).toBe(false)
})

const SETTINGS = 'C:/Users/me/.conveyor2/settings.json'
const RUNS = 'C:/Users/me/.conveyor2/runs'

/* Two more projects on the fake disk: admin with two checkouts, and api with slots but no run yet. */
function addProjects() {
  for (const [dir, repo] of [['admin-aaaaaa', 'C:/Flock/admin'], ['admin-bbbbbb', 'C:/Herd/admin']]) {
    DIRS[RUNS]!.push(dir!)
    DIRS[`${RUNS}/${dir}`] = ['run-1']
    FILES[`${RUNS}/${dir}/run-1/run.json`] = JSON.stringify({ id: dir, key: `TM-${dir}`, repo, state: 'finished', started_at: '2026-12-01T00:00:00Z', finished_at: '2026-12-01T00:00:00Z', outcome: { status: 'needs_help' } })
    FILES[`${RUNS}/${dir}/run-1/resolved-config.json`] = JSON.stringify({ project: { slug: dir } })
  }
  DIRS['C:/Users/me/.conveyor2/slots']!.push('api-cccccc')
  FILES['C:/Users/me/.conveyor2/slots/api-cccccc/state.json'] = JSON.stringify({ slots: {} })
  return () => {
    for (const dir of ['admin-aaaaaa', 'admin-bbbbbb']) {
      delete DIRS[`${RUNS}/${dir}`]
      delete FILES[`${RUNS}/${dir}/run-1/run.json`]
      delete FILES[`${RUNS}/${dir}/run-1/resolved-config.json`]
    }
    DIRS[RUNS] = ['shop-1']
    DIRS['C:/Users/me/.conveyor2/slots'] = ['shop-1']
    delete FILES['C:/Users/me/.conveyor2/slots/api-cccccc/state.json']
    delete FILES[SETTINGS]
    delete FILES[UPD]
  }
}

test('Review shows only in an opened project, and one press changes that project alone, in all its checkouts', SLOW, async ($, on) => {
  const removeProjects = addProjects()
  FILES[UPD] = JSON.stringify({ installed_sha: A, available_sha: A, checked_at: Date.now(), runner: RUNNER })
  FILES[SETTINGS] = JSON.stringify({ review: false, projects: { 'shop-1': { review: true } } })
  const ran: string[][] = []
  const toasts: string[] = []
  let failsFor = ''
  try {
    fakeDisk(on)
    // stands in for `settings.js set review on|off <slug>`
    on('process.run', (_: any, e: any) => {
      ran.push([...e.argv])
      const [, , , , value, slug] = e.argv
      if (slug === failsFor) return { value: { exitCode: 1, stdout: '', stderr: 'disk full', isStdoutTruncated: false, isStderrTruncated: false } }
      const s = JSON.parse(FILES[SETTINGS]!)
      s.projects[slug] = { review: value === 'on' }
      FILES[SETTINGS] = JSON.stringify(s)
      return { value: { exitCode: 0, stdout: '{}', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    })
    on('ui.toast', (_: any, e: any) => { toasts.push(e.text); return { value: undefined } })
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    await $.command.run({ command: 'conveyor', args: '' } as any)

    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    const shows = async (project: string, label: string) => !!(await ui.find({ type: 'Button', key: `review-${project}`, text: new RegExp(`^Review: ${label}$`) } as any))
    const open = (project: string) => ui.press({ type: 'Button', key: `project-${project}` } as any)
    expect(await ui.find({ type: 'Button', text: /Review/ } as any)).toBeFalsy() // hidden until a project is opened
    await open('repo')
    expect(await shows('repo', 'on')).toBe(true) // its own setting
    await open('api')
    expect(await shows('api', 'off')).toBe(true) // slots, but no run yet
    expect(await shows('repo', 'on')).toBe(false) // one project open at a time
    await open('admin')
    expect(await shows('admin', 'off')).toBe(true) // no run of admin has a slot; the setting for every project applies

    await ui.press({ type: 'Button', key: 'review-admin' } as any)
    const script = 'C:/npm/conveyor2-mcp/engine/lib/settings.js'
    expect(ran).toEqual(['admin-aaaaaa', 'admin-bbbbbb'].map(slug => [RUNNER.node, script, 'set', 'review', 'on', slug]))
    expect(await shows('admin', 'on')).toBe(true)
    expect(JSON.parse(FILES[SETTINGS]!)).toEqual({ review: false, projects: { 'shop-1': { review: true }, 'admin-aaaaaa': { review: true }, 'admin-bbbbbb': { review: true } } })
    expect(toasts.some(t => /^Review on for admin/.test(t))).toBe(true)

    // one checkout fails to save: the switch shows what is on disk, not what was asked
    failsFor = 'admin-bbbbbb'
    await ui.press({ type: 'Button', key: 'review-admin' } as any)
    expect(await shows('admin', 'mixed')).toBe(true)
    expect(toasts.some(t => /Review switch for admin not saved: disk full/.test(t))).toBe(true)
    await ui.unmount()
  } finally { removeProjects() }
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
function addRuns(runs: [id: string, key: string, started: string, outcome: any, repo?: string][]) {
  for (const [id, key, started, outcome, repo = 'C:/code/shop'] of runs) {
    FILES[`${P}/${id}/run.json`] = JSON.stringify({ id, key, repo, state: 'finished', started_at: started, finished_at: started, outcome })
    DIRS[P]!.push(id)
  }
  return () => {
    for (const [id] of runs) delete FILES[`${P}/${id}/run.json`]
    DIRS[P] = DIRS[P]!.filter(d => !runs.some(([id]) => id === d))
  }
}

test('PRs: one row per ticket however often it was retried', SLOW, async ($, on) => {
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
    expect(await ui.find({ type: 'Text', text: /^2 PRs$/ })).toBeTruthy()
    await ui.press({ type: 'Button', key: 'project-shop' } as any)
    expect(await ui.find({ type: 'Text', text: /· 6 tries$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /crash/ })).toBeFalsy()
    expect(await ui.find({ type: 'Text', text: /^Needs help$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Button', key: 'open-pr-run-g' } as any)).toBeTruthy()
    expect(await ui.find({ type: 'Button', key: 'open-pr-run-c' } as any)).toBeFalsy()
    expect(await ui.find({ type: 'Text', text: /^repo · 2$/ })).toBeFalsy()
    await ui.press({ type: 'Button', key: 'no-pr' } as any)
    expect(await ui.find({ type: 'Text', text: /^repo · 2$/ })).toBeTruthy()
    await ui.unmount()
  } finally { removeRuns() }
})

test('Ended without a PR: three tickets a project, checkouts of one repo together, a waiting plan never hidden', SLOW, async ($, on) => {
  const failed = (summary: string) => ({ status: 'needs_help', summary })
  const removeRuns = addRuns([
    ...[1, 2, 3, 4].map((i): [string, string, string, any] => [`run-s${i}`, `KB-${i}`, `2026-12-10T0${9 - i}:00:00Z`, failed(`shop ticket ${i}`)]),
    // older than every shop run: a busy project does not push it out
    ['run-t1', 'TM-1', '2026-12-09T02:00:00Z', failed('new checkout'), 'C:\\Flock\\admin\\'],
    ['run-t2', 'TM-1', '2026-12-09T01:00:00Z', failed('old checkout'), 'C:\\Herd\\admin'],
    ['run-w', 'KB-9', '2026-12-01T00:00:00Z', { status: 'waiting_plan_approval', summary: 'old plan waits' }],
  ])
  try {
    fakeDisk(on)
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    await $.command.run({ command: 'conveyor', args: '' } as any)

    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    expect(await ui.find({ type: 'Text', text: /KB-9/ })).toBeTruthy()
    await ui.press({ type: 'Button', key: 'no-pr' } as any)
    expect(await ui.find({ type: 'Text', text: /^shop · 3$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /shop ticket 3/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /shop ticket 4/ })).toBeFalsy()
    expect(await ui.find({ type: 'Text', text: /^admin · 1$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /ago · 2 tries$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /KB-9/ })).toBeTruthy()
    await ui.unmount()
  } finally { removeRuns() }
})

test('PRs: the Open MR button opens the MR in the default browser, and says so when it cannot', async ($, on) => {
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
    await ui.press({ type: 'Button', key: 'project-shop' } as any)
    await ui.press({ type: 'Button', key: 'open-pr-run-e' } as any)
    expect(ran).toEqual([['rundll32.exe', 'url.dll,FileProtocolHandler', RECENT_MR]])
    expect(toasts).toEqual([])
    exitCode = 1
    await ui.press({ type: 'Button', key: 'open-pr-run-e' } as any)
    expect(toasts.some(t => t.includes(RECENT_MR))).toBe(true)
    await ui.unmount()
  } finally { removeRuns() }
})

test('ticketTitle and dayText', () => {
  expect(ticketTitle('KB-1: [P3 Remove][shop] Fix the cart\nType: Story', 'KB-1')).toBe('Fix the cart')
  expect(ticketTitle('KB-1: [WIP]', 'KB-1')).toBe('[WIP]')
  expect(ticketTitle('A pasted task', 'KB-1')).toBe(null)
  expect(ticketTitle('', 'KB-1')).toBe(null)
  expect(dayText('2026-12-10T05:00:00Z')).toBe('10 Dec')
  expect(dayText(null)).toBe('')
})

test('pageOf: three a page, the last page filled up, a page past the end is the last', () => {
  expect(pageOf(0, 0)).toEqual({ start: 0, end: 0, page: 0, pages: 1 })
  expect(pageOf(3, 0)).toEqual({ start: 0, end: 3, page: 0, pages: 1 })
  expect(pageOf(7, 0)).toEqual({ start: 0, end: 3, page: 0, pages: 3 })
  expect(pageOf(7, 1)).toEqual({ start: 3, end: 6, page: 1, pages: 3 })
  expect(pageOf(7, 2)).toEqual({ start: 4, end: 7, page: 2, pages: 3 })
  expect(pageOf(4, 9)).toEqual({ start: 1, end: 4, page: 1, pages: 2 })
})

test('PRs: an open project pages through its PRs three at a time', SLOW, async ($, on) => {
  const removeRuns = addRuns([1, 2, 3, 4, 5, 6, 7].map((i): [string, string, string, any] =>
    [`run-p${i}`, `KB-${i}`, `2026-12-10T0${9 - i}:00:00Z`, { status: 'pr_opened', summary: `change ${i}`, pr_url: `https://github.com/a/x/pull/${i}` }]))
  try {
    fakeDisk(on)
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    await $.command.run({ command: 'conveyor', args: '' } as any)
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    const press = (key: string) => ui.press({ type: 'Button', key } as any)
    const page = async () => {
      const { texts, node } = await look(ui)
      return {
        range: texts.find(t => /^\d+–\d+ of \d+$/.test(t)),
        prs: [1, 2, 3, 4, 5, 6, 7].filter(i => node(`open-pr-run-p${i}`)),
        dim: ['prs-newer', 'prs-older'].filter(key => node(key).props.dimColor),
      }
    }

    // both buttons always show; at an end of the list one is dim and does nothing
    const first = { range: '1–3 of 7', prs: [1, 2, 3], dim: ['prs-newer'] }
    await press('project-shop')
    expect(await page()).toEqual(first)
    await press('prs-newer')
    expect(await page()).toEqual(first)
    await press('prs-older')
    expect(await page()).toEqual({ range: '4–6 of 7', prs: [4, 5, 6], dim: [] })
    await press('prs-older')
    const last = { range: '5–7 of 7', prs: [5, 6, 7], dim: ['prs-older'] }
    expect(await page()).toEqual(last)
    await press('prs-older')
    expect(await page()).toEqual(last)
    await press('prs-newer')
    expect((await page()).range).toBe('4–6 of 7')
    // closed and opened again, it starts at the newest
    await press('project-shop')
    expect((await look(ui)).node('prs-older')).toBeFalsy()
    await press('project-shop')
    expect(await page()).toEqual(first)
    await ui.unmount()
  } finally { removeRuns() }
})

test('PRs: picking a project drops down its PRs, one project at a time', SLOW, async ($, on) => {
  const opened = (n: number, extra = {}) => ({ status: 'pr_opened', summary: `change ${n}`, pr_url: `https://github.com/a/x/pull/${n}`, ...extra })
  const removeRuns = addRuns([
    ...[1, 2, 3].map((i): [string, string, string, any] => [`run-p${i}`, `KB-${i}`, `2026-12-10T0${9 - i}:00:00Z`, opened(i)]),
    ['run-q1', 'TM-1', '2026-12-09T05:00:00Z', opened(21, { open_items: 'BM copy untested' }), 'C:/code/admin'],
    // four newer failures: this ticket is past the limit for runs without a PR, but its first try opened one
    ...[1, 2, 3, 4].map((i): [string, string, string, any, string] => [`run-r${i}`, `TM-${i + 5}`, `2026-12-09T0${9 - i}:30:00Z`, { status: 'env_failed', summary: 'no db' }, 'C:/code/admin']),
    ['run-r5', 'TM-9', '2026-12-08T05:00:00Z', opened(20), 'C:/code/admin'],
  ])
  FILES[`${P}/run-q1/ticket.txt`] = 'TM-1: [BE] Encrypt staff rows\nType: Subtask'
  try {
    fakeDisk(on)
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    await $.command.run({ command: 'conveyor', args: '' } as any)

    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    const press = (key: string) => ui.press({ type: 'Button', key } as any)
    const shown = (node: (key: string) => any) => ['run-p1', 'run-p2', 'run-p3', 'run-q1', 'run-r4'].filter(id => node(`open-pr-${id}`))

    // every project starts closed
    const closed = await look(ui)
    expect(shown(closed.node)).toEqual([])
    expect(closed.node('project-row-shop').props?.borderStyle).toBe(undefined)

    // an opened project is wrapped in a border, with its PRs inside; three PRs fit without paging
    await press('project-shop')
    const shop = await look(ui)
    expect(shown(shop.node)).toEqual(['run-p1', 'run-p2', 'run-p3'])
    expect(shop.node('project-row-shop').props.borderStyle).toBe('round')
    expect(nodeOf(shop.node('project-row-shop'), 'open-pr-run-p1')).toBeTruthy()
    expect(shop.node('project-row-admin').props?.borderStyle).toBe(undefined)
    expect(shop.node('prs-older')).toBeFalsy()

    await press('project-admin')
    const admin = await look(ui)
    expect(shown(admin.node)).toEqual(['run-q1', 'run-r4'])
    expect(admin.texts).toContain('Encrypt staff rows')
    expect(admin.texts).toContain('Open items')
    expect(admin.texts.some(t => /BM copy untested/.test(t))).toBe(true)

    await press('project-admin')
    expect(shown((await look(ui)).node)).toEqual([])
    await ui.unmount()
  } finally { removeRuns(); delete FILES[`${P}/run-q1/ticket.txt`] }
})
