---
name: jira-adapter
description: Binds Conveyor's tracker capabilities to concrete Jira tools, with fallbacks. Use when a Conveyor run needs to read a queue, claim a ticket, transition it, or comment on it, and the tracker provider is jira.
---

# Jira adapter

Conveyor stages call **capabilities**, never tool names. This file is the only
place that knows Jira exists.

## Capability bindings

**Match by tool-name SUFFIX, never by an assumed connector prefix.** The
Atlassian MCP connector's prefix is installation-specific (e.g.
`mcp__Atlassian__...` in one install, `mcp__<some-uuid>__...` in another —
the UUID is the connector instance, not a stable name). A binding that
hardcodes `mcp__Atlassian__searchJiraIssuesUsingJql` silently resolves to
nothing the moment it's installed anywhere that prefix doesn't match, and a
capability that resolves to nothing must be treated as unresolved (see
"Resolve once per run" below), not skipped quietly. At the start of a run,
list the available tools and bind each capability to whichever one ends with
the exact suffix named below.

Atlassian's remote MCP comes in two versions, and either may be connected: V1
(`/v1/mcp`, removed 2027-03-01) and V2 (`/v2/mcp`). Tell them apart by the tools
the server offers, never by its name or URL: a server with
`__addOrEditJiraIssueComment` and no `__getTransitionsForJiraIssue` is V2.

| Capability | Bind to any tool ending in... | Fallback 1 | Fallback 2 |
|---|---|---|---|
| `tracker.search` | `__searchJiraIssuesUsingJql` | `acli jira issue search` | REST `/rest/api/3/search` |
| `tracker.get` | `__getJiraIssue` | `acli` | REST `/rest/api/3/issue/{key}` |
| `tracker.transition` | `__transitionJiraIssue` | `acli` | REST `/transitions` |
| `tracker.comment` | `__addCommentToJiraIssue` (V1) or `__addOrEditJiraIssueComment` (V2) | `acli` | REST `/comment` |
| `tracker.label` | `__editJiraIssue` | `acli` | REST `/issue/{key}` |
| `tracker.transitions_for` | `__getTransitionsForJiraIssue` (V1); V2: `__executeRead` with `name: "listJiraIssueTransitions"` | — | REST |

What differs on V2 (every answer comes inside `{ "data": ... }`):

- `tracker.get`: pass `view: "full"` with `fields`; the default compact view leaves
  out the type, parent, links, subtasks and comments. Story points are under
  `fields.customFields` (`"Story point estimate": { "id": "customfield_10016", "value": 3 }`).
  If the answer only counts the comments (`comment: { total: N }`), read them with
  `__listJiraIssueComments`.
- `tracker.label`: `editJiraIssue`'s `fields` is a list, `[{ "id": "labels", "value": [<every label to keep>] }]`;
  on V1 it is an object, `{ "labels": [...] }`. Either way the list replaces all labels.
- `tracker.transition`: `transitionJiraIssue` takes `targetStatus: { "name": "<status>" }` or
  `transition: { "name": "<transition name>" }` (V1: `transition: { "id" }` from `tracker.transitions_for`).
- `tracker.comment`: `addOrEditJiraIssueComment` with `commentBody` in markdown (the default);
  it returns the new comment's `commentId`. Pass `commentId` to edit a comment instead.

Resolve once per run and cache the bindings in the journal (store the actual
resolved tool name, not just the capability name — that's what makes the
suffix-match a one-time cost per run rather than a search before every call).
There is no documented way to ask whether an MCP server is connected, so
resolution is a cheap read that either works or doesn't — which is also why
`doctor` prints the binding table before you trust a schedule. If a
capability's suffix matches more than one connected tool, that is a park with
a clear reason ("ambiguous binding for tracker.X — N tools match"), not a
guess at which one is meant.

**Several Atlassian connectors, one project.** When `tracker.site` is set in the
config and a suffix matches more than one tool, call each candidate's
`getAccessibleAtlassianResources` (or equivalent) and keep the one whose sites
include `tracker.site`. Only if exactly one matches is the binding resolved;
otherwise it is still a park.

## Amending one comment instead of appending many

The progress comment is a single comment, edited in place, identified by the
marker in `tracker.progress_comment.marker`. Fetch the ticket's comments (V2:
`__listJiraIssueComments`), find the one containing the marker, and edit it (V2:
`addOrEditJiraIssueComment` with its `commentId` and the whole new body). Only create a new comment when none
carries the marker. A run that appends produces forty comments on a ticket that
took four ticks.

## Transitions are not statuses

`tracker.states` maps an engine state to a **transition name**, and a transition
that isn't available from the ticket's current status will fail. Always read the
available transitions first and match by name (or by the status it leads to); if
the mapped transition isn't offered, that is a park with a clear reason, not
something to force. On V2, `transitionJiraIssue` with `targetStatus` finds the
transition itself and fails when none leads there: the same park.

## Redaction is mandatory

Everything written to Jira goes through the redaction pass first. Test output and
exception traces routinely carry `DB_PASSWORD`, an Elasticsearch credential, or
an API token, and a Jira comment is visible to the whole project — often
including people outside the team. Never post raw command output, and cap every
excerpt.

## What this adapter must never do

- Transition a ticket it did not claim.
- Remove another runner's claim label.
- Edit the ticket description, the acceptance criteria, or the estimate. Conveyor
  reports on tickets; it does not rewrite them.
- Comment more than once per skipped ticket. The needs-detail label exists to
  stop exactly that.
