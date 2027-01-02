# Changelog

## Unreleased: merge conflicts on open PRs

- **Conveyor resolves its own PRs' merge conflicts.** When another ticket's PR is merged and an open one now conflicts, a
  conflict run merges the base into the PR branch, has one agent (`conveyor-conflict-resolver`) settle the conflicted files
  from both tickets and plans, reviews and tests the result, and pushes it to the same PR.
- **`conflicts.auto: true`** looks for them at every poll (GitHub, off by default, works without the Jira scheduler).
  **`conveyor_resume` with `only: "conflicts"`** does it by hand, on GitLab too.
- **Nothing is pushed unless review passes and both tickets' tests are green.** The push is never forced. A PR comment
  says how each file was settled.
- Tickets that contradict each other are left for a person, as is a PR after `conflicts.max_attempts` (2) failed tries.
- New model key `agents.models.conflict_resolver` (opus).
- **No more terminal windows during a run (Windows).** The suite step opened three each time (two `git` calls and
  `classify-red`), and Windows Terminal often left them on screen. Those, the reviewer, `conveyor_doctor` and the updater now
  start with a hidden console.

## Unreleased: why a slot is stuck, and slots inside each project, in the panel

- **A stuck slot shows its root cause**: what stopped its run in the run's own words, or what kept a finished run from
  freeing the slot (`it has uncommitted changes`), with the step it ended at, how long ago, and what to do about it.
- It shows in the opened project, above Review, and in the slots pane.
- **The All slots button is gone.** A line at the top names any stuck slot, and See why opens its project. An opened project
  sums up its slots and names the tickets at work in them. `/conveyor-slots` still lists every slot, stuck ones first.
- **An opened project has more room** round its parts, its PRs and a stuck slot's cause.

## Unreleased: one project list in the panel

- **Projects and Recent PRs are one list**, the project with the latest PR first. Each row sums up its PRs and slots
  (`6 PRs · 1 stuck`).
- **Review shows only in an opened project**, above its PRs. Every project starts closed, and opening one closes the others.
- **Running and waiting tickets come first**, above the projects, so an opened project does not push them down.
- **An opened project has a border** round its name, Review switch and PRs, so it is clear what belongs to it.
- **Newer and Older sit side by side** at the right of an opened project's PRs. Both always show; at an end of the list one
  is dimmed and does nothing.

## Unreleased: one Update button in the panel

- **Check is gone; Update does both.** One press looks for a newer commit and installs it, or says Conveyor is up to date.
- **Offline, it says it could not check.** `autoupdate.js install` used to answer "Already up to date" when it could not
  reach GitHub and nothing newer had been seen before.

## Unreleased: review per project, a shorter PR list, no Refresh button in the panel

- **Review is switched per project.** The panel's `Review: on/off` for every project is gone; each row under Projects has
  its own switch, which covers all checkouts of that repo (`Review: mixed` when they differ). It writes
  `"projects": { "<slug>": { "review": … } }` in `~/.conveyor2/settings.json`. A project never switched still follows the
  file's `"review"` for every project, so nothing changes until a switch is pressed.
- **An open project shows three PRs at a time**, with Newer / Older for the rest, so a long list no longer makes the
  whole panel long. (The desktop app cannot scroll one part of a pane.)
- **No Refresh button** in the runs and slots panes: both already read the disk every 3 seconds.

## Unreleased: browse recent PRs by project in the panel

- **Recent PRs lists projects**, the one with the latest PR first, each with its PR count and latest date. Pressing one
  drops down every PR Conveyor opened there and closes the others; the pane scrolls through a long list.
- **Each PR shows its ticket's title, day and open items**, and says Open items instead of PR opened when it has some.
- **Runs that ended without a PR** moved to a row of their own above, closed until pressed, still three per project.

## Unreleased: the panel shows the commit hash again

- **The update line names the installed commit** (`Conveyor 2ed4a7a · up to date`) instead of the version number, which
  stays the same between releases. The update message and toasts show the hash too.

## Unreleased: the panel's Recent list is grouped by project

- **Recent is grouped by project**, the one with the latest run first, instead of by whether there is a PR.
- **Three tickets per project** instead of five in all, so a busy project no longer pushes the others out. A plan
  waiting for approval is always shown.
- **Checkouts of one repo in two folders count as one project**, and a ticket run from both is one row.

## Unreleased: coding standards reach the implementer; helpers are not run as tests

- **The implementer loads `stages.implement.skill`.** It had no Skill tool, and the skill's name often was not in
  its prompt, so configured standards were never read (KB-814, 815, 816). It now has the tool and takes the name from
  the run's config, in fix rounds too. A skill it cannot load is the first note for the reviewer.
- **Missing standards are said up front.** `conveyor_init`, `conveyor_doctor` and `conveyor_start` warn when no
  standards are set, the skill is not on this machine, or it is not committed, and suggest one project-wide skill for
  the team (`.claude/skills/project-standards/SKILL.md`). It never stops a run (`engine/lib/standards.js`).
- **The suite step runs only files with tests in them.** Any file under `tests/` used to count, so a trait or fixture the
  branch added was run as a test and turned a good suite red (TM-1629, TM-1638). When only helpers changed, the
  tests that use them are run instead, 20 at most.

## Unreleased: a run no longer undoes work merged while it ran

- **Squash onto where the branch started.** A run squashed its commits onto the base branch's newest commit. When
  something had been merged since the run started, the PR silently removed it again. It now squashes onto the
  merge-base, and the guard denies a soft or mixed reset onto a commit the branch does not contain.

## Unreleased: Jira over direct HTTP

- **Polls and ticket updates call a remote Jira MCP server over HTTP**, without starting `mcp-remote`, while the login
  it saved is still valid; `mcp-remote` is only started to renew it or when HTTP fails. `type: "http"` entries with an
  `Authorization` header work too. Local servers work as before (`mcp/mcp-http.js`).
- **`~/.conveyor2/mcp.json`**: MCP servers for Conveyor only, looked up before Claude Code's config.

## Unreleased: the open-items stage is named OPEN_ITEMS, and its PR is labelled

- **`NEEDS_HELP` stage renamed `OPEN_ITEMS`.** It is step 10: the run opens a draft PR with an Open
  items section and ends `pr_opened`. The old name read like the `needs_help` outcome (code but no
  PR), so a run that was about to open its PR looked stuck in `conveyor_status`. The `needs_help`
  outcome and the `conveyor-needs-help` Jira label keep their names and meaning.
- **A PR with open items gets the `open-items` label** (`scm.pr.open_items_label`, `null` turns it
  off), so they can be filtered for in the GitLab MR / GitHub PR list. A PR with nothing open gets
  none. A failure to add the label never stops the PR. Jira labels are unchanged.
- **The panel shows `OPEN_ITEMS` (and an old journal's `NEEDS_HELP`) under the MR step** instead of
  as an unknown step.

## Unreleased: the panel's Recent list is grouped, with a button to open the PR

- **An Open PR / Open MR button** on each recent run that has one opens it in the default browser.
  The bare URL is now a short link (`PR #12`, `MR !12`).
- **Recent is grouped** into Pull requests and No pull request. Each run shows its project, how long
  ago it finished and its outcome in words (`Needs help`, not `needs_help`).
- **One row per ticket.** Retries fold into the newest finished run (`3 tries`), so they no longer
  push other tickets out of the five rows. A PR an earlier try opened stays on the row.

## Unreleased: every run's ticket is labelled, not only scheduled ones

- **A run you start yourself is labelled too.** `conveyor-running` when it starts, then
  `conveyor-pr-open` (`pr_opened`: done) or `conveyor-needs-help` at the end, as a scheduled run is.
  Before this a run from `conveyor_start` left the ticket's labels alone, so a done ticket showed
  nothing in Jira. Its scheduler label (if any) is left alone; only a scheduled run loses it.
- **The final label is replaced, not added to.** An end removes the other of `conveyor-pr-open` /
  `conveyor-needs-help`, so a re-run that opens a PR no longer leaves `conveyor-needs-help` behind.
- **The direct Jira path finds the server in `run.mcp_servers`.** With neither `tracker.mcp_server` nor
  `scheduler.mcp_server` set, the one Jira server (`atlassian` / `jira` in its name) in
  `run.mcp_servers` is used, so projects that only list it there (the Tealive repos) get the launcher's
  labels and `pr_open` transition instead of leaving them to the model.

## Unreleased: review is code review only

- **No more proofs in review.** The review engine no longer runs a verifier, the harness's targeted tests, the
  base check or the proof auditor. Every round is one code review of the full branch diff: the reviewer judges
  each goal and earlier finding from the code (`resolved`: proven / unproven, with a reason) and reports new
  defects. Goals no longer carry a `proof`. Undelivered goals go to the implementer; findings on a test path
  go to the test author. `--test-cmd`, `--test-cwd`, `--test-filter`, `--full-review`, `CONVEYOR_VERIFY_MODEL`,
  `CONVEYOR_AUDIT_MODEL`, `CONVEYOR_REVIEW_TEST_FILTER` and `CONVEYOR_REVIEW_BASE_CHECK` are gone;
  `agents.models.verifier` / `auditor` are still accepted in config but ignored.

## Unreleased: an open PR is done; draft PRs by default

- **A run that opened a PR ends `pr_opened` (done)**, whatever is still open in it: an unproven goal, a red
  suite, review rejected or not run. The launcher turns any `needs_help` that has a PR into `pr_opened`
  (`doneWithPr`), keeps what was open as `open_items`, and the notification reads "PR opened (open items)".
  `needs_help` is left for code with no PR (the push or the PR tool failed); `env_failed` and the other
  endings are unchanged. The Jira label follows (`conveyor-pr-open`).
- **The PR looks normal.** Title `<KEY>: <summary>`, never `[needs help]` or `[review not run]`; what is
  still open goes in an **Open items** section of the usual body, right after what changed and why.
- **Every PR opens as a draft** (`scm.pr.draft`, default `true`). With `draft: false`, a run with nothing
  open opens it ready for review; one with open items is still a draft.

## Unreleased: a moved project's old slots no longer block a run

- **A branch held by a stale worktree is freed at claim** (`releaseBranch` in `engine/lib/slots.js`). When a
  project folder is moved or renamed (e.g. `Herd/` to `Flock/`), its old slots stay registered as worktrees
  and can still hold a task's branch, so git refuses to check it out in the new slot and the run ended
  `env_failed`. Now, before the checkout: a worktree whose folder is gone is pruned; one whose `.git` points
  at another copy of the repo and has no uncommitted work is unregistered (its folder stays on disk) and the
  claim reports it as `released_worktrees`. One with uncommitted work, or a live worktree of this repo, is
  named in a clear `BRANCH_IN_USE` error and left alone.

## Unreleased: test only what the task touched; re-run only the suite

- **The suite step runs the task's own tests, not the whole suite** (`stages.test.scope`, default `related`).
  Which tests is decided by rule, not by the agent (`engine/skills/run/lib/suite-cmd.js`): the test files the
  branch adds, changes or renames against the merge-base (committed, uncommitted or untracked), plus test files
  named in `goals.json`. None found: needs help ("no test files for this task"), never a green whole-suite run.
  PHP runners (phpunit, `artisan test`, pest) get one invocation per file, other runners all files at once
  (`stages.test.files_per_run` overrides). `cd <dir> && <cmd>` and `stages.test.cwd` are honoured. In the
  pipeline runner the command runs through bash, also on Windows. `scope: full` keeps the old behaviour; CI on
  the PR still runs everything. Why: whole suites on a dev machine were slow and failed on services the slot
  lacks (TM-1602: Feature suite cut off at 9%, 73 Unit failures from a missing redis-server) while the task's
  own tests were green.
- **`conveyor_resume` with `only: "suite"`** re-runs just the suite on the PR branch of a run that ended
  `needs_help` or `pr_opened`, then updates that PR. No planning, no implement, no review round, no code
  changes: every earlier stage is kept even if the config or branch changed, the fix budget is spent, so a red
  suite stays `needs_help`. Only the ticket's latest run, and only one with a PR.

## Unreleased: review switch, an open PR means done

- **Review switch, read live.** The pane has a `Review: on/off` button. It writes `~/.conveyor2/settings.json`
  (`"review": false` for every project, or `"projects": { "<slug>": { "review": … } }` for one), through
  `engine/lib/settings.js`. Every run re-reads it right before each review round (the first and every fix
  round), in the pipeline runner and in the run skill. Before this, a run resumed at REVIEW still reviewed
  after the switch was off.
- **An open PR means done.** When review is switched off, or could not run (no verdict, or `env_problems`
  such as `php.bat: command not found`), the run no longer stops at `needs_help`: it records
  `review_unavailable`, runs the suite, and a green suite ships a **draft** PR titled `[review not run]`
  that lists the unproven goals and findings (the Jira comment too). The outcome is `pr_opened`. The launcher
  also turns a `needs_help` with a PR, `review_unavailable` and a green suite into `pr_opened`. A review that
  ran and rejected the work, a red suite or uncovered criteria still end `needs_help`.

## Unreleased: Flutter and Dart

- **`conveyor_init` detects Flutter and Dart projects** from `pubspec.yaml`, at the root or in one subfolder:
  setup `flutter pub get` (or `dart pub get`), lockfile `pubspec.lock` when committed, test command
  `flutter test` (or `dart test`). A project pinned with FVM (`.fvmrc` or `.fvm/fvm_config.json`) runs
  through `fvm flutter`, but only where fvm is installed: otherwise init uses the `flutter` on PATH and asks
  about the ignored pin (naming its version). `conveyor_doctor` now checks for `fvm` when a command uses it. No slot database is set up; a `.env` is still copied into each slot. A project
  without a `test/` folder is asked how it runs its tests.
- **Flutter and Dart test runs count as evidence in review.** The review engine reads `flutter test` / `dart test`
  output: `+N: All tests passed!` is a pass; `Some tests failed.` and `No tests ran.` are not. Before this every
  test-proven goal of a Flutter run came out unproven and the run ended `needs_help`.
- **`_test.dart` and `integration_test/` are test files** for the guard (test author may write them, implementer
  may not) and for routing review findings.
- **init sets `stages.test.filter: --plain-name "{name}"`** for Flutter and Dart, so the review engine can run a
  goal's own test itself. A different `test_command` answer drops it; `test_filter` sets one.

## Unreleased: update from the panel

- **The Conveyor pane shows when an update is out, and installs it when you press Update.** When the MCP
  server starts it checks GitHub's main (at most every 6 hours) and records the newest commit in
  `~/.conveyor2/update.json` as `available_sha`. It no longer installs on its own. The pane shows
  "update available" with **Update** and **Check** buttons, then "Installing…", then a prompt to restart
  Claude once the install finished after the running server started (`updated_at` > `loaded_at`). The prompt
  clears when a server of the new version starts.
- **`node mcp/autoupdate.js check | install | status`**: what the pane's buttons run, with the node and script
  path the server records as `runner` at startup. `install` refuses while a run is active, or while an install
  is already going, and says why. The detached installer is the one that already existed. It now also
  reinstalls the panel plugin from the new package and records `last_error` when npm fails, which the pane shows.

## Unreleased: ready on macOS and Linux at install

- **Review findings always get a fix round.** A run no longer goes to "needs help" with a code finding no
  agent has worked on just because goals are also unproven. Only the engine's `env_problems` skips the
  fix loop. A goal whose test merely skips in the verifier goes to the test author. Seen on TM-1601: a
  SHOULD-FIX shipped open with 0 of 2 fix loops used.
- **The fix-loop budget is recorded in skill runs.** Each review or suite fix round now writes
  `fix_loops_used` to the journal before any agent runs, and is refused at `max_fix_loops`. Before, only
  pipeline runs counted rounds in code; skill runs relied on the agent's memory, so the budget could be
  skipped (TM-1601 recorded 0) or, in principle, exceeded until the 120-minute hard timeout.

- **Project commands find their tools on macOS / Linux.** Claude Desktop starts Conveyor with a bare PATH and
  `bash -l` never reads zsh's startup files, where Homebrew, Herd and nvm put php, composer and node. Slot setup,
  prepare, the test probe and runs now use the user's login-shell PATH (asked once) plus the usual install folders
  (`toolPath` in `engine/lib/common.js`; `CONVEYOR2_NO_SHELL_PATH=1` skips asking the shell). Windows is unchanged.
- **Stopping a run stops all of it on macOS / Linux.** Claude, the review engine, the suite, Jira and dependency
  checks and the `on_pr` hook start in their own process group and a stop or time limit ends the group
  (`treeOpts` / `killTree`), as `taskkill /T` already did on Windows.
- **`workspace.slots.mirror`**: folders (`vendor`, `node_modules`, `core/vendor`) copied from your checkout into a
  slot before setup, with each OS's fast copy: robocopy on Windows, an APFS clone then rsync on macOS, `cp --reflink`
  then rsync on Linux. Replaces hand-written robocopy steps. `conveyor_init` suggests it when the checkout already
  has the folders.
- **`{engine}` and `{home}` placeholders** in setup, prepare, `env.set` and `notify.on_pr`, so a committed config
  needs no `C:/Users/...` paths.
- **`{engine}/bin/composer-install.sh`**: `composer install` on any OS, finding composer on PATH, as a `.phar` or
  `composer.bat`; `--no-optimize-autoloader` installs without the optimized class map (minutes faster on large
  projects) without touching composer.json.
- **Doctor** checks bash on every OS, warns about commands that only work on one machine or OS (drive paths, home
  folders, robocopy, .exe), and checks that the tools the project's commands start (php, composer, npm, go, ...)
  are found the way a run will find them.

## Unreleased: stacks

- **Stacks** (`engine/lib/stack.js`): repos that share local databases, defined once in
  `~/.conveyor2/stacks/<name>.yml` (base branch, repos in migration order, setup, lockfiles). A project joins with
  `workspace.slots.stack: <name>`, or `self` for itself alone (`stack_migrate` sets its command). Before every slot
  claim, Conveyor fetches each repo's base and, if any moved, runs every repo's migrate in order from worktrees of
  their own under `~/.conveyor2/stacks/<name>/`, with the checkout's `.env` copied in: your local databases follow the
  base branch, and neither your checkouts nor the ticket slots are touched. Failure ends the run `env_failed`.
  CLI: `node engine/lib/stack.js sync|status <name>`.
- **Laravel slot steps ship with the engine**: `{engine}/bin/laravel/sync-schema.php` rebuilds a slot's databases
  from the local databases' structure (plus named reference tables and the migrations records; only drops
  databases named `*_slot*`), and `{engine}/bin/laravel/require-tables.php` fails the claim when key tables are
  missing. `{engine}` is now filled in for `prepare`.

## Unreleased: slots.prepare

- **`workspace.slots.prepare`**: commands run in the slot on every claim, after the task's branch is checked out
  (`setup` still runs only on creation or a lockfile change). For state that follows the branch: create the slot's
  databases if missing and migrate them, so DB tests run in slots instead of being skipped or failing on missing
  tables. `{n}`, `{slot}`, `{project}`, `{task}`, `{task_lower}`, `{branch}` are filled in. A failure ends the
  run as `env_failed` and keeps the slot's installed dependencies.

## Unreleased: the pipeline runner (opt-in) and a cheaper review loop

Design: docs/PIPELINE-DESIGN.md (migration steps 1-2 and section 5a).

- **`runner.pipeline: true` runs REVIEW ⇄ fix and SUITE in code** (`mcp/pipeline.js`), not in the run session. The session
  hands over after GOALS (`journal.js` exits 5 on entering REVIEW or SUITE), the launcher runs the review engine, routes each
  blocker to the implementer or the test author (one fresh `claude -p` per agent per round, its blockers only), runs the suite
  itself and classifies a red, then starts a second session for SHIP from `pipeline.json`. Budget, checkpoints, STOP and the
  hard timeout are code. Off by default.
- **The review engine runs named tests itself.** With `stages.test.filter` (e.g. `--filter={name}`), a goal whose test is known is
  run by the engine, not a verifier agent. A red one ends the round's checks: no verifier, audit or review is paid for.
- **Base check.** Every fresh test proof is run with the branch's source changes undone and must fail there; one that passes on
  base is rejected without an auditor. A crash on base counts as red only when it names a file the branch adds.
- **Audits are reused** while a goal's claim and its test files are unchanged, and the auditor gets a diff of only those files.
- **Smaller review models.** `agents.models.verifier` and `agents.models.auditor` (default `sonnet`); the code reviewer keeps
  `agents.models.reviewer` (`opus`).

## Unreleased: fewer tokens per run

A look at 34 recorded run sessions and 110 review-agent calls found the review agents were the biggest
cost: about $141 for the 110 calls (opus, ~128k tokens written to cache per call, 9 MCP servers and 70-86 tools
loaded each time), against about $32 for the run sessions.

- **The run session is pinned to a model.** `agents.models.run` (default `sonnet`) is passed to `claude -p` as `--model`.
- **Review agents start lean.** The verifier, auditor and reviewer start with `--strict-mcp-config` (no MCP servers), the run's plugin
  settings (`CONVEYOR_REVIEW_SETTINGS`, set by the launcher) and no auto memory. `CONVEYOR_REVIEW_LEAN=0` undoes it. The engine also
  cleared the misspelled `CONVEYOR_RUN_DIR`; it now clears `CONVEYOR2_RUN_DIR`, so an agent can't write into the run's journal.
- **Fewer bookkeeping turns.** `open.js` does the launch check, journal init, preflight, ticket fingerprint and rule-based classify in
  one call. `journal.js checkpoint` moves the run into the next stage, so `set stage` is only for jumps. The run skill says so.

## 2.2.0 (2026-12-12): Atlassian MCP V2

Conveyor works with Atlassian's remote MCP V2 (`https://mcp.atlassian.com/v2/mcp`) as well as V1,
which Atlassian removes on 2027-03-01. Switch the server's URL when you like: nothing in Conveyor's
config changes. To get it: reinstall, then restart the Claude app.

### The direct Jira calls assumed V1
- **Was:** polls, ticket reads, labels and transitions spoke V1 only. V2 wraps every answer in
  `{ data }`, so a V2 poll found no issues. It also has no `getTransitionsForJiraIssue`, takes
  `editJiraIssue` fields as a list, and leaves links, parent, type and comments out of
  `getJiraIssue` unless asked for the full view.
- **Now:** `jira-direct.js` reads the version from the server's tool schemas, never its URL. On V2 it
  reads the ticket with `view: "full"` (story points from `fields.customFields`) and writes labels as
  `[{ id: "labels", value }]`. It transitions by `targetStatus` (then by transition name) and turns HTML
  bodies into the same text. KB-418's `ticket.txt` is identical from V1 and V2.

### Comments and the STOP guard named V1 tools
- **Was:** the skills told the model to comment with `addCommentToJiraIssue`, which V2 doesn't have.
  The STOP guard didn't catch V2's `executeWrite` / `executeDestructive`.
- **Now:** `jira-adapter` and the run skill name both (`addOrEditJiraIssueComment` on V2) and say how V2
  differs. Under STOP the guard denies V2's generic writes too, and `executeRead` stays allowed.

## 2.1.0 (2026-12-12): efficiency round

Runs are cheaper and faster, and anything that doesn't need a model no longer uses one.
To get it: reinstall, then restart the Claude app.
New config keys: `scheduler.mcp_server`, `run.mcp_servers`, `run.plugins`, `agents.models`,
`stages.implement.batch_files`, `stages.plan.approval_ttl_hours`.

### Scheduler polls used model tokens
- **Was:** every poll started `claude -p`, which searched Jira through a model and loaded every MCP server.
- **Now:** with `scheduler.mcp_server` set, a poll starts that one Jira MCP server and calls it directly.
  No model, no tokens, about 3 s per poll. It falls back to `claude -p --model haiku` with only that
  server loaded. An expired Jira login fails at once and notifies you. (c877e3f)

### Every run loaded everything
- **Was:** each run loaded all MCP servers, claude.ai connectors, plugins and auto-memory, and paid for
  them on every turn.
- **Now:** `run.mcp_servers` sets the only servers a run loads, and only the plugins it needs stay on
  (plus `run.plugins`). Auto-memory is off. The first turn went from 70,387 to 53,157 tokens: MCP
  servers 42 → 3, plugins 30 → 9, skills 96 → 55, agents 30 → 14. (a866461)

### Jira ticket read and claim went through the model
- **Was:** the run read the ticket's raw JSON with its Jira tool and set labels and transitions itself.
- **Now:** before Claude starts, the launcher reads the ticket through the Jira MCP server and writes it
  as plain text (`ticket.txt`). It also sets the `conveyor-*` labels and the claimed / MR-open
  transitions. This saves about 8–17k tokens per run. If that read fails, the run does it as before.
  (9bed0e8, 6485b82)

### Classify and plan were paid for on every start
- **Was:** each start ran a classify agent and planned again, even for the same ticket text.
- **Now:** fixed rules classify the ticket, and haiku runs only when the rules can't decide. A new start
  or a resume of a ticket reuses its classification and plan unless the ticket text changed.
  `plan.json` is the only plan. (bc30e94, bd85418)

### One model for every agent
- **Now:** `agents.models` sets each agent's model per project: haiku, sonnet, opus or fable. Defaults:
  classify haiku, planner opus, plan_reviewer sonnet, reviewer opus, implementer and test_author
  sonnet. (bc30e94)

### Large tickets overflowed the implementer's context
- **Was:** one implementer read every file in the touch-set. On KB-418 that agent held 34 files for 60
  turns: 200k context and $2.33 of a $3.28 run.
- **Now:** a touch-set over `stages.implement.batch_files` files (default 8) is implemented in groups,
  with a fresh agent and a commit per group. A resume continues at the next group. Agent prompts
  now tell agents to read narrowly. Test-suite output goes to a file, and only the exit code and tail
  are shown. (15da303)

### Stopped runs started over
- **Was:** a run stopped by a usage limit, an app close or a crash began again from the start.
- **Now:** each stage records a checkpoint, and a run resumes at the first stage not yet done. A run
  stopped by a usage limit resumes by itself after the reset. New: `conveyor_resume`, and
  `conveyor_start` with `fresh: true` to start over. (2000666)

### Runs whose launcher died showed as running forever
- **Now:** status, the scheduler and the panel check the launcher's process and heartbeat. A run whose
  launcher is gone is recorded `interrupted` (`launcher_died`), so it can be resumed. (50dff4d)

### STOP file was only advisory
- **Was:** the model could ignore `.conveyor/STOP` and push anyway.
- **Now:** code enforces it. A run can't enter its next stage, push, change an MR, write to Jira or
  start an agent. The launcher ends the run within 60 s, keeping its slot. Start and resume refuse
  while the file exists. (4dbbdb8)

### Runs ended before their subagents finished
- **Now:** the run waits for background agents, up to its hard timeout, and dispatches agents in the
  foreground. (83765d7)

### Scheduled runs waited for a human
- **Now:** a scheduled run never stops at a plan gate. Open questions are settled the safer way and
  listed in the MR under **Decisions made**, with an **Impact** section. (3fb3473)

### Scheduler opened console windows and failed silently
- **Was:** on Windows, each poll's MCP servers opened console windows, and failed polls left no trace.
- **Now:** polls run under a hidden console. Errors are kept, shown in `conveyor_status` and
  `conveyor_poll`, and notified after two failures in a row. A plan left waiting frees its slot after
  `stages.plan.approval_ttl_hours` (default 24). (99985fe)

### README cut to what a user needs
- Prerequisites, install, the config guide and when changes take effect, the tools, and STOP.
  (66e8f26)
