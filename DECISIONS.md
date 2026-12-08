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
  available as an option per project.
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
