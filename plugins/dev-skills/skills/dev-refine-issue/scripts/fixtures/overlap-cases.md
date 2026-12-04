# Worked examples for refinement

| Source criterion | Expected refinement |
|---|---|
| “Keep the unsaved card field when another field is saved.” | Identify the draft edit and the save. In this example the source also calls for a list reread after the save. See the matching criterion in the [issue body](saved-field-issue-body.md) and [task comment](saved-field-task-comment.md). |
| “保存后刷新列表” (refresh the list after saving). | Identify the list reread. If a second refresh can be requested during the first, establish the ordering and which result the list displays. Both versions below start with that request. |
| “Two editors update the same record.” | Identify the two writes. Look for the source's rule about whether the second editor can save while the first save is in flight and what value each editor sees. Ask the owner if the rule is missing. |
| “Give the button the accessible name Refresh.” | Check the button's accessible name. Proceed without an overlap question. |

## Two refresh requests, ordering open

The [source issue](https://github.com/example-org/example-repo/issues/104) asks for a list refresh after saving. A second refresh can be requested while the first is in flight. The source leaves the order open.

**Owner question on the source issue, as authorized by the batch request.** Should the second read wait for the first to finish, or may both run at once with the second request's result taking precedence even if the first finishes last? I recommend queuing the second read. It gives the list a predictable final result with only one read in flight.

**Batch verdict on the source issue**

```markdown
<!-- dev-batch:verdict issue=104 revision=1 state=owner -->
Read ordering is pending the owner's decision, so both the Goal and plain-language prompts are prepared but not dispatchable.
```

## Two refresh requests, serial reads specified

The same source now specifies that the second request must wait and that the list must show its result. Refinement carries that decision into AC-1.

- **AC-1** Queue the second list refresh. Shown at: PR head.
  - In the offline list test, request a second refresh while the first read is in flight. The second read starts after the first finishes. Complete the second read with a different result and check that the list displays that second result.
  - Parallel response orderings are outside the tests because the reads run serially.

**Batch verdict with the other gates satisfied**

```markdown
<!-- dev-batch:verdict issue=104 revision=1 state=ready -->
The source specifies serial reads and the task is ready for explicit dispatch.
```
