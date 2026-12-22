# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues. Use the `gh` CLI for all operations.

## Repository identity

When the issue URL names a repository other than `odogono/odgn-talk`, compare the issue URL's owner/repository with `git remote get-url origin`. Resolve a mismatch by selecting the matching project/workspace first; a shell directory change alone does not change the agent thread's workspace binding.

For every issue, check its required base under [Specification handoffs](#specification-handoffs).

## Conventions

- Create: `gh issue create --title "..." --body "..."`.
- Read: `gh issue view <number> --json number,title,body,state,labels,comments`.
- List: `gh issue list --state open --json number,title,body,labels,comments`, with appropriate filters.
- Comment: `gh issue comment <number> --body "..."`.
- Label: `gh issue edit <number> --add-label "..."` or `--remove-label "..."`.
- Close: `gh issue close <number> --comment "..."`.

The JSON read includes comments; `--comments` is an alternative display mode and cannot be combined with `--json`.

Run commands from this clone so `gh` infers `odogono/odgn-talk`.

## Cross-Core findings

When work on one Core finds that the other Core diverges from the Spec, open an issue for that Core's behaviour change, even if the fix ships in the same PR. Link it from the PR, and from the reconciled acceptance of the step whose behaviour it changes, so the change can be found and reviewed from that Core's side ([#325](https://github.com/odogono/odgn-talk/issues/325)).

## Pull requests as a triage surface

**PRs as a request surface: no.** Set this to `yes` if external PRs should enter the triage queue.

## Skill terminology

- "Publish to the issue tracker": create a GitHub issue.
- "Fetch the relevant ticket": use the Read command under Conventions.

## Wayfinding operations

- Map: one issue labelled `wayfinder:map`, with Notes, Decisions-so-far, and Fog.
- Child: a GitHub sub-issue linked to the map, labelled `wayfinder:<type>` (`research`, `prototype`, `grilling`, or `task`). If sub-issues are unavailable, link it from a task list in the map and add `Part of #<map>` to its body.
- Blocking: use GitHub issue dependencies. If unavailable, add `Blocked by: #<n>, #<n>` to the child body.
- Frontier: take the first open, unassigned child in map order with no open blocker.
- Claim: `gh issue edit <n> --add-assignee @me` before work.
- Resolve: record the answer in the child, reconcile its [implementation handoff](#specification-handoffs) and parent map, then close the child when its acceptance is complete.

## Specification handoffs

Before handing an implementation issue to another agent, identify its specification commit or PR, the required base branch or commit, and the relevant spec sections. Record dependencies on unmerged specification work in the issue.

If the design is uncommitted, mark it as uncommitted and give its worktree and exact file list. Prefer committing the design before handoff; carrying uncommitted files requires an explicit handoff naming those files.

At the start of implementation, compare the checkout's branch and revision with the issue's required base and confirm the referenced specification is present. Resolve a mismatch before treating absent files as missing design or implementation. Preserve unrelated work when changing branches or carrying a design forward.

For a feature spanning languages, add an **Implementations and tests** table
to its handoff. Follow the [Batch Reload example](../handoffs/2617-batch-reload.md#implementations-and-tests).
Give each binding or backend a row linking its entry point, focused tests and
shared Trace replay code where supported. Link the shared cases once above
the table. Link back to the table from the feature's section in each affected
task map. Use relative Markdown links so `bun run docs:check` checks the paths.

Keep this block current in implementation handoffs as work lands:

- **Implemented in:** merged PRs/commits and the acceptance criteria they satisfy.
- **Remaining work:** concrete unchecked criteria, including deferred Data File changes.
- **Required base:** specification commit/PR, branch and relevant spec sections.
- **Approval still needed:** exact expectation files awaiting first blessing, with review links.

At intake, reconcile that block with the checkout before planning implementation.
An open issue may have only approval or verification work left. For grammar,
opcodes or Advanced tags, use the [Spec change-impact guide](spec-changes.md)
before deciding how to split specification and implementation PRs.

When work lands, update this block and its parent map's child checkbox,
Decisions-so-far and affected blockers together. Check the linked
PR state and accepted criteria before marking a child complete; an open child
may contain merged implementation, and a closed child may leave a later stage
unimplemented. Keep progress in these issues; implementation guides describe
capabilities and limitations rather than copying the checklist.

Before closing an implementation issue, check its linked handoff against the
accepted criteria. Replace **Remaining work** and **Approval still needed**
with a dated **Completed** entry linking to verification and approval evidence.
Link any deferred work to its follow-up issue.
