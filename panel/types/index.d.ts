export type RunView = {
  id: string
  key: string
  text: string | null
  branch: string
  repo: string
  /** starting, running, finished or interrupted (run.json state) */
  state: string
  /** journal.json stage, e.g. CLASSIFY, PLAN_GATE, REVIEW */
  stage: string | null
  startedAt: string
  finishedAt: string | null
  outcome: string | null
  summary: string | null
  /** this run's PR, or the newest one an earlier finished run of the same ticket opened */
  prUrl: string | null
  /** when the run that opened prUrl finished */
  prAt: string | null
  /** what that run left open on its PR, one line */
  openItems: string | null
  /** the ticket's title, for finished runs that read one */
  title: string | null
  /** finished runs of this ticket folded into this row, itself included */
  tries: number
  slot: string | null
  /** last lines of claude.log, oldest first */
  log: string[]
  /** the plan recorded at the plan gate, as text */
  plan: string | null
  /** whether <repo>/.conveyor/STOP exists */
  isStopped: boolean
}

/** Why a stuck slot is stuck, from the record of the run that claimed it. */
export type StuckCause = {
  /** what stopped the run, in its own words, or what kept a finished run from freeing the slot */
  why: string
  /** how and where the run ended, e.g. "Needs help · at the MR step"; null when its record is missing */
  ended: string | null
  endedAt: string | null
  /** what to do about it */
  next: string
}

/** One slot of one project's pool, read from ~/.conveyor2/slots/<project>/state.json. */
export type SlotView = {
  project: string
  /** slot-N, or "slot-N" placeholders for capacity that has not been created yet */
  slot: string
  /** free | busy (its run is working) | held (its run is waiting for plan approval) | stale (claimed, but its run is over) | unused (not created yet) */
  status: 'free' | 'busy' | 'held' | 'stale' | 'unused'
  task: string | null
  branch: string | null
  claimedAt: string | null
  /** stage of the holding run, e.g. IMPLEMENT */
  stage: string | null
  /** why the slot is in this state, one line; a stuck slot has its cause instead */
  note: string | null
  /** set when the slot is stuck */
  cause: StuckCause | null
  lastError: string | null
}

/** Conveyor's own update, read from ~/.conveyor2/update.json. */
export type UpdateView = {
  /** installing | restart (installed after the running server started) | available | current */
  status: 'installing' | 'restart' | 'available' | 'current'
  installedSha: string | null
  availableSha: string | null
  checkedAt: number | null
  /** the last check or install failure, one line */
  lastError: string | null
  /** node and autoupdate.js as the running server recorded them; null before a server of this version started */
  runner: { node: string; script: string } | null
}

/** One project's Review switch. */
export type ProjectReview = {
  project: string
  /** the settings.json keys of its checkouts */
  slugs: string[]
  /** mixed: its checkouts differ */
  review: 'on' | 'off' | 'mixed'
}

/** The page shown of one project's PRs, 0 the newest. */
export type PrPage = { project: string; page: number }

/** What a run's card has expanded: its log or its plan. */
export type Expanded = Record<string, 'log' | 'plan'>

declare module 'claude-code' {
  interface PluginState {
    'conveyor-panel': {
      runs: Shaped<RunView[]>
      slots: Shaped<SlotView[]>
      expanded: Shaped<Expanded>
      checkedAt: Shaped<number>
      /** review on or off, per project */
      review: Shaped<ProjectReview[]>
      /** the opened project, whose Review switch and PRs show: '' while all are closed */
      openProject: Shaped<string>
      /** how far the open project's PRs are paged */
      prPage: Shaped<PrPage>
      /** whether the runs that ended without a PR are shown */
      noPrOpen: Shaped<boolean>
      update: Shaped<UpdateView | null>
      /** whether a press of Update is being answered */
      updateBusy: Shaped<boolean>
    }
  }
}
