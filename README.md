# Conveyor 2

Conveyor 2 is an MCP server for Claude Code and Claude Desktop. It takes a Jira ticket (or a
task described in plain text) all the way to an open merge request. It plans, implements,
writes tests and gets a code review, all in a background run in its own worktree.
Start runs yourself, or let its scheduler pick up labelled tickets. You review and merge;
Conveyor never merges.

Why it works the way it does: [DECISIONS.md](DECISIONS.md). How it works inside: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). What changed: [CHANGELOG.md](CHANGELOG.md).

## Prerequisites

- **Node 18+** and **git**. On Windows, **Git Bash** too (or set `CONVEYOR2_BASH` to `bash.exe`).
- **Claude Code CLI** (`claude`), installed and logged in.
- **A Jira MCP server in Claude Code's user scope** (`~/.claude.json`, as `claude mcp list`
  shows it). A server set up only in the desktop app's config can't be seen by background runs.
  Atlassian's remote MCP works on either endpoint: `https://mcp.atlassian.com/v2/mcp` or the
  older `/v1/mcp` (Atlassian removes V1 on 2027-03-01). Nothing in Conveyor's config changes.
- **To open PRs/MRs:** for GitHub, `gh` signed in (`gh auth login`). For GitLab, a GitLab MCP
  server in user scope (no `glab` needed): GitLab's official MCP server
  (`claude mcp add -s user --transport http GitLab https://gitlab.com/api/v4/mcp`, then
  `/mcp` in `claude` once to sign in) or a community one with `create_merge_request`.
- Read access to the private repo `artisan-soohao/conveyor2`.

Cowork (Claude Desktop's isolated VM) is not supported: it can't reach your repos.

## Install

```bash
npm install -g git+https://github.com/artisan-soohao/conveyor2.git
conveyor2-mcp setup
```

`setup` does three things, using full paths to `node` and the server:

- Registers the `conveyor` MCP server in Claude Code (`claude mcp add -s user`).
- Adds it to Claude Desktop's `claude_desktop_config.json` (and backs that file up first).
- Installs the read-only **conveyor-panel** plugin from this package's marketplace. It shows
  your runs and slots beside the chat. Type `/conveyor` or `/conveyor-slots` to open it.

Options: `--code` or `--desktop` (one app only), `--default-repo <folder>` (the project Desktop
uses when you don't name one), `--no-panel`, `--dry-run`. Install globally, not with `npx`.

Then **restart the Claude app** (and any open Claude Code sessions).

**Set up each project.** In the project, ask Claude to "set up Conveyor here" (`conveyor_init`).
It writes `.conveyor/config.yml` from what it finds in the repo. Check the guesses, commit the
file, then run `conveyor_doctor` until it says READY.

**Update.** Press **Update** in the Conveyor pane: it checks GitHub, installs a newer version if there
is one, and the pane then asks you to restart the Claude app. The pane also shows when a newer version
is out (Conveyor checks when it starts, at most every 6 hours). The install refreshes the pane itself
too. It does not start while a run is going. By hand: run the same `npm install -g …` line again, then restart the
Claude app. You don't need to run `setup` again. Runs already going finish on the old code.
`CONVEYOR2_NO_AUTOUPDATE=1` turns off the check at startup.

## Configuration: `.conveyor/config.yml`

`conveyor_init` writes this file. Anything you leave out gets the default shown. The full schema
is in [engine/schema/config.schema.json](engine/schema/config.schema.json).

```yaml
version: 2

tracker:
  provider: jira                  # jira, or none (tasks given as text)
  site: mycompany.atlassian.net   # pick the connector when more than one Atlassian site is connected
  states:                         # Jira transition names; null = skip that transition
    claimed: "In Progress"
    pr_open: "In Review"
    needs_human: null

scm:
  provider: gitlab                # github or gitlab (required)
  base: develop                   # branch runs start from (required)
  protected: [main, develop]      # never pushed to; base is always added
  branch_template: "conveyor/{task}"
  pr:
    target: develop               # MR target; defaults to base

workspace:
  slots:
    count: 3                      # worktrees, so runs at once (1-10)
    copy: [.env]                  # copied from your checkout into each slot
    setup: ["composer install"]   # run when a slot is built or a lockfile changes
    lockfiles: [composer.lock]
    stack: shop                   # ~/.conveyor2/stacks/shop.yml: repos whose local DBs follow the base branch
    prepare:                      # every claim, on the task branch
      - "php {engine}/bin/laravel/sync-schema.php mysql=shop_dev"   # slot DB = local DB's structure
      - "php artisan migrate --force"                               # plus what the branch adds

stages:
  plan:
    approval: auto                # auto, or gated (wait for conveyor_approve_plan; manual runs only)
  implement:
    skill: project-standards      # a skill with your coding standards (see below)
    batch_files: 8                # more source files than this = implement in groups (0 = never)
  review:
    skill: project-standards      # a skill with your review standards; can be the same one
  test:
    command: "npm test"           # required
    scope: related                # related (default): only the task's own test files; full: the whole command

scheduler:
  enabled: false
  label: scheduled                # pick up tickets with this label...
  status: "To Do"                 # ...in this status
  jql: "project = ABC"            # optional extra filter
  interval_min: 15                # minutes between polls (5-1440)
  max_parallel: 3                 # scheduled runs at once (1-10, at most workspace.slots.count)
  mcp_server: atlassian           # Jira MCP server to poll directly (no model, no tokens)

run:
  mcp_servers: [atlassian, GitLab]   # the only MCP servers a run loads; unset = all of them
  plugins: []                        # extra plugins a run keeps; others are switched off

agents:
  models:                         # haiku, sonnet, opus or fable
    run: sonnet                   # the run session itself (claude --model)
    classify: haiku
    planner: opus
    plan_reviewer: sonnet
    reviewer: opus
    implementer: sonnet
    test_author: sonnet
    conflict_resolver: opus

conflicts:
  auto: false                   # true: resolve merge conflicts on Conveyor's open PRs (GitHub)
  max_attempts: 2               # failed tries before a PR is left for you
```

### Coding standards

Keep one set of standards per project, in the repo, so every teammate and every run follows the
same rules: write them in `.claude/skills/project-standards/SKILL.md` (ask Claude to draft it from
the codebase), set `stages.implement.skill` and `stages.review.skill` to `project-standards`, and
commit both. A skill from a plugin works too, but then each teammate must have that plugin.
`conveyor_init`, `conveyor_doctor` and `conveyor_start` say so when the standards are missing.

### Keys you'll change most

| Key | Default | What it does |
|---|---|---|
| `scheduler.enabled` | `false` | Poll Jira for labelled tickets and run them. Needs `tracker.provider: jira`. |
| `scheduler.interval_min` | `15` | Minutes between polls, 5–1440. |
| `scheduler.max_parallel` | `3` | Scheduled runs at once. Can't be more than `workspace.slots.count`. |
| `scheduler.label` / `status` / `jql` | `scheduled` / `To Do` / none | Which tickets get picked up. |
| `scheduler.mcp_server` | none | Jira MCP server name from `claude mcp list`. Polls call it directly instead of `claude -p`. Also used to read and claim tickets with no model. `tracker.mcp_server` works too. |
| `~/.conveyor2/mcp.json` | none | Optional `{ "mcpServers": { ... } }`, looked up before Claude Code's config. Use it to keep a local `mcp-remote` entry for Conveyor when your sessions use the HTTP one. |
| `scheduler.wait_for_dependencies` | `true` | Hold a ticket until the work it builds on is merged into the base: its "is blocked by" links, plus sibling subtasks a judge finds it needs. Label `no-wait` skips it. Needs an MCP server. |
| `scheduler.judge_model` | `sonnet` | Model for the dependency judge. |
| `notify.on_pr` | none | Command run when a run ends with a PR, e.g. to post to Teams. Gets `CONVEYOR_KEY`, `CONVEYOR_PR_URL`, `CONVEYOR_STATUS`, `CONVEYOR_SUMMARY`, `CONVEYOR_REPO`, `CONVEYOR_BRANCH`. |
| `tracker.site` | none | Which Atlassian site, when you have more than one connected. |
| `tracker.states` | all `null` | Transitions for claimed / MR open / needs help. |
| `run.mcp_servers` | all servers | The MCP servers a run loads. Fewer servers means cheaper turns. |
| `run.plugins` | `[]` | Plugins a run keeps beyond the ones it needs. |
| `run.tools` | the 11 a run uses | Built-in tools a run loads (`claude --tools`). The default saves about 17k tokens on every turn; `all` loads every built-in tool. |
| `agents.models.*` | see above | Model for each agent. Classify only uses a model when its rules can't decide. |
| `stages.plan.approval` | `auto` | `gated` holds manual runs until you approve the plan. Scheduled runs never wait. |
| `stages.implement.batch_files` | `8` | Large touch-sets are implemented in groups of this many files. |
| `workspace.slots.count` | `3` | Worktrees per project, 1–10. |
| `scm.base` / `scm.pr.target` | required / `base` | Where branches start and where MRs go. |

### When changes take effect

- **Run settings** (`agents.models`, `batch_files`, `run.*`, `stages.*`, branches): at the next
  run, or the next resume. Runs already going keep their settings.
- **Scheduler `label` / `status` / `jql` / `enabled`:** at the next poll.
- **A longer `interval_min`:** at the next poll.
- **A shorter `interval_min`:** only after you restart the Claude app. The poll timer is set
  when the MCP server starts: it checks every half of the shortest interval set at that
  time, and an interval over 15 minutes counts as 15. Until you restart, polls can't come more often than that.

## Using it

| Tool | What it does |
|---|---|
| `conveyor_start` | Start a ticket (`KB-123`) or a plain-text task in the background. Resumes the ticket's stopped run, unless you pass `fresh: true`. |
| `conveyor_status` | Show a run's stage, outcome, MR link and log, or list recent runs and the scheduler's health. |
| `conveyor_resume` | Continue a stopped run from its last completed stage. With `only: "suite"`, re-run just the suite on a finished run's PR branch and update the PR. With `only: "conflicts"`, merge the base into that branch and resolve the conflicts. |
| `conveyor_approve_plan` | Approve a plan that's waiting, in a `gated` project. |
| `conveyor_poll` | Run the scheduler once now. |
| `conveyor_doctor` | Check that this machine and project are ready for runs. |
| `conveyor_init` | Write `.conveyor/config.yml` for a project. |

You'll get a desktop notification when a run ends. For Jira tickets, the run also comments on
the ticket and labels it: `conveyor-running` while it works, then `conveyor-pr-open` (a PR is
open: done) or `conveyor-needs-help`. That holds for runs you start too, not only scheduled ones.

**Scheduled tickets:** label a ticket `scheduled` while it's in To Do. Conveyor swaps that label
to `conveyor-running`, then to `conveyor-pr-open` or `conveyor-needs-help`. To queue a ticket
again, put `scheduled` back. The scheduler only runs while the Claude app is open.

**Order:** you can label a whole plan `scheduled` at once. A ticket that builds on another
ticket's unmerged work (a Jira "is blocked by" link, or a sibling subtask the dependency judge
picks) waits in To Do, and the poll says what it's waiting on. It starts on the first poll after
that PR is merged. Add the label `no-wait` to start one anyway.

**Merge conflicts:** when one PR is merged and another open Conveyor PR now conflicts, Conveyor can repair it. Set
`conflicts.auto: true` to have every poll look for them (GitHub; no Jira needed), or run `conveyor_resume` with
`only: "conflicts"`. It merges the base into the PR branch, settles the conflicted files from both tickets and plans, and
pushes only if review passes and both tickets' tests are green. A comment on the PR says what it did. When two tickets
contradict each other it pushes nothing and asks you to choose. Only PRs opened by runs on the same machine are looked at.

**Stop everything in a project:** create `.conveyor/STOP`. Running runs end within a minute,
keeping their slot and progress, and nothing new starts. Delete the file to allow runs again.
Then `conveyor_resume` continues a stopped run (scheduled runs continue at the next poll).

## Several repos, one Jira project

When one Jira project feeds several repos, poll them together with a group in
`~/.conveyor2/scheduler.yml` (one file per machine). Each repo still needs its own
`.conveyor/config.yml`, but set `scheduler.enabled: false` in each one, so a ticket isn't picked
up twice.

```yaml
groups:
  shop:
    site: mycompany.atlassian.net   # which Atlassian site
    mcp_server: atlassian            # Jira MCP server for direct polls
    jql: "project = SHOP"
    label: scheduled
    status: "To Do"
    interval_min: 15
    max_parallel: 3                  # runs at once, across all repos in the group
    route_prefix: "repo-"
    repos:                           # <name>: local path to the repo
      web: C:/code/shop-web
      api: C:/code/shop-api
```

**Labels:** a ticket needs `scheduled` **plus exactly one** `repo-<name>` label (`route_prefix` plus
the repo's name under `repos:`). For example, `scheduled` + `repo-api` runs in `shop-api`. If a
ticket has no repo label, an unknown one, or two, it's skipped, and `conveyor_poll` lists it with
the reason.

**A change across both repos** needs one ticket per repo, each with its own label. When one
depends on the other, link them with "is blocked by". The blocked run doesn't wait: it builds what
can stand alone and says in the MR what's left for the blocker.
