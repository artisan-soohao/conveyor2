# Conveyor 2

Conveyor 2 is an MCP server for Claude Code and Claude Desktop. It takes a Jira ticket (or a
task described in plain text) all the way to an open merge request. It plans, implements,
writes tests and gets a proof-checked review, all in a background run in its own worktree.
Start runs yourself, or let its scheduler pick up labelled tickets. You review and merge;
Conveyor never merges.

Why it works the way it does: [DECISIONS.md](DECISIONS.md). How it works inside: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). What changed: [CHANGELOG.md](CHANGELOG.md).

## Prerequisites

| | Windows | macOS |
|---|---|---|
| Node 18+ and git | Node installer, Git for Windows | Homebrew (`brew install node git`) or nvm. Not the system Node with `sudo`: updates install without it |
| Shell for project commands | **Git Bash** (comes with Git for Windows; or set `CONVEYOR2_BASH` to `bash.exe`) | built in |
| Your project's tools (php, composer, npm, ...) | on PATH in Git Bash | on PATH in your Terminal (zsh); Conveyor reads your login shell's PATH |

Both:

- **Claude Code CLI** (`claude`), installed and logged in.
- **A Jira MCP server in Claude Code's user scope** (`~/.claude.json`, as `claude mcp list`
  shows it). A server set up only in the desktop app's config can't be seen by background runs.
  Atlassian's remote MCP works on either endpoint: `https://mcp.atlassian.com/v2/mcp` or the
  older `/v1/mcp` (Atlassian removes V1 on 2027-03-01). Nothing in Conveyor's config changes.
- **To open PRs/MRs:** for GitHub, `gh` signed in (`gh auth login`). For GitLab, a GitLab MCP
  server with `create_merge_request`, also in user scope (no `glab` needed).
- **Read access to the private repo `artisan-soohao/conveyor2`**, with git able to fetch it
  without a prompt: `gh auth login` then `gh auth setup-git` (or Git Credential Manager on
  Windows). Install and auto-update both fetch from it.

Cowork (Claude Desktop's isolated VM) is not supported: it can't reach your repos.

## Install

Same two commands on Windows (PowerShell or Git Bash) and macOS (Terminal):

```bash
npm install -g git+https://github.com/artisan-soohao/conveyor2.git
conveyor2-mcp setup
```

`setup` registers Conveyor with full paths to `node` and the server, so the apps' minimal PATH
can't break it:

- **Claude Code:** `claude mcp add -s user conveyor ...`
- **Claude Desktop:** adds `conveyor` to `claude_desktop_config.json` (backed up first):
  `%APPDATA%\Claude\` on Windows, `~/Library/Application Support/Claude/` on macOS.
- **conveyor-panel** plugin (read-only): your runs and slots beside the chat; `/conveyor`,
  `/conveyor-slots`.

Options: `--code` or `--desktop` (one app only), `--default-repo <folder>` (the project Desktop
uses when you don't name one), `--no-panel`, `--dry-run`. Install globally, not with `npx`.

**Restart the Claude app**, fully: Windows, quit from the system tray icon; macOS, Cmd+Q (closing
the window leaves it running). Restart open Claude Code sessions too.

**Set up each project.** In the project, ask Claude to "set up Conveyor here" (`conveyor_init`).
It writes `.conveyor/config.yml` from what it finds in the repo. Check the guesses, commit the
file, then run `conveyor_doctor` until it says READY. A committed config works on every
teammate's OS: use `slots.mirror`, `{engine}` and `{home}` instead of `robocopy` or
`C:/Users/...` paths (doctor warns about those).

## Update

**Automatic.** Each time the Claude app starts Conveyor, it checks `main` on GitHub (at most
every 6 hours) and, if there is a newer commit, installs it in the background, with a desktop
notification when done. The new code runs from the **next** app start, so it takes two restarts.
No install starts while a run is active; a failed install is silent and retried later.

**Now.** Run the install line again, then restart the Claude app. `setup` is not needed again.

```bash
npm install -g git+https://github.com/artisan-soohao/conveyor2.git
```

- **Installed commit:** `installed_sha` in `~/.conveyor2/update.json` (`conveyor2-mcp --version`
  shows the package version, which does not change with every commit).
- **Try a branch:** append `#<branch>` to the URL, and set `CONVEYOR2_NO_AUTOUPDATE=1` while
  testing, or the next automatic update puts `main` back.
- **Pin a version:** `CONVEYOR2_NO_AUTOUPDATE=1` stops checks and installs.
- Runs already going finish on the old code.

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
    mirror: [vendor]              # folders copied from your checkout before setup (fast copy per OS)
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
    batch_files: 8                # more source files than this = implement in groups (0 = never)
  test:
    command: "npm test"           # required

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
```

### Keys you'll change most

| Key | Default | What it does |
|---|---|---|
| `scheduler.enabled` | `false` | Poll Jira for labelled tickets and run them. Needs `tracker.provider: jira`. |
| `scheduler.interval_min` | `15` | Minutes between polls, 5–1440. |
| `scheduler.max_parallel` | `3` | Scheduled runs at once. Can't be more than `workspace.slots.count`. |
| `scheduler.label` / `status` / `jql` | `scheduled` / `To Do` / none | Which tickets get picked up. |
| `scheduler.mcp_server` | none | Jira MCP server name from `claude mcp list`. Polls call it directly instead of `claude -p`. Also used to read and claim tickets with no model. `tracker.mcp_server` works too. |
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
| `workspace.slots.mirror` | `[]` | Folders (`vendor`, `node_modules`) copied from your checkout into a slot before setup: robocopy on Windows, an APFS clone then rsync on macOS. |
| `{engine}` / `{home}` | — | Filled in for `setup`, `prepare`, `env.set` and `notify.on_pr`: Conveyor's engine folder and your home folder, so a committed config has no machine paths. E.g. `bash "{engine}/bin/composer-install.sh" --no-optimize-autoloader`. |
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
| `conveyor_resume` | Continue a stopped run from its last completed stage. |
| `conveyor_approve_plan` | Approve a plan that's waiting, in a `gated` project. |
| `conveyor_poll` | Run the scheduler once now. |
| `conveyor_doctor` | Check that this machine and project are ready for runs. |
| `conveyor_init` | Write `.conveyor/config.yml` for a project. |

You'll get a desktop notification when a run ends. For Jira tickets, the run also comments on
the ticket.

**Scheduled tickets:** label a ticket `scheduled` while it's in To Do. Conveyor swaps that label
to `conveyor-running`, then to `conveyor-pr-open` or `conveyor-needs-help`. To queue a ticket
again, put `scheduled` back. The scheduler only runs while the Claude app is open.

**Order:** you can label a whole plan `scheduled` at once. A ticket that builds on another
ticket's unmerged work (a Jira "is blocked by" link, or a sibling subtask the dependency judge
picks) waits in To Do, and the poll says what it's waiting on. It starts on the first poll after
that PR is merged. Add the label `no-wait` to start one anyway.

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
