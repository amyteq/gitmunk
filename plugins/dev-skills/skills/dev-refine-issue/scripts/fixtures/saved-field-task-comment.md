<!-- dev-refine-issue:task repo=example-org/example-repo issue=103 revision=1 -->
## Task — Preserve a card draft during a save and reread

Prepared for explicit dispatch. Revision 1.

### Goal

Keep an edit to field A through a save of field B on the same card. Deliver the change and its offline tests in one PR into `main`.

### Read first

Read the repository's `AGENTS.md` and `CLAUDE.md`. The owner specifies the permitted overlap and the limit on two-tab testing in the [source issue](https://github.com/example-org/example-repo/issues/103).

### Scope and deliverables

Work covers the card editor, list controls and their offline tests.

### Implementation instructions

1. On dispatch, verify the current task pointer, approved scope and authorization. Record the base in a clean worktree on a task branch from `main`.
2. Preserve A's draft through B's save and the list reread. Disable the two list controls while A is dirty.
3. Exercise both cases at the resulting head and open the authorized PR.

### Acceptance criteria

<!-- acs:begin -->
- **AC-1** Preserve field A's draft when field B is saved on the same card. Shown at: PR head.
  - In the card test, edit A while B is saving and continue editing A during the resulting list reread. When the reread finishes, B shows its saved value and A retains the latest draft.
  - In the list controls test, leave A dirty and check that filtering and paging are both disabled.
  - Simultaneous edits in two tabs are a known, untested limit.
<!-- acs:end -->

### Validation and evidence

Run the offline suite at the PR head and report the card and list control test results for AC-1.

### Authorization and boundaries

The current request covers refinement. Implementation, commit, push and PR creation require explicit dispatch. Review and merge follow the PR handoff.

### Stop conditions and closeout

Success requires an open PR into `main` with AC-1 shown at its head. At a blocker, preserve progress and post the question on the source issue. On cancellation or budget stop, preserve a continuation point. Report the base, head, branch, changed paths, test results and PR link.
