# Conveyor 2: replacing the orchestrating session with a pipeline

Status: draft · Base: `@artisan/conveyor2-mcp` 2.2.0 · 2026-12-13

## 1. Problem

`mcp/launcher.js` starts one `claude -p` session (bypassPermissions) that follows
`engine/skills/run/SKILL.md` (546 lines) through every stage. Almost every
branch in that skill is a fixed rule on a script's exit code or JSON field, yet a
model applies it. The costs:

- **Context grows for the whole run.** Review JSON, `suite.out` and agent results
  stay in context; the skill has to keep saying "never cat it whole".
- **Rules work only if the model follows them.** Checkpoint immediately, never
  redo a kept stage, foreground only, exactly one outcome. A missed rule leaves a
  run `interrupted` or a stage that runs twice.
- **Resume is prose.** `journal.js resume` returns `resume_at`, and the model maps
  that to a step number by reading the skill.
- **Cost.** The orchestrator runs on a large model and pays for its whole growing
  context on every turn, just to run a script and read its exit code.

The repo already shows the fix: `review/engine.js` runs its own narrow
`claude -p --model … --json-schema …` calls, and `ticket-direct.js` moved
Jira writes out of the model. This design applies that same approach to every stage.

## 2. Goals / non-goals

Goals
- Stage order, routing, budgets, checkpoints and outcomes are **code**.
- A model is called only where judgment is needed, **one fresh call per unit of
  work**, with a typed JSON result.
- Same artifacts and on-disk contract (`task.json`, `plan.json`,
  `decisions.json`, `goals.json`, `review-rN.json`, `journal.json`), so
  `conveyor_status`, the panel and `resume` keep working.
- Same guardrails: hooks stay in place for every Claude call.

Non-goals
- Changing what the agents decide or the "Decide, don't ask" policy.
- Changing slot management, the review engine's internals, or the scheduler.

## 3. Shape

```
launcher.js
  └─ pipeline.js  (new: the runner)
       for stage in STAGES starting at resume_at:
         stopCheck()                       // STOP file → outcome, exit
         result = stage.run(ctx)           // script or claude call
         journal.checkpoint(stage, result) // immediately, by code
         if result.outcome: record + exit
```

`ctx` carries the run dir, resolved config, slot, journal handle, the fix budget
and a `claude(role, prompt, schema)` helper. That helper is lifted from
`review/engine.js` (the `-p --model --effort --json-schema` call, with
the `.js` stub support so the existing `fake-claude.js` tests keep working).

### 3.1 Agent calls

Each agent call becomes:

```
claude -p --plugin-dir <engine> --agents <agent .md> --model <agents.models.X>
       --permission-mode bypassPermissions --json-schema <schema>
       --add-dir <slot> --add-dir <runDir>
       "<short stage prompt: task file path, plan file path, your files, prior decisions>"
```

Its cwd is the slot. Its hooks are the same `hooks.json`, so write/push guards still apply. The
schemas already exist implicitly in the agent `.md` files; make them explicit
files under `engine/schemas/` (`classify`, `plan`, `plan-review`,
`implement`, `tests`, `goals`).

Prompts pass **file paths**, not content (as `plan.json` already is), so every
call starts with a small context.

## 4. Stage contracts

| Stage | Kind | Input | Output / transition |
|---|---|---|---|
| PREFLIGHT | code `preflight.js` | config | fail + `needsSkill` → one Claude call running that skill, retry once; still failing → `env_failed` |
| TASK | code `ticket-direct.js` / text | task.json | `ticket.txt`, fingerprint; Jira unreachable → `blocked` |
| CLASSIFY | code `classify.js`; exit 3 → Claude `conveyor-classify` | ticket.txt | `classify.json`; `neither` → comment + `needs_detail` |
| CLAIM | code `slots.js claim` | branch | `NO_FREE_SLOT` → `blocked`; other → `env_failed`; `adopted_work` with `committed:false` → code commits it |
| PLAN | Claude planner → Claude plan-reviewer → (not aligned) planner ×1 | ticket, slot, decisions | `plan.json`; abstain → comment + `plan_rejected`; `gated` → `waiting_plan_approval` |
| IMPLEMENT | code `batches.js` loop; Claude implementer per group; code commits | plan.json, group files | `escalate` → re-run PLAN once, then IMPLEMENT; `blocked`/`needs_env` → no code ? `blocked` : OPEN_ITEMS |
| TESTS | Claude test-author; code commits | plan, diff | `uncovered[]`, `red_green` |
| GOALS | Claude (small model) → code `engine.js goals` | classify AC, plan | `goals.json`, `review.start_sha` |
| REVIEW | code loop around `engine.js run` | budget | see §5 |
| SUITE | code: run test cmd, `classify-red.js` | | `infra` → OPEN_ITEMS; `assertion` → REVIEW (−1 budget); green + all proven + no uncovered → SHIP |
| OPEN_ITEMS | code | | sets `draft=true` and the open-items label, goes to SHIP |
| SHIP | code: squash, push (`--force-with-lease` if remote exists), PR via `gh` / GitLab API, `pr-sections.js`, tracker comment/transition | | `pr_opened` / `needs_help` |

The decisions from every Claude call (`decisions[]` in its schema) are appended
to `decisions.json` **by the runner**, not by the agent.

## 5. Review ⇄ fix loop in code

```js
let budget = cfg.stages.review.max_fix_loops;
for (let n = nextRound(); ; n++) {
  commitIfDirty(`conveyor: ${KEY} round ${n}`);
  const r = reviewEngine.run({ json: `review-r${n}.json`, ... });
  if (r.exit === 0) return next('SUITE');
  if (r.exit === 2 || r.envProblems.length) return needsHelp(r.error);
  if (budget-- <= 0) return needsHelp('fix budget spent');
  const { impl, tests } = route(r.blockers);   // pure function, unit-tested
  if (impl.length)  await claude('implementer', fixPrompt(impl),  IMPLEMENT_SCHEMA);
  if (tests.length) await claude('test_author', fixPrompt(tests), TESTS_SCHEMA);
}
```

`route()` encodes the current rule: a finding on a source path or a failing
goal test goes to the implementer. A finding on a test path or a goal whose test is
missing, didn't run or doesn't assert goes to the test author. A rejected proof goes
to whichever owns the gap. Each fix prompt contains only its blockers' lines and
`engine.js show` output, never the full report.

## 5a. Review engine: check results in code

### Today (`engine/review/engine.js`)

Each round can make up to three model calls, all on the review model (Opus) by default:

1. **VERIFY**: an agent receives `FULL_DIFF` + open items, runs the tests itself
   via Bash, and claims each item proven; `checkEvidence()` then confirms the
   claim against the commands seen in its transcript.
2. **AUDIT**: an agent receives the diff again and judges each fresh proof
   (does it test the scenario, would it fail without the fix, did it pass).
3. **REVIEW**: code review, first round or new code after a PASS only.

SUITE then runs the full test suite again. Most of steps 1–2 is mechanical.

### Proposed round

```
1. TARGETED TESTS (code)   run each goal's test_ref via the test cmd filter;
                           testRunPassed() decides. Fail → BLOCK, route to fixer, stop.
2. BASE CHECK (code)       temp worktree at merge-base + this branch's test files;
                           same filter must FAIL. Passes on base → proof rejected.
3. VERIFY (model, small)   only for proof.type=code items, or to map a goal to a
                           test once when test_ref is missing.
4. AUDIT (model, small)    only: "does this test assert this goal?"; input = goal +
                           test file + that file's diff; cached by (goal id, test file hash).
5. REVIEW (model, Opus)    unchanged rule: unreviewed code only; per-item diff.
6. SUITE (code)            on the PASS round only; record tree in pass-cache.
```

### Changes in detail

| # | Change | Where | Saves |
|---|---|---|---|
| 1 | Run goal tests in code (`runTargeted(item)`), reusing `testRunPassed()` | engine.js VERIFY | verifier call on every all-test round |
| 2 | Base-check ("red on base") as code, replacing the auditor's guess | new `baseCheck()` with `git worktree add --detach <merge-base>`, copy test files, run filter, remove worktree | auditor's hardest question; gives a real `red_green` result |
| 3 | Audit cache key = `sha1(goal.claim + test file content)` stored in the ledger | `item.audit.key` | re-audits after regress→proven with an unchanged test |
| 4 | Separate models: `CONVEYOR_AUDIT_MODEL` / `agents.models.auditor` (default sonnet), verifier default sonnet | CFG | Opus on 2 of 3 calls |
| 5 | Cheap checks first, stop at the first failure: a red targeted test skips verify/audit/review for the round | `cmdRun` order | every failing fix round |
| 6 | Per-item diff (`git diff base..head -- <files>`) instead of `FULL_DIFF` | prompt render | prompt size on large changes |
| 7 | Full suite runs once in the PASS round and marks the tree in `pass-cached`; pipeline SUITE skips if the tree is cached green | engine + §4 SUITE | one full suite run |

### Unchanged protections

- A proof only counts if a real test run passed (now run by code, not reported by an agent).
- Proven items touched by later commits are re-checked (`touched()` rule kept).
- An auditor reject still sets the item back to `unproven`; humans alone `waive`.
- PASS still requires no blocking finding and every goal proven.

### Edge cases

- **Test cmd has no filter syntax**: config `stages.test.filter` template
  (e.g. `--filter={name}`); none → fall back to the verifier agent for that item.
- **Base check cannot build** (migration needed, new class missing at base):
  "fails on base" is the expected result. Distinguish a compile/boot error from an
  assertion failure with `classify-red.js`; `infra` on base counts as red
  only when the error names a symbol the branch adds, otherwise → verifier agent.
- **Slow suites**: base check runs only the filtered tests, once per new/changed test file.

### Expected effect

A typical fix round goes from **2 Opus calls + agent-driven test runs** to **0–1
small-model calls + test runs in code**. The first round keeps the Opus code
review. Tests: extend `engine/review/test/run.sh` with fake test commands that
pass, fail, or pass on base, and assert the verdicts and that no agent is called.

## 6. Resume and STOP

- `pipeline.js` calls `journal.js resume` and starts the loop at `resume_at`.
  Kept stages are skipped by construction, so the "never rerun" rule is no longer needed.
- Within IMPLEMENT, `batches.js` already reports `done` per group. Within REVIEW,
  round numbering continues from the existing `review-rN.json` files.
- STOP check before every stage and between agent calls. Kill the in-flight
  Claude child (the existing `taskkill /T` path) and write the stop outcome.
- Usage-limit detection (`mcp/usage-limit.js`) now applies per call. A limit
  ends the run at a stage boundary, which makes `autoResume` cleaner.

## 6a. Flexibility and recovery

Principle: **code controls what can happen next; the model decides within those limits.**

### Detecting where a run stopped

No model is needed. On start, `pipeline.js` reads:

| Signal | Source | Meaning |
|---|---|---|
| `resume_at`, `kept[]`, `redo[]` (+ reason) | `journal.js resume` | first stage to run; HEAD moved / ticket edited / config changed / never completed |
| `stopped.before` | journal | STOP file halted the run before this stage |
| `outcome.reason = usage_limit` | journal / `usage-limit.js` | limit hit; resume at the same stage after reset |
| no outcome, `claude_pid` dead | journal + launcher | crash/app closed; treat as `interrupted` |
| `stage = PLAN_GATE` | journal | waiting for `conveyor_approve_plan` |
| groups `done`, `review-rN.json` count | `batches.js`, run dir | where to continue *inside* IMPLEMENT / REVIEW |

The runner then enters its loop at `resume_at` (and inside the stage at the
first unfinished group/round).

### Recovery agent (escape hatch)

When a stage throws something the code does not handle (unknown error,
odd slot state, preflight half-working), the runner does **not** end the run
straight away. It calls a `conveyor-recover` agent (small model) with the
journal summary, the stage, the error and the last ~60 log lines, and a schema
that allows only:

```json
{ "action": "retry | redo | skip_to | needs_help | env_failed | blocked",
  "stage": "<for redo/skip_to>", "why": "..." }
```

The runner validates it before acting:
- `retry`: at most `recovery.max_retries` (default 1) per stage.
- `skip_to`: only forward, and **never past REVIEW or SUITE** (they gate the PR).
- `redo`: only a stage at or before the current one.
- Code exists in the slot ⇒ only `retry`, `redo` or `needs_help` (work must reach the remote).
- Anything invalid ⇒ `needs_help`/`blocked` by the §7 rule.

Each recovery is logged to `decisions.json` (`by: "recover"`) so it shows in the PR.

### Model check of resume decisions (optional)

`recovery.review_resume: true` lets a small agent look at `redo[]`. Example:
"ticket edited, but only a typo fix, so keep PLAN". It may only **keep more**
stages from CLASSIFY/PLAN, never skip REVIEW/SUITE/SHIP. The default is off, so
resume behaves exactly as `journal.js` decides.

### Configurable stage list

`resolved-config.json` gains:

```yaml
stages:
  order: [PREFLIGHT, TASK, CLASSIFY, CLAIM, PLAN, IMPLEMENT, TESTS, GOALS, REVIEW, SUITE, SHIP]
  goals: { enabled: true }          # false → goals derived in code from AC
  custom:                           # optional project stage
    - name: LINT
      after: IMPLEMENT
      run: "composer lint"           # code stage; or agent: <name> for a Claude stage
      on_fail: fix                   # fix (→ implementer, uses budget) | needs_help | ignore
```

The schema validates it: REVIEW, SUITE and SHIP cannot be removed or reordered,
and custom stages get checkpoints and resume like built-in ones.

### What stays with the model

Plan, plan review, implement, tests, review fixes, classify when the rules
cannot decide, recovery, and the optional resume check. All of them follow "Decide, don't
ask" and return typed JSON.

## 7. Outcomes

`outcome` is written only by `pipeline.js`. A thrown error becomes
`needs_help` if the slot has commits beyond base, otherwise `blocked`. That
guarantees the rule "exactly one outcome, and work with code always reaches
the remote" without relying on the model.

## 8. Migration (each step ships alone, tests green)

1. **Extract `claude()` helper + schemas** from `review/engine.js`; add
   `pipeline.js` with the stage table but delegate every stage to the old skill
   (behaviour unchanged).
2. **REVIEW + SUITE in code.** Biggest context win; routing is purely rules.
   The skill stops at GOALS and hands off. Ship §5a with it: targeted tests,
   base check and stop-at-first-failure first, then audit cache, models and per-item diff.
3. **SHIP + OPEN_ITEMS in code.** Removes push/PR/label logic from the prompt;
   GitLab via API token or a single narrow Claude call that only creates the MR.
4. **PREFLIGHT, TASK, CLASSIFY, CLAIM in code.**
5. **PLAN, IMPLEMENT, TESTS, GOALS as separate calls.** Delete `SKILL.md`'s
   orchestration; keep a short shared "Decide, don't ask" block appended to
   every agent prompt.

## 9. Tests

- Reuse `mcp/test/fake-claude.js`: script it to return fixed JSON per role
  and assert the stage sequence, checkpoints and outcome for each path
  (green, escalate, budget spent, infra red, STOP mid-run, resume at each stage).
- `route()` and the outcome guard get pure unit tests.
- `resume.test.js` and `stop.test.js` keep passing unchanged (same journal format).

## 10. Risks

- **Edge cases the model used to improvise around** (odd `adopted_work`, a
  preflight skill that half-works) now need code. Mitigation: unknown failure →
  `needs_help`/`env_failed` with the log tail, never a silent exit.
- **Hooks per call.** Each `claude -p` loads the plugin, so guards must still
  read `workspace` from the journal (they do). Check that `session-check.js`
  still passes when run per call.
- **Startup cost** of more `claude -p` processes (~seconds each) is small
  compared with the token savings, and lean mode (`mcp/lean.js`) applies to each call.
- **Agent ⇄ agent context.** Implementer groups lose any shared memory. They
  already work from file paths and the "already done" note, so nothing changes there.
