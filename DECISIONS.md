# Conveyor 2.0 — key decisions

Notes from the 2026-12-07 design chat. ✅ = decided, ❓ = still open.

## What it is

- ✅ **A new, separate repo**: `~/Herd/conveyor2.0`. The original Conveyor
  (`~/Herd/conveyor`) stays exactly as it is and keeps working for KB.
- ✅ **A general harness anyone can use**, not tied to Book Capital, Laravel or
  the worktree pool.
- ✅ **Scope of one run: name a task → plan → implement → test → review →
  push the branch → open the PR.** Fully automated end to end, no stop in
  between. *(Changed: it first stopped at a local commit, before any push.)*
- ✅ **No plan-approval stop by default.** The plan is still checked by the
  plan-reviewer agent, but it doesn't wait for you. An approval gate stays
  available as an option per project for runs you start yourself; scheduled
  runs never wait (see "Scheduled runs: plan as a record, decide, don't ask").
- ✅ **What stays blocked even in full auto:** pushing to protected branches
  (main, master, production…), committing secrets or `.env`, and merging. The
  PR is opened for a human to review and merge.
- ✅ **When a run gets stuck after writing code** (out of fix attempts, tests
  won't pass): it still pushes the branch and opens a **draft PR marked
  "[needs help]"**, saying what's unproven or failing, so the work isn't lost.
  It is never marked ready for review. If it stops **before any code** (plan
  rejected by the plan-reviewer, ticket too vague, environment broken) there
  is nothing to save: no PR, just the notification and a Jira comment, and the
  slot is freed.

## Merge conflicts on open PRs (2027-01-02)

- ✅ **Fixed after the merge, not prevented.** The dependency hold covers tickets that need each other's code. Tickets
  that only touch the same lines still run side by side; holding those too would queue every ticket behind a human's
  PR review. The second PR is repaired once the first is merged.
- ✅ **Merge, never rebase, never force.** The PR keeps its commits and its review comments, and a push cannot overwrite
  what someone added meanwhile: it is refused, and the next poll starts from the new head.
- ✅ **Code does git, the push and the comment; the model only edits files.** What it reports is checked against the
  tree: no markers left, every conflicted file accounted for.
- ✅ **Review and suite decide, on the merged code.** The suite takes both sides' test files (everything since the old
  merge-base), so losing the other ticket's work fails. Red or blocked means nothing is pushed.
- ✅ **A contradiction is for a person.** This is the one place "decide, don't ask" stops: choosing would undo a ticket
  someone already merged. Everything smaller is decided and listed on the PR.
- ✅ **A failed attempt gives its slot back**, keeping its diff in the run folder (`conflict-attempt.patch`). Tries are
  counted per PR head, so a new commit on the PR starts again. Environment trouble (an expired login, a failing
  setup) is not counted or commented on the PR; it is tried again after 6 hours.
- ✅ **Off by default:** it pushes to open PRs and costs a run per conflict.
- Open: PRs that merge cleanly but break each other (a renamed method, a new caller) are not re-tested after a merge.
- Open: a PR that already had unproven goals is only repaired if its review passes now.

## Scheduled tickets wait for the work they build on (2026-12-13)

- ✅ **The scheduler holds a ticket until its dependencies are merged into the base.** A run
  always branches from `scm.pr.target`, so a ticket that builds on another ticket's code would
  start on a branch without it. At pickup, the dependencies are every "is blocked by" link plus
  the sibling subtasks (same parent) that a judge (`claude -p`, sonnet, no tools) finds it needs.
  The judgement is cached in `scheduler.json` until the ticket or a sibling changes, so a poll
  costs no model call. A dependency is merged when its Jira status is Done or a PR for it (title
  has the key, or branch `conveyor/<key>`) is merged into the base of the repo its
  `repo-<name>` label routes it to (`gh`). Example: TM-1602 (ordering) copies the PII module
  TM-1601 adds in user-tealive-be and reruns TM-1599's tests, so it waits for both PRs.
- ✅ **Unsure or failed means hold.** Starting on the wrong base wastes a run and leaves a PR that
  doesn't build; waiting costs a poll. The poll result says why each ticket waits; a new hold is
  commented on the ticket once. Label `no-wait` starts it anyway.
- ✅ **This holds before a run, it doesn't stop one.** It doesn't undo "a `blocked_by` link no
  longer stops a run": a run that has started still builds what stands alone.
- ✅ **Release is automatic.** Every poll re-checks merge state (cheap), so the poll after the
  merge starts the ticket, marked "unblocked". Queue a whole plan at once; Conveyor orders it.
- ✅ **`notify.on_pr`:** a command run when a run ends with a PR (Teams, Slack). Details in
  `CONVEYOR_*` env vars; best effort, 30 s, recorded in `run.json` (`pr_hook`).

## Scheduled runs: plan as a record, decide, don't ask (2026-12-11)

- ✅ **No plan gate for scheduled runs, whatever the ticket.** The scheduler
  forces `stages.plan.approval: auto`; there is no `scheduler.plan_approval`
  setting. Runs started by hand keep plain `auto` / `gated`.
- ✅ **The plan step stays.** The planner still writes a full plan, the plan
  reviewer still checks it, and for Jira the plan is posted to the ticket **as a
  record** (approach, touch-set, migrations, risks, decisions), saying the run
  is proceeding, never asking for confirmation.
- ✅ **No decisions left for a human.** When the planner, plan reviewer,
  classifier or implementer meets an open question (scope ambiguity, wording vs
  intent, a behaviour change, a missing or unfinished sibling ticket), it picks
  the safer, narrower reading, records `{question, decision, why, by}` and
  carries on. The planner returns them in the plan's `decisions[]`; later ones
  go to `<run dir>/decisions.json`. A plan-review misalignment sends the plan
  back to the planner once, then whatever is open is settled the same way. A
  `blocked_by` link no longer stops a run: it builds what stands alone. A thin
  ticket with a goal gets inferred criteria (recorded) instead of
  `needs_detail`. Example of what this stops: a KB-418 run halted to ask
  "confirm the admin pages are still wanted" and "the search box behaviour
  differs from the ticket wording"; now it keeps the pages, takes the narrower
  reading, and says so in the MR.
- ✅ **Stopping is for real failures only.** `blocked`, `needs_help`,
  `plan_rejected`, `env_failed`, `needs_detail` now mean the environment or a
  tool is broken (can't push, tests can't start, no Jira/GitLab connection),
  the change needs a secret that doesn't exist, the code can't be found, or the
  ticket states no goal at all; or, after code exists, the work isn't proven
  within the fix budget (draft PR). Never a judgment call.
- ✅ **The MR is where a human reviews it, after the fact.** Its description
  has an **Impact** section (touch-set, affected flows, risk, how to verify) and
  a **Decisions made** section (each question, the decision, why), both
  rendered by `engine/skills/run/lib/pr-sections.js` (unit-tested). The Jira
  comment on PR open lists the decisions too.
- ❌ **Removed: the complexity gate** (commit ab88463, same day). It classified
  each plan small/large (planner verdict plus hard rules: migrations, security/
  auth/payments/infra categories, file count, risky paths) and stopped large
  ones in `waiting_plan_approval` until `conveyor_approve_plan`. Removed because
  the user wants scheduled tickets fully unattended: every scheduled ticket
  should get its plan prepared and reach an MR with no question or decision
  waiting on a human, risky ones included; the MR review is the checkpoint.
  Gone with it: `by_complexity`, `scheduler.plan_approval`,
  `stages.plan.complexity`, `plan-gate.js`, and the `conveyor-needs-approval`
  label.

## Scheduler failures you can see, no window storm, slots that come back (2026-12-11)

Found when KB-418 (labelled `scheduled`) was never picked up: every poll's Jira
search failed ("no project KB") and nothing said so, each poll opened a burst of
terminal windows, and a gated dummy run held KB's slot-1 for over a day.

- ✅ **The Jira search loads one named MCP server.** `scheduler.mcp_server` (or
  `tracker.mcp_server`; `mcp_server` in a group) names the Atlassian server; the
  search runs `claude -p --strict-mcp-config --mcp-config <that server only>`,
  resolved like Claude Code does (local scope, then `.mcp.json`, then user
  scope). It is written to a private temp file in `~/.conveyor2` and deleted
  after. Unset = every configured server, as before. Why: `claude -p` sees only
  Claude Code's MCP config, never Claude Desktop's connectors, so "use the KB
  connector" has to be a CLI server; and loading ~40 servers to run one JQL
  search is slow and was where the windows came from.
- ✅ **Windows: children get a hidden console, not none.** With `windowsHide`
  and no inherited handle, Node adds `CREATE_NO_WINDOW`: the child has no
  console, so each console program it starts (MCP servers wrapped in `cmd`,
  `npx`, `uv`...) gets a new one, and with Windows Terminal as the default
  terminal each becomes a terminal window/tab that stays open. One inherited
  handle (`common.hiddenConsole`: the null device, or the log file) gives the
  child a hidden console that its descendants share. Checked with the real
  `claude.exe` and one `cmd`-wrapped MCP server: old options opened 3 Windows
  Terminal consoles, the new ones none. The run launcher already passed its log
  handle (so runs were fine); its `git`/`taskkill` calls now use it too, since
  the detached launcher itself has no console.
- ✅ **A failed poll is recorded and told.** `scheduler.json` keeps
  `last_error`, `last_error_at`, `error_streak` per scheduler (top level for a
  repo's own, `group_health.<name>` for a group), cleared on the next good poll.
  `conveyor_status` and `conveyor_poll` show it. Notify on the 2nd failure in a
  row (once per streak, so a broken setup doesn't toast every 7 minutes); a
  `conveyor_poll` the user ran notifies on any failure. Exceptions in the loop
  are recorded too, not swallowed. The search's stderr/answer go to
  `~/.conveyor2/scheduler-search.log`.
- ✅ **The scheduler's Jira search uses no model.** With `mcp_server` set, the
  poll starts that MCP server and speaks MCP to it over stdio itself
  (`mcp/jira-direct.js`, a hand-written JSON-RPC client: no new dependency):
  initialize, tools/list, `searchJiraIssuesUsingJql` with the scheduler JQL,
  fields `labels`, 20 results. cloudId = `tracker.site` when the tool takes a
  site URL, else resolved once via getAccessibleAtlassianResources and cached
  in `~/.conveyor2/atlassian-cloud-ids.json`. Why: a `claude -p` poll cost ~260k
  cached tokens every 15 minutes (~$7–8/day idle) to run one search. An expired
  OAuth login (mcp-remote prints "Authentication required" and would open a
  browser) stops the server at once and fails the poll as "login has to be
  renewed", notified on the first failure, no fallback. Any other failure (and
  no `mcp_server`) falls back to `claude -p --model haiku`; the search log
  records the path.
- ✅ **A plan waiting for approval holds its slot for a day, not forever.**
  `stages.plan.approval_ttl_hours` (default 24, 0 = forever). Scheduled runs no
  longer wait for approval (see above), so this now covers manual `gated` runs
  and any run left waiting from before. After the limit the slot is freed if it
  holds nothing unpushed (the plan lives in the run folder and the ticket, and
  nothing was written yet), the run's `slot_note` says so, and approving later
  claims a slot again (from base). A slot with work in it is kept, with the
  reason in the note. Checked from `conveyor_status`, `conveyor_start` and the
  scheduler loop, so it needs no daemon of its own. `conveyor_status` shows
  every held slot's age.
- ✅ **A run waits for its background subagents.** `claude -p` stops background
  work 10 minutes after the last turn; KB-418 lost its implementer that way and
  ended `interrupted` at IMPLEMENT. The launcher sets
  `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS` to the run's hard timeout (the launcher
  still ends the run at that limit), and the run skill says to run every agent in
  the foreground and never end the turn while one works.

## Stopped runs resume from their last completed stage (2026-12-11)

KB-418 was restarted three times in one day (a background-wait cutoff, a slot
"blocked" on its own earlier work, the 5-hour usage limit) and each restart
redid classify and plan from scratch. Only a plan approval could resume a run.

- ✅ **Checkpoint per stage.** `journal.js checkpoint <STAGE>` at the end of
  `CLASSIFY PLAN IMPLEMENT TESTS GOALS REVIEW SUITE SHIP`, storing the slot's
  HEAD, a fingerprint of the ticket text and a hash of the config. IMPLEMENT and
  TESTS now end with their own `conveyor: <KEY> implement|tests` commit so the
  work has a sha. The durable per-ticket journal is written by the same call.
- ✅ **Resume = new run with `resume_of`.** `journal.js resume` (after the slot
  claim) follows the lineage back to the nearest run that got anywhere, keeps
  checkpoints whose inputs are unchanged, copies those stages' artifacts and
  journal fields, and prints `resume_at`. A new run rather than restarting the
  old one keeps each attempt's log and outcome separate and makes the lineage
  visible (`resumed from <id> at <stage>`).
- ✅ **What counts as "inputs changed".** Ticket: summary/description rendered to
  `ticket.txt`, letters and digits only (Jira's `updated` is useless: the run's
  own labels and comments bump it). Config: resolved config minus `store`,
  `scheduler`, `notify` and the plan approval mode (a scheduled resume of a
  manually gated run must not redo everything). HEAD: the checkpoint's head
  must be HEAD or reach it through `conveyor:` commits only; any other commit, or
  a rewritten history, redoes PLAN on. CLASSIFY only depends on the ticket. A
  plan a human approved is kept unless the ticket changed.
- ✅ **Runs from before checkpoints** (all of KB-418's): `classify` and `plan` in
  the journal count as CLASSIFY and PLAN; nothing later is trusted, the work in
  the slot is.
- ✅ **A slot adopts its own ticket's leftovers.** Claiming a slot the same task
  already holds commits uncommitted work as `conveyor: <KEY> checkpoint
  (uncommitted work kept from run <id>)` on the task branch, and a local branch
  with unpushed commits is no longer reset to the remote branch. The skill says
  this is the ticket's own work, never a reason for `blocked` (run …-9c7b ended
  blocked on exactly that).
- ✅ **Who resumes.** `conveyor_start <KEY>` resumes the latest run if it is
  `interrupted` or `env_failed` after its claim (`fresh: true` starts over);
  `conveyor_resume <run>` also takes `blocked` after the claim. The MCP server's
  loop and every scheduler poll resume interrupted scheduled runs at once and
  usage-limited runs after `retry_after`; at most 6 automatic resumes in a row
  (a run that dies the same way each time stops being retried). `runs.start`
  takes a machine-wide lock so two MCP servers can't resume the same run twice,
  and refuses a run that was already continued.
- ✅ **Usage limits.** With no outcome, the launcher looks at Claude's last
  events for "You've hit your … limit · resets <time> (<zone>)" (or the older
  `usage limit reached|<epoch>`) and records `interrupted`, `reason:
  usage_limit`, `retry_after` = the reset in that zone + 2 min (unreadable: +1h).
- Open: the automatic resume happens only while an MCP server is up (no OS-level timer);
  a stage interrupted half-way is continued from the slot's state, not replayed.

## What gets removed from Conveyor 1

- ✅ **No KB-specific pool script.** Slots come back (see below), but run by
  Conveyor itself from the project's config, not by `kb-pool.sh`.
- ✅ **No KB / Laravel assumptions**: no `~/Herd` paths, no `kb-pool.sh`, no
  hard-coded `artisan test` / `phpunit`, no MySQL/Elasticsearch checks. Every
  project fact is read from the repo itself (or its optional config).
- ✅ **Kept as is**: the workflow stages, the 6 agents, the review engine with
  the proof ledger, and the guardrails.

## How people install and use it

- ✅ **Shipped as one npm package that is an MCP server.** Installing the MCP is
  the only install.
- ✅ **The MCP is the "front door"** (option A). When the user asks, the MCP
  starts a background Claude Code run that does the work. The workflow, agents
  and guardrails are bundled inside the package, so users never install a
  plugin.
  - Rejected option B (the MCP feeds steps to the user's own session): it
    would lose the guardrails and the separate agents.
- ✅ **Installed per person, not per project**, so it works on any project you
  open. *(Changed: a per-project `.mcp.json` was also an option; dropped for
  now.)*
- ✅ **Works in both Claude Code and Claude Desktop**, with one package and one
  server:
  - Claude Code: `claude mcp add conveyor -s user -- npx -y <package>`
  - Claude Desktop: an `mcpServers` block in `claude_desktop_config.json`.
- ✅ **A `setup` command** (`npx <package> setup`) writes the config for either
  app with full paths. This fixes the Desktop "npx / claude not found" problem.
- ✅ **Every project needs its own `.conveyor/config.yml`**, created once with
  `conveyor_init` (it fills in what it can read from the repo and asks about
  the rest) and committed. *(Changed back: it was briefly going to be
  optional, with Conveyor guessing.)*
- ✅ **Every project has its own slots**: a small set of ready-to-use
  worktrees on your machine, each with its own dependencies, `.env` and test
  database. A task claims a free slot, so it never touches your own checkout
  and never waits for a fresh `composer install`. The slot count and setup
  commands come from the project's config. *(Changed: slots were dropped
  earlier; they're back, per project.)*
- ✅ **Conveyor builds and manages the slots itself**, from the config: how
  many, the setup commands (e.g. copy `.env`, `composer install`, `npm ci`),
  and a database name per slot. A project that already has its own pool
  script (like KB's `kb-pool.sh`) can hand slots off to it instead.
- ✅ **Slots are freed automatically once the PR is open** (ready or draft
  "needs help"), because by then the branch is safe on the remote. A run
  that stops before writing any code frees its slot straight away. A run
  waiting at an optional plan gate keeps its slot until it continues.
  *(Changed: Conveyor 1 never freed a slot itself.)*
- ✅ **A project without a config can't run tasks.** `conveyor_start` says to
  run `conveyor_init` first.
- ✅ **The trigger is you naming a task** ("work on KB-123" or "add a CSV
  export to the orders page"). Nothing polls a queue or runs on a schedule.
- ✅ **Tasks come from Jira (through your own Jira MCP) or as plain text** in
  chat.

## MCP tools

| Tool | Does |
|---|---|
| `conveyor_start` | name a task (ticket key or text) and run it through to an open PR |
| `conveyor_status` | where the run is: stage, plan, review ledger, PR link |
| `conveyor_init` | create the project's `.conveyor/config.yml` and set up its slots |
| `conveyor_doctor` | check the machine, the project and its slots are ready |
| `conveyor_resume` | continue a stopped run from its last completed stage |
| `conveyor_approve_plan` | only if a project turns the plan gate on |

## What each person needs

- The MCP (the one install)
- The `claude` CLI on the machine (runs the background work)
- Node.js
- git, plus the project's own toolchain (PHP, npm…)
- A way to open PRs: `gh` (GitHub) or `glab` (GitLab) signed in, or a
  GitHub/GitLab MCP

## Known limits / risks

- ⚠️ **Full auto means code reaches a PR with no human look before it.** The
  guardrails, the proof-checked review loop and "never merge" are what make
  that acceptable. The PR is the human checkpoint.
- ⚠️ The background run uses `bypassPermissions` (same as Conveyor 1's
  launcher), so **the guardrail hooks are the only safety net**. They must stay
  tested.
- ⚠️ **Doesn't work in Claude Desktop's Cowork** (isolated VM). The MCP detects
  that and says so.
- ⚠️ Desktop-only users may not have the `claude` CLI. `conveyor_doctor` checks
  for it.

## Gaps found by walking through a new team member's first task

- ✅ ~~Your own checkout must not be touched / fresh worktrees lack
  dependencies~~ → solved by per-project slots.
- ✅ ~~The test database~~ → each slot has its own database, set in the
  config.
- ✅ **How you hear it's done:** a desktop notification ("KB-123: PR opened"
  or "needs help", with the link) **and** a comment on the Jira ticket with
  the PR link and what was proven. Plain-text tasks get the notification only.
  `conveyor_status` works any time.
- ✅ **The run survives you closing Claude**: it starts as a detached process.
  It still stops if the machine sleeps or shuts down; `conveyor_status` then
  shows it as interrupted.
- ⚠️ **Not every outcome is a PR.** A vague ticket gets a "needs detail"
  comment and no code; a broken environment (DB down, dependencies missing)
  stops before any code. Both end with a message, not a PR.
- ✅ ~~First run may ask questions~~ → that now happens once, in
  `conveyor_init`.

## Still open

- ✅ **Distribution**: no registry. Teammates run `npm install -g
  git+https://github.com/artisan-soohao/conveyor2.git`, then `conveyor2-mcp setup`.
  This was tested into a throwaway prefix. Package name stays `@artisan/conveyor2-mcp`
  with `private: true`, so it can't be published by accident.
- ❓ **Whether the Desktop Code tab reads `claude_desktop_config.json` or
  Claude Code's own MCP list.** To verify when testing.
- ✅ **GitHub repo**: github.com/artisan-soohao/conveyor2 (private).

## Where things stand (2026-12-07)

Built, tested, and pushed to github.com/artisan-soohao/conveyor2 (private). Not published to npm.

```
conveyor2.0/
├── package.json          ← bin: conveyor2-mcp (setup / doctor / serve)
├── mcp/
│   ├── server.js         ← MCP over stdio, the five tools
│   ├── runs.js           ← starts and tracks runs (~/.conveyor2/runs/<project>)
│   ├── launcher.js       ← detached: runs claude headless, frees slot, notifies
│   ├── init.js doctor.js setup.js notify.js
│   └── test/             ← end-to-end with a fake claude
└── engine/               ← the bundled plugin (conveyor2): run skill, 6 agents,
                            guardrail hooks, review engine, slot manager
```

Tests: guardrails 88, slots 18, MCP end-to-end 26, review engine suite, plugin
manifest: all passing (`npm test`).

Proven with the real `claude` on 2026-12-07: `setup` added the MCP to Claude
Code and Desktop, and a real task on a throwaway GitHub repo
(artisan-soohao/conveyor2-sandbox) went to an open, proven PR in 4 minutes with
its slot freed. The same day a GitLab run (glab, on gitlab.com
soohao-agmo/conveyor2-sandbox) opened a proven, non-draft MR in 3.5 minutes.

Fixed after the first real runs: `conveyor_init` writes a `stages.test.probe`
per stack and `conveyor_doctor` runs it (warns if there is none); the run skill
sets the journal stage at every step, and `conveyor_status` shows review
rounds, test runs and minutes since last activity.

Not done yet:
- Your own global Claude Code hooks also fire inside background runs.
- The agents' prompts still use KB examples; they work, but read as KB-flavoured.
- The open questions above.

## Lean runs: only the MCP servers and plugins a run needs (2026-12-12)

Every KB run's `system:init` showed ~40 MCP servers (all claude.ai connectors), 170-180 tools,
92 skills, 29 agents and the user's personal auto-memory for the repo, all on every turn.
`run.mcp_servers` in the project config (mcp/lean.js) now gives a run only those servers, and only
the engine plus the plugins of the configured skills; auto-memory is off for every run.

Measured with Claude Code 2.1.341 in the KB repo, the launcher's exact command shape, a trivial
prompt, first assistant turn (input = cache_creation + cache_read + uncached):

| | MCP servers | tools (mcp) | skills | agents | plugins | auto-memory | first turn input |
|---|---|---|---|---|---|---|---|
| before | 42 (31 claude.ai) | 186 (150) | 96 | 30 | 30 | loaded | 70,387 (39,891 + 30,494 + 2) |
| after (`run.mcp_servers: [atlassian-kb, GitLab, gitnexus]`) | 3 | 167 (131) | 55 | 14 | 9 | off | 53,157 (14,535 + 38,620 + 2) |

-17,230 tokens (-24%) on every turn of the main session, before the run skill loads.

What was verified, not assumed:
- `--strict-mcp-config` alone keeps claude.ai connectors and plugin MCP servers out (42 -> 3); no
  `ENABLE_CLAUDEAI_MCP_SERVERS` needed.
- `--settings <file>` with `enabledPlugins: { id: false }` switches plugins off and merges with user
  settings: user hooks (UserPromptSubmit, the gitnexus Pre/PostToolUse, Stop) and the engine guards
  still fire (`--include-hook-events`). `--setting-sources` was not used: it would drop them.
- A claude.ai-synced plugin that is also installed from a marketplace shows under its marketplace id
  but stays on until `<name>@synced` is switched off too, so lean.js switches off both ids.
- `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` removes `memory_paths` from `system:init`. cwd stays the main
  checkout (the slot is only claimed later in the run).

What had to stay:
- Built-in tools and the deferred MCP tool names: GitLab 83, atlassian-kb 32, gitnexus 16 (deferred, names only). In the
  "before" run GitLab was still connecting at init, so its 83 tools are not in the 186: a real before was larger.
- The two plugins KB's stages name (laravel-implementation-standards, laravel-code-review) and the
  built-in cc-plugin-* (not switchable).
- User skills in ~/.claude/skills and claude.ai's anthropic-skills (55 skills listed): they ride with user
  settings, which runs need for permissions and hooks.
- The KB repo's CLAUDE.md (gitnexus instructions the run follows).
- Conveyor's own MCP server is left out: the run skill never calls a conveyor_* tool (it writes the
  journal with node scripts). Subagents inherit the run's servers; none of the six engine agents lists
  an MCP tool (classify: Read; planner: Read/Grep/Glob/Bash), so gitnexus is there for the orchestrator.

## The launcher reads the Jira ticket, not the model (2026-12-12)

The scheduler's poll asks Jira only for keys and labels, and runs started by hand never poll, so
each run read its ticket with `getJiraIssue` in the TASK stage. Passing the poll's data on would be
stale (the ticket can change before the run starts; a resume must see the ticket as it is now).
Instead the launcher reads the ticket at every launch with no model (mcp/ticket-prefetch.js, the same
direct MCP client as the poll, server = tracker.mcp_server or scheduler.mcp_server) and writes
ticket.txt as plain text; the run skill works from that file and falls back to its Jira tool when the
file is missing (no server set, expired login, any error; claude.log says which).

Measured on the KB-418 runs of 2026-12-11 (3 fresh runs): the raw `getJiraIssue` answer was 7,689
chars of JSON (URLs, ids, icons, statusCategory around a 3.1k description) and stayed in the main
session for the 10-14 main calls after it. The same ticket rendered by the launcher: 3,464 chars,
4,790 with the people's comments, which the model's reads never fetched. Direct read: 3.5 s.
Saving per run: about 2.9-4.2k chars (~0.8-1.2k tokens) on each later main call, ~8-17k input
tokens per run; small next to a run's 1.2-1.6M main-session input, but no model turn waits on Jira.

ticket.txt now carries status, labels and comments, which a run changes itself (claim, labels, plan
comment). The resume fingerprint (resume.ticketFingerprint) therefore covers only the first line and
the Description section of such a file, so a resume does not mistake its own label change for an
edited ticket. A run checkpointed before this change, with a ticket.txt the model wrote, gets a new
print once and redoes its stages from CLASSIFY.

### Then the claim too (same day)

`editJiraIssue`, `getTransitionsForJiraIssue` and `transitionJiraIssue` each answered with 6-8k
chars (the whole issue again). In run kb-418-...-7a2a they were carried for 13, 7 and 6 later main
calls: ~181k chars (~50k tokens), plus three main calls of their own at ~80k cached input each.
The same ticket-direct.js (it replaces ticket-prefetch.js) now does them with no model:

- `start` (launcher, before Claude): ticket.txt, and for a scheduled run the label swap to
  `conveyor-running`, in one server session.
- `claimed` (run skill, one Bash line after its slot claim): the transition to
  `tracker.states.claimed`, matched by transition name or the status it leads to (on KB, "In
  Progress" -> id 21, the one the model picked; checked read-only against the real site).
- `end` (launcher, before the run reads as finished): `conveyor-pr-open` / `conveyor-needs-help`
  for a scheduled run, and the transition to `tracker.states.pr_open` on pr_opened. run.json gets
  `tracker_note`.

tracker.json in the run dir says what was done (`direct`, `read`, `picked_up`, `claimed`, `end`);
the skill does by hand only what is not marked done. When `start` fails, `direct` is false and the
run does every Jira step itself, as before. Comments (plan, PR link, needs-detail) stay with the
model: their text is the model's work.

## Classify and plan: once per ticket text, and cheaper (2026-12-12)

KB-418 took 7 runs (about $9.45). Classify (a haiku subagent: ~18k cache-write
for a 3-token answer) ran on every restart, and the plan (planner opus 16-17
turns + plan-reviewer opus 5-9 turns, about $1) was made 3 times.

- ✅ **Resume reuses classify and plan, proven by tests.** `conveyor_resume`,
  auto-resume (usage limit, scheduled) and `conveyor_start` on an interrupted
  ticket continue the run (engine/tests/resume.test.js, mcp/test/mcp.test.js
  check `resume_at` IMPLEMENT with CLASSIFY + PLAN kept). The run skill now says
  outright that a kept stage is never run again: no classify.js, no
  classify/planner/plan-reviewer agent, no second plan comment.
- ✅ **A new run of a finished ticket reuses them too.** Before, `conveyor_start`
  after a `needs_help`, a PR or an early `blocked` began from scratch. Now
  start() sees CLASSIFY/PLAN checkpoints in `tickets/<KEY>/journal.json` and
  writes `reuse: "ticket"` into task.json; `journal.js resume` keeps those two
  stages on the same rules (ticket print, config hash, HEAD) and nothing later:
  only classify/plan journal fields, `classify.json`, `plan.json`, and the
  decisions whose `by` is classify or plan. Why not later stages too: a run that
  finished is not "stopped part-way"; implement and review are what a human
  re-runs a ticket for. Escape hatches: an edited ticket, or `fresh: true`. In a
  `gated` project only a plan marked `approved` (by a plan_approved
  continuation) is reused, so a new start cannot slip past the gate.
- ✅ **Config hash ignores `run` and `agents`.** What a run loads and which
  models its agents use don't change the work. Without this, adding
  `run.mcp_servers` to KB's config (a866461) would have re-planned every stopped
  KB run once. The source run's resolved-config is now hashed with today's
  rules first (the stored hash is the fallback), so a change in what the hash
  covers never looks like a config change.
- ✅ **One source of truth for the plan: `plan.json` in the run dir.** The past
  gotcha: continuations restored the journal's `plan` (checkpoint-in merged the
  durable copy over the live one) and ignored an edited `plan.json`. Now
  `checkpoint PLAN` mirrors the file into the journal and records its sha (or
  writes the file from the journal for a skill that only set the journal);
  `resume` copies `plan.json` and rewrites the mirror from it, reporting
  `plan.edited` when the file differs from the checkpoint; `checkpoint-in`
  takes the plan from the file. The panel still reads the mirror.
- ✅ **Deterministic classify** (`engine/skills/run/lib/classify.js`, no model):
  an AC section (`Acceptance criteria`, `Definition of done`, `AC1:` lines),
  Given/When/Then (lines or one sentence) -> `has_ac`; numbered steps plus what
  happened or should have -> `has_repro`; a title with no description ->
  `neither`. Blockers from ticket.txt's `Link: is blocked by ...` lines (the
  launcher's layout, ticket-direct.js; the skill writes the same when it reads the ticket) and
  prose ("blocked by", "depends on", "waiting on"), with Done/Closed/Resolved
  ones moved to `blockers_done`. Same output fields as the agent plus
  `decided` and `source: rules`; the journal's `classify` is unchanged. Exit 3
  hands the ticket to the haiku agent: thin tickets whose criteria must be
  inferred, and prose that only hints at a bug. It never decides `neither` for
  a ticket with a description, because `neither` stops an unattended run.
  Only the summary and Description are classified: comments and the header are not the ticket's goal.
- ✅ **Agent models per project: `agents.models`.** Frontmatter is fixed by the
  plugin. Checked with Claude Code 2.1.341: an Agent call with `model: "sonnet"`
  on `conveyor:conveyor-classify` (frontmatter haiku) ran on sonnet
  (`modelUsage` showed claude-sonnet). So the run skill passes `model` from
  `resolved-config.json` on every agent call, and the launcher passes
  `agents.models.reviewer` to the review engine as `CONVEYOR_REVIEW_MODEL` /
  `CONVEYOR_VERIFY_MODEL`. Generated agent copies (`--agents`) were not used:
  they would sit next to the plugin's agents under a different name.
  - Planner stays **opus**: for an unattended run the plan is the main quality
    lever. It fixes the touch-set, the tests to write and every decision the MR
    records, and nobody reviews it before code is written. A weaker plan costs
    more later in implement/fix loops and in human review.
  - Plan-reviewer moves to **sonnet**: it checks a finished plan against the
    ticket's text (coverage, scope creep), a reading task, and it can only send
    the plan back once. Its frontmatter is sonnet too, so a skill that forgets
    the parameter still gets the default.
  - Classify stays haiku, now only as the fallback.
- What each saves, roughly, per KB-418-like ticket: classify on rules costs no
  model call for most tickets (~18k cache-write per run saved, every run); a
  reused plan saves about $1 per restart or re-run (planner + reviewer on opus;
  KB-418 paid for 3 plans, it would now pay for 1); a sonnet plan reviewer cuts
  the reviewer's share of each plan that is made by roughly 3-5x.

## The STOP file is enforced by code (2026-12-12)

The run skill was told to check `.conveyor/STOP` before each stage. In a real run a
STOP placed right after the resume was ignored: the run implemented, reviewed and
pushed. A stop that depends on the model reading a line of the skill is not a stop.

- ✅ **Stage boundaries** (`journal.js`): `set stage` refuses while STOP exists
  and `checkpoint` records the finished stage then refuses to go on; both exit 4
  and write `interrupted` / `stopped` as the outcome. Recording the checkpoint
  first means the work done so far is what a resume continues from.
- ✅ **Nothing leaves the machine** (guard hooks): git push, gh/glab PR/MR
  create/merge/edit/comment, gh/glab api writes, the launcher's Jira helper
  (`ticket-direct.js`), Jira writes over curl, and MCP tools that create MRs or
  write to Jira/Confluence are denied; so is starting an agent (new
  `Agent|Task` PreToolUse hook). Reads stay allowed so the run can wind down.
- ✅ **Launcher**: polls for STOP; once it appears the run gets a grace period
  (60 s, `CONVEYOR2_STOP_GRACE_MS`) to end itself, then is killed. The outcome is
  `interrupted` / `stopped` whatever the run recorded (unless it had already opened
  its PR), the slot is kept, and the end-of-run Jira update is skipped. A STOP there
  before the launch starts nothing, not even the ticket read and label swap.
- ✅ **Start and resume** refuse while STOP exists; autoResume waits. Why
  `interrupted` and not a new status: every resume path already treats
  interrupted as "continue from the last checkpoint", and the reason `stopped`
  plus the summary say why.

## Smaller contexts: implementer groups, narrow reads, short outputs (2026-12-12)

Token review item 4: on KB-418 one implementer read and edited ~34 files, its
context grew 33k -> 200k over 60 turns (7.06M cache-read, $2.33 of $3.28). Item 5:
the run session read whole review reports and test output into its own context.

- ✅ **Implementer groups** (`engine/skills/run/lib/batches.js`). Over
  `stages.implement.batch_files` (default 8) source files, the run calls a new
  implementer per group, each seeing the plan file, its own files and a
  `diff --stat` + one line per earlier group. Groups come from the planner's
  `group` numbers or, failing that, layer (migrations, models, services,
  controllers, views/assets) and folder. Each group is its own commit
  (`implement group N/M`); `batches.js` marks groups committed since the PLAN
  checkpoint done, so a resume continues at the next group. Small tickets are
  unchanged: one implementer. Not split: the test author (it needs the whole
  change) and review fixes (already one finding at a time). The cost: later groups
  re-read the few shared files they depend on; the review loop catches a group
  that doesn't fit the others. `batch_files` is not written into the resolved
  config when unset, so existing checkpoints' config hash does not change.
  Works with Claude Desktop / a subscription: it is only more Agent calls inside
  the run, not the API's Message Batches.
- ✅ **Narrow reads in every agent prompt** (implementer, test author, planner,
  plan reviewer, review engine): Grep before Read, read ranges, never re-read to
  check an Edit, send long command output to a file and tail it, run the narrowest
  test. These are the same rules the user's global CLAUDE.md gives interactive
  sessions, which Conveyor's agents never saw.
- ✅ **Short outputs to the run session.** The suite goes to `suite.out` with only
  `exit=N` and the last 60 lines shown (classify-red reads the file; the
  record-test hook counts a non-zero `exit=` as red). `engine.js run` prints one
  line per blocker after the report path, and `engine.js show --json ... --id`
  gives one item in full; the skill says never to cat the report or review JSON.
  `pr-sections.js --review` renders "What was proven" (ledger table and
  least_confident) for the PR body, so the report is not read for that either.

## The pipeline runner (2026-12-13)

- ✅ **REVIEW ⇄ fix and SUITE move to code first** (docs/PIPELINE-DESIGN.md, migration steps 1-2): that is where the run
  session's context grew most, and every branch there was already a rule on an exit code or a file path. Opt-in
  (`runner.pipeline`, default false) until it has run on real tickets; then flip the default.
- ✅ **Handoff, not a rewrite of the skill.** The session still does everything up to GOALS and, in a second session, SHIP
  (GitLab MCP, Jira comments). `journal.js` exit 5 is the handoff, the same mechanism as the STOP file's exit 4.
- ✅ **Fix agents keep the guardrails**: `--plugin-dir <engine>` and `CONVEYOR2_RUN_DIR`, bypassPermissions, as the session.
  They get their `.md` body as `--append-system-prompt` and a JSON schema, and only their own blockers.
- ✅ **SUITE in code is observed directly**, so the record-test hook's cross-check is not needed there.
- ✅ **What the second session needs is in files**: `pipeline.json`, `notes.json`, `scope-concerns.json`.
- ✅ **Base check runs in the slot, not a fresh worktree**: the slot has vendor/ and node_modules/; a worktree at base does
  not. It needs a clean tree and puts it back with `reset --hard` to the head it started from.
- ❓ Next (design steps 3-5): SHIP in code, then PREFLIGHT/TASK/CLASSIFY/CLAIM, then PLAN/IMPLEMENT/TESTS as calls.

## Slot databases follow the branch: slots.prepare (2026-12-13)

- ✅ TM-1598/1599/1600 all ended `needs_help` because the slots' own databases (`slots.env.set`) were never created
  or migrated: missing tables, a suite that could not boot, and an agent that gated its DB tests behind a made-up
  env flag. `setup` is keyed to lockfiles; migrations are keyed to the branch, so they need a step per claim.
- ✅ `prepare` runs after `setup`, on the task branch, every claim. Failure = `env_failed`, slot freed, setup kept.
- ❓ Each project still has to write its prepare script (create DB if missing, migrate; admin-tealive also needs the
  `user_tealive` schema it reads).

## Stacks: local databases follow the base branch (2026-12-14)

- ✅ Running another repo's migrations from inside a slot failed (that repo's config, packages and order are not
  there), and copying the structure of stale local databases failed on branch migrations that build on newer
  tables. The local databases must follow the base branch, migrated by each owning repo, in dependency order.
- ✅ A stack file on the machine, not in any repo: which repos share databases is a fact about this machine's
  setup. Sync runs from dedicated worktrees so it never moves your checkouts or a ticket's slot (doing it in a
  slot broke a test run in progress). Skipped when no base moved; never edits data (a migration blocked by bad
  local data is env_failed for a person to fix).
- ✅ Slot DBs are rebuilt on every claim (slots are reused across tickets; another branch's tables must not linger).

