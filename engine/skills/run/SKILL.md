---
name: run
description: Conveyor 2's background run. Takes one task (a Jira key or plain text) from the run dir, claims a slot, and works it through plan, implement, tests and the code review loop to an open pull request. Only for sessions the Conveyor MCP server launched (CONVEYOR2_RUN_DIR set); use when the prompt says "Run the Conveyor 2 task in the run dir".
---

# Conveyor 2 run

You are running headless, started by the Conveyor MCP server for one task. No
human is watching and nobody will answer a question: every decision below is
either made by these rules or ends the run with a recorded outcome. The
guardrail hooks are your only safety net (this session has bypassPermissions);
never try to get around one. A deny is information: change approach or stop.

Run every agent and command in the **foreground** and wait for its result:
never `run_in_background`, and never end your turn while an agent is still
working. This session ends when your turn ends, and background work left
behind is stopped, so the run would be lost without an outcome.

Paths used throughout:

- `$CONVEYOR2_RUN_DIR`: this run's folder. It holds `task.json`,
  `resolved-config.json` and `journal.json`.
- `$E` = `${CLAUDE_PLUGIN_ROOT}`: the engine (this plugin).
- `$SLOT`: the slot you claim in step 4. All code work happens there and
  nowhere else. Never edit the project checkout you were started in.

Journal helper: `node "$E/skills/run/lib/journal.js" set <path> <json-or-string>`.

**Stages move by themselves.** `journal.js checkpoint <STAGE>` records the finished stage and
moves the run into the next one (CLASSIFY → PLAN → IMPLEMENT → TESTS → GOALS → REVIEW →
SUITE → SHIP), so conveyor_status stays right. Use `journal.js set stage <STAGE>` only to
jump: after the slot claim (PLAN), PLAN_GATE, OPEN_ITEMS, going back to an earlier stage, or
where a resume lands.

**Agent models.** Every time you invoke one of Conveyor's agents, pass the Agent
tool's `model` parameter from `resolved-config.json` `agents.models`:
`conveyor-classify` → `classify`, `conveyor-planner` → `planner`,
`conveyor-plan-reviewer` → `plan_reviewer`, `conveyor-implementer` →
`implementer`, `conveyor-test-author` → `test_author`. The project chooses
them; the agents' own frontmatter is only the fallback. (The review engine
gets `reviewer` from the launcher.)

**The plan is `$CONVEYOR2_RUN_DIR/plan.json`.** That file is the one source of
truth for the plan: read it, edit it, hand it to agents. The journal's `plan`
is a mirror that `journal.js checkpoint PLAN` and `journal.js resume` rewrite
from the file; never treat the journal copy as the plan.

**Checkpoints.** When a stage completes, record it:
`node "$E/skills/run/lib/journal.js" checkpoint <STAGE> '<json>'` (stages, in order:
`CLASSIFY PLAN IMPLEMENT TESTS GOALS REVIEW SUITE SHIP`). It stores the slot's HEAD,
the ticket's fingerprint and the config's hash with it. A run that stops part-way
(usage limit, app closed, Claude exited) is continued later from the first stage
without a checkpoint, so record each one the moment its stage is done, never in
a batch at the end.

## Scheduled tasks (`task.json` has `scheduled: true`)

The scheduler started this run from a Jira ticket carrying the scheduler label
(`scheduler_label` in `task.json`, else `scheduler.label`, default `scheduled`). It never
waits for a human: there is no plan gate (`stages.plan.approval` is already `auto` in
`resolved-config.json`), the plan is posted to the ticket as a record, and every open
question is decided by the run itself (see "Decide, don't ask"). Its labels follow
"Ticket labels" below, plus one rule of its own: if the first label edit fails, outcome
`blocked` ("could not mark the ticket as picked up"): without it the ticket is picked again.

## Ticket labels (every run from a Jira key, scheduled or started by hand)

Keep the labels honest, through the `jira-adapter` `tracker.label` binding, reading the
ticket's current labels first and changing only these (never drop other labels):

- Right after the ticket is read (step 2): add `conveyor-running`, and for a scheduled run
  remove the scheduler label (a resumed run finds `conveyor-running` already there: leave it).
- At the end: remove `conveyor-running`, add `conveyor-pr-open` for `pr_opened`,
  otherwise `conveyor-needs-help` (including `needs_detail`, `plan_rejected`, `blocked`, `env_failed`),
  and remove the other of those two (left by an earlier run).
  A human re-queues a ticket by putting the scheduler label back and removing these.

**When the launcher handles Jira** (`$CONVEYOR2_RUN_DIR/tracker.json` has `"direct": true`), it
already did the first edit if `labelled` is `true` (do it yourself only when it is `false`),
and it does the end labels itself after you record the outcome: skip them.

## Decide, don't ask

Nobody answers questions during a run, and a scheduled run exists precisely so
that nobody has to. When any step meets an open question (the ticket's wording
and its evident intent differ, the scope is ambiguous, a change would alter
existing behaviour, a related or sibling ticket is missing or unfinished, two
readings are both defensible), the agent that met it **decides and carries on**:

- Pick the **safer, narrower reading**: the one that changes less existing
  behaviour, removes nothing that is not explicitly asked to go, keeps current
  behaviour where the ticket is silent, and can be extended later without
  undoing anything. Between equal options, follow the codebase's existing
  pattern.
- **Record it**: `{ "question", "decision", "why", "by" }`. The planner returns
  its own in the plan's `decisions[]`; append every later one (classify,
  plan review, implementer, test author, review fixes) to
  `$CONVEYOR2_RUN_DIR/decisions.json` (a JSON array). They go into the plan
  comment and the MR's **Decisions made** section (step 11), which is where a
  human reviews them, after the fact.

Examples: "are the admin pages still wanted?" keep them as they are, note
it. "The search box behaviour differs from the ticket wording": implement the
ticket's evident intent with the narrowest change to current behaviour, note
both readings. "Depends on KB-51, which isn't done": build what this ticket
can stand on its own, note what is left for KB-51.

Stopping before a PR is reserved for **real failures a decision cannot fix**:
the environment or a tool is broken (services down, slot setup failed, tests
cannot start, cannot push, no Jira/GitLab connection), the change needs a
secret that does not exist, or the ticket states no goal at all. A judgment
call is never a reason for `blocked`, `plan_rejected`, `needs_detail` or
`needs_help`.

## The one rule about endings

Every run ends by recording **exactly one outcome** and then exiting:

```bash
node "$E/skills/run/lib/journal.js" set outcome '{"status":"<status>","summary":"<one line>","pr_url":"<url or null>"}'
```

| status | when |
|---|---|
| `pr_opened` | **a PR is open: done.** Green, or with open items (a goal unproven, a red suite, review not run): the PR, a draft by default, says what is still open (step 10) and a human reviews it |
| `needs_help` | code exists but **no PR could be opened** (the push or the PR tool failed): the branch is kept |
| `needs_detail` | the task states no goal at all: an empty body, a discussion with no requested outcome (no code written) |
| `plan_rejected` | the planner abstained for a reason no decision can fix: a missing secret, code it cannot find (no code written) |
| `env_failed` | the environment is broken before any code was written: services down, slot setup failed |
| `waiting_plan_approval` | only a run started by hand in a project with `stages.plan.approval: gated`; never a scheduled run |
| `blocked` | a tool or the environment stopped the run before code exists (never a judgment call) |

Once code exists in the slot, the only endings are `pr_opened` (a PR is open,
whatever is still open in it) and `needs_help` (no PR could be opened), so the
work always reaches the remote.

The launcher reads this after you exit: it frees the slot when the work is
safe on the remote (or there was none), sends the desktop notification, and
shows it in `conveyor_status`. A run that exits with no outcome is reported as
interrupted and keeps its slot; it is continued later from its last checkpoint
(by itself after a usage limit resets or for a scheduled run, otherwise by
`conveyor_start`/`conveyor_resume`).

## Resuming a stopped run (`task.json` has `resume: true`)

This run continues an earlier one of the same task (`resume_of`; `resume_reason`
is `interrupted`, `usage_limit`, `plan_approved`, `scheduled_interrupted` or
`resumed`), or it is a new run of a ticket that was classified and planned
before (`reuse: "ticket"`, `resume_reason: ticket_checkpoint`, no `resume_of`:
it reuses the ticket's CLASSIFY and PLAN checkpoints and does the rest anew).
Don't redo what is already done:

1. Steps 0 and 1 as usual. Step 2: read the ticket and fingerprint it as usual.
2. Step 4: claim the slot. The same slot comes back. If the earlier run left
   uncommitted work, the claim commits it on the branch as
   `conveyor: <KEY> checkpoint (...)` and reports it as `adopted_work`: it is
   **this ticket's own unfinished work**, never foreign WIP and never a reason
   for `blocked`.
3. `node "$E/skills/run/lib/journal.js" resume`. It prints `resume_at`, the
   stages it `kept` and those it will `redo` with the reason (the branch HEAD
   moved, the ticket was edited, the config changed, or simply not completed),
   copies the kept stages' artifacts (`plan.json`, `decisions.json`,
   `goals.json`, `review-r*.json`) into this run dir and their journal fields
   (`classify`, `plan`, `review.start_sha`, `fix_loops_used`) into the journal.
4. Go straight to `resume_at` (a jump: `journal.js set stage <resume_at>`): `CLASSIFY` step 3 · `PLAN` step 5 · `IMPLEMENT`
   step 6 · `TESTS` step 6 (the test author part) · `GOALS` step 7 · `REVIEW`
   step 8 (rounds continue from the copied `review-rN.json` numbering and the
   carried-over budget) · `SUITE` step 9 · `SHIP` step 11 · `DONE` (the earlier
   run opened its PR but never recorded it): record `pr_opened` with the printed
   `pr_url`. Skipped stages' outputs are in the run dir and journal; use them:
   `classify.json` and the journal's `classify` for CLASSIFY, `plan.json` for
   PLAN. **A kept stage is never run again**: past CLASSIFY, do not run
   classify.js or invoke `conveyor-classify`; past PLAN, do not invoke
   `conveyor-planner` or `conveyor-plan-reviewer`, and do not post the plan
   to the ticket again. Only an edited ticket (`resume` says so in `redo`)
   sends the run back through them.
   A stage that was interrupted half-way has its partial work in the slot (as
   commits): continue from it, don't start it over.

Plan approval resumes this way too (`plan_approved`): the approved plan is kept
unless the ticket changed, so the run goes on to step 6 without stopping again.

**Suite only** (`task.json` has `only: "suite"`, `resume_reason: suite_only`): a
person asked to re-test the PR branch of a finished run, nothing more. Steps 0-2
and 4 as above (the claim checks out the PR branch as it is on the remote), then
`journal.js resume`: it prints `resume_at: SUITE` whatever changed since. Jump to
step 9 and run it. **Change no code and no test**: no implementer, no test author,
no review round (the journal's fix budget is spent, so a red suite goes to step 10).
Then step 11 updates the existing PR (body, draft or not as step 11 says); never
open a second PR.

## 0-3. Open: launch check, preflight, task, rule-based classify

One call does the opening steps (launch check, `journal.js init`, preflight, ticket
fingerprint, rules-only classify):

```bash
node "$E/skills/run/lib/open.js"
```

It prints one JSON object. Read `task.json` and `resolved-config.json` only if you need a
value the output does not carry (`task.json` is `{ "key": "KB-123" | null, "text": "..." | null,
"branch": "conveyor/kb-123", "resume": false, "resume_of": null, "resume_reason": null }`).
The config has already been validated by the launcher; use its values, never guess project facts.

- **Exit 1, `step: "session-check"`**: no guardrails. Stop at once and record nothing.
- **Exit 1, `step: "preflight"`**: the environment is broken. If a failing service in
  `preflight` has `needsSkill`, invoke that skill once and run
  `node "$E/skills/run/lib/open.js"` again. Still failing: outcome `env_failed` naming the
  service. Exit.
- **Exit 4**: the STOP file is present (see below). End the session.
- **Exit 0**: preflight passed; the stage is TASK or CLASSIFY. Go on by the output:
  - `ticket_ready: false`: the launcher could not read the ticket. Do "Get the task" below
    yourself, then `journal.js ticket` and classify.js, then "Classify" below.
  - `resume: true`: step 4 next, then `journal.js resume` (see "Resuming a stopped run");
    classify only if it says `resume_at: CLASSIFY`.
  - `classify.decided: true`: that JSON is the classification, already in `classify.json`
    and the journal's `classify`. Carry on with "Classify" below from the `shape` rules.
  - `classify.decided: false`: invoke the `conveyor-classify` agent, as below.

**The STOP file is enforced by code** (`<project repo>/<limits.stop_file>`). While it
exists, `journal.js set stage` refuses to enter the stage and `journal.js checkpoint`
records the finished stage but refuses to go on: both exit **4** and print `stopped: true`.
The guards deny pushes, PR/MR changes, Jira writes and new agents with a "STOP file
present" message. On either: record nothing more (the stop is already the outcome)
and end the session at once. The launcher ends the run after a short grace period
anyway, keeps its slot, and `conveyor_resume` continues it once the file is deleted.

### Get the task (only when open.js says `ticket_ready: false`)

- **`key` with `tracker.provider: jira`**: if `$CONVEYOR2_RUN_DIR/ticket.txt`
  already exists, the launcher read the ticket for this run (fresh, with no
  model; `tracker.json` says so): Read that file and work from it. Do not call `tracker.get` and do not
  rewrite the file; go straight to the fingerprint below. Otherwise read the
  ticket with the `jira-adapter` skill's `tracker.get` binding (summary,
  description, labels, links, parent, story points). If no Jira tool resolves,
  outcome `blocked` ("no Jira connection in this session"), exit.
- **`text`**: the text is the task. Its key is `task.json`'s `key` (the
  launcher generates one like `TASK-3f2a1c`).

Then write the task as plain text (summary, description, acceptance criteria;
for `text`, the text) to `$CONVEYOR2_RUN_DIR/ticket.txt` and fingerprint it:
`node "$E/skills/run/lib/journal.js" ticket "$CONVEYOR2_RUN_DIR/ticket.txt"`. A
resumed run compares this with its checkpoints to see whether the ticket changed.
When you write `ticket.txt` yourself for a Jira ticket, use the launcher's layout, which
classify.js reads: `KB-123: <summary>`, then one line each `Parent: KB-40 "<summary>" (<status>)`
and `Link: <relation from this ticket's side, e.g. is blocked by> KB-12 "<summary>" (<status>)`,
a blank line, `Description:` and the description (`(none)` if empty), then `Comments:` if any.
For `text`, the summary on the first line and the rest below it.

### Classify

open.js ran the rules (`node "$E/skills/run/lib/classify.js" "$CONVEYOR2_RUN_DIR/ticket.txt"`).

- Exit 0 (`decided: true`): that JSON is the classification. Use it as is.
- Exit 3 (`decided: false`: a thin ticket whose criteria must be inferred, or
  prose the rules cannot read): invoke the `conveyor-classify` agent (model
  `agents.models.classify`) with the task as plain text and use its JSON. Keep
  the rules' `blocked_by` and `parent_key` if the agent's are empty.

Write the classification you used to `$CONVEYOR2_RUN_DIR/classify.json`. Then:

- `shape: "neither"`: the task states no goal at all. For Jira, post
  one comment naming what's missing (its `missing[]`), through redaction (§12).
  Outcome `needs_detail`. Exit. A thin ticket that does state a goal is not
  `neither`: classify returns `inferred_criteria`, use them as the acceptance
  criteria and record each as a decision.
- `blocked_by` names an unresolved issue: do not stop. Record a decision
  ("built what stands without <KEY>; <what is left> waits for it") and hand
  the blocker to the planner so the plan stays inside what can ship alone.
- Record `shape`, `confidence`, `parent_key` in the journal as `classify`, then
  `journal.js checkpoint CLASSIFY '{"shape":"<shape>"}'`.

## 4. Claim a slot

```bash
node "$E/lib/slots.js" claim --repo "<project repo>" --task "<KEY>" --branch "<task.json branch>" --run-dir "$CONVEYOR2_RUN_DIR"
```

It prints `{ ok, slot, path, branch, created, setup_ran }` and records the
slot as the journal's `workspace` (stage CLAIMED) itself. Do not set
`workspace` by hand: a path copied into JSON loses its backslashes on Windows.

The write and push guards use `workspace.path` and `workspace.branch`: until
they are set you cannot write a file or push anything.

- `adopted_work` in its output: an earlier run of **this same ticket** left
  uncommitted work in the slot and the claim kept it as a checkpoint commit.
  It is this ticket's own work: build on it (a resumed run continues from it;
  a fresh run treats it as a head start and records a decision saying so).
  Never call it foreign or pre-existing WIP and never end `blocked` over it.
  With `committed: false` (the slot was on another branch) the files are still
  there: commit them on the task branch yourself, as `conveyor: <KEY> checkpoint`.
- `code: "NO_FREE_SLOT"`: outcome `blocked` ("all slots busy"). Exit.
- Any other failure (setup command failed, fetch failed): outcome `env_failed`
  with the error's last lines. Exit.

From here on, `cd "$SLOT"` (the claimed path) for all work. For Jira, transition
to `tracker.states.claimed` if set. When `tracker.json` has `"direct": true`, run

```bash
node "$E/../mcp/ticket-direct.js" "$CONVEYOR2_RUN_DIR" claimed
```

It prints one line; with `"ok": true` the transition is done (or noted as missing). Otherwise,
or with `"ok": false`, do it with the Jira tools (`jira-adapter`, `tracker.transition`; it says
how V1 and V2 of the Atlassian MCP differ): read the available transitions first and
match by name. A missing transition is noted in the report, not forced.


## 5. Plan

First: `node "$E/skills/run/lib/journal.js" set stage PLAN` (the claim set the stage to CLAIMED; this is a jump).

Invoke `conveyor-planner` with the task text, the slot path, and any decisions
already recorded. If it doesn't abstain, invoke `conveyor-plan-reviewer` with
the task text and the plan.

- Planner `abstain` set: only for what no decision can fix (a secret that does
  not exist, code it cannot find having looked). No code exists yet. For Jira,
  comment the abstain reason. Outcome `plan_rejected`. Exit.
- Reviewer `aligned: false`: do not stop. Invoke the planner **once** more with
  the reviewer's `gaps` and `scope_concerns`; it revises the plan and records
  how it settled each as a decision. Whatever is still open after that, settle
  by the narrower reading and record it in `decisions.json`. Carry on.

Write the final plan to `$CONVEYOR2_RUN_DIR/plan.json`, then
`journal.js checkpoint PLAN '{"aligned": <reviewer verdict>, "plan_file": "plan.json"}'`
(it mirrors the file into the journal's `plan` and records its hash). For Jira, post the plan to the ticket
**as a record, not a question**: approach, touch-set, migrations, risks and
every decision made so far with its reasoning, through redaction (§12). Say it
is proceeding; never ask for confirmation.

- `stages.plan.approval: gated` (only a run started by hand; scheduled runs
  are always `auto`): end the comment with how to continue ("approve with
  conveyor_approve_plan <run id>"), `journal.js set stage PLAN_GATE`,
  outcome `waiting_plan_approval`. Exit.
  `conveyor_approve_plan` resumes it.
- Otherwise continue straight on. Keep the reviewer's `scope_concerns` for the
  PR body.

## 6. Implement, then tests

Split the work first:

```bash
node "$E/skills/run/lib/batches.js"
```

It reads `plan.json` and prints `groups` (each `{ group, of, files, done }`), `next`
and `commit_message_for_next`. A touch-set of up to `stages.implement.batch_files`
source files (default 8) is one group; a larger one is several, in dependency
order. Every implementer call gets the task and the plan **as the file path**
`$CONVEYOR2_RUN_DIR/plan.json` (it reads what it needs), never the plan pasted in.
It loads `stages.implement.skill` itself, from `resolved-config.json`.

- **One group** (`batched: false`): invoke `conveyor-implementer` once for the
  whole plan, then `git add -A && git commit -m "conveyor: <KEY> implement"`.
- **Several groups** (`batched: true`): for each group with `done: false`, in
  order, invoke a **new** `conveyor-implementer` with: its group's files ("your
  files"), and a short "already done" note: `git -C "$SLOT" diff --stat <the PLAN
  checkpoint's head>..HEAD` and, for each earlier group, one line with its
  `files_changed` and `notes_for_reviewer`. Tell it the other groups' files belong
  to other agents: it edits one only if its own files cannot work without it,
  and reports that in `left_touch_set`. After it, commit the group with
  `commit_message_for_next` (`conveyor: <KEY> implement group N/M`) and run
  `batches.js` again for the next one. Never hand one agent two groups.
  A resumed run does the same: groups already committed show `done: true`.

For every implementer call: it cannot touch tests. Append its `decisions[]` to
`decisions.json` and keep its `notes_for_reviewer` for the PR body. On `needs_env`
or `blocked` (a missing secret, a broken tool: never a judgment call): if no
code exists yet, outcome `blocked` with its reason and exit; if code exists, go
to step 10 (needs help). On `escalate` (the work is materially larger than
planned), re-plan once in the same narrower spirit (rewrite `plan.json` and
`journal.js checkpoint PLAN` again), run `batches.js` again and implement that;
do not stop.

When every group is done: `journal.js checkpoint IMPLEMENT '{"commit": "<HEAD sha>", "groups": <M>}'`.

Then (the checkpoint already moved the run to TESTS) invoke `conveyor-test-author`. It can only
touch tests. Append its decisions too. On `blocked` with code present, go to
step 10. When it is done: `git add -A && git commit -m "conveyor: <KEY> tests"`
and `journal.js checkpoint TESTS '{"commit": "<sha>", "red_green": "<how the new tests were seen to fail on base and pass on the change, or why not>", "uncovered": [...]}'`.

## 7. Goals for the review loop

Turn the task into a goal ledger: one goal per acceptance criterion
(`has_ac`) or one for the reproduction (`has_repro`):

```json
{ "source": "<KEY> AC + plan", "goals": [
  { "id": "G1", "claim": "AC1 in the task's words" } ] }
```

Write it to `$CONVEYOR2_RUN_DIR/goals.json`, then:

```bash
node "$E/review/engine.js" goals --repo "$SLOT" --ticket <KEY> --file "$CONVEYOR2_RUN_DIR/goals.json"
node "$E/skills/run/lib/journal.js" set review.start_sha "$(git -C "$SLOT" merge-base HEAD <remote>/<scm.base>)"
```

The reviewer judges each goal from the code diff (no proofs). Then `journal.js checkpoint GOALS`.

## Pipeline runs (`CONVEYOR2_PIPELINE=1`, from `runner.pipeline: true`)

REVIEW ⇄ fix and SUITE run **in code** (the launcher's `pipeline.js`), not in this
session. What changes for you:

- **Handoff.** `journal.js checkpoint GOALS` (or `set stage REVIEW`/`SUITE`, e.g. on
  a resume) exits **5** and prints `handoff: true`. Then record nothing more, no
  outcome, and end the session at once. The launcher carries on.
- **Keep for the second session.** A new session ships the PR, so what you would
  otherwise keep in mind goes to files: the plan reviewer's `scope_concerns` to
  `$CONVEYOR2_RUN_DIR/scope-concerns.json` (step 5), every implementer's
  `notes_for_reviewer` appended to `$CONVEYOR2_RUN_DIR/notes.json` (step 6), both
  JSON arrays.

### Pipeline: SHIP session

Started when the prompt names this section. REVIEW and SUITE are done;
`$CONVEYOR2_RUN_DIR/pipeline.json` says how they ended:
`{ "status": "green" | "needs_help", "reason", "review": "review-rN.json", "suite_tail", "notes_for_reviewer" }`.

1. Step 0's launch check only (`session-check.js`); skip preflight, the task, classify,
   claim, plan, implement, tests, goals. The slot is the journal's `workspace.path`;
   `cd` there.
2. `green`: step 11; with `review_unavailable` set, step 11 as "Review not run"
   (a draft, outcome `pr_opened`). `needs_help`: step 10 (its reason and `suite_tail`,
   redacted, go in the body's Open items), then step 11 as a draft; the outcome is
   still `pr_opened` once the PR is open.
3. In the PR body, `review-rN.json` is pipeline.json's `review`; the notes for the
   reviewer are `notes.json` plus pipeline.json's `notes_for_reviewer`; the scope
   concerns are `scope-concerns.json`.
4. Record the outcome as usual. Never go back to an earlier stage: if something
   is wrong, put it in the PR's Open items and record `pr_opened`; only without a PR,
   `needs_help` with what and why.

## 8. Review ⇄ fix (budget: `stages.review.max_fix_loops`, shared with step 9)

Each round:

0. Is review on? Read it **now, before every round** (the first and each fix round):
   the user can switch it off in Conveyor's pane while the run is in flight.
   ```bash
   node "$E/lib/settings.js" review "<project.slug>"
   ```
   Exit 3 (`off`): review is not run. Record it and go to step 9:
   `journal.js set review_unavailable "review is switched off in Conveyor"`, then
   `journal.js checkpoint REVIEW '{"verdict":"unavailable","reason":"review is switched off in Conveyor"}'`.
1. Commit the round in the slot: `git add -A && git commit -m "conveyor: <KEY> round N"`
   (skip the commit if nothing changed).
2. Run:
   ```bash
   node "$E/review/engine.js" run --repo "$SLOT" \
     --base "$(git -C "$SLOT" merge-base HEAD <remote>/<scm.base>)" --head HEAD \
     --key "<branch>" --ticket <KEY> --require-goals \
     --skill "<stages.review.skill or empty>" \
     --json "$CONVEYOR2_RUN_DIR/review-rN.json"
   ```
3. Exit 0 (pass): `journal.js checkpoint REVIEW '{"verdict":"pass","review":"review-rN.json"}'`, go to step 9.
4. Exit 2 (no verdict: timeout, environment problem, engine error): review could
   not run. Don't spend budget on a broken environment and don't stop: record
   `journal.js set review_unavailable "review could not run: <the engine's error>"`
   and `journal.js checkpoint REVIEW '{"verdict":"unavailable","reason":"..."}'`, then
   step 9. If a later round's review does run, `journal.js set review_unavailable null`.
5. Exit 1 (blocked): the engine prints the report path, then one short line per
   blocker (`<ID> <kind> <status> <file:line> — <claim> | fix: ... | evidence: ...`).
   Work from those lines. For one item in full: `node "$E/review/engine.js" show --json
   "$CONVEYOR2_RUN_DIR/review-rN.json" --id <ID>`. Never `cat` the report or the review
   JSON whole: it stays in this session's context for every later turn.
   For each blocker, hand it **with its `fix` and the reviewer's `evidence`** to
   the agent that owns it:
   - a finding on a test path → `conveyor-test-author`
   - any other finding, or a goal the code does not deliver yet → `conveyor-implementer`
   One unit of budget per round, spent as below before any agent is invoked.
   Out of budget: step 10.

   **Every finding gets a fix round.** A blocked review that lists both unproven
   goals and an open finding (any severity) is still a fix round. Hand the finding
   to its owner first, whatever you conclude about the goals. While budget remains,
   don't go to step 10 with a listed finding that no agent has worked on.
   Re-running the review on an unchanged HEAD is not a round.

**Spending budget** (here and in step 9). The journal holds the count, so a
resumed run carries it over and nobody has to keep it in their head:

1. `node "$E/skills/run/lib/journal.js" read`, and take `fix_loops_used` (0 if absent).
2. If it is already `stages.review.max_fix_loops` or more: out of budget, step 10.
3. Otherwise `node "$E/skills/run/lib/journal.js" set fix_loops_used <used + 1>`, then
   invoke the agents for the round.

A round whose `set` was not run did not happen. Step 10 checks the recorded count, not
your own memory of the rounds.

Never run `engine.js waive`: waiving is a human decision.

## 9. Run the suite

The suite step runs **the task's own tests**, not the whole suite (`stages.test.scope`,
default `related`; CI runs the whole suite on the PR). Which tests is decided by
rule, never by you: get the command first.

```bash
node "$E/skills/run/lib/suite-cmd.js" --repo "$SLOT" --base "$(git -C "$SLOT" merge-base HEAD <remote>/<scm.base>)"
```

It prints `{ scope, files, command, cwd }`: the test files the branch adds or
changes, plus those named in `goals.json`, and the command that runs just them. If it
also prints a `note`, copy that into the PR body's notes for the reviewer.
Exit 3 (no test file found): the task has no tests to show; step 10 with the reason
"no test files for this task". Don't run the whole suite instead, and don't pick
tests yourself.

Run that `command` from `cwd` **directly with the Bash tool**, exactly as printed
(not inside a script, so the record-test hook sees it), with its output going to
a file and only its end shown: test output would otherwise sit in this session's
context for the rest of the run.

```bash
<command> > "$CONVEYOR2_RUN_DIR/suite.out" 2>&1; echo "exit=$?"; tail -n 60 "$CONVEYOR2_RUN_DIR/suite.out"
```

Then, with that exit code:

```bash
node "$E/skills/run/lib/classify-red.js" --exit-code "$EXIT" --config "$CONVEYOR2_RUN_DIR/resolved-config.json" < "$CONVEYOR2_RUN_DIR/suite.out"
```

To look at a failure, grep `suite.out`; never `cat` it whole.

Compare with the hook's own record (`journal.js read` → last `test_runs` entry);
a mismatch counts as red.

- `infra`: step 10 (code exists) with the matched signature as the reason.
- `assertion`: spend one unit of the shared budget ("Spending budget", step 8)
  and go back to step 8; out of budget, step 10.
- `green` is necessary, not sufficient. Also required: the test author's
  `uncovered[]` is empty (for `has_repro`, the regression test was verified to
  fail on base), and the last review JSON has `verdict: "pass"` with every goal
  `proven`. Any of these unmet: step 10, naming which.

All met: `journal.js checkpoint SUITE '{"result":"green","scope":"<scope>","files":<files>}'`; step 10 is skipped;
go to step 11 as **green**.

Review not run (the journal has `review_unavailable`): the review conditions above
don't apply, the others do. Green suite and nothing uncovered:
`journal.js checkpoint SUITE '{"result":"green","scope":"<scope>","files":<files>}'`, then step 11 as **Review not run**.
Red suite or uncovered criteria: as above (step 8's loop needs a review, so out of
review: step 10).

## 10. Stuck with code: a draft PR with open items

First: `node "$E/skills/run/lib/journal.js" set stage OPEN_ITEMS` (conveyor_status shows it).
This stage is not the `needs_help` outcome: the run still opens its PR and ends `pr_opened`.
Coming from step 8 or 9, check the journal's `fix_loops_used` against `max_fix_loops`.
With budget left, every finding in the last review must have been through a fix round
(step 8, "Every finding gets a fix round"); if not, go back and spend the round.

The work must not be lost. Do step 11 with `draft = true`, the normal title
and the normal body, plus an **Open items** section right after "what changed
and why": what is unproven or failing and why (each unproven goal, any red test
with the end of `suite.out`, redacted and capped, not all of it). The What was
proven section is in the body as usual. The PR also gets the open-items label
(`scm.pr.open_items_label`, step 11), so open items can be filtered for in the PR list.
Outcome `pr_opened` with the PR URL and
`"open_items": "<one line>"`: an open PR is done, and a human reviews it.

## 11. Ship: squash, push, open the PR

**Draft or ready.** Every PR opens as a **draft** (`scm.pr.draft`, default `true`).
Only with `scm.pr.draft: false` *and* nothing open (every goal proven, suite green,
review ran) is it opened ready for review. The title is always the normal
`<KEY>: <summary>`, never a `[needs help]` or `[review not run]` prefix.

**Review not run** (journal `review_unavailable`): the body's Open items section
says why review did not run (the journal's `review_unavailable`) and lists every
goal as unproven, plus the What was proven section of the last `review-rN.json`
if one exists (its findings too). The Jira comment says the same. The outcome is
`pr_opened`.

1. Squash the rounds onto the commit the branch started from:
   ```bash
   git -C "$SLOT" reset --soft "$(git -C "$SLOT" merge-base HEAD <remote>/<scm.base>)"
   ```
   Never onto the tip of `<remote>/<scm.base>` or a sha noted earlier: when something was
   merged while this run worked, that commit would undo it (the hooks deny it). Then one commit
   with a real message (`<KEY>: <summary>`), using `git.identity` if set, and
   `Co-authored-by: <git.co_author>` if set.
2. Push **this run's branch only**: `git push -u <remote> <branch>`. If the
   remote branch already exists from an earlier run, use
   `--force-with-lease`. Never any other branch; the hooks deny it anyway.
   A resumed run first checks whether a PR for this branch is already open
   (an earlier run may have opened it before stopping): if so, update that one
   instead of opening a second.
3. Open the PR into `scm.pr.target`, naming the target explicitly:
   - GitHub: `gh pr create --base <target> --head <branch> --title "..." --body-file <file>` (+ `--draft` unless opened ready, above)
   - GitLab: use the **GitLab MCP** only, never `glab`: the tool whose name ends in
     `create_merge_request` (community GitLab MCP servers) or `save_merge_request`
     (GitLab's official MCP server; call it without `merge_request_iid` to create), with
     `project_id` = the project's full path from the remote URL (e.g. `group/repo`),
     `target_branch` = the target, `source_branch` = the branch, the title, the description
     from the body file, and `draft: true` unless opened ready (or a `Draft: ` title prefix
     if the tool has no draft option, as the official `save_merge_request` has none). Match
     it by name suffix, as the `jira-adapter` does. To update an MR that is already open,
     use the tool ending in `update_merge_request`, or `save_merge_request` with its
     `merge_request_iid`. If none is available in this session, record
     `needs_help` with "no GitLab MCP in this session" and the pushed branch name.
   Add `scm.pr.reviewers` if set. Write the body to a file in the run dir first.
   **Open-items label.** When the PR has an Open items section (step 10, "Review not
   run") and `scm.pr.open_items_label` is set (default `open-items`), put that label on
   the PR; a PR with nothing open gets no such label. GitHub: run
   `gh label create <label> --force --description "Conveyor: open items to check by hand"`
   first (a missing label makes `gh pr create` fail), then pass `--label <label>`.
   GitLab: pass `labels` = the label to the MR tool (GitLab creates a missing label); if the
   tool takes no labels, set it with the tool ending in `update_merge_request`. If adding the
   label fails, open the PR without it and say so in the Jira comment: the label never
   stops a PR. Updating an open PR: add the label when it has open items, remove it when
   it no longer does.
4. PR body (written to `$CONVEYOR2_RUN_DIR/pr-body.md`), in this order: what
   changed and why (from the plan); the **Open items** section when anything is
   still open (step 10, "Review not run"); then the **Impact** and **Decisions made**
   sections exactly as rendered by
   ```bash
   node "$E/skills/run/lib/pr-sections.js" --plan "$CONVEYOR2_RUN_DIR/plan.json" --decisions "$CONVEYOR2_RUN_DIR/decisions.json" --review "$CONVEYOR2_RUN_DIR/review-rN.json"
   ```
   (the last round's `review-rN.json`; touch-set, affected flows, risk, how to
   verify; every question the run decided, with its reasoning; what was proven,
   as the ledger table, and `least_confident`; for a resumed run too, the plan
   is `plan.json`); then the plan reviewer's `scope_concerns`. Write the body to
   the file and pass the file to the PR tool; don't paste the rendered sections
   back through this session. No Claude or
   tool attribution footer.
5. Never merge, never mark a draft ready, never enable auto-merge.
6. For Jira (`notify.tracker_comment`), comment on the ticket: PR link,
   one-paragraph summary, the ledger outcome, and the decisions made (one line each); transition to
   `tracker.states.pr_open` if set (not when `tracker.json` has `"direct": true`: the launcher
   does it after the outcome is recorded).
7. `journal.js checkpoint SHIP '{"pr_url":"<url>"}'`, then record the outcome
   `pr_opened` with the PR URL (and `open_items` from step 10, if any). Exit. The launcher frees the slot and notifies.

If the push or the PR creation itself fails (no `gh` auth or GitLab MCP, network),
record `needs_help` with the error and the branch name, and `pr_url: null`.
Commits are local in the slot, so the launcher keeps the slot.

## 12. Redaction (every tracker comment and PR body)

Test output and stack traces carry passwords, tokens and connection strings.
Never post raw output: cap each excerpt at ~40 lines and mask anything that
looks like a credential (`KEY=value` for secret-looking keys, tokens, DSNs with
passwords, private keys).

Every Jira comment in this skill goes through the `jira-adapter` `tracker.comment` binding:
`addCommentToJiraIssue` on the Atlassian MCP V1, `addOrEditJiraIssueComment` (`commentBody`
in markdown) on V2. Use whichever this session's Jira server offers.

## Never

- Write outside the slot or the run dir, or in the project checkout.
- Push anything but this run's branch, force-push without lease, delete a branch.
- Merge, approve, mark ready, or enable auto-merge on any PR.
- Write or commit `.env`, or invent a secret. A task that needs a new secret
  is `plan_rejected` naming the key.
- Stop for a judgment call. Decide it, record it, carry on ("Decide, don't ask").
- Ask a question. Nobody is there: decide it and record the decision.
- Make tests pass by not running them. No new env flags, `markTestSkipped`, or
  `if (!Schema::hasTable(...)) return` guards that turn a broken test database
  into a skip. A missing table, schema or connection in the slot is the
  environment, not the task: before code exists end `env_failed` naming the
  missing tables; after, a draft PR whose Open items say the
  slot DB lacks them (fix: the project's `workspace.slots.prepare`).
