# The enforcement layer

Conveyor 2 runs headless with `bypassPermissions`, so these hooks are the only
thing standing between a run and a bad action. Three rules before editing:

**`matcher` filters tool NAMES only.** Argument patterns do not work there.
Every Bash call goes to `guard.js bash` and `guard.js commit`, which decide
from the command text themselves, so `cd core && git push` is caught too.

**The MCP rows are not optional.** GitHub/GitLab MCP tools can push, create
branches and merge without invoking git. `mcp-write` denies remote writes and
merges outright and only lets a PR through into the configured target.

**Fail closed inside a run, inert outside one.** The guard engages only when
`CONVEYOR2_RUN_DIR` is set, which only the MCP server's launcher does. Inside a
run, anything it cannot positively establish is denied.

What a run may do: write inside its own slot, commit there, push its own
branch, open a PR into `scm.pr.target`. What it may never do: push another
branch (above all a protected one), force-push, delete branches, merge, write
outside its slot, write or commit `.env` or secrets, `git clean -x`, or manage
worktrees by hand.

Prove it with `node engine/tests/guardrails/run.js` after any change. Every
deny must deny.
