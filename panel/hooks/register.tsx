import { atom, read, update } from 'claude-code'
/* Read-only for runs: this pane displays them and never approves, stops or changes one.
 * Its actions are Conveyor's own update (the Update button), each project's Review switch, which
 * writes ~/.conveyor2/settings.json (every run re-reads it before each review round), and
 * Open PR / Open MR, which opens a finished run's pull request in the default browser. */
import type { Register } from 'claude-code'

import type { Expanded, PrPage, ProjectReview, RunView, SlotView, StuckCause, UpdateView } from '../types'

const PANE = 'conveyor-runs'
const TITLE = 'Conveyor'
const SLOTS_PANE = 'conveyor-slots'
const SLOTS_TITLE = 'Conveyor slots'
const POLL_MS = 3000
const SHOWN_PER_PROJECT = 3
/* PRs an open project shows at once. Desktop cannot scroll one Box of a pane, so Newer / Older move through the rest. */
const PRS_PER_PAGE = 3
const LOG_KEEP = 20
const TAIL_BYTES = 24 * 1024

const runsAtom = atom({ plugin: 'conveyor-panel', key: 'runs' } as const, [] as RunView[], { shape: 'runs-2' })
const slotsAtom = atom({ plugin: 'conveyor-panel', key: 'slots' } as const, [] as SlotView[], { shape: 'slots-2' })
const expandedAtom = atom({ plugin: 'conveyor-panel', key: 'expanded' } as const, {} as Expanded, { shape: 'expanded-1' })
const checkedAtom = atom({ plugin: 'conveyor-panel', key: 'checkedAt' } as const, 0, { shape: 'checked-1' })
const updateAtom = atom({ plugin: 'conveyor-panel', key: 'update' } as const, null as UpdateView | null, { shape: 'update-1' })
const reviewAtom = atom({ plugin: 'conveyor-panel', key: 'review' } as const, [] as ProjectReview[], { shape: 'review-2' })
/* The opened project, whose Review switch and PRs show; '' while all are closed, as they start. */
const openProjectAtom = atom({ plugin: 'conveyor-panel', key: 'openProject' } as const, '' as string, { shape: 'open-project-2' })
/* How far the open project's PRs are paged; another project starts at its newest again. */
const prPageAtom = atom({ plugin: 'conveyor-panel', key: 'prPage' } as const, { project: '', page: 0 } as PrPage, { shape: 'pr-page-1' })
const noPrOpenAtom = atom({ plugin: 'conveyor-panel', key: 'noPrOpen' } as const, false as boolean, { shape: 'no-pr-open-1' })
const updateBusyAtom = atom({ plugin: 'conveyor-panel', key: 'updateBusy' } as const, false as boolean, { shape: 'update-busy-2' })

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
    availableSha: s.available_sha || null,
    checkedAt: Number(s.checked_at) || null,
    lastError: s.last_error || null,
    runner,
  }
}

/* Mirror of flag() and reviewEnabled() in engine/lib/settings.js: a project's own setting, else the one for every project, else on. */
const flag = (v: any): boolean | undefined => {
  if (typeof v === 'boolean') return v
  if (v && typeof v === 'object' && typeof v.enabled === 'boolean') return v.enabled
  return v === 'on' ? true : v === 'off' ? false : undefined
}
export const reviewOn = (s: any, slug: string): boolean =>
  flag(s?.projects?.[slug]?.review) ?? flag(s?.review) ?? true

/* The rows of one page, newest first. The last page is filled up from the one before, so the list keeps its height. */
export const pageOf = (total: number, page: number): { start: number; end: number; page: number; pages: number } => {
  const pages = Math.max(1, Math.ceil(total / PRS_PER_PAGE))
  const at = Math.min(Math.max(0, page), pages - 1)
  const start = Math.max(0, Math.min(at * PRS_PER_PAGE, total - PRS_PER_PAGE))
  return { start, end: Math.min(total, start + PRS_PER_PAGE), page: at, pages }
}

/* The settings CLI beside the updater: <pkg>/mcp/autoupdate.js → <pkg>/engine/lib/settings.js. */
export const settingsScript = (updaterScript: string): string =>
  fwd(updaterScript).replace(/\/mcp\/[^/]+$/, '/engine/lib/settings.js')

const short = (sha: string | null) => (sha ? sha.slice(0, 7) : 'unknown')

/* The run skill's stages, grouped into the steps the pane shows. */
export const STEPS: { label: string; stages: string[] }[] = [
  { label: 'Task', stages: ['PREFLIGHT', 'TASK'] },
  { label: 'Classify', stages: ['CLASSIFY'] },
  { label: 'Slot', stages: ['CLAIM', 'CLAIMED'] },
  { label: 'Plan', stages: ['PLAN', 'PLAN_GATE'] },
  { label: 'Build', stages: ['IMPLEMENT', 'TESTS', 'GOALS', 'RESOLVE'] },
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

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/* A run's day in local time, e.g. 23 Dec; '' when unknown. */
export const dayText = (iso: string | null): string => {
  const d = new Date(iso || '')
  return Number.isFinite(d.getTime()) ? `${d.getDate()} ${MONTHS[d.getMonth()]}` : ''
}

/* The ticket's title from ticket.txt ("KB-1: [BE] Fix the cart" → "Fix the cart"); null when there is none. */
export const ticketTitle = (text: string, key: string): string | null => {
  const line = text.split(/\r?\n/).find(l => l.trim()) || ''
  if (!line.startsWith(`${key}:`)) return null
  const full = line.slice(key.length + 1).trim()
  return full.replace(/^(\[[^\]]*\]\s*)+/, '') || full || null
}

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

/* What a finished run left behind. It no longer changes, so each is read once, not at every poll. */
const finishedCache = new Map<string, { journal: any; title: string | null }>()
async function readFinished($: any, dir: string, run: any): Promise<{ journal: any; title: string | null }> {
  const id = `${dir}|${run.finished_at}`
  const known = finishedCache.get(id)
  if (known) return known
  const j = (await readJson($, `${dir}/journal.json`)) || {}
  const title = ticketTitle(await $.fs.read(`${dir}/ticket.txt`).catch(() => ''), String(run.key || ''))
  const kept = { journal: { stage: j.stage, workspace: j.workspace, outcome: j.outcome }, title }
  if (run.finished_at) finishedCache.set(id, kept)
  return kept
}

/* Reads every project's runs: the active ones in full, every ticket with a PR and the latest without one briefly. */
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
  // A ticket's newest finished run; its older ones only add to `tries`.
  const newest = new Map<string, RunView>()
  const stopCache = new Map<string, boolean>()
  for (const { dir, run } of found) {
    const active = run.state === 'running' || run.state === 'starting'
    const project = projectName(run.repo)
    const ticket = `${project}|${run.key || run.id}`
    const later = newest.get(ticket)
    // A plan still waiting for approval keeps its own card.
    if (!active && later && run.outcome && (run.outcome.status !== 'waiting_plan_approval' || resumed.has(run.id))) {
      later.tries++
      if (!later.prUrl && run.outcome.pr_url) {
        later.prUrl = run.outcome.pr_url
        later.prAt = run.finished_at || run.started_at || null
        later.openItems = run.outcome.open_items || null
      }
      continue
    }
    const needsApproval = run.outcome && run.outcome.status === 'waiting_plan_approval' && !resumed.has(run.id)
    const { journal, title } = active || needsApproval
      ? { journal: (await readJson($, `${dir}/journal.json`)) || {}, title: null }
      : await readFinished($, dir, run)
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
      prAt: outcome && outcome.pr_url ? run.finished_at || run.started_at || null : null,
      openItems: outcome && outcome.open_items ? String(outcome.open_items) : null,
      title,
      tries: 1,
      slot: run.slot || (journal.workspace && journal.workspace.slot) || null,
      log: active || waiting ? await readTail($, `${dir}/claude.log`) : [],
      plan: waiting ? planText(journal.plan) : null,
      isStopped: stopCache.get(repo) || false,
    }
    out.push(view)
    if (!active && !waiting && !later) newest.set(ticket, view)
  }
  // Only now is it known which tickets have a PR (an older try may have opened it). Those all stay;
  // the rest are cut per project. A plan waiting for approval needs an answer, so it is never cut.
  const noPrShown = new Map<string, number>()
  return out.filter(r => {
    if (isActive(r) || r.outcome === 'waiting_plan_approval' || r.prUrl) return true
    const project = projectName(r.repo)
    const shown = noPrShown.get(project) || 0
    noPrShown.set(project, shown + 1)
    return shown < SHOWN_PER_PROJECT
  })
}


const fwd = (p: string) => String(p || '').replace(/\\/g, '/')

/* A project is its repo folder's name, so checkouts of one repo in two places count as one. */
const projectName = (repo: string) => sep(fwd(repo)).split('/').pop() || 'Unknown project'

/* A slot's state from its holding run: working, waiting for plan approval, or over (never released). */
export const slotStatus = (
  entry: { status?: string } | undefined,
  run: { state?: string; outcome?: { status?: string } | null } | null,
): { status: SlotView['status']; note: string | null } => {
  if (!entry || entry.status !== 'claimed') return { status: 'free', note: null }
  if (!run) return { status: 'stale', note: null }
  if (run.state === 'running' || run.state === 'starting') return { status: 'busy', note: null }
  const outcome = run.outcome && run.outcome.status
  if (outcome === 'waiting_plan_approval') return { status: 'held', note: 'Waiting for plan approval; the slot stays held.' }
  return { status: 'stale', note: null }
}

/* Why a stuck slot is stuck, and what to do: what stopped its run, or what kept a finished run from freeing it. */
export const stuckCause = (
  task: string | null,
  run: { state?: string; finished_at?: string | null; slot_note?: string | null; outcome?: { status?: string; reason?: string; summary?: string; retry_after?: string } | null } | null,
  stage: string | null,
  now: number,
): StuckCause => {
  if (!run) {
    return {
      why: 'The record of the run that claimed it is missing, so what stopped it is not known.', ended: null, endedAt: null,
      next: 'Check the slot for work you want to keep, then ask Claude to free it.',
    }
  }
  const o = run.outcome || {}
  const status = o.status || run.state || 'ended'
  const step = STEPS[stepIndex(stage)]
  const ticket = task || 'the run'
  // "kept slot-1: it has uncommitted changes" and "could not free slot-1: …" say what blocked the slot.
  // "kept slot-1 (needs_help: work may be in it)" only repeats the outcome, whose summary says more.
  const blocked = /^(kept|could not free) \S+: ([\s\S]+)$/.exec(run.slot_note || '')
  const resume = `Ask Claude to resume ${ticket}. It goes on from the last finished step, in this slot.`
  return {
    why: blocked ? `The run is over, but its slot could not be freed: ${blocked[2]}`
      : o.summary || 'The run ended without saying why.',
    ended: `${outcomeLabel(status)}${step ? ` · at the ${step.label} step` : ''}`,
    endedAt: run.finished_at || null,
    next: blocked ? (blocked[1] === 'kept' ? 'Save or discard the work in the slot, then ask Claude to free it.' : 'Fix that, then ask Claude to free the slot.')
      : o.reason === 'usage_limit' && Date.parse(o.retry_after || '') > now ? 'Nothing: it resumes by itself once the limit resets, while Claude is open.'
      : o.reason === 'stopped' ? `Delete the STOP file, then ask Claude to resume ${ticket}.`
      : ['interrupted', 'env_failed', 'blocked'].includes(status) ? resume
      : 'Finish what is left, then ask Claude to free the slot.',
  }
}

/* What the newest run with a config says of its project (runs/ also holds non-run folders such as tickets/); null with no such run. */
async function projectInfo($: any, runsRoot: string, dirName: string): Promise<{ name: string | null; slug: string | null; slotCount: number } | null> {
  const runDirs = (await $.fs.list(`${runsRoot}/${dirName}`).catch(() => []))
    .filter((d: any) => d.kind === 'dir').map((d: any) => d.name).sort().reverse()
  for (const d of runDirs) {
    const dir = `${runsRoot}/${dirName}/${d}`
    const cfg = await readJson($, `${dir}/resolved-config.json`)
    if (!cfg) continue
    const run = await readJson($, `${dir}/run.json`)
    const count = cfg.workspace && cfg.workspace.slots && cfg.workspace.slots.count
    return {
      name: run && run.repo ? projectName(run.repo) : null,
      slug: (cfg.project && cfg.project.slug) || null,
      slotCount: Number.isFinite(count) ? count : 0,
    }
  }
  return null
}

/* A project with no run yet goes by its folder: the repo's name and a hash of its path. */
const folderProject = (dirName: string) => dirName.replace(/-[0-9a-f]{6}$/, '')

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
    const info = await projectInfo($, runsRoot, proj.name)
    const name = (info && info.name) || folderProject(proj.name)
    const count = Math.max(Object.keys(slots).length, info ? info.slotCount : 0)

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
        cause: status === 'stale' ? stuckCause(e.task || null, run, journal ? journal.stage || null : null, Date.now()) : null,
        note: note || (status === 'free' && e.last_error ? 'Last claim failed; setup will run again.' : null),
        lastError: status === 'free' ? e.last_error || null : null,
      })
    }
    for (let i = names.length; i < count; i++) {
      out.push({ project: name, slot: `slot ${i + 1}`, status: 'unused', task: null, branch: null, claimedAt: null, stage: null, cause: null, note: 'Not created yet; made on first claim.', lastError: null })
    }
  }
  return out
}

async function scanUpdate($: any): Promise<UpdateView | null> {
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  if (!home) return null
  return updateView(await readJson($, `${sep(fwd(home))}/.conveyor2/update.json`), Date.now())
}

/* Runs `node autoupdate.js install` as the running server recorded it: it looks for the newest main and installs it if it
 * is not installed yet. Its last stdout line is JSON. */
async function runInstaller($: any): Promise<any> {
  const u = await read($, updateAtom)
  if (!u || !u.runner) return { started: false, reason: 'Restart Claude once so Conveyor can record its updater, then try again.' }
  await update($, updateBusyAtom, () => true)
  try {
    const r = await $.process.run([u.runner.node, u.runner.script, 'install'], { timeoutMs: 60000 })
    const last = String(r.stdout || '').trim().split(/\r?\n/).pop() || ''
    try { return JSON.parse(last) } catch { return { started: false, reason: (r.stderr || last || `exit ${r.exitCode}`).trim().slice(0, 200) } }
  } catch (err: any) {
    return { started: false, reason: String((err && err.message) || err).slice(0, 200) }
  } finally {
    await update($, updateBusyAtom, () => false)
    await refresh($)
  }
}

/* Review per project, for every project with a run or a slot. Checkouts of one repo share a switch, as they share a row. */
async function scanReview($: any): Promise<ProjectReview[]> {
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  if (!home) return []
  const base = `${sep(fwd(home))}/.conveyor2`
  const dirs = async (root: string): Promise<string[]> =>
    (await $.fs.list(root).catch(() => [])).filter((d: any) => d.kind === 'dir').map((d: any) => d.name)
  const withSlots = await dirs(`${base}/slots`)
  const settings = await readJson($, `${base}/settings.json`)
  const found = new Map<string, string[]>()
  for (const dirName of new Set([...withSlots, ...(await dirs(`${base}/runs`))])) {
    const info = await projectInfo($, `${base}/runs`, dirName)
    if (!info && !withSlots.includes(dirName)) continue
    const project = (info && info.name) || folderProject(dirName)
    found.set(project, [...(found.get(project) || []), (info && info.slug) || dirName])
  }
  return [...found].map(([project, slugs]) => {
    const on = slugs.filter(slug => reviewOn(settings, slug)).length
    return { project, slugs, review: on === slugs.length ? 'on' : on === 0 ? 'off' : 'mixed' }
  })
}

/* Switch review for one project, all its checkouts; its runs in flight pick it up at their next review round. */
async function setReview($: any, p: ProjectReview, on: boolean) {
  const u = await read($, updateAtom)
  if (!u || !u.runner) { $.ui.toast('Restart Claude once so the panel can change Conveyor settings, then try again.'); return }
  try {
    for (const slug of p.slugs) {
      const r = await $.process.run([u.runner.node, settingsScript(u.runner.script), 'set', 'review', on ? 'on' : 'off', slug], { timeoutMs: 30000 })
      if (r.exitCode !== 0) throw new Error((r.stderr || r.stdout || `exit ${r.exitCode}`).trim())
    }
    $.ui.toast(on ? `Review on for ${p.project}: its runs review from their next round.` : `Review off for ${p.project}: its runs skip review from their next round; PRs open as drafts.`)
  } catch (err: any) {
    $.ui.toast(`Review switch for ${p.project} not saved: ${String((err && err.message) || err).slice(0, 200)}`)
  }
  // From disk, so the switch shows what was saved even when a checkout failed.
  const saved = await scanReview($).catch(() => null)
  if (saved) await update($, reviewAtom, () => saved)
}

/* The one Update button: checks now, and installs when there is something newer. */
async function installUpdate($: any) {
  const r = await runInstaller($)
  if (r && r.reason === 'Already up to date.') $.ui.toast('Conveyor is up to date.')
  else $.ui.toast(r && r.started ? `Installing Conveyor ${short(r.sha)}…` : `Conveyor update not started: ${(r && r.reason) || 'unknown reason'}`)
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
    if (rev && JSON.stringify(rev) !== JSON.stringify(await read($, reviewAtom))) await update($, reviewAtom, () => rev)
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

/* A stuck slot's root cause, how its run ended, and what to do. */
function causeBlock({ Box, Text }: any, cause: StuckCause, now: number) {
  const age = cause.endedAt ? ageText(cause.endedAt, now) : ''
  return (
    <Box flexDirection="column" gap="sm">
      <Box flexDirection="column">
        <Text size="caption" bold color="error">Root cause</Text>
        <Text size="caption" wrap="wrap">{cause.why}</Text>
        {cause.ended && <Text dimColor size="caption" wrap="wrap">{cause.ended}{age ? ` · ${age} ago` : ''}</Text>}
      </Box>
      <Box flexDirection="column">
        <Text size="caption" bold>What to do</Text>
        <Text size="caption" wrap="wrap">{cause.next}</Text>
      </Box>
    </Box>
  )
}

const SLOT_ORDER: SlotView['status'][] = ['stale', 'held', 'busy', 'free', 'unused']

/* Each project with every slot: its state, task, stage, branch and why it is stuck. Stuck slots, and projects with one, come first. */
function slotList({ Box, Text }: any, all: SlotView[], now: number) {
  const slots = [...all].sort((a, b) => SLOT_ORDER.indexOf(a.status) - SLOT_ORDER.indexOf(b.status))
  const projects = [...new Set([...slots.filter(s => s.status === 'stale'), ...all].map(s => s.project))]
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
            {s.note && <Text dimColor size="caption" wrap="wrap">{s.note}</Text>}
            {s.cause && (
              <Box flexDirection="column" paddingX={1} borderStyle="round" borderColor="error">{causeBlock({ Box, Text }, s.cause, now)}</Box>
            )}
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

  /* Every project's slots in one place: a pane of its own, opened by /conveyor-slots. */
  on('ui.render', { component: 'Pane', requestId: SLOTS_PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const slots = await read($, slotsAtom)
    const checkedAt = await read($, checkedAtom)
    const now = checkedAt || Date.now()
    const free = slots.filter(s => s.status === 'free' || s.status === 'unused').length
    const projects = [...new Set(slots.map(s => s.project))]
    return (
      <Box flexDirection="column" gap={1}>
        <Text dimColor size="caption">
          {projects.length} project{projects.length === 1 ? '' : 's'} · {free} of {slots.length} slots free
          {checkedAt ? ` · checked ${new Date(checkedAt).toTimeString().slice(0, 8)}` : ''}
        </Text>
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
      const age = ageText(r.finishedAt || r.startedAt, now)
      const isBad = r.state === 'interrupted' || /failed|help|rejected|blocked/.test(status)
      return (
        <Box key={`recent-${r.id}`} flexDirection="column" paddingX={1} borderStyle="round" borderDimColor>
          <Box flexDirection="row" justifyContent="space-between" gap={1}>
            <Text bold wrap="truncate-end">{r.key}{r.text ? ` · ${r.text.slice(0, 40)}` : ''}</Text>
            <Text size="caption" color={isBad ? 'error' : undefined}>{outcomeLabel(status)}</Text>
          </Box>
          <Text dimColor size="caption" wrap="truncate-end">
            {[age && `${age} ago`, r.tries > 1 && `${r.tries} tries`].filter(Boolean).join(' · ')}
          </Text>
          {r.summary && <Text dimColor size="caption" wrap="truncate-end">{r.summary}</Text>}
        </Box>
      )
    }

    /* A ticket with a PR. A newer try that ended badly shows its outcome instead of the PR's.
     * keepsOpenLine leaves the open-items line in place when empty, so paging does not move the buttons. */
    const prRow = (r: RunView, keepsOpenLine: boolean) => {
      const pr = prName(r.prUrl!)
      const isOpened = r.outcome === 'pr_opened'
      const what = r.title || r.text || r.summary
      return (
        <Box key={`pr-${r.id}`} flexDirection="column" paddingX="sm" paddingY="sm" gap="xs" borderStyle="round" borderDimColor>
          <Box flexDirection="row" justifyContent="space-between" gap={1}>
            <Text bold wrap="truncate-end">{r.key}</Text>
            <Text size="caption" color={!isOpened ? 'error' : r.openItems ? 'warning' : 'success'}>
              {!isOpened ? outcomeLabel(r.outcome || r.state) : r.openItems ? 'Open items' : `${pr.kind} opened`}
            </Text>
          </Box>
          {what && <Text size="caption" wrap="truncate-end">{what}</Text>}
          {(r.openItems || keepsOpenLine) && <Text dimColor size="caption" wrap="truncate-end">{r.openItems ? `Open: ${r.openItems}` : '\u00a0'}</Text>}
          <Box flexDirection="row" justifyContent="space-between" gap={1}>
            <Text dimColor size="caption">
              <Link href={r.prUrl!}>{pr.ref}</Link>{[dayText(r.prAt), r.tries > 1 && `${r.tries} tries`].filter(Boolean).map(t => ` · ${t}`).join('')}
            </Text>
            <Button key={`open-pr-${r.id}`} label={`Open ${pr.kind}`} onPress={() => openInBrowser($, r.prUrl!)} />
          </Box>
        </Box>
      )
    }

    const byProject = (rows: RunView[]) => [...new Set(rows.map(r => projectName(r.repo)))]
      .map(title => ({ title, rows: rows.filter(r => projectName(r.repo) === title) }))
    // Newest PR first, so the project with the latest PR leads.
    const prGroups = byProject(recent.filter(r => r.prUrl).sort((a, b) => String(b.prAt).localeCompare(String(a.prAt))))
    const noPr = recent.filter(r => !r.prUrl)
    const openProject = await read($, openProjectAtom)
    const noPrOpen = await read($, noPrOpenAtom)
    const prPage = await read($, prPageAtom)

    /* An open project's PRs, a page at a time so the panel stays short however many there are. */
    const prList = (g: { title: string; rows: RunView[] }) => {
      const at = pageOf(g.rows.length, prPage.project === g.title ? prPage.page : 0)
      const isPaged = at.pages > 1
      const go = (page: number) => () => update($, prPageAtom, () => ({ project: g.title, page }))
      const keepsOpenLine = isPaged && g.rows.some(r => r.openItems)
      return (
        <Box flexDirection="column" gap="sm">
          {g.rows.slice(at.start, at.end).map(r => prRow(r, keepsOpenLine))}
          {isPaged && (
            <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap={1}>
              <Text dimColor size="caption">{at.start + 1}–{at.end} of {g.rows.length}</Text>
              <Box flexDirection="row" gap={1}>
                {/* Both always show, so neither moves under the pointer; at an end of the list one is dim and its press stays put. */}
                <Button key="prs-newer" label="Newer" dimColor={at.page === 0} onPress={go(Math.max(at.page - 1, 0))} />
                <Button key="prs-older" label="Older" dimColor={at.page === at.pages - 1} onPress={go(Math.min(at.page + 1, at.pages - 1))} />
              </Box>
            </Box>
          )}
        </Box>
      )
    }

    const reviews = await read($, reviewAtom)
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
            {upd.status === 'installing' ? `Installing Conveyor ${short(upd.availableSha)}…`
              : upd.status === 'restart' ? `Conveyor ${short(upd.installedSha)} installed`
              : upd.status === 'available' ? `Conveyor update available: ${short(upd.availableSha)}`
              : `Conveyor ${short(upd.installedSha)} · up to date`}
            {upd.checkedAt && upd.status !== 'restart' ? ` · checked ${new Date(upd.checkedAt).toTimeString().slice(0, 5)}` : ''}
          </Text>
          {(upd.status === 'current' || upd.status === 'available') && (
            <Button key="update-install" label={busy ? 'Checking…' : 'Update'} onPress={() => { if (!busy) return installUpdate($) }} />
          )}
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

    const toggleProject = (p: string) => async () => {
      await update($, prPageAtom, () => ({ project: p, page: 0 }))
      await update($, openProjectAtom, () => (p === openProject ? '' : p))
    }

    /* A line per project with a stuck slot, leading to it; none while no slot is stuck. */
    const stuck = slots.filter(s => s.status === 'stale')
    const stuckBlock = [...new Set(stuck.map(s => s.project))].map(p => {
      const mine = stuck.filter(s => s.project === p)
      return (
        <Box key={`stuck-line-${p}`} flexDirection="row" justifyContent="space-between" alignItems="center" gap={1} paddingX={1} borderStyle="round" borderColor="error">
          <Text size="caption" color="error" wrap="truncate-end">
            {[`${mine.length} slot${mine.length === 1 ? '' : 's'} stuck`, mine.map(s => s.task || s.slot).join(', ')].join(' · ')}
          </Text>
          <Button key={`see-why-${p}`} label={p === openProject ? 'Close' : 'See why'} onPress={toggleProject(p)} />
        </Box>
      )
    })

    /* An opened project's slots: a dot and a count for each state, then a line for each slot at work. A stuck slot has its own block. */
    const slotsRow = (mine: SlotView[]) => {
      const byState = SLOT_ORDER.slice().reverse().flatMap(st => mine.filter(s => s.status === st))
      const parts = ([['free', 'unused'], ['busy'], ['held'], ['stale']] as SlotView['status'][][])
        .map(sts => ({ n: mine.filter(s => sts.includes(s.status)).length, label: SLOT_LABEL[sts[0]!].toLowerCase() }))
        .filter(x => x.n).map(x => `${x.n} ${x.label}`)
      return (
        <Box flexDirection="column">
          <Box flexDirection="row" justifyContent="space-between" gap={1}>
            <Text size="caption">Slots</Text>
            <Text size="caption">
              {byState.map(s => <Text color={SLOT_COLOR[s.status === 'unused' ? 'free' : s.status]}>●</Text>)}
              <Text dimColor> {parts.join(' · ') || 'None yet'}</Text>
            </Text>
          </Box>
          {mine.filter(s => s.status === 'busy' || s.status === 'held').map(s => (
            <Box flexDirection="row" justifyContent="space-between" gap={1}>
              <Text dimColor size="caption" wrap="truncate-end">{[s.slot, s.task, STEPS[stepIndex(s.stage)]?.label].filter(Boolean).join(' · ')}</Text>
              <Text size="caption" color={SLOT_COLOR[s.status]}>{s.status === 'held' ? 'Waiting for approval' : SLOT_LABEL[s.status]}</Text>
            </Box>
          ))}
        </Box>
      )
    }

    /* One row per project, the one with the latest PR first. Opening one puts a border round it, its slots and why any is stuck, its Review switch and its PRs, and closes the others. */
    const projects = [...new Set([...prGroups.map(g => g.title), ...slots.map(s => s.project), ...reviews.map(r => r.project)])]
    const projectsBlock = projects.length > 0 && (
      <Box flexDirection="column" gap={1}>
        <Text bold>Projects</Text>
        {projects.map(p => {
          const isOpen = p === openProject
          const prs = prGroups.find(g => g.title === p)
          const review = reviews.find(r => r.project === p)
          const mine = slots.filter(s => s.project === p)
          const count = (...st: SlotView['status'][]) => mine.filter(s => st.includes(s.status)).length
          const inUse = [count('busy') && `${count('busy')} busy`, count('held') && `${count('held')} held`, count('stale') && `${count('stale')} stuck`].filter(Boolean)
          const sum = [
            prs ? `${prs.rows.length} PR${prs.rows.length === 1 ? '' : 's'}` : 'No PRs yet',
            ...(inUse.length ? inUse : mine.length ? [`${count('free', 'unused')} free`] : []),
          ]
          return (
            <Box key={`project-row-${p}`} flexDirection="column" {...(isOpen ? { paddingX: 'md', paddingY: 'sm', gap: 'md', borderStyle: 'round', borderColor: 'suggestion' } : {})}>
              <Box flexDirection="row" justifyContent="space-between" gap={1}>
                <Button key={`project-${p}`} plain label={`${isOpen ? '▾' : '▸'} ${p}`} onPress={toggleProject(p)} />
                <Text size="caption" color={count('stale') ? 'error' : undefined} dimColor={!count('stale')}>{sum.join(' · ')}</Text>
              </Box>
              {isOpen && mine.map(s => s.cause && (
                <Box key={`stuck-${p}-${s.slot}`} flexDirection="column" paddingX="sm" paddingY="sm" gap="sm" borderStyle="round" borderColor="error">
                  <Box flexDirection="row" justifyContent="space-between" gap={1}>
                    <Text size="caption" bold wrap="truncate-end">{s.slot}{s.task ? ` · ${s.task}` : ''}</Text>
                    <Text size="caption" color="error">{SLOT_LABEL.stale}</Text>
                  </Box>
                  {causeBlock({ Box, Text }, s.cause, now)}
                </Box>
              ))}
              {isOpen && slotsRow(mine)}
              {isOpen && review && (
                <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap={1}>
                  <Text size="caption">Code review</Text>
                  <Button key={`review-${p}`} label={`Review: ${review.review}`} onPress={() => setReview($, review, review.review !== 'on')} />
                </Box>
              )}
              {isOpen && prs && prList(prs)}
            </Box>
          )
        })}
      </Box>
    )

    return (
      <Box flexDirection="column" gap={1}>
        <Text dimColor size="caption">
          {active.length} running · {waiting.length} waiting
          {checkedAt ? ` · checked ${new Date(checkedAt).toTimeString().slice(0, 8)}` : ''}
        </Text>
        {updateBlock}
        {runs.length === 0 && <Text dimColor>No Conveyor runs yet. Start one with conveyor_start.</Text>}
        {stuckBlock}
        {[...waiting, ...active].map(card)}
        {projectsBlock}
        {noPr.length > 0 && (
          <Box flexDirection="column">
            <Box flexDirection="row" justifyContent="space-between" gap={1}>
              <Button key="no-pr" plain label={`${noPrOpen ? '▾' : '▸'} Ended without a PR`} onPress={() => update($, noPrOpenAtom, v => !v)} />
              <Text dimColor size="caption">{noPr.length}</Text>
            </Box>
            {noPrOpen && byProject(noPr).map(g => (
              <Box key={`no-pr-${g.title}`} flexDirection="column">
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
