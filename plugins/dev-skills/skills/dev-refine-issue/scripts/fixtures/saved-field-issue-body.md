## Request

Keep the unsaved card field when another field is saved. On the same card, let me edit field A while field B saves and while the list rereads after that save. When the reread finishes, show the saved B and keep my draft in A. Disable filtering and paging while A has a draft. Simultaneous edits in two tabs are outside this change's tests.

<!-- AUTO:BEGIN -->
<!-- dev-refine-issue:body -->
## Issue refinement

### Goal and scope

Preserve the draft through the save and reread. Deliver the card behavior and its offline tests in one PR into `main`.

### Contract and dependencies

The request above specifies the overlap model. Work covers the card editor, list controls and their tests. There are no dependencies.

### Acceptance criteria

<!-- acs:begin -->
- **AC-1** Preserve field A's draft when field B is saved on the same card. Shown at: PR head.
  - In the card test, edit A while B is saving and continue editing A during the resulting list reread. When the reread finishes, B shows its saved value and A retains the latest draft.
  - In the list controls test, leave A dirty and check that filtering and paging are both disabled.
  - Simultaneous edits in two tabs are a known, untested limit.
<!-- acs:end -->

### Plan, validation and evidence

Exercise the save and reread in the card test and check both controls with a draft present. Run the offline suite at the PR head.

### Authority and open items

The request specifies both the guarantee and the untested limit. No decision is pending.

## Execution

**Current task:** [Task instructions, revision 1](https://github.com/example-org/example-repo/issues/103#issuecomment-9103).

Ready for explicit dispatch.

**Goal prompt**

```text
/goal Execute from https://github.com/example-org/example-repo/issues/103#issuecomment-9103. Preserve the card draft through a save and reread in a PR to main. Continue until the PR is open and AC-1 holds at its head, or, at a blocker, until its question is posted on issue #103, or until a cancellation or budget stop applies. Handed on, not goal conditions: the PR's review and merge.
```

**Plain-language prompt**

```text
Execute from https://github.com/example-org/example-repo/issues/103#issuecomment-9103. Preserve the card draft through a save and reread in a PR to main. Continue until the PR is open and AC-1 holds at its head, or, at a blocker, until its question is posted on issue #103, or until a cancellation or budget stop applies. Handed on, not goal conditions: the PR's review and merge.
```
<!-- AUTO:END -->
