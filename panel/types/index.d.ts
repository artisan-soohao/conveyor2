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
  prUrl: string | null
  slot: string | null
  /** last lines of claude.log, oldest first */
  log: string[]
  /** the plan recorded at the plan gate, as text */
  plan: string | null
  /** whether <repo>/.conveyor/STOP exists */
  isStopped: boolean
}

/** What a run's card has expanded: its log or its plan. */
export type Expanded = Record<string, 'log' | 'plan'>

declare module 'claude-code' {
  interface PluginState {
    'conveyor-panel': {
      runs: Shaped<RunView[]>
      expanded: Shaped<Expanded>
      checkedAt: Shaped<number>
    }
  }
}
