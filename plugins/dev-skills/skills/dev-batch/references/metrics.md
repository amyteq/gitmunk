# Logs and metrics

The batch records enough for a later evaluation skill to measure it. Everything stays in the batch's local state directory ([ledger.md](ledger.md#local-state)); nothing is exported. Analysis belongs to the evaluation skill.

**GitHub cost.** The facts query of one tick costs about 4.6k GraphQL nodes per active issue (rows not merged, removed or on hold). That is fine for v1 batch sizes, but a large batch spends rate limit at every tick: keep `cap`, the batch size and the 5-minute tick interval in mind. A `v=2` batch asks for every repository's rows in the same single request.

## events.jsonl

If the facts query omits comments or reviews, review progress, defaults and review items all require the same paginated history from `gh`.

One JSON line per event, appended:

```json
{"at":"2026-11-18T10:05:00.000Z","type":"launch","task":42,"stage":"review","session":"er-pr55","account":"A1","detail":["--bg","--name","er-pr55","…"]}
```

| Field | Content |
|---|---|
| `at` | ISO time |
| `type` | The event type below |
| `task` | The issue number of the row, when there is one |
| `repo` | In a `v=2` batch, the row's repository as `owner/repo`. A record without it, such as one written while the region was still `v=1`, is the source's; a `v=1` batch never writes it |
| `stage` | `refine`, `implement`, `review` or `merge`, when it applies |
| `session` | The session name, when it applies |
| `account` | The account alias, when it applies |
| `detail` | A plain sentence; for a loop `launch`, the full argument list |

Fields that do not apply are absent.

| Type | When |
|---|---|
| `launch` | A stage session started. A coordinator's `launch` has the detail "relaunched by the coordinator" |
| `adopt` | A live session already listed under the stage's name, in the batch's checkout, was adopted instead of launched |
| `launch-failed` | `claude` refused a launch; three in a row raise `batch-paused` |
| `stage-done` | GitHub's facts finished a stage (`merge` when the PR merged) |
| `stop`, `stop-failed` | The loop stopped or tried to stop a session after its stage finished, a limited worker before replacement, or a limited reviewer after a `blocked` or `budget-exhausted` result. That result triggers a judgment without a replacement. The judgment links the report so a retry can recognize it in the pending or delivered queue. A reviewer stopped earlier for a question keeps the outcome of that stop |
| `limit` | A session hit a usage limit; its account cools ([accounts.md](accounts.md#usage-limits)) |
| `owner-edit` | An owner edit of the region: `order`, `deps`, `batch`, `hold`, `answered`, `release`, `deleted` or `authorization`, with the issue and new value |
| `owner-question` | A 👤 decision wait. A trusted, unanswered question with a source link on an unheld row is a judgment. Generic waits without a source stay in the log |
| `review-item` | One informational notice for a marked change or open proposal in a trusted PR comment or submitted review. Its `detail` contains `pr`, `kind`, `id`, `description` and the originating publication's `url`. The source, kind and per-item ID identify the same notice in pending and delivered events, including a later linked recap. The coordinator relays the description and source link in chat. The row can continue to merge under its existing authorization |
| `owner-interview` | An edit to a current decision needs reconciliation. `detail.url` identifies the original question and `detail.fingerprint` identifies the observed version. The coordinator checks the live record before acting |
| `review-default` | A trusted PR comment records a new review default. `detail.url` links the comment and `detail.choices` lists the new finding IDs and choices for the owner |
| `authorization-missing` | A launch waits for the owner's authorization line; the row is 👤. In a `v=2` batch, a recorded line that does not name the row's repository makes it a judgment |
| `coordinator-handover` | Automatic handover launched the named successor in the target account |
| `coordinator-failover-deferred` | No target qualifies or the source account is still limited at the retry. The detail gives the next check time |
| `coordinator-launch-failed` | The successor launch failed. The ledger records the retry time |
| `coordinator-reset` | The usage window ended at `detail.reset`. Only the coordinator with `detail.selection` receives this judgment to pick up deferred work |
| `coordinator-resumed` | The loop stopped and resumed the same Claude session in its account and confirmed the original ID. The detail and ledger name the coordinator and either the usage reset time or the API error (`connection_failed`, `stream_idle_timeout` or HTTP 500–599) |
| `coordinator-resume-failed` | The stop failed, the PID outlasted the 30-second wait, the receipt did not confirm the ID, the resumed turn failed or a tick came after the six-hour deadline. Both triggers retry after 5, 10, 15 and 20 minutes, then every 20 minutes. No attempt starts more than six hours after the first failure. The detail and ledger give the trigger and next retry time. One final line says no further resume follows |
| `coordinator-stopped` | The loop stopped the uniquely identified old background coordinator |
| `account-unreadable` | `claude agents` failed for an account |
| `ledger-unreadable-row` | A row of the region could not be read; it keeps its previous value. Each problem (row and reason) is logged once, until its reason changes or it clears |
| `github-unavailable` | A GitHub call failed and aborted the tick; the third in a row is a judgment |
| `ledger-write` | The tick wrote the ledger region to the source |
| `setting-change` | `config` (detail `config: <changed keys>`), `pause` (`paused`) or `resume` (`resumed`) changed the settings |
| `wake` | `wait` returned events; the detail lists their types |
| Judgment types | `coordinator-reset`, `review-item`, `owner-question` (when linked and pending), `owner-interview`, `implement-handoff`, `refine-not-ready`, `owner-reply`, `review-blocked`, `review-budget-exhausted`, `review-default`, `stall`, `stage-failed`, `session-blocked`, `merge-stopped`, `issue-closed`, `launch-refused`, `session-unknown`, `checkout-missing`, `cost-alert`, `accounts-at-cap`, `batch-paused`, `ledger-region`, `loop-error`, `loop-not-running`, `batch-complete` (handling in SKILL.md) |

A v1 `owner-question` carries `"task":41` and `"detail":"#41: [decision on #41](https://github.com/example-org/example-repo/issues/41#issuecomment-90)"` in the source repository. In v2 use the event’s `repo` and qualified task. Both drains return other judgments first and preserve order within each group. Each source comment can prompt once. Refinement excludes the question recorded at dispatch. Without that record, only questions newer than the native session start or published coordinator checkpoint qualify, even if they precede the verdict. With neither timestamp, verdict order is the fallback. A generic `decision needed on …` wait keeps earlier markers retired until a new question follows the verdict. After a hold or pause at the [freshness check](../SKILL.md#asking-the-owner), the loop removes the local recheck file only after queuing the pending question on release or resume. Delivery does not confirm display. A reply can arrive after the check. The [ledger](ledger.md) retains presentation and recording receipts. Answers stay on the task issue or question comment.

## Judgments

A judgment is an event that the coordinator must handle. Its record goes to `events.jsonl` and, identically, to `pending/<epoch ms, 13 digits>-<sequence, 8 digits>.json`. The file is written under a `.tmp` name and renamed, so `wait` never reads half a file.

`wait` claims each pending file by renaming it into `delivered/`, in name order, and prints `{ "events": [ … ] }` with exit `0`. Every 60 s it also checks the lease: when the batch is active and not paused and no live loop on this host holds the lease, it queues one `loop-not-running` judgment, once per `wait`. A lease of another host cannot be checked and counts as held. With `--timeout` it prints `{ "timeout": true }` and exits `3` when nothing arrived. Two waits never deliver the same event: the rename decides. A delivered file stays in `delivered/`, so a coordinator that ended before handling it can be recovered from there.

## metrics.jsonl

One record per session, written from its transcript and its subagents' transcripts when the loop stops the session or the session ends by itself.

Older journals can contain duplicate lines. Cost alerts and all session measures in the batch summary count one record per session. They use the last line in file order for each non-empty string `sessionId`. If the ID is missing or invalid, they use the last line for each non-empty string `name`. A line with neither counts on its own.

If the loop sees a stopped Claude session working again, its record stays in the journal until the next stop or end. The loop then replaces the last line for that native session ID with a summary of the full transcript, including work before and after the resume. Repeated `done` listings keep the last stop receipt and its metrics.

| Field | Content |
|---|---|
| `name`, `stage`, `task`, `pr`, `account`, `sessionId` | The session, its row and its account alias |
| `repo` | In a `v=2` batch, the row's repository, as in `events.jsonl`. The cost alert sums `costUsd` by repository and issue using the last line per `sessionId`, falling back to the last per `name` and counting each line with neither separately. The median spans all rows with a cost across repositories |
| `models` | The model ids seen in the transcript |
| `effort`, `autocompact` | The settings it launched with, from its session record (`autocompact` is the Claude window flag, or null when omitted); null for a session the batch adopted rather than launched |
| `startedAt`, `endedAt` | The first and last transcript timestamps |
| `activeSeconds` | The gaps between API requests, each capped at 300 s, summed |
| `requests` | API requests, deduplicated by message id |
| `tokens` | `{ input, output, cacheWrite, cacheRead }`, deduplicated by message id |
| `costUsd` | Claude Code's own cost figure, or null |
| `peakContext` | The largest input plus cache tokens of one request |
| `compactions` | `[{ at, trigger, pre, post }]`: each compaction with the tokens before and after |
| `goal` | `{ met, notMet }`: `/goal` checks |
| `rateLimits`, `apiErrors` | API error messages, split by their `error` field (`rate_limit` or other) |
| `denials` | Tool calls refused for permission |
| `outcome` | `fact reached`, `retried`, `judgment` or `removed` |

v1 writes no record for the coordinator session. `/dev-review-pr` runs Codex with `--ephemeral`, so no Codex session file records the reviewer phases' usage; `dev-review-pr` publishes each phase's usage in the `USAGE` field of its report signature instead, and the review record copies it once it reads that field.

Claude Code deletes transcripts after `cleanupPeriodDays` (30 days by default); `setup` raises it to 365, so the records can be re-read from them.

## summary.json

Written once, when every row is ✅ or ⏭️. Durations are in seconds.

| Field | Content |
|---|---|
| `tasks` | Per task and stage: from the stage's first `launch` to its first `stage-done`. A `v=2` batch keys each task as `owner/repo#N` |
| `stages` | Per stage: `{ mean, median }` of those durations |
| `costPerMergedPr` | Total `costUsd` divided by the number of merged PRs, counting the last line per `sessionId`, otherwise the last per `name`, and each line with neither separately |
| `measures.mergedPrs` | PRs merged |
| `measures.implementSessions`, `measures.implementSessionsGoalMet` | Implement sessions, and those with at least one met `/goal` check |
| `measures.goalNotMetContinuations` | Unmet `/goal` checks, summed over implement sessions |
| `measures.refineToFirstMerge`, `measures.refineToLastMerge` | `{ mean, median }` per task, from the refine launch to its first and last merge |
| `measures.costPerSessionByStage`, `measures.cacheReadsPerSessionByStage` | Means per stage |
| `measures.compactionsPerImplementSession` | Mean |
| `measures.goalMetRateWithCompaction`, `measures.goalMetRateWithoutCompaction` | Share of implement sessions that met their goal, with and without a compaction |

Not computable from these files alone: task to dispatch, which needs each issue's creation time, and hours idle on a usage limit, which need the usage windows. The final roll call and the `batch-complete` event show the headline: merged PRs, the median from refine to last merge, and the cost per merged PR.
