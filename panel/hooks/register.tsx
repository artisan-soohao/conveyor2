import { atom, read, update } from 'claude-code'
/* Read-only: this pane displays Conveyor runs. It never approves, stops or changes anything. */
import type { Register } from 'claude-code'

import type { Expanded, RunView } from '../types'

const PANE = 'conveyor-runs'
const TITLE = 'Conveyor'
const POLL_MS = 3000
const SHOWN_RECENT = 5
const LOG_KEEP = 20
const TAIL_BYTES = 24 * 1024

const runsAtom = atom({ plugin: 'conveyor-panel', key: 'runs' } as const, [] as RunView[], { shape: 'runs-1' })
const expandedAtom = atom({ plugin: 'conveyor-panel', key: 'expanded' } as const, {} as Expanded, { shape: 'expanded-1' })
const checkedAtom = atom({ plugin: 'conveyor-panel', key: 'checkedAt' } as const, 0, { shape: 'checked-1' })

/* The run skill's stages, grouped into the steps the pane shows. */
export const STEPS: { label: string; stages: string[] }[] = [
  { label: 'Task', stages: ['PREFLIGHT', 'TASK'] },
  { label: 'Classify', stages: ['CLASSIFY'] },
  { label: 'Slot', stages: ['CLAIM', 'CLAIMED'] },
  { label: 'Plan', stages: ['PLAN', 'PLAN_GATE'] },
  { label: 'Build', stages: ['IMPLEMENT', 'GOALS'] },
  { label: 'Review', stages: ['REVIEW'] },
  { label: 'Test', stages: ['SUITE'] },
  { label: 'MR', stages: ['SHIP'] },
]

/* Index of the step a stage belongs to; -1 when unknown (NEEDS_HELP and the like). */
export const stepIndex = (stage: string | null): number =>
  stage ? STEPS.findIndex(s => s.stages.includes(stage)) : -1

export const isActive = (r: RunView) => r.state === 'running' || r.state === 'starting'

export const ageText = (fromIso: string, toMs: number): string => {
  const ms = toMs - Date.parse(fromIso)
  if (!Number.isFinite(ms) || ms < 0) return ''
  const min = Math.floor(ms / 60000)
  if (min < 60) return `${min} min`
  const h = Math.floor(min / 60)
  if (h < 48) return `${h} h ${min % 60} min`
  return `${Math.floor(h / 24)} d`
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
      const run = await readJson($, `${pdir}/${entry.name}/run.json`)
      if (run && run.id) found.push({ dir: `${pdir}/${entry.name}`, run })
    }
  }
  found.sort((a, b) => String(b.run.started_at).localeCompare(String(a.run.started_at)))
  // An approved plan continues as a new run naming the old one in resume_of.
  const resumed = new Set(found.map(f => f.run.resume_of).filter(Boolean))

  const out: RunView[] = []
  let finishedShown = 0
  const stopCache = new Map<string, boolean>()
  for (const { dir, run } of found) {
    const active = run.state === 'running' || run.state === 'starting'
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
    out.push({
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
      slot: run.slot || (journal.workspace && journal.workspace.slot) || null,
      log: active || waiting ? await readTail($, `${dir}/claude.log`) : [],
      plan: waiting ? planText(journal.plan) : null,
      isStopped: stopCache.get(repo) || false,
    })
  }
  return out
}

/* Only write when something changed, so the pane redraws on news alone. */
async function refresh($: any) {
  try {
    const next = await scan($).catch(() => null)
    if (next) {
      const prev = await read($, runsAtom)
      if (JSON.stringify(prev) !== JSON.stringify(next)) await update($, runsAtom, () => next)
    }
    await update($, checkedAtom, () => Date.now())
  } catch {
    // a poll that fails (e.g. while the session unloads) just waits for the next tick
  }
}

let ticking = false

/* Opens the pane; says why when it can't instead of failing silently. */
async function openPane($: any, when: string): Promise<string | null> {
  try {
    const opened = await $.ui.open({ id: PANE, title: TITLE })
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

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const runs = await read($, runsAtom)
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

    return (
      <Box flexDirection="column" gap={1}>
        <Text dimColor size="caption">
          {active.length} running · {waiting.length} waiting
          {checkedAt ? ` · checked ${new Date(checkedAt).toTimeString().slice(0, 8)}` : ''}
        </Text>
        {runs.length === 0 && <Text dimColor>No Conveyor runs yet. Start one with conveyor_start.</Text>}
        {[...waiting, ...active].map(card)}
        {recent.length > 0 && (
          <Box flexDirection="column" gap={0}>
            <Text dimColor size="caption">Recent</Text>
            {recent.map(r => (
              <Box key={`recent-${r.id}`} flexDirection="column">
                <Box flexDirection="row" justifyContent="space-between">
                  <Text size="caption">{r.key} <Text dimColor>· {(r.finishedAt || r.startedAt).slice(11, 16)} UTC</Text></Text>
                  <Text size="caption" color={r.outcome === 'pr_opened' ? 'success' : r.state === 'interrupted' || /failed|help|rejected|blocked/.test(r.outcome || '') ? 'error' : undefined}>
                    {r.outcome || r.state}
                  </Text>
                </Box>
                {r.summary && <Text dimColor size="caption" wrap="truncate-end">{r.summary}</Text>}
                {r.prUrl && <Text size="caption" color="suggestion">{r.prUrl}</Text>}
              </Box>
            ))}
          </Box>
        )}
      </Box>
    )
  })
}
