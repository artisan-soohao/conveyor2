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
| "conveyor status" | `conveyor_status` | stage, outcome, PR link, slot, recent log |
| "approve the plan for <run>" | `conveyor_approve_plan` | for a run waiting on its plan: `stages.plan.approval: gated`, or a large plan under `by_complexity` |

When a run ends you get a desktop notification (click it to open the PR) and,
for Jira tasks, a comment on the ticket. Outcomes:

- **pr_opened**: a ready PR into `scm.pr.target`.
- **needs_help**: code exists but something isn't proven; a draft PR titled
  "[needs help]" says what.
- **needs_detail / plan_rejected / env_failed / blocked**: stopped before any
  code; no PR, the reason is in the notification and `conveyor_status`.

To stop runs in a project, create `.conveyor/STOP` in it.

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

Guardrails, slots, plugin manifest, the MCP end to end (with a fake `claude`),
and the review engine.

Design decisions and open questions: [DECISIONS.md](DECISIONS.md).

## Scheduler (optional)

Label a Jira ticket `scheduled` and, while the Conveyor MCP server is up (Claude app open), it is picked up when its status is To Do and run to an open PR. Only a large or risky plan stops for approval (see below). Turn it on in `.conveyor/config.yml`:

```yaml
scheduler:
  enabled: true
  label: scheduled      # tickets with this label
  status: "To Do"       # ...in this status
  interval_min: 15
  max_parallel: 3       # never more than workspace.slots.count
  # jql: project = KB   # optional extra filter
  plan_approval: by_complexity   # default; or auto (never stop) / gated (always stop)
  # mcp_server: atlassian-kb     # search Jira with only this MCP server (see below)
```

The run swaps the label `scheduled` to `conveyor-running`, then `conveyor-pr-open`, `conveyor-needs-approval` or `conveyor-needs-help`. To re-queue a ticket, put `scheduled` back. `conveyor_poll` runs one poll now; `CONVEYOR2_NO_SCHEDULER=1` switches it off.

Each poll asks Jira through a short `claude -p` search. **Set `mcp_server`** (here, or `tracker.mcp_server`; `mcp_server` in a group) to the name of the Atlassian MCP server for this Jira site, as `claude mcp list` shows it. The search then loads only that server (`--strict-mcp-config`) instead of every MCP server you have, so it starts faster and can't pick the wrong Atlassian connector. It must be a Claude Code server (`~/.claude.json`, or the repo's `.mcp.json`): Claude Desktop's own connectors are not visible to `claude -p`. On Windows the search, like every background run, runs under a hidden console, so it opens no terminal windows.

A failed poll is not silent. Its error is kept in `~/.conveyor2/scheduler.json` (`last_error`, `last_error_at`, `error_streak`; cleared by the next good poll) and shown by `conveyor_status` and `conveyor_poll`. When two polls in a row fail you get one desktop notification (a `conveyor_poll` you ran notifies on its first failure). The search's own output is in `~/.conveyor2/scheduler-search.log`.

### Plan approval by complexity

With `plan_approval: by_complexity` (also allowed as `stages.plan.approval` for runs you start yourself), the planner judges the ticket small or large and the run applies hard rules on top. A plan is **large** if the planner says so, or it names a category in `gate_categories`, has any migration, touches more than `max_files` non-test files, or touches a risky path (migrations, SQL, CI, Docker, infra). A large plan is posted to the Jira ticket with the reasons and the run waits (`conveyor-needs-approval`) for `conveyor_approve_plan`; a small one goes straight to a PR whose description has an **Impact** section (touch-set, affected flows, risk, how to verify). Tune it per project:

```yaml
stages:
  plan:
    approval: auto              # manual runs; scheduled runs use scheduler.plan_approval
    complexity:                 # all optional; each list replaces its default
      max_files: 8
      gate_categories: [schema, data_migration, security, encryption, auth, payments, infra]
      risky_paths: ["**/migrations/**", "**/*.sql", ".gitlab-ci.yml", "**/Dockerfile"]
```

A scheduler group can set `plan_approval` too; otherwise each repo's own `scheduler.plan_approval` applies. Why it works this way: [DECISIONS.md](DECISIONS.md#plan-approval-by-complexity-2026-12-11).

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
