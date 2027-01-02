# Conveyor 2 architecture

How Conveyor 2 works inside. To use it, see the [README](../README.md). For the reasons behind
these choices, see [DECISIONS.md](../DECISIONS.md).

## Layout

```
mcp/                 the MCP server and everything outside the run
  server.js          the conveyor_* tools
  runs.js            start, resume, status, auto-resume, approval expiry, dead-launcher reaper
  launcher.js        the detached process that owns one run
  lean.js            what a run's Claude Code loads (run.mcp_servers, plugins)
  ticket-direct.js   a run's Jira read, labels and transitions, with no model
  jira-direct.js     stdio JSON-RPC client for an MCP server (polls, ticket reads)
  scheduler.js       poll loop, scheduler groups, poll health
  usage-limit.js     reads the usage-limit reset time from a run's output
  init.js doctor.js setup.js autoupdate.js notify.js stream-log.js
engine/              the bundled Claude Code plugin (conveyor2)
  skills/run/        the run skill (SKILL.md) and its helpers in lib/:
                     journal.js open.js classify.js batches.js preflight.js pr-sections.js ...
  agents/            classify, planner, plan-reviewer, implementer, test-author, reviewer
  hooks/             guardrails (hooks.json, lib/guard.js)
  review/            the code review engine (engine.js)
  lib/               config.js resume.js slots.js stop.js yaml.js common.js
  schema/            config.schema.json
panel/               conveyor-panel plugin (read-only runs and slots panes)
```

State lives under `~/.conveyor2/`: `runs/<project>/<run-id>/` (one folder per run),
`runs/<project>/tickets/<KEY>/journal.json` (the latest checkpoints for each ticket),
`slots/<project>/slot-N`, `scheduler.json`, `scheduler-search.log` and `scheduler.yml`.

## Run lifecycle

1. **Start.** `conveyor_start` (or a scheduler poll) writes `task.json` and `resolved-config.json`
   into a new run folder. It then starts `launcher.js` detached, so the run outlives the chat and
   the server. A machine-wide lock stops two live runs of the same ticket.
2. **Launcher.** It runs `ticket-direct.js start`, then `claude -p` with the engine as its plugin
   and `CONVEYOR2_RUN_DIR` set (which arms the guard hooks). It also applies the lean-run flags and
   streams output to `claude.log` / `claude.jsonl`. It touches `launcher.alive` every 30 s and
   enforces `runner.hard_timeout_minutes` (default 120). The run waits for background agents up to
   that limit.
3. **Run skill.** It goes through these stages, each recorded with
   `journal.js checkpoint <STAGE>`: `CLASSIFY → PLAN → IMPLEMENT → TESTS → GOALS → REVIEW → SUITE →
   SHIP`. Classify comes before the slot claim; implement and tests run after it. Review and fix
   share `stages.review.max_fix_loops`. Ship squashes, pushes and opens the PR or MR.
4. **End.** The launcher reads the outcome, or recognises a usage limit when there isn't one. It
   runs `ticket-direct.js end`, frees the slot if the work is safe, records the final state and
   sends a desktop notification.

**Outcomes:** `pr_opened` (a PR with open items is a draft labelled `open-items`, reached through
the `OPEN_ITEMS` stage); `needs_help` (code but no PR: the push or the PR tool failed); `needs_detail`,
`plan_rejected`, `env_failed` or `blocked` (stopped before any code); `interrupted` (resumable).

**Scheduled runs** never wait for a human. The plan is posted to the ticket as a record, open
questions are settled the narrower way, and the MR lists them under **Decisions made**, next to
an **Impact** section.

## Pipeline runner (`runner.pipeline: true`)

The launcher runs three phases instead of one session:

1. **Run session** up to GOALS. `journal.js checkpoint GOALS` (or `set stage REVIEW|SUITE`) exits 5 with
   `handoff: true` when `CONVEYOR2_PIPELINE=1`; the skill ends the session.
2. **`mcp/pipeline.js`** (no model in the loop): commit the round, `review/engine.js run`, `route()` the
   blockers (finding on a test path → test author; any other finding or undelivered goal → implementer), one `claude -p --json-schema` per agent with the engine plugin (hooks) and
   `CONVEYOR2_RUN_DIR`, then SUITE run directly and `classify-red.js`. Writes `pipeline.json`.
3. **SHIP session** (skill section "Pipeline: SHIP session"): step 11, or 10 then 11 for `needs_help`.

Every child (session, engine, agent, suite) is the launcher's `current`, so the STOP file and the hard
timeout still end it. A usage limit met by a fix agent ends the run as `interrupted` / `usage_limit` like a
session's. A resumed run at REVIEW or SUITE hands over the same way.

Review engine: every round is one code review of the full branch diff. The reviewer judges each open goal
and earlier finding from the code (proven / unproven, with a reason) and reports new defects. No tests are
run and no proofs are checked; SUITE then runs only the task's own tests (`suite-cmd.js`).

## Conflict runs (`task.json` `only: "conflicts"`)

`mcp/conflicts.js`. `scheduler.pollAll` calls `scan()` for every project with `conflicts.auto` (its own throttle and health
entry, `conflicts <project>`, in `scheduler.json`), before it picks up tickets. `scan` matches CONFLICTING PRs from
`gh pr list` to run records by branch and PR URL, and starts a run that resumes the ticket's latest one.

The launcher then calls `fix()` instead of a run session: claim → `git merge --no-commit` → resolver agent (`callAgent`)
→ checks → commit → **claim again** (setup, prepare and migrations for the merged tree) → `pipeline.reviewAndSuite` with
`ctx.suiteBase` = the old merge-base → push → PR comment. `journal.js resume` keeps every checkpoint before REVIEW and gives a
fresh fix budget. Every other end releases the slot and resets the local branch to the PR's head. A cut-off conflict run
starts its merge again: the half-made one in its slot is dropped before the claim could commit it. `CONVEYOR2_GH` names a
stand-in for `gh` in tests.

## Classify (deterministic first)

`classify.js` reads `ticket.txt` (the summary and Description; comments aren't counted) and sorts
the ticket by its evidence: acceptance criteria, a reproduction, or neither. It also reads
blockers from the `Parent:` / `Link:` header lines. It exits 0 when it has decided. Exit 3 means
it couldn't, and only then does the haiku `conveyor-classify` agent run.

## Resume and checkpoints

`engine/lib/resume.js`. Each checkpoint stores its inputs: the ticket fingerprint (summary plus
description), a config hash, and the branch HEAD for stages after the slot claim. A resumed run
keeps every checkpoint whose inputs haven't changed, copies those stages' files, and starts at the
first stage left.

- An edited ticket redoes everything from CLASSIFY.
- A config change redoes PLAN onward. The hash leaves out store, scheduler, notify, plan approval
  mode, `run.*` and `agents.*`.
- A HEAD moved by anyone other than Conveyor redoes PLAN onward.
- A plan someone approved is kept unless the ticket changed.
- A new run of a ticket (not `fresh`) reuses CLASSIFY and PLAN from `tickets/<KEY>/journal.json` by
  the same rules. In a `gated` project it only reuses a plan someone approved.
- **`plan.json` is the only plan.** The journal's `plan` field is a mirror for the panel, rewritten
  from the file at each PLAN checkpoint and each resume. Edit `plan.json` before approving, and
  the run uses your edit.

Automatic resumes:

- A usage-limited run gets `retry_after` (the reset time plus 2 minutes, or an hour if the reset
  time can't be read).
- An interrupted scheduled run resumes at the next poll.
- `runs.autoResume` gives up after 6 automatic resumes in a row.
- A run whose launcher died is recorded `interrupted` / `launcher_died`. The launcher's process ID
  and start time are checked against process-ID reuse. The panel spots one whose heartbeat is
  older than 3 minutes.

## Slots and approval TTL

`engine/lib/slots.js`. A slot is a git worktree in `~/.conveyor2/slots/<project>/slot-N`, created
lazily up to `workspace.slots.count` and then reused. `copy` files are copied in when the slot is
built. `setup` commands run on creation and again when a lockfile changes. `prepare` commands run on
every claim, after the task branch is checked out (branch-dependent state: create the slot's databases if
missing, migrate them). A failed `prepare` frees the slot as `env_failed` but keeps `setup_ok`, so the next
claim does not reinstall.

`workspace.slots.stack` names a stack (`engine/lib/stack.js`, `~/.conveyor2/stacks/<name>.yml`): repos that share
local databases. Before `prepare`, every claim syncs it: fetch each repo's base; if one moved, run each repo's
migrate in stack order from its own worktree in `~/.conveyor2/stacks/<name>/`, with the checkout's `.env`. One sync
at a time (lock); a failure is `STACK_FAILED` and handled like a failed `prepare`. Typical Laravel prepare after it:
`{engine}/bin/laravel/sync-schema.php` (rebuild the slot DBs from the local DBs' structure), `php artisan migrate`
(only what the branch adds), `{engine}/bin/laravel/require-tables.php` (fail fast). A slot is freed when
its PR is open or when the run stopped before writing code. A crashed run keeps its slot, and the
next claim for the same ticket adopts it. Uncommitted work becomes a
`conveyor: <KEY> checkpoint` commit, and unpushed commits are kept. `workspace.provider: script`
hands all of this to the project's own pool script.

A run waiting for plan approval keeps its slot for `stages.plan.approval_ttl_hours` (default 24;
0 = no limit). After that, `runs.expireApprovals` frees the slot unless it holds work that isn't
on the remote. Approving later claims a slot again.

## Guardrails and STOP

Runs use `bypassPermissions`, so the hooks in `engine/hooks` are the safety net. They fail closed
inside a run and do nothing outside one. They deny:

- pushing anything but the run's own branch (never a protected branch), force pushes and branch
  deletes;
- merges, and PRs into any branch but `scm.pr.target`, including through GitHub and GitLab MCP
  tools;
- writing outside the slot, committing `.env` or secrets, `git clean -x`, and worktree surgery.

Run `node engine/tests/guardrails/run.js` after any change.

**STOP** (`engine/lib/stop.js`; `limits.stop_file`, default `.conveyor/STOP`) is enforced in code:

- `journal.js` refuses `set stage` with exit 4 and records `interrupted` / `stopped`. Checkpoints
  are still recorded.
- The guard denies pushes, PR/MR changes, `gh`/`glab api` writes, Jira writes (including
  Atlassian V2's `executeWrite` / `executeDestructive`; `executeRead` stays allowed) and new agents.
- The launcher ends the run after a 60 s grace (`CONVEYOR2_STOP_GRACE_MS`). It keeps the slot,
  skips the Jira end update, and starts nothing.
- `conveyor_start` and `conveyor_resume` refuse, and auto-resume waits, until the file is gone.

## Lean runs

`mcp/lean.js`. With `run.mcp_servers` set:

- `--strict-mcp-config --mcp-config <run>/run-mcp.json` loads only those servers, which also keeps
  claude.ai connectors out.
- `--settings <run>/run-settings.json` switches off, through `enabledPlugins`, every plugin except
  the engine, the plugins of the configured skills (`stages.*.skill`, preflight `skill:` services)
  and `run.plugins`.

User settings (permissions, hooks, env) still load. Both files are mode 0600 and removed when the
run ends. Auto-memory is off for every run (`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`).

## Direct Jira: reads, claims and polls

`mcp/jira-direct.js` starts an MCP server from its Claude Code definition (local scope, then
`.mcp.json`, then user scope) and talks JSON-RPC over stdio, with no model. The Atlassian cloud ID
is cached in `~/.conveyor2/atlassian-cloud-ids.json`. When the server's output says its login has
expired, the call fails at once with that error.

`mcp/ticket-direct.js` uses `tracker.mcp_server`, else `scheduler.mcp_server`, else the one Jira
server (`atlassian` or `jira` in its name) in `run.mcp_servers`:

- `start` (launcher): writes `ticket.txt` as plain text and adds `conveyor-running`, for every
  run. A scheduled run also loses its scheduler label.
- `claimed` (run skill, after the slot claim): transitions to `tracker.states.claimed`.
- `end` (launcher), for every run, scheduled or started by hand: swaps `conveyor-running` (and
  the other final label an earlier run left) for `conveyor-pr-open` or `conveyor-needs-help`, and
  makes the `pr_open` transition. An interrupted run keeps `conveyor-running`.

What happened goes into `tracker.json`. The run skill does by hand any step not marked done.
Comments on the ticket are still written by the model (`jira-adapter`'s `tracker.comment`:
`addCommentToJiraIssue` on V1, `addOrEditJiraIssueComment` on V2).

**Atlassian MCP V1 and V2.** Both work, with no config change. The version is read from the
server's tool schemas (`isV2`: `getJiraIssue` has `view`, `transitionJiraIssue` has
`targetStatus`, or `getTransitionsForJiraIssue` and `addCommentToJiraIssue` are both gone), never
from the URL. On V2:

- Answers come inside `{ data }`. `issuesOf` and `issueOf` unwrap it.
- `getJiraIssue` defaults to a compact view. That view drops type, parent, links, subtasks and
  comments even when `fields` asks for them. `ticketArgs` adds `view: "full"` to the field list.
  Story points come under `fields.customFields`, keyed by display name (`renderTicket` reads either
  place). When the answer only counts the comments, `readTicket` reads them with
  `listJiraIssueComments`.
- A description or comment holding what markdown can't carry (panels, media, mentions) comes back
  as HTML even when markdown was asked for. `renderTicket` turns it into the same markdown-ish
  text (`htmlText`), so classify still finds its headings and lists.
- `editJiraIssue` takes `fields: [{ id: "labels", value: [...] }]`, not V1's
  `{ labels: [...] }` (`labelFields` picks the shape from the schema).
- `transitionTo` has no `getTransitionsForJiraIssue` to read first. If the issue is already in the
  status, it returns `{ already }`. Otherwise it tries `targetStatus: { name }`, then
  `transition: { name }` (a configured name may be the transition's own name). If neither works,
  it returns `{ missing, available }`, with the list read through `executeRead`
  `listJiraIssueTransitions`. `{ dryRun: true }` finds the transition without performing it.

**HTTP or local server** (`mcp-http.js`): these calls go straight over HTTP, with no local process, when
the server entry is `type: "http"` with an `Authorization` header, or a plain `mcp-remote <url>` entry
whose saved login is valid for at least 5 more minutes. Conveyor only reads that login; `mcp-remote`
renews it, so near its expiry (and whenever connecting over HTTP fails) the local server is started
as before. Once a call has been sent, a failure is not retried on the local server, so no ticket change is made
twice. Runs always get the entry itself. `~/.conveyor2/mcp.json` entries win over Claude Code's.

**Polls** (`scheduler.js`): with an `mcp_server`, a poll calls `searchJiraIssuesUsingJql`
directly, with a 90 s timeout. On any other failure it falls back to
`claude -p --model haiku --strict-mcp-config` with only that server. With no `mcp_server`, it uses
`claude -p` with every server loaded. On Windows, searches run under a hidden console, so MCP
servers open no windows.

## Poll timing, failures and state

The loop runs while the MCP server is up. It ticks every `min(15, shortest interval_min)/2`
minutes, a figure fixed when the server starts. Each tick expires old approvals, auto-resumes runs
and polls. Each scheduler then holds back to roughly one poll per `interval_min`.
`CONVEYOR2_NO_SCHEDULER=1` turns the loop off.

`~/.conveyor2/scheduler.json` holds `last_tick`, `groups.<name>` ticks and `picked`. Failures are
kept in `last_error`, `last_error_at` and `error_streak`, and per group under
`group_health.<name>`. A good poll clears them. Two failures in a row send one notification; an
expired login or a manual `conveyor_poll` notifies on the first. `conveyor_status` and
`conveyor_poll` show health. The search output is in `~/.conveyor2/scheduler-search.log`, with the
path each poll took (direct, fallback, or no `mcp_server`).

## Implementer batching

`engine/skills/run/lib/batches.js`. If the touch-set, minus test files, has more than
`stages.implement.batch_files` files (default 8; 0 = never split), it is cut into groups. It
uses the planner's `group` numbers if the plan has them; otherwise it orders files by layer
(migrations, models, services, controllers/routes, views) and folder. Each group gets a fresh
implementer and a commit, `conveyor: <KEY> implement group N/M`. A resume continues at the first
group without a commit. Agent prompts carry narrow-read rules. Suite output goes to `suite.out`,
with `exit=N` and the last 60 lines shown.

## Scheduler groups: one Jira project, several repos

`~/.conveyor2/scheduler.yml`, one file for the machine. Each repo keeps its own
`.conveyor/config.yml` (with `tracker.provider: jira`).

```yaml
groups:
  tealive:
    site: mycompany.atlassian.net   # which Atlassian connector
    mcp_server: atlassian            # optional: direct polls
    jql: "project = TL"
    label: scheduled
    status: "To Do"
    interval_min: 15
    max_parallel: 3                  # across all repos in the group
    route_prefix: "repo-"            # a ticket also needs label repo-<name>
    repos:
      tealive-backend: C:/Users/me/Herd/tealive-backend
      ordering-tealive-be: C:/Users/me/Herd/ordering-tealive-be
```

A ticket labelled `scheduled` and `repo-tealive-backend` runs in `tealive-backend`. A ticket with
no repo label, an unknown one, or two is skipped and listed by `conveyor_poll`. Each ticket goes
to one repo and gets one PR. Set `enabled: false` on a group to turn it off.

## Tests

`npm test` covers guardrails, slots, the plugin manifest, PR sections, resume, classify, STOP,
batches, the stream log, the MCP server end to end (with a fake `claude`) and the review engine.
