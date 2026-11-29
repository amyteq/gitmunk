# How `dev-eval` measures

`/dev-eval <skill> [<source>] [since=YYYY-MM-DD]` runs [scripts/eval.mjs](../scripts/eval.mjs) once. The script does all reading and counting and prints one JSON result; the session only renders it. This document defines every input, measure, view, result field and baseline mapping, and the limits of each.

## Sources

| Argument | Source | Read |
|---|---|---|
| none | The current config dir: `CLAUDE_CONFIG_DIR`, else `~/.claude` | Its `projects/` transcripts |
| a path ending in `.zip` | A `/dev-export` archive | Its `manifest.json` and `metrics.jsonl` only |
| a value with one `@` | The config dir whose `claude auth status --json` reports that `email`, compared without letter case, among the dirs of `DEV_EVAL_ACCOUNTS`, else `DEV_BATCH_ACCOUNTS`, else the current config dir | That dir's `projects/` transcripts |
| any other value | That config dir, which must contain `projects/` | Its `projects/` transcripts |

`DEV_EVAL_ACCOUNTS` takes `dev-batch`'s account list format ([accounts.md](../../dev-batch/references/accounts.md)): a JSON array of paths or `{ "alias", "dir" }` objects, or comma-separated paths. Exactly one listed dir must report the email.

`<skill>` is a name of letters, digits, `.`, `_` and `-`, optionally prefixed by `<plugin>:`. `since=` keeps the records whose `endedAt` is on or after that UTC day, as `/dev-export since=` does.

Exit `2` is a usage error and exit `1` an archive guard (below), a local record that `/dev-export` or the archive reader refuses, or an unexpected failure; either prints one stderr line and no result.

### Local records

A local source goes through `dev-export`'s own extractor ([archive.md](../../dev-export/references/archive.md)): its transcript listing, line reader, `sessionFacts` and label parser, and `dev-batch`'s `summarizeTranscript`, read one transcript at a time. The records are the `metrics.jsonl` lines that `/dev-export all` (or `since=`) would write for that dir, `DEV_EXPORT_LABELS` included. `export.mjs` ends by running its command line, which writes an archive, so `dev-eval` loads its functions from its source without that last statement; nothing of the export runs. Each record is taken as its `metrics.jsonl` line reads back, so a value the extractor leaves out, such as a compaction's `post`, is absent as it is in the archive. As `/dev-export` does, a local record that fails archive.md's string shapes (`checkShape`), such as a branch name with a `+`, stops the run with exit `1`; so does one the archive reader below would refuse, such as a compaction trigger other than `auto` or `manual`, which `/dev-export` writes but its archive then fails. Both sources therefore always hold the same records.

### Archive records

Only `manifest.json` and `metrics.jsonl` are inflated, in memory; no entry is extracted to disk and other entries, such as `transcripts/`, are never inflated. The archive stops with exit `1` when:

- the file is not a zip;
- `format` is not `"dev-export"`, or `version` is not a positive integer or is above `1`;
- an entry name is outside the version 1 layout (`manifest.json`, `metrics.jsonl`, `report.md`, `transcripts/<uuid>.jsonl`, `transcripts/<uuid>/subagents/<file>.jsonl`) or appears twice;
- an entry is compressed with a method other than stored (0) or deflate (8), or its local header names another file or method than the central directory, or its data does not end before the next entry and the central directory;
- `manifest.json` is above 1 MiB or `metrics.jsonl` above 256 MiB uncompressed, by its header or while inflating;
- `metrics.jsonl` differs from the `bytes` or `sha256` that `manifest.json` `files` lists, or its line count differs from `sessions`;
- a record lacks archive.md's exact keys in order, has a value of another type, or fails its shapes: `sessionId` a UUID; `startedAt` and `endedAt` an ISO 8601 time or null; `tokens` exactly `{ input, output, cacheWrite, cacheRead }` and `goal` exactly `{ met, notMet }`, numbers; each compaction `{ at, trigger, pre }` (a time, `auto` or `manual`, a number) plus `post` (a number) when Claude Code recorded it, which it does only on some compactions; each permission exactly `{ decision, source, reasonCode, count }`; and every string `dev-export`'s `checkShape` allows.

An archive source starts no process and opens no connection.

## Attribution

A session counts for `<skill>` when its record's `skills` names it. A bare name matches `<skill>` and `<plugin>:<skill>`; a prefixed name matches only itself. A session that ran several skills counts for each of them.

## Measures

Each session measure comes from one record:

| Measure | From the record |
|---|---|
| `primaryTokens` | `tokens.input + tokens.cacheWrite + tokens.output` |
| `cacheRead` | `tokens.cacheRead` |
| `totalTokens` | `primaryTokens + cacheRead` |
| `costUsd` | `costUsd`; null when Claude Code recorded no cost |
| `activeSeconds` | `activeSeconds`: the gaps between API requests, each capped at 300 s |
| `wallSeconds` | `endedAt − startedAt`; null without both |
| `requests` | `requests` |
| `compactions` | The number of `compactions` entries |
| `goalNotMet` | `goal.notMet` |
| `rateLimits`, `apiErrors`, `denials` | The fields of the same name |
| `toolErrors` | The sum of the `toolErrors` counts (denied calls included) |
| `permissions` | The sum of the `permissions` counts: every permission decision, allowed or refused |

Each measure gives a statistic `{ n, sum, mean, median, p90, missing }`: `n` values that are not null, their `sum` and `mean`, the `median` (the mean of the two middle values for an even `n`), `p90` (the ⌈0.9 n⌉-th smallest value) and `missing`, the number of null values skipped. With `n` 0, `sum`, `mean`, `median` and `p90` are null.

## Session view

Every run has one, for the skill's sessions in the source:

| Field | Content |
|---|---|
| `sessions` | The sessions that ran the skill |
| `goalMetSessions` | Those with `goal.met > 0` |
| `goalCheckedSessions` | Those with `goal.met + goal.notMet > 0` |
| `measures` | One statistic per measure above |
| `baselines` | Only for `dev-batch`: BL-5 and BL-6, coordinator values (below) |

## Batch view

Only for `dev-batch` (or `dev-skills:dev-batch`) with a local source. It reads every directory `<owner>/<repo>/<key>/` under `${XDG_STATE_HOME:-~/.local/state}/dev-batch/` that holds `events.jsonl` ([ledger.md](../../dev-batch/references/ledger.md#local-state)), finished or not: its `settings.json` (`repo`, `login`), `events.jsonl`, `metrics.jsonl` (the batch's own session records, [metrics.md](../../dev-batch/references/metrics.md)) and whether `summary.json` exists. Lines that are not JSON objects are skipped. Only completed stages are measured: a task's stage counts from its first `launch` to its first `stage-done`, as `batchSummary` takes them, and a stage without `stage-done` is absent.

Per batch:

| Field | Content |
|---|---|
| `batch` | `<owner>/<repo>/<key>`, the folder below the state root |
| `repo` | `settings.json`'s `repo`, or null |
| `finished` | `summary.json` exists |
| `stages` | Per stage, in the order refine, implement, review, merge (others after) |
| `github` | GitHub facts of the batch's PRs, or null when a call failed |
| `githubError` | Null, or the failed call and the first line of its error |
| `summary` | The batch measures below |
| `baselines` | BL-1 to BL-12 with their current values |

Per stage:

| Field | Content |
|---|---|
| `tasks` | Per task: `elapsedSeconds` (first `launch` to first `stage-done`), `ownerWaitSeconds`, `workSeconds` (elapsed minus wait) and `ownerQuestions` |
| `time` | Statistics of `elapsedSeconds`, `ownerWaitSeconds` and `workSeconds` over the tasks |
| `sessions` | The batch's `metrics.jsonl` records of that stage, for tasks that completed it |
| `notInSource` | Those whose `sessionId` has no record in the source |
| `extraSessions` | Sessions beyond the first per task: relaunches and retries |
| `view` | The session view over those sessions' source records, joined by `sessionId` |
| `perTask` | Statistics over tasks of each task's sum of `primaryTokens`, `cacheRead`, `totalTokens` and `costUsd` (null costs skipped; a task without any source record or cost is missing) |

An owner wait starts at an `owner-question` or `authorization-missing` event of the task inside the stage's span and ends at the task's next `owner-reply`, `owner-edit` whose detail starts with `answered`, or `launch` event, else at the span's end. A question during an open wait belongs to that wait. `ownerQuestions` counts the waits.

GitHub facts come from the distinct `pr` numbers of the batch's `metrics.jsonl`, through `gh api` GET calls only: `repos/<repo>/pulls/<n>`, and every page of `repos/<repo>/issues/<n>/comments` and `repos/<repo>/pulls/<n>/reviews`. A report marker is the first line of a comment or review body, `<!-- dev-review-pr: RUN_ID round=R phase=P -->` ([reports.md](../../dev-review-pr/references/reports.md)), counted only from an `OWNER`, `MEMBER` or `COLLABORATOR` or from the batch's `login`, as `dev-batch` reads them. One failed call makes the batch's `github` null with `githubError`; every other measure stays.

| `github` field | Content |
|---|---|
| `prs` | Per PR: `number`, `task`, `reviewRounds` (distinct run id and round of markers with phase `review`, `closing-review` or `final-review`), `writerPhases` (distinct run id, round and phase of markers with phase `writer` or `closing-writer`), `openToMergeSeconds` (`merged_at − created_at`, null if unmerged) |
| `mergedPrs` | PRs with `merged_at` |
| `reviewRounds`, `writerPhases`, `openToMergeSeconds` | Statistics over merged PRs |
| `oneRoundPrs`, `oneRoundShare` | Merged PRs with exactly one review round, and their share |
| `rounds`, `reviewedPrs` | Review rounds over every PR, and the PRs with at least one |
| `reviewPrimaryTokensPerRound` | The review stage's `primaryTokens` sum divided by `rounds` |

`summary` is `dev-batch`'s `batchSummary` over `events.jsonl` and the batch's own `metrics.jsonl`, the figures `summary.json` holds for a finished batch: `mergedPrs`, `refineToFirstMerge` and `refineToLastMerge` (mean and median seconds from the refine launch to the task's first and last merge, with `n` tasks), `costPerMergedPr`, `implementSessions`, `implementSessionsGoalMet`, `goalNotMetContinuations`, `compactionsPerImplementSession`, `goalMetRateWithCompaction` and `goalMetRateWithoutCompaction`; plus `totalTokensPerMergedPr`, the `totalTokens` of those records divided by `mergedPrs`.

## Baselines

[baselines.json](baselines.json) holds BL-1 to BL-12, anonymised (owner decision OD-2 A): values only, no project, repository, session or person. Each comparison in a result is `{ id, source, measure, unit, baseline, current }`, with `current` converted to the baseline's unit (hours, million tokens) and null when the measure has no value. No other measure gets a baseline.

| ID | Source | Baseline | Compared with |
|---|---|---|---|
| BL-1 | S1 | Implement sessions with `goal.met > 0`: 19 of 42 (0.452) | Batch: `implementSessionsGoalMet` of `implementSessions` |
| BL-2 | S1 | Unmet `/goal` checks per implement session: 8.0 (336 over 42) | Batch: `goalNotMetContinuations / implementSessions` |
| BL-3 | S1 | Compactions per implement session: 1.21 (51 over 42) | Batch: `compactionsPerImplementSession` |
| BL-4 | S1 | Goal-met rate with and without a compaction: 0.536 (15 of 28), 0.333 (4 of 12) | Batch: the implement records with and without a compaction |
| BL-5 | S1 | `totalTokens` per session, million: implement 37.8 / 36.0 (42), review 39.2 / 35.5 (39), refine 14.3 / 11.4 (39), merge 10.0 / 9.5 (34); coordinator 232.3 / 206.7 (4) | Stages: each stage `view`'s `totalTokens` mean and median; coordinator: the session view of `dev-batch` |
| BL-6 | S1 | `costUsd` per session: implement 17.0 / 15.6 (42), review 15.8 / 14.0 (39), refine 8.9 / 6.8 (39), merge 3.9 / 3.8 (34); coordinator 50.6 / 47.7 (3) | As BL-5, with `costUsd` |
| BL-7 | S1 | Per merged PR, all sessions: 152.7 million tokens; 63.0 USD (36 PRs) | Batch: `totalTokensPerMergedPr`, `costPerMergedPr` |
| BL-8 | S1 | Refine launch to first merge 13.3 / 6.2 h, to last merge 17.3 / 10.8 h (27 issues) | Batch: `refineToFirstMerge`, `refineToLastMerge` |
| BL-9 | S1 | Per merged PR: 2.3 review rounds; 0.194 with one round (7 of 36); 1.33 writer phases (48 over 36) | Batch: `github.reviewRounds`, `oneRoundShare`, `writerPhases` |
| BL-10 | S1 | PR open to merged: 3.7 / 1.9 h (36 PRs) | Batch: `github.openToMergeSeconds` |
| BL-11 | S2 | `primaryTokens` per target, mean / median (n), and `cacheRead` mean: review per PR 563,987 / 478,085 (28), 30,044,738; refine per issue 206,904 / 181,050 (20), 5,697,866; merge per PR 139,018 / 134,103 (23), 6,088,230 | Stages review, refine and merge: `perTask` `primaryTokens` and `cacheRead` |
| BL-12 | S2 | Review `primaryTokens` per published review round: 181,513 (87 rounds over 28 PRs) | Batch: `github.reviewPrimaryTokensPerRound` |

S1 is a coordinator audit of 2026-11-07 07:40 to 2026-11-13 04:00 UTC: one private project's roadmap, run by a coordinator that preceded `dev-batch`, with 230 Claude sessions on two accounts, 27 issues and 36 merged PRs; tokens deduplicated by message id, subagents counted in their parent session. S2 is a token audit of 2026-11-23 07:00 to 2026-11-25 08:30 UTC: one account across several projects, usage attributed to a skill from its load to the next user input or skill load.

## Result

```json
{
  "skill": "dev-batch",
  "source": { "kind": "local", "via": "current", "account": null, "since": null, "records": 120 },
  "sessionView": { "sessions": 4, "goalMetSessions": 0, "goalCheckedSessions": 0, "measures": { "primaryTokens": { "n": 4, "sum": 0, "mean": 0, "median": 0, "p90": 0, "missing": 0 } }, "baselines": [] },
  "batchView": { "batches": [ { "batch": "example-org/example-repo/i1", "repo": "example-org/example-repo", "finished": true, "stages": {}, "github": {}, "githubError": null, "summary": {}, "baselines": [] } ] }
}
```

`source.kind` is `local` or `archive`; `via` is `current`, `path` or `email` for a local source, else null; `account` is the alias of the matched account for an email, else null; `records` counts the source's records after `since=`. `batchView` is null for an archive source or another skill. The command line rounds fractions to 4 decimals.

## Limits

These caveats go with every result:

- **Owner waits are approximate.** `activeSeconds` caps each gap between requests at 300 s, so long tool runs count at most 300 s and short owner waits stay inside it. A batch stage subtracts only the waits that `events.jsonl` records.
- **Attribution is per session, not per skill-load segment.** S2 attributed usage from each skill load to the next user input or skill load; a version 1 record has no per-request data, so `dev-eval` counts a whole session for every skill it ran, and the session view of a mixed session overcounts. Batch worker sessions run one skill each, so the stage view is unaffected.
- **S1's refine-to-merge times include issues refined well ahead of dispatch**, which makes BL-8 longer than a batch that refines just in time.
- **S1's per-PR totals (BL-7) include coordinator and writer sessions**; a batch's `costPerMergedPr` and `totalTokensPerMergedPr` include no coordinator session, because `dev-batch` v1 writes no coordinator record.
- **S1's review role (BL-5, BL-6) is the review session itself, without its writer sessions**, while a batch's review stage is the review session that runs its writer phases inside.
- **A batch "target" is a task**, which normally has one PR; BL-11 counts per PR or issue.
- **Codex reviewer phases are not counted.** They run with `--ephemeral` and leave no transcript; their usage appears only, rounded, in `dev-review-pr` report signatures, which this version does not parse.
- **A batch session counts only from the source's config dir.** Sessions that ran on another account, or that `since=` leaves out, count in `notInSource`.
- **An email resolves only against listed config dirs.** Nothing scans the home directory for config dirs.
- **`since=` bounds the read.** A local run without it reads every retained transcript once: time, not tokens.
- **A baseline comparison is not a controlled experiment.** The audits covered other projects, periods and skill versions.
- **The result stays local.** It can carry repository names, batch keys and PR numbers of private repositories; sharing it is the owner's decision.
