import { atom, read, update } from 'claude-code'
/* Read-only for runs: this pane displays them and never approves, stops or changes one.
 * Its actions are Conveyor's own update (the Update button), the Review switch, which
 * writes ~/.conveyor2/settings.json (every run re-reads it before each review round), and
 * Open PR / Open MR, which opens a finished run's pull request in the default browser. */
import type { Register } from 'claude-code'

import type { Expanded, RunView, SlotView, UpdateView } from '../types'

const PANE = 'conveyor-runs'
const TITLE = 'Conveyor'
const SLOTS_PANE = 'conveyor-slots'
const SLOTS_TITLE = 'Conveyor slots'
const POLL_MS = 3000
const SHOWN_RECENT = 5
const LOG_KEEP = 20
const TAIL_BYTES = 24 * 1024

const runsAtom = atom({ plugin: 'conveyor-panel', key: 'runs' } as const, [] as RunView[], { shape: 'runs-1' })
const slotsAtom = atom({ plugin: 'conveyor-panel', key: 'slots' } as const, [] as SlotView[], { shape: 'slots-1' })
const expandedAtom = atom({ plugin: 'conveyor-panel', key: 'expanded' } as const, {} as Expanded, { shape: 'expanded-1' })
const checkedAtom = atom({ plugin: 'conveyor-panel', key: 'checkedAt' } as const, 0, { shape: 'checked-1' })
const updateAtom = atom({ plugin: 'conveyor-panel', key: 'update' } as const, null as UpdateView | null, { shape: 'update-1' })
const reviewAtom = atom({ plugin: 'conveyor-panel', key: 'review' } as const, true as boolean, { shape: 'review-1' })
const updateBusyAtom = atom({ plugin: 'conveyor-panel', key: 'updateBusy' } as const, '' as '' | 'check' | 'install', { shape: 'update-busy-1' })

/* The installer's lock, as in mcp/autoupdate.js. */
export const UPDATE_LOCK_MS = 10 * 60000

/* Mirror of status() in mcp/autoupdate.js: keep the two in step. */
export const updateStatus = (s: any, now: number): UpdateView['status'] => {
  s = s || {}
  if (s.installing_at && now - s.installing_at < UPDATE_LOCK_MS) return 'installing'
  if (s.updated_at && s.loaded_at && s.updated_at > s.loaded_at) return 'restart'
  if (s.available_sha && s.available_sha !== s.installed_sha) return 'available'
  return 'current'
}

/* update.json as the pane shows it; null when Conveyor never checked. */
export const updateView = (s: any, now: number): UpdateView | null => {
  if (!s || typeof s !== 'object' || !Object.keys(s).length) return null
  const runner = s.runner && typeof s.runner.node === 'string' && typeof s.runner.script === 'string' ? { node: s.runner.node, script: s.runner.script } : null
  return {
    status: updateStatus(s, now),
    installedSha: s.installed_sha || null,
    installedVersion: typeof s.installed_version === 'string' && s.installed_version ? s.installed_version : null,
    availableSha: s.available_sha || null,
    checkedAt: Number(s.checked_at) || null,
    lastError: s.last_error || null,
    runner,
  }
}

/* Mirror of reviewEnabled() in engine/lib/settings.js for every project: on unless switched off. */
export const reviewOn = (s: any): boolean => {
  const v = s && s.review
  if (typeof v === 'boolean') return v
  if (v && typeof v === 'object' && typeof v.enabled === 'boolean') return v.enabled
  if (v === 'off') return false
  return true
}

/* The settings CLI beside the updater: <pkg>/mcp/autoupdate.js → <pkg>/engine/lib/settings.js. */
export const settingsScript = (updaterScript: string): string =>
  fwd(updaterScript).replace(/\/mcp\/[^/]+$/, '/engine/lib/settings.js')

const short = (sha: string | null) => (sha ? sha.slice(0, 7) : 'unknown')

/* What the panel calls the installed Conveyor: its version (v2.2.0), or the short
 * commit hash when update.json predates installed_version. */
export const installedLabel = (upd: Pick<UpdateView, 'installedVersion' | 'installedSha'>): string =>
  upd.installedVersion ? `v${upd.installedVersion}` : short(upd.installedSha)

/* The update line's text, before " · checked HH:MM". */
export const updateLine = (upd: UpdateView): string =>
  upd.status === 'installing' ? 'Installing Conveyor update…'
    : upd.status === 'restart' ? `Conveyor ${installedLabel(upd)} installed`
    : upd.status === 'available' ? `Conveyor ${installedLabel(upd)} · update available`
    : `Conveyor ${installedLabel(upd)} · up to date`

/* The run skill's stages, grouped into the steps the pane shows. */
export const STEPS: { label: string; stages: string[] }[] = [
  { label: 'Task', stages: ['PREFLIGHT', 'TASK'] },
  { label: 'Classify', stages: ['CLASSIFY'] },
  { label: 'Slot', stages: ['CLAIM', 'CLAIMED'] },
  { label: 'Plan', stages: ['PLAN', 'PLAN_GATE'] },
  { label: 'Build', stages: ['IMPLEMENT', 'TESTS', 'GOALS'] },
  { label: 'Review', stages: ['REVIEW'] },
  { label: 'Test', stages: ['SUITE'] },
  { label: 'MR', stages: ['OPEN_ITEMS', 'NEEDS_HELP', 'SHIP'] },
]

/* Index of the step a stage belongs to; -1 when unknown. OPEN_ITEMS (NEEDS_HELP in older
   runs) is step 10, right before the MR is opened, so it shows under MR. */
export const stepIndex = (stage: string | null): number =>
  stage ? STEPS.findIndex(s => s.stages.includes(stage)) : -1

export const isActive = (r: RunView) => r.state === 'running' || r.state === 'starting'

/* The launcher touches launcher.alive every 30 s; this much silence means it is gone. */
export const HEARTBEAT_STALE_MS = 3 * 60000
/* A run with no heartbeat file (launched before heartbeats) is certainly over this long after its hard time limit. */
export const NO_HEARTBEAT_GRACE_MIN = 30

/*
 * Why a run recorded as running is not: its launcher died without recording an
 * outcome (killed, app or machine restarted). The pane cannot check a pid and
 * writes nothing, so it goes by the launcher's heartbeat, or, for a run
 * launched before heartbeats, by its hard time limit. conveyor_status records
 * such a run as interrupted on disk. null while the run may still be working.
 */
export const lostReason = (
  run: { state?: string; started_at?: string },
  heartbeatMs: number | null,
  limitMin: number,
  now: number,
): string | null => {
  if (run.state !== 'running' && run.state !== 'starting') return null
  if (heartbeatMs != null && heartbeatMs > 0) {
    return now - heartbeatMs > HEARTBEAT_STALE_MS
      ? `Its launcher stopped ${ageText(new Date(heartbeatMs).toISOString(), now) || 'a while'} ago without recording an outcome.`
      : null
  }
  const started = Date.parse(run.started_at || '')
  if (Number.isFinite(started) && now - started > (limitMin + NO_HEARTBEAT_GRACE_MIN) * 60000) {
    return `Past its ${limitMin}-minute limit with no outcome recorded: its launcher is gone.`
  }
  return null
}

/* run.json as the pane shows it: a run whose launcher is gone reads as interrupted, never active. */
async function seenRun($: any, dir: string, run: any): Promise<any> {
  if (!run || (run.state !== 'running' && run.state !== 'starting')) return run
  const beat = await $.fs.stat(`${dir}/launcher.alive`).then((st: any) => st && st.mtimeMs, () => null)
  const cfg = await readJson($, `${dir}/resolved-config.json`)
  const limit = cfg && cfg.runner && Number(cfg.runner.hard_timeout_minutes) > 0 ? Number(cfg.runner.hard_timeout_minutes) : 120
  const why = lostReason(run, beat, limit, Date.now())
  if (!why) return run
  const journal = (await readJson($, `${dir}/journal.json`)) || {}
  const recorded = run.outcome || journal.outcome
  return {
    ...run,
    state: recorded && recorded.status !== 'interrupted' ? 'finished' : 'interrupted',
    outcome: recorded ? { ...recorded, summary: `${recorded.summary || recorded.status} (${why})` } : { status: 'interrupted', reason: 'launcher_died', summary: why, pr_url: null },
  }
}

export const ageText = (fromIso: string, toMs: number): string => {
  const ms = toMs - Date.parse(fromIso)
  if (!Number.isFinite(ms) || ms < 0) return ''
  const min = Math.floor(ms / 60000)
  if (min < 60) return `${min} min`
  const h = Math.floor(min / 60)
  if (h < 48) return `${h} h ${min % 60} min`
  return `${Math.floor(h / 24)} d`
}

/* A finished run's outcome in words. */
const OUTCOME_LABEL: Record<string, string> = {
  pr_opened: 'PR opened',
  needs_help: 'Needs help',
  env_failed: 'Setup failed',
  usage_limit: 'Usage limit',
  plan_approved: 'Plan approved',
}
export const outcomeLabel = (status: string): string =>
  OUTCOME_LABEL[status] || (status.charAt(0).toUpperCase() + status.slice(1)).replace(/_/g, ' ')

/* What a PR link is called: GitLab says MR !12, GitHub PR #12. */
export const prName = (url: string): { kind: 'MR' | 'PR'; ref: string } => {
  const mr = /\/merge_requests\/(\d+)/.exec(url)
  if (mr) return { kind: 'MR', ref: `MR !${mr[1]}` }
  const pr = /\/pull\/(\d+)/.exec(url)
  return { kind: 'PR', ref: pr ? `PR #${pr[1]}` : 'PR' }
}

/* The command that opens a web page in the default browser; null for anything but an http(s) URL.
 * No shell is involved (`cmd /c start` would act on an & in the URL). */
export const browserCommand = (url: string, platform: string | undefined): string[] | null => {
  if (!/^https?:\/\/[^\s"]+$/i.test(url)) return null
  if (platform === 'windows' || platform === 'wsl') return ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
  return [platform === 'macos' ? 'open' : 'xdg-open', url]
}

async function openInBrowser($: any, url: string) {
  try {
    const cmd = browserCommand(url, (await $.session.info()).platform)
    if (!cmd) throw new Error('not a web link')
    const r = await $.process.run(cmd, { timeoutMs: 15000 })
    if (r.exitCode !== 0) throw new Error((r.stderr || `exit ${r.exitCode}`).trim())
  } catch (err: any) {
    $.ui.toast(`Could not open ${url}: ${String((err && err.message) || err).slice(0, 200)}`)
  }
}

/* Last complete lines of a log chunk read from somewhere inside the file. */
export const tailLines = (chunk: string, isFromStart: boolean, keep: number): string[] => {
  const lines = chunk.split(/\r?\n/)
  if (!isFromStart) lines.shift() // the first line was cut by the range read
  return lines.map(l => l.trimEnd()).filter(l => l !== '').slice(-keep)
}

/* The plan the run recorded at its gate, as readable text. */
export const planText = (plan: unknown): string | null => {
  if (plan == null) return null
  if (typeof plan === 'string') return plan
  if (typeof plan === 'object') {
    const p = plan as Record<string, unknown>
    const parts: string[] = []
    for (const k of ['summary', 'approach', 'goal']) if (typeof p[k] === 'string') parts.push(p[k] as string)
    for (const k of ['steps', 'tasks', 'changes', 'touch_set', 'files']) {
      const v = p[k]
      if (Array.isArray(v) && v.length) {
        parts.push(`${k.replace('_', ' ')}:`)
        for (const item of v) parts.push(`- ${typeof item === 'string' ? item : JSON.stringify(item)}`)
      }
    }
    return parts.length ? parts.join('\n') : JSON.stringify(plan, null, 2)
  }
  return String(plan)
}

const sep = (p: string) => p.replace(/[\\/]+$/, '')

async function readJson($: any, path: string): Promise<any> {
  try { return JSON.parse(await $.fs.read(path)) } catch { return null }
}

async function readTail($: any, path: string): Promise<string[]> {
  try {
    const { size } = await $.fs.stat(path)
    const offset = Math.max(0, size - TAIL_BYTES)
    const chunk = size === 0 ? '' : await $.fs.read(path, { offset, length: size - offset })
    return tailLines(chunk, offset === 0, LOG_KEEP)
  } catch { return [] }
}

async function runsRoot($: any): Promise<string | null> {
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  return home ? `${sep(home)}/.conveyor2/runs` : null
}

/* Reads every project's runs: the active ones in full, the latest finished ones briefly. */
async function scan($: any): Promise<RunView[]> {
  const root = await runsRoot($)
  if (!root || !(await $.fs.exists(root).catch(() => false))) return []
  const found: { dir: string; run: any }[] = []
  for (const project of await $.fs.list(root).catch(() => [])) {
    if (project.kind !== 'dir') continue
    const pdir = `${root}/${project.name}`
    for (const entry of await $.fs.list(pdir).catch(() => [])) {
      if (entry.kind !== 'dir') continue
      const run = await seenRun($, `${pdir}/${entry.name}`, await readJson($, `${pdir}/${entry.name}/run.json`))
      if (run && run.id) found.push({ dir: `${pdir}/${entry.name}`, run })
    }
  }
  found.sort((a, b) => String(b.run.started_at).localeCompare(String(a.run.started_at)))
  // An approved plan continues as a new run naming the old one in resume_of.
  const resumed = new Set(found.map(f => f.run.resume_of).filter(Boolean))

  const out: RunView[] = []
  let finishedShown = 0
  // A ticket's newest finished run; its older ones only add to `tries`.
  const newest = new Map<string, RunView>()
  const stopCache = new Map<string, boolean>()
  for (const { dir, run } of found) {
    const active = run.state === 'running' || run.state === 'starting'
    const ticket = `${run.repo || ''}|${run.key || run.id}`
    const later = newest.get(ticket)
    // A plan still waiting for approval keeps its own card.
    if (!active && later && run.outcome && (run.outcome.status !== 'waiting_plan_approval' || resumed.has(run.id))) {
      later.tries++
      later.prUrl = later.prUrl || run.outcome.pr_url || null
      continue
    }
    if (!active && finishedShown >= SHOWN_RECENT) continue
    if (!active) finishedShown++
    const journal = (await readJson($, `${dir}/journal.json`)) || {}
    let outcome = run.outcome || journal.outcome || null
    if (outcome && outcome.status === 'waiting_plan_approval' && resumed.has(run.id)) {
      outcome = { ...outcome, status: 'plan_approved', summary: 'Plan approved; continued as a new run.' }
    }
    const waiting = outcome && outcome.status === 'waiting_plan_approval'
    const repo = String(run.repo || '')
    if (!stopCache.has(repo)) stopCache.set(repo, repo ? await $.fs.exists(`${sep(repo)}/.conveyor/STOP`).catch(() => false) : false)
    const view: RunView = {
      id: run.id,
      key: run.key || run.id,
      text: run.text || null,
      branch: run.branch || '',
      repo,
      state: run.state || 'unknown',
      stage: journal.stage || null,
      startedAt: run.started_at || '',
      finishedAt: run.finished_at || null,
      outcome: outcome ? outcome.status || null : null,
      summary: outcome ? outcome.summary || null : null,
      prUrl: outcome ? outcome.pr_url || null : null,
      tries: 1,
      slot: run.slot || (journal.workspace && journal.workspace.slot) || null,
      log: active || waiting ? await readTail($, `${dir}/claude.log`) : [],
      plan: waiting ? planText(journal.plan) : null,
      isStopped: stopCache.get(repo) || false,
    }
    out.push(view)
    if (!active && !waiting && !later) newest.set(ticket, view)
  }
  return out
}


const fwd = (p: string) => String(p || '').replace(/\\/g, '/')

/* A slot's state from its holding run: working, waiting for plan approval, or over (never released). */
export const slotStatus = (
  entry: { status?: string } | undefined,
  run: { state?: string; outcome?: { status?: string } | null } | null,
): { status: SlotView['status']; note: string | null } => {
  if (!entry || entry.status !== 'claimed') return { status: 'free', note: null }
  if (!run) return { status: 'stale', note: 'Claimed, but its run record is missing. Release it to reuse the slot.' }
  if (run.state === 'running' || run.state === 'starting') return { status: 'busy', note: null }
  const outcome = run.outcome && run.outcome.status
  if (outcome === 'waiting_plan_approval') return { status: 'held', note: 'Waiting for plan approval; the slot stays held.' }
  return { status: 'stale', note: `Its run ${run.state === 'interrupted' ? 'was interrupted' : 'ended'}${outcome ? ` (${outcome})` : ''} but the slot was not released.` }
}

/* Every project's slot pool, live from disk: claimed slots joined to their run, plus capacity not created yet. */
async function scanSlots($: any): Promise<SlotView[]> {
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  if (!home) return []
  const slotsRoot = `${sep(fwd(home))}/.conveyor2/slots`
  const runsRoot = `${sep(fwd(home))}/.conveyor2/runs`
  if (!(await $.fs.exists(slotsRoot).catch(() => false))) return []
  const out: SlotView[] = []
  for (const proj of await $.fs.list(slotsRoot).catch(() => [])) {
    if (proj.kind !== 'dir') continue
    const state = await readJson($, `${slotsRoot}/${proj.name}/state.json`)
    const slots: Record<string, any> = (state && state.slots) || {}

    // Project name and pool size come from the project's latest run; with no run yet, fall back to the folder.
    let name = String(proj.name).replace(/-[0-9a-f]{6}$/, '')
    let count = Object.keys(slots).length
    const runDirs = (await $.fs.list(`${runsRoot}/${proj.name}`).catch(() => []))
      .filter((d: any) => d.kind === 'dir').map((d: any) => d.name).sort().reverse()
    // Newest run folder that has a config (runs/ also holds non-run folders such as tickets/).
    for (const d of runDirs) {
      const dir = `${runsRoot}/${proj.name}/${d}`
      const cfg = await readJson($, `${dir}/resolved-config.json`)
      if (!cfg) continue
      const c = cfg.workspace && cfg.workspace.slots && cfg.workspace.slots.count
      if (Number.isFinite(c)) count = Math.max(count, c)
      const run = await readJson($, `${dir}/run.json`)
      if (run && run.repo) name = fwd(run.repo).replace(/\/+$/, '').split('/').pop() || name
      break
    }

    const names = Object.keys(slots).sort()
    for (const slot of names) {
      const e = slots[slot] || {}
      const runDir = e.run_dir ? fwd(e.run_dir) : null
      const run = runDir ? await seenRun($, runDir, await readJson($, `${runDir}/run.json`)) : null
      const journal = runDir ? await readJson($, `${runDir}/journal.json`) : null
      const { status, note } = slotStatus(e, run)
      out.push({
        project: name, slot, status,
        task: status === 'free' ? null : e.task || null,
        branch: status === 'free' ? null : e.branch || null,
        claimedAt: status === 'free' ? null : e.claimed_at || null,
        stage: status === 'busy' && journal ? journal.stage || null : null,
        note: note || (status === 'free' && e.last_error ? 'Last claim failed; setup will run again.' : null),
        lastError: status === 'free' ? e.last_error || null : null,
      })
    }
    for (let i = names.length; i < count; i++) {
      out.push({ project: name, slot: `slot ${i + 1}`, status: 'unused', task: null, branch: null, claimedAt: null, stage: null, note: 'Not created yet; made on first claim.', lastError: null })
    }
  }
  return out
}

async function scanUpdate($: any): Promise<UpdateView | null> {
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  if (!home) return null
  return updateView(await readJson($, `${sep(fwd(home))}/.conveyor2/update.json`), Date.now())
}

/* Runs `node autoupdate.js <cmd>` as the running server recorded it; its last stdout line is JSON. */
async function runUpdater($: any, cmd: 'check' | 'install'): Promise<any> {
  const u = await read($, updateAtom)
  if (!u || !u.runner) return { started: false, reason: 'Restart Claude once so Conveyor can record its updater, then try again.' }
  await update($, updateBusyAtom, () => cmd)
  try {
    const r = await $.process.run([u.runner.node, u.runner.script, cmd], { timeoutMs: 60000 })
    const last = String(r.stdout || '').trim().split(/\r?\n/).pop() || ''
    try { return JSON.parse(last) } catch { return { started: false, reason: (r.stderr || last || `exit ${r.exitCode}`).trim().slice(0, 200) } }
  } catch (err: any) {
    return { started: false, reason: String((err && err.message) || err).slice(0, 200) }
  } finally {
    await update($, updateBusyAtom, () => '' as const)
    await refresh($)
  }
}

async function scanReview($: any): Promise<boolean> {
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  return reviewOn(home ? await readJson($, `${sep(fwd(home))}/.conveyor2/settings.json`) : null)
}

/* Switch review for every project; runs in flight pick it up at their next review round. */
async function setReview($: any, on: boolean) {
  const u = await read($, updateAtom)
  if (!u || !u.runner) { $.ui.toast('Restart Claude once so the panel can change Conveyor settings, then try again.'); return }
  try {
    const r = await $.process.run([u.runner.node, settingsScript(u.runner.script), 'set', 'review', on ? 'on' : 'off'], { timeoutMs: 30000 })
    if (r.exitCode !== 0) throw new Error((r.stderr || r.stdout || `exit ${r.exitCode}`).trim())
    await update($, reviewAtom, () => on)
    $.ui.toast(on ? 'Review on: runs review from their next round.' : 'Review off: runs skip review from their next round; PRs open as drafts.')
  } catch (err: any) {
    $.ui.toast(`Review switch not saved: ${String((err && err.message) || err).slice(0, 200)}`)
  }
}

async function checkForUpdate($: any) {
  const r = await runUpdater($, 'check')
  if (r && r.status) $.ui.toast(r.status === 'available' ? 'Conveyor update available.' : r.status === 'current' ? 'Conveyor is up to date.' : `Conveyor: ${r.status}`)
  else if (r && r.reason) $.ui.toast(`Conveyor update check failed: ${r.reason}`)
}

async function installUpdate($: any) {
  const r = await runUpdater($, 'install')
  $.ui.toast(r && r.started ? 'Installing Conveyor update…' : `Conveyor update not started: ${(r && r.reason) || 'unknown reason'}`)
}

/* Only write when something changed, so the pane redraws on news alone. */
async function refresh($: any) {
  try {
    const upd = await scanUpdate($).catch(() => undefined)
    if (upd !== undefined) {
      const prev = await read($, updateAtom)
      if (JSON.stringify(prev) !== JSON.stringify(upd)) {
        await update($, updateAtom, () => upd)
        if (upd && upd.status === 'restart' && prev && prev.status !== 'restart') $.ui.toast('Conveyor updated. Restart Claude to load the new version.')
      }
    }
    const rev = await scanReview($).catch(() => null)
    if (rev !== null && rev !== (await read($, reviewAtom))) await update($, reviewAtom, () => rev)
    const next = await scan($).catch(() => null)
    if (next) {
      const prev = await read($, runsAtom)
      if (JSON.stringify(prev) !== JSON.stringify(next)) await update($, runsAtom, () => next)
    }
    const slots = await scanSlots($).catch(() => null)
    if (slots) {
      const prev = await read($, slotsAtom)
      if (JSON.stringify(prev) !== JSON.stringify(slots)) await update($, slotsAtom, () => slots)
    }
    await update($, checkedAtom, () => Date.now())
  } catch {
    // a poll that fails (e.g. while the session unloads) just waits for the next tick
  }
}

let ticking = false

const SLOT_LABEL = { free: 'Free', busy: 'Busy', held: 'Held', stale: 'Stuck', unused: 'Not created' } as const
const SLOT_COLOR = { free: 'success', busy: 'suggestion', held: 'warning', stale: 'error', unused: undefined } as const

/* Each project with every slot: its state, task, stage, branch and why it is stuck. */
function slotList({ Box, Text }: any, slots: SlotView[], now: number) {
  const projects = [...new Set(slots.map(s => s.project))]
  return projects.map(p => {
    const mine = slots.filter(s => s.project === p)
    const usable = mine.filter(s => s.status !== 'unused')
    const free = mine.filter(s => s.status === 'free' || s.status === 'unused').length
    return (
      <Box key={`slots-${p}`} flexDirection="column">
        <Box flexDirection="row" justifyContent="space-between">
          <Text bold>{p}</Text>
          <Text dimColor size="caption">{free} of {mine.length} free</Text>
        </Box>
        {mine.map(s => (
          <Box key={`slot-${p}-${s.slot}`} flexDirection="column">
            <Box flexDirection="row" justifyContent="space-between">
              <Text size="caption">{s.slot}{s.task ? ` · ${s.task}` : ''}{s.stage ? ` · ${s.stage}` : ''}</Text>
              <Text size="caption" color={SLOT_COLOR[s.status]} dimColor={s.status === 'unused'}>{SLOT_LABEL[s.status]}</Text>
            </Box>
            {(s.branch || s.claimedAt) && (
              <Text dimColor size="caption" wrap="truncate-end">
                {[s.branch, s.claimedAt ? ageText(s.claimedAt, now) : ''].filter(Boolean).join(' · ')}
              </Text>
            )}
            {s.note && <Text dimColor={s.status !== 'stale'} color={s.status === 'stale' ? 'error' : undefined} size="caption" wrap="wrap">{s.note}</Text>}
          </Box>
        ))}
        {usable.length === 0 && <Text dimColor size="caption">No slots created yet.</Text>}
      </Box>
    )
  })
}

/* Opens the pane; says why when it can't instead of failing silently. */
async function openPane($: any, when: string, id: string = PANE, title: string = TITLE): Promise<string | null> {
  try {
    const opened = await $.ui.open({ id, title })
    if (opened.isPlaced) return null
    $.ui.log(`Conveyor pane not shown (${when}): ${opened.reason}`)
    return String(opened.reason)
  } catch (err: any) {
    const reason = String((err && err.message) || err)
    $.ui.log(`Conveyor pane not shown (${when}): ${reason}`)
    return reason
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'conveyor', description: 'Show the Conveyor runs pane' })
    await $.command.register({ name: 'conveyor-slots', description: 'Show every project\'s Conveyor slots' })
    // The desktop app attaches after session.start, so this open can fail with no-surface;
    // session.attach below opens it again once the app is there.
    void openPane($, 'session start')
    if (!ticking) {
      ticking = true
      void refresh($)
      $.clock.every(POLL_MS, () => refresh($))
    }
    return next(e)
  })

  on('session.attach', async ($, e, next) => {
    const attached = await next(e)
    if (e.surface !== 'mobile') await openPane($, `${e.surface} attached`)
    return attached
  })

  on('command.run', { command: 'conveyor' }, async $ => {
    await refresh($)
    const notShown = await openPane($, '/conveyor')
    return { text: notShown ? `Conveyor pane could not be shown: ${notShown}` : 'Conveyor pane opened.' }
  })

  on('command.run', { command: 'conveyor-slots' }, async $ => {
    await refresh($)
    const notShown = await openPane($, '/conveyor-slots', SLOTS_PANE, SLOTS_TITLE)
    return { text: notShown ? `Conveyor slots pane could not be shown: ${notShown}` : 'Conveyor slots pane opened.' }
  })

  /* Every project's slots in one place: a pane of its own, opened by /conveyor-slots or the runs pane's All slots button. */
  on('ui.render', { component: 'Pane', requestId: SLOTS_PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const slots = await read($, slotsAtom)
    const checkedAt = await read($, checkedAtom)
    const now = checkedAt || Date.now()
    const free = slots.filter(s => s.status === 'free' || s.status === 'unused').length
    const projects = [...new Set(slots.map(s => s.project))]
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="row" justifyContent="space-between">
          <Text dimColor size="caption">
            {projects.length} project{projects.length === 1 ? '' : 's'} · {free} of {slots.length} slots free
            {checkedAt ? ` · checked ${new Date(checkedAt).toTimeString().slice(0, 8)}` : ''}
          </Text>
          <Button key="refresh-slots" label="Refresh" onPress={() => refresh($)} />
        </Box>
        {projects.length === 0 && <Text dimColor>No project has a slot yet. A project's slots appear after its first run.</Text>}
        {slotList({ Box, Text }, slots, now)}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Link } = $.ui.resolve(e)
    const runs = await read($, runsAtom)
    const slots = await read($, slotsAtom)
    const expanded = await read($, expandedAtom)
    const checkedAt = await read($, checkedAtom)
    const now = checkedAt || Date.now()
    const active = runs.filter(isActive)
    const waiting = runs.filter(r => !isActive(r) && r.outcome === 'waiting_plan_approval')
    const recent = runs.filter(r => !isActive(r) && r.outcome !== 'waiting_plan_approval')

    const toggle = (id: string, what: 'log' | 'plan') => async () => {
      await update($, expandedAtom, x => {
        const copy = { ...x }
        if (copy[id] === what) delete copy[id]
        else copy[id] = what
        return copy
      })
    }
    const stopFile = (r: RunView) => `${sep(r.repo)}/.conveyor/STOP`

    const steps = (r: RunView) => {
      const at = stepIndex(r.stage)
      return (
        <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
          {STEPS.map((s, i) => (
            <Text
              color={i < at ? 'success' : i === at ? 'suggestion' : undefined}
              dimColor={at >= 0 && i > at}
              size="caption"
            >
              {i < at ? '✓' : i === at ? '▸' : '·'} {s.label}
            </Text>
          ))}
          {at < 0 && r.stage && <Text color="warning" size="caption">{r.stage}</Text>}
        </Box>
      )
    }

    const logBlock = (r: RunView, lines: number) => (
      <Box flexDirection="column" paddingX={1} borderStyle="round" borderDimColor>
        {r.log.length === 0 && <Text dimColor size="caption">No log lines yet.</Text>}
        {r.log.slice(-lines).map(l => (
          <Text mono size="caption" wrap="truncate-end" dimColor>{l}</Text>
        ))}
      </Box>
    )

    const card = (r: RunView) => {
      const isWaiting = r.outcome === 'waiting_plan_approval'
      const open = expanded[r.id]
      return (
        <Box key={r.id} flexDirection="column" gap={1} paddingY={1}>
          <Box flexDirection="row" justifyContent="space-between">
            <Text bold>{r.key}{r.text ? ` · ${r.text.slice(0, 40)}` : ''}</Text>
            <Text color={isWaiting ? 'warning' : 'suggestion'} size="caption">
              {isWaiting ? 'Plan ready' : r.state === 'starting' ? 'Starting' : 'Running'}
            </Text>
          </Box>
          <Text dimColor size="caption">
            {[r.branch, r.slot, ageText(r.startedAt, now)].filter(Boolean).join(' · ')}
          </Text>
          {steps(r)}
          {r.isStopped && (
            <Text color="warning" size="caption" wrap="wrap">
              STOP file present: runs here stop before their next stage. Delete {stopFile(r)} to allow runs again.
            </Text>
          )}
          {isWaiting && (
            <Text color="warning" size="caption" wrap="wrap">
              Waiting for plan approval. Approve it from a chat with conveyor_approve_plan.
            </Text>
          )}
          {isWaiting && open === 'plan' && (
            <Box flexDirection="column" paddingX={1} borderStyle="round" borderDimColor>
              {(r.plan || 'No plan was recorded in the journal; it is on the Jira ticket.').split('\n').slice(0, 40).map(l => (
                <Text size="caption" wrap="wrap">{l}</Text>
              ))}
            </Box>
          )}
          {!isWaiting && logBlock(r, open === 'log' ? LOG_KEEP : 3)}
          {isWaiting && open === 'log' && logBlock(r, LOG_KEEP)}
          <Box flexDirection="row" flexWrap="wrap" gap={1}>
            {isWaiting && (
              <Button key={`plan-${r.id}`} label={open === 'plan' ? 'Hide plan' : 'Read plan'} onPress={toggle(r.id, 'plan')} />
            )}
            <Button key={`log-${r.id}`} label={open === 'log' ? 'Less log' : 'More log'} onPress={toggle(r.id, 'log')} />
          </Box>
        </Box>
      )
    }


    const recentRow = (r: RunView) => {
      const status = r.outcome || r.state
      const pr = r.prUrl ? prName(r.prUrl) : null
      const age = ageText(r.finishedAt || r.startedAt, now)
      const isBad = r.state === 'interrupted' || /failed|help|rejected|blocked/.test(status)
      return (
        <Box key={`recent-${r.id}`} flexDirection="column" paddingX={1} borderStyle="round" borderDimColor>
          <Box flexDirection="row" justifyContent="space-between" gap={1}>
            <Text bold wrap="truncate-end">{r.key}{r.text ? ` · ${r.text.slice(0, 40)}` : ''}</Text>
            <Text size="caption" color={status === 'pr_opened' ? 'success' : isBad ? 'error' : undefined}>{outcomeLabel(status)}</Text>
          </Box>
          <Text dimColor size="caption" wrap="truncate-end">
            {[fwd(sep(r.repo)).split('/').pop(), age && `${age} ago`, r.tries > 1 && `${r.tries} tries`].filter(Boolean).join(' · ')}
          </Text>
          {r.summary && <Text dimColor size="caption" wrap="truncate-end">{r.summary}</Text>}
          {r.prUrl && pr && (
            <Box flexDirection="row" justifyContent="space-between" gap={1}>
              <Text size="caption"><Link href={r.prUrl}>{pr.ref}</Link></Text>
              <Button key={`open-pr-${r.id}`} label={`Open ${pr.kind}`} onPress={() => openInBrowser($, r.prUrl!)} />
            </Box>
          )}
        </Box>
      )
    }
    const recentGroups = [
      { title: 'Pull requests', rows: recent.filter(r => r.prUrl) },
      { title: 'No pull request', rows: recent.filter(r => !r.prUrl) },
    ].filter(g => g.rows.length > 0)

    const reviewIsOn = await read($, reviewAtom)
    const upd = await read($, updateAtom)
    const busy = await read($, updateBusyAtom)
    const updateBlock = upd && (
      <Box flexDirection="column">
        <Box flexDirection="row" justifyContent="space-between">
          <Text
            size="caption"
            color={upd.status === 'available' ? 'suggestion' : upd.status === 'restart' ? 'warning' : undefined}
            dimColor={upd.status === 'current'}
          >
            {updateLine(upd)}
            {upd.checkedAt && upd.status !== 'restart' ? ` · checked ${new Date(upd.checkedAt).toTimeString().slice(0, 5)}` : ''}
          </Text>
          <Box flexDirection="row" gap={1}>
            {upd.status === 'available' && (
              <Button key="update-install" label={busy === 'install' ? 'Starting…' : 'Update'} onPress={() => { if (!busy) return installUpdate($) }} />
            )}
            {(upd.status === 'current' || upd.status === 'available') && (
              <Button key="update-check" label={busy === 'check' ? 'Checking…' : 'Check'} onPress={() => { if (!busy) return checkForUpdate($) }} />
            )}
          </Box>
        </Box>
        {upd.status === 'restart' && (
          <Text color="warning" size="caption" wrap="wrap">
            Restart to load it: quit and reopen Claude Desktop. In Claude Code, start a new session (or reconnect the conveyor server in /mcp).
          </Text>
        )}
        {upd.status === 'available' && !upd.runner && (
          <Text dimColor size="caption" wrap="wrap">Restart Claude once so the panel can install updates.</Text>
        )}
        {upd.lastError && upd.status !== 'installing' && (
          <Text color="error" size="caption" wrap="wrap">{upd.lastError}</Text>
        )}
      </Box>
    )

    const projects = [...new Set(slots.map(s => s.project))]
    const slotsBlock = projects.length > 0 && (
      <Box flexDirection="column">
        <Box flexDirection="row" justifyContent="space-between">
          <Text dimColor size="caption">Slots</Text>
          <Button key="all-slots" label="All slots" onPress={() => openPane($, 'All slots', SLOTS_PANE, SLOTS_TITLE)} />
        </Box>
        {projects.map(p => {
          const mine = slots.filter(s => s.project === p)
          const count = (st: SlotView['status']) => mine.filter(s => s.status === st).length
          const free = count('free') + count('unused')
          const parts = [`${free} of ${mine.length} free`, count('busy') && `${count('busy')} busy`, count('held') && `${count('held')} held`, count('stale') && `${count('stale')} stuck`].filter(Boolean)
          return (
            <Box key={`slots-${p}`} flexDirection="row" justifyContent="space-between">
              <Text size="caption" bold>{p}</Text>
              <Text size="caption" color={count('stale') ? 'error' : undefined} dimColor={!count('stale')}>{parts.join(' · ')}</Text>
            </Box>
          )
        })}
      </Box>
    )

    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="row" justifyContent="space-between">
          <Text dimColor size="caption">
          {active.length} running · {waiting.length} waiting
          {checkedAt ? ` · checked ${new Date(checkedAt).toTimeString().slice(0, 8)}` : ''}
          </Text>
          <Box flexDirection="row" gap={1}>
            <Button key="review-switch" label={reviewIsOn ? 'Review: on' : 'Review: off'} onPress={() => setReview($, !reviewIsOn)} />
            <Button key="refresh" label="Refresh" onPress={() => refresh($)} />
          </Box>
        </Box>
        {updateBlock}
        {runs.length === 0 && <Text dimColor>No Conveyor runs yet. Start one with conveyor_start.</Text>}
        {slotsBlock}
        {[...waiting, ...active].map(card)}
        {recent.length > 0 && (
          <Box flexDirection="column" gap={1}>
            <Text bold>Recent</Text>
            {recentGroups.map(g => (
              <Box key={`recent-group-${g.title}`} flexDirection="column">
                <Text dimColor size="caption">{g.title} · {g.rows.length}</Text>
                {g.rows.map(recentRow)}
              </Box>
            ))}
          </Box>
        )}
      </Box>
    )
  })
}
