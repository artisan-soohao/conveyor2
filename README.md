# Conveyor 2

Name a task, get a pull request. Conveyor 2 is an MCP server for Claude Code and
Claude Desktop. When you say "start KB-123" (or describe the work in plain text),
it starts a background Claude Code run in a separate worktree that plans,
implements, writes tests, gets the change through a proof-checked review, pushes
its own branch and opens a PR. You review and merge the PR; Conveyor never does.

## Install (once per person)

Needs Node 18+, git, Git Bash on Windows, and the `claude` CLI signed in. To open
PRs it uses `gh` (GitHub, signed in) or a GitLab MCP with `create_merge_request` (GitLab; no `glab` needed).

```bash
npm install -g git+https://github.com/artisan-soohao/conveyor2.git
conveyor2-mcp setup              # adds the MCP to Claude Code and Claude Desktop
```

You need read access to the GitHub repo. Install globally, not with `npx`:
`setup` saves the installed path, and a global install keeps that path the same
across updates.

**Update:** run the same `npm install -g …` line again. No need to re-run
`setup`. Runs already in progress finish on the old code.

**Working on Conveyor 2 itself:** clone the repo instead and run
`node mcp/cli.js setup` from the clone, so the MCP uses your working copy.

`setup` writes full paths, so Claude Desktop finds `node` without your shell's
PATH. Options: `--code` or `--desktop` (only one app), `--default-repo <folder>`
(the project Claude Desktop uses when you don't name one), `--dry-run` (show,
change nothing). Restart Claude Desktop afterwards.

By hand instead:

```bash
claude mcp add -s user conveyor -- node /full/path/to/conveyor2-mcp/mcp/cli.js
```

```json
{ "mcpServers": { "conveyor": { "command": "C:\\Program Files\\nodejs\\node.exe",
  "args": ["C:\\path\\to\\conveyor2\\mcp\\cli.js"] } } }
```

It does not work in Claude Desktop's Cowork (an isolated VM with no access to
your repos).

## The Conveyor panel

`setup` also installs `conveyor-panel`, a read-only pane beside the chat in every
Claude Code session (terminal and desktop app). It shows each background run's
ticket, branch, slot and age, a step strip (Task, Classify, Slot, Plan, Build,
Review, Test, MR), its latest log lines, a plan waiting for approval, and the
last few finished runs with their outcome and PR link. It only reads
`~/.conveyor2/runs`: approving a plan or stopping a run stays in chat. Type
`/conveyor` if the pane is closed. Skip it with `setup --no-panel`.
The runs pane sums up each project's slots in one line. `/conveyor-slots` (or
its **All slots** button) opens a second pane with every slot of every project:
free, busy, held for a plan, or stuck, with its ticket, stage and branch.

To install the panel alone, at a terminal session's prompt:

```
/plugin install conveyor-panel --marketplace artisan-soohao/conveyor2
```

From a shell: `claude plugin install conveyor-panel --marketplace artisan-soohao/conveyor2`.
In the desktop app: click + next to the prompt box, then Plugins, Add marketplace
with `artisan-soohao/conveyor2`, then Add plugin. The repo is private, so this
needs read access and a git credential for github.com.

The panel's source is in [panel/](panel/); `claude plugin test panel` runs its tests.

## Set up a project (once per project)

In the project, ask Claude to "set up Conveyor here" (`conveyor_init`). It reads
the repo and writes `.conveyor/config.yml`: base branch, protected branches,
test command, and how to build a slot (files to copy such as `.env`, a database
name per slot, dependency install commands). Check what it guessed, commit the
file, then ask for "conveyor doctor" (`conveyor_doctor`) until it says READY.

The full set of options, with defaults, is in
[engine/schema/config.schema.json](engine/schema/config.schema.json).

## Use it

| Say | Tool | What happens |
|---|---|---|
| "start KB-123" / "conveyor: add CSV export to orders" | `conveyor_start` | returns at once; the run carries on in the background, even if you close Claude |
| "conveyor status" | `conveyor_status` | stage, outcome, PR link, slot, recent log, and for a resumed run where it came from |
| "resume <run>" | `conveyor_resume` | continue a stopped run from its last completed stage (`conveyor_start` on the ticket does the same by default) |
| "approve the plan for <run>" | `conveyor_approve_plan` | only for runs you start yourself in projects with `stages.plan.approval: gated`; scheduled runs never wait |

When a run ends you get a desktop notification (click it to open the PR) and,
for Jira tasks, a comment on the ticket. Outcomes:

- **pr_opened**: a ready PR into `scm.pr.target`.
- **needs_help**: code exists but something isn't proven; a draft PR titled
  "[needs help]" says what.
- **needs_detail / plan_rejected / env_failed / blocked**: stopped before any
  code; no PR, the reason is in the notification and `conveyor_status`.

To stop runs in a project, create `.conveyor/STOP` in it (`limits.stop_file`). This is
enforced by code, not left to the model: a running run cannot enter its next stage
(`journal.js` refuses), cannot push, open or change a PR/MR, write to Jira or start an
agent (the guard hooks refuse), and the launcher ends it within a minute. It is
recorded `interrupted` (reason `stopped`) with its slot and checkpoints kept, and Jira
is left as it was. While the file exists `conveyor_start` and `conveyor_resume` refuse
and nothing resumes by itself. Delete it, then `conveyor_resume <run>` continues from
the last completed stage (a scheduled run continues at the next poll).

### Stopped runs continue where they stopped

A run that stops part-way (the usage limit, Claude or the app closed, Claude
exiting without an outcome, or `env_failed` after it claimed its slot) is not
started over. Each stage records a checkpoint when it completes (`CLASSIFY PLAN
IMPLEMENT TESTS GOALS REVIEW SUITE SHIP`), and a resumed run copies the finished
stages' results (plan, decisions, goal ledger, review rounds) and starts at the
first stage left. A stage is redone only if its inputs changed: the branch HEAD
moved by someone other than Conveyor, the ticket's summary/description was
edited, or the project config changed (a plan you approved is kept unless the
ticket changed). Uncommitted work the stopped run left in its slot is its own:
the next claim commits it as `conveyor: <KEY> checkpoint` and carries on from it.

- `conveyor_start KB-123` resumes the ticket's last run if it stopped part-way;
  pass `fresh: true` to start over. If the last run finished (a PR, `needs_help`,
  `blocked` before its claim...), the new run still reuses the ticket's
  classification and plan from `<store.runs>/tickets/<KEY>/journal.json` and starts
  at IMPLEMENT, unless the ticket text changed (in a `gated` project, only a plan
  someone approved). `fresh: true` plans again.
- The plan is `plan.json` in the run dir, and only that: edit it while a plan
  waits for approval and the approved run uses your edit. `conveyor_resume <run>` resumes a named run
  (also one that ended `blocked` after claiming its slot).
- Stopped by a usage limit ("You've hit your … limit · resets 9:50pm"), the run
  is recorded `interrupted` with `retry_after` (the reset + 2 minutes; an hour
  if the time can't be read) and resumes by itself after that while Conveyor's
  MCP server is up.
- An interrupted scheduled run resumes at the scheduler's next poll (its ticket
  is labelled `conveyor-running`, so the Jira search would never return it).
- Automatic resumes stop after 6 in a row; `conveyor_status` shows
  `resumed: from <run> at <stage>` and, on the old run, `continued: as run <id>`.

## Slots

Each project gets its own worktrees under `~/.conveyor2/slots/<project>`
(`workspace.slots.count`, default 3), so a run never touches your checkout. A
slot is set up once and reused; setup runs again only when a lockfile changes.
A slot is freed when its PR is open (the branch is safe on the remote) or when a
run stops before writing code. A run that crashes keeps its slot, and the next
run of the same task picks it up. A project with its own pool script can use
`workspace.provider: script` instead.

A run waiting for plan approval keeps its slot for `stages.plan.approval_ttl_hours`
(default 24; `0` = no limit). After that the slot is freed, unless it holds work
that isn't on the remote; approving the plan later claims a slot again.
`conveyor_status` shows each held slot and how long it has been held.

## Always blocked

The background run uses `bypassPermissions`, so the guardrail hooks in
[engine/hooks](engine/hooks) are the safety net. Whatever the model decides, they
refuse: pushing anywhere but the run's own branch (never a protected branch),
force pushes and branch deletes, merging any PR, PRs into any branch but
`scm.pr.target`, writing outside the slot, committing `.env` or secrets, and
`git clean -x` / worktree surgery in the slot.

## Layout

```
mcp/       the MCP server, run launcher, init/doctor/setup, notifications
engine/    the bundled Claude Code plugin (conveyor2): run skill, agents,
           hooks, review engine, slot manager
```

## Tests

```bash
npm test
```

Guardrails, slots, plugin manifest, PR sections, resume (checkpoints, skip vs
redo, slot adoption, usage-limit times), the MCP end to end (with a fake
`claude`), and the review engine.

Design decisions and open questions: [DECISIONS.md](DECISIONS.md).

## Scheduler (optional)

Label a Jira ticket `scheduled` and, while the Conveyor MCP server is up (Claude app open), it is picked up when its status is To Do and run to an open PR. It never waits for a human (see below). Turn it on in `.conveyor/config.yml`:

```yaml
scheduler:
  enabled: true
  label: scheduled      # tickets with this label
  status: "To Do"       # ...in this status
  interval_min: 15
  max_parallel: 3       # never more than workspace.slots.count
  # jql: project = KB   # optional extra filter
  # mcp_server: atlassian-kb     # search Jira with only this MCP server (see below)
```

The run swaps the label `scheduled` to `conveyor-running`, then `conveyor-pr-open` or `conveyor-needs-help`. To re-queue a ticket, put `scheduled` back. `conveyor_poll` runs one poll now; `CONVEYOR2_NO_SCHEDULER=1` switches it off.

**Set `mcp_server`** (here, or `tracker.mcp_server`; `mcp_server` in a group) to the name of the Atlassian MCP server for this Jira site, as `claude mcp list` shows it. Each poll then starts that server itself and calls its `searchJiraIssuesUsingJql` tool directly: no `claude` process and no model tokens, a few seconds per poll. If that server's login has expired (mcp-remote wants a browser sign-in), the poll fails at once with an error saying the login has to be renewed, and notifies on the first such failure; sign in again with `claude`, `/mcp`. Any other failure of the direct call falls back to a short `claude -p --model haiku` search that loads only that server (`--strict-mcp-config`). Without `mcp_server`, every poll is that `claude -p` search with every MCP server you have. The search log says which path each poll took. It must be a Claude Code server (`~/.claude.json`, or the repo's `.mcp.json`): Claude Desktop's own connectors are not visible to `claude -p`. On Windows the search, like every background run, runs under a hidden console, so it opens no terminal windows.

### What a run loads

Left alone, a run's `claude -p` loads every MCP server you have (every claude.ai connector too), every enabled plugin with its skills and agents, and your auto-memory for the repo, and pays for all of it on every turn. List the MCP servers runs need:

```yaml
run:
  mcp_servers: [atlassian-kb, GitLab, gitnexus]   # names as claude mcp list shows them
  # plugins: [some-plugin]                         # extra plugins to keep
```

A run then gets only those servers (an `--mcp-config` file with `--strict-mcp-config`, which also keeps claude.ai connectors out), and only the plugins it needs: the engine, the plugins of `stages.implement.skill`, `stages.review.skill` and preflight `skill:` services, and `run.plugins`; every other plugin is switched off with a `--settings` file of `enabledPlugins` overrides. Your user settings (permissions, hooks, env) still load. Both files are written to the run dir (mode 0600, they can hold tokens) and removed when the run ends. Conveyor's own MCP server is not needed inside a run. Auto-memory is off for every run, set or not. Unset, a run loads everything as before and `claude.log` and `conveyor_doctor` say so.

With `tracker.mcp_server` (or `scheduler.mcp_server`) set, the launcher also reads a run's Jira ticket itself before Claude starts, through that server and with no model, and writes it as plain text to the run's `ticket.txt` (summary, status, labels, points, parent, links, description, people's comments). The run works from that file instead of reading the ticket's raw JSON with its Jira tool. The same way, with no model, a scheduled ticket's labels (`conveyor-running`, then `conveyor-pr-open` or `conveyor-needs-help`) and the `tracker.states.claimed` / `pr_open` transitions are set by Conveyor itself (`mcp/ticket-direct.js`). If the direct read fails, the run does every Jira step itself as before. Comments on the ticket are still written by the run.

A failed poll is not silent. Its error is kept in `~/.conveyor2/scheduler.json` (`last_error`, `last_error_at`, `error_streak`; cleared by the next good poll) and shown by `conveyor_status` and `conveyor_poll`. When two polls in a row fail you get one desktop notification (a `conveyor_poll` you ran notifies on its first failure). The search's own output is in `~/.conveyor2/scheduler-search.log`.

### Which model each agent uses

```yaml
agents:
  models: { planner: opus, plan_reviewer: sonnet }   # any of classify, planner, plan_reviewer, reviewer, implementer, test_author
```

Values are `haiku`, `sonnet`, `opus` or `fable`. Defaults: classify haiku (and only for tickets the rules in `classify.js` cannot read), planner opus, plan_reviewer sonnet, reviewer opus, implementer and test_author sonnet. A run passes them as the Agent tool's `model` (which overrides the agents' frontmatter); the reviewer's goes to the review engine as `CONVEYOR_REVIEW_MODEL`. Changing them does not make a stopped run plan again.

### Large tickets: the implementer works in groups

A plan whose touch-set has more than `stages.implement.batch_files` source files (default 8; 0 = never) is implemented in groups of at most that many, one fresh implementer agent per group, in dependency order (the planner numbers the groups; otherwise by layer and folder). Each group is committed as `conveyor: <KEY> implement group N/M`, so a stopped run continues at the next group. Why: one agent reading 34 files kept all of them in its context for 60 turns (KB-418: 200k context, $2.33 of a $3.28 run).

### No questions, no approvals

A scheduled run never stops at a plan gate, even where `stages.plan.approval: gated` (that only applies to runs you start yourself). It still plans: the plan is posted to the Jira ticket as a record. Every open question the agents meet (ambiguous scope, ticket wording vs intent, a behaviour change, an unfinished sibling ticket) is decided by taking the safer, narrower reading, and written down. The MR description carries an **Impact** section (touch-set, affected flows, risk, how to verify) and a **Decisions made** section (each question, the decision, why), so the review happens on the MR. A run only stops short of a ready MR for a real failure: the environment or a tool is broken, a secret is missing, or the ticket states no goal at all. Why: [DECISIONS.md](DECISIONS.md#scheduled-runs-plan-as-a-record-decide-dont-ask-2026-12-11).

### One Jira project, several repos (scheduler group)

Put this in `~/.conveyor2/scheduler.yml` (one file for the machine). Each repo still has its own `.conveyor/config.yml` (base branch, tests, `tracker.provider: jira`, and `tracker.site` when more than one Atlassian connector is connected).

```yaml
groups:
  tealive:
    site: mycompany.atlassian.net   # which Atlassian connector to use
    jql: "project = TL"
    label: scheduled
    status: "To Do"
    interval_min: 15
    max_parallel: 3                 # across all repos in the group
    route_prefix: "repo-"           # a ticket also needs the label repo-<name>
    repos:
      tealive-backend: C:/Users/me/Herd/tealive-backend
      ordering-tealive-be: C:/Users/me/Herd/ordering-tealive-be
```

A ticket labelled `scheduled` and `repo-tealive-backend` runs in `tealive-backend`. A ticket with no repo label, an unknown one, or two is skipped and listed by `conveyor_poll`. One ticket is one repo and one PR.
