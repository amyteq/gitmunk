# The batch ledger

The ledger is one marker-delimited region in the batch's source: an issue or discussion body, or a comment. The loop rewrites only this region. It splices the region into a body fetched again just before each write, so every byte outside the region survives.

## Format

```markdown
<!-- dev-batch:ledger v=1 -->
### Batch ledger

Active coordinator: Claude · session er-i40c · Claude account A1 · model opus[1m] · effort xhigh

- Refine: native Claude · model opus · effort xhigh · Claude pool A1, A2 (selection pending)
- Implement: Codex · model CLI default · effort CLI default · profile build
- Review session: Claude · model opus · effort xhigh · Claude pool A2 (selection pending) · 10 rounds
- Reviewer: independent Claude · model sonnet · effort high
- Fixer: Codex · model CLI default · effort CLI default · profile fix
- Merge: Claude · model opus · effort xhigh · Claude pool A1, A2 (selection pending) · configured auto
- Claude usage cap 80% · review usage cap 70% · autocompact 200k · coordinator failover on

Batch: 🟢 running · cap 4 workers · merge auto · changed 2026-11-18 10:12 UTC
Owner authorization (2026-11-18 09:58 UTC, coordinator session `er-i40c`, owner's invocation `/dev-batch init src=40 merge=auto`): for every task in this ledger, …
Roll call: 3 tasks · ✅ 1 · 🔄 1 · 👤 1 · ❗ 0 events waiting
<!-- dev-batch:routing locator=er-i40c preferred-account=A1 -->

Status: 🆕 queued · ⏳ waiting on dependencies · 🔍 refining · 🛠️ implementing · 🔄 in review · 🔀 merging · ✅ merged · 👤 needs the owner · ⛔ blocked · ⏸️ on hold · ⏭️ removed

| # | Task | Deps | Batch | Status | PR · head | Session | Next |
|---|---|---|---|---|---|---|---|
| 1 | #41 Export tasks as CSV | — | B1 | ✅ | #52 · `4f2a9c1` | er-pr52m | — |
| 2 | #42 Import from CSV | #41 | B2 | 🔄 | #55 · `9b0e7d3` · round 2/10 · max reopens 1 | er-pr55 | — |
| 3 | #43 Bulk delete | — | B1 | 👤 | — | er-i43r | [decision on #43](<link>) |

<details><summary>Log, newest first</summary>

| Time (UTC) | Event |
|---|---|
| 11-18 10:05 | #42 review: er-pr55 on A1 |
| 11-18 09:40 | #43 refine: er-i43r on A1 |

</details>
<!-- /dev-batch:ledger -->
```

- **Active coordinator.** Pass `--coordinator claude` or `--coordinator codex` from the active invocation; without it the session and routing locator are `unknown`. For Claude, the helper identifies the session from its own records. The session is the name that the `claude agents --json --all` listing of `CLAUDE_CONFIG_DIR` gives `CLAUDE_CODE_SESSION_ID`, else the latest `agent-name` entry of that session’s transcript. Without either it shows as `unknown`. The account is the alias whose directory is `CLAUDE_CONFIG_DIR`, looked up in the batch pool, then the settings file’s `dev-batch.accounts`, then its `accounts`. A directory declared in none of them shows as `unknown` with a warning. Only a pool alias becomes the routing marker’s `preferred-account`, and each loop write follows the directory through pool changes. `--session-label <public-label>` and `--claude-account <public-alias>` (repeatable) are only cross-checks. Each value that differs from the records, or a label that no record confirms, adds one `coordinator-identity:` entry to the result’s `warnings`, and the records win. For Codex, the helper ignores the Claude variables, shows `--session-label` as the session and `--codex-profile <name>` as `profile <name>`, else `profile unknown`. `--codex-profile` without `--coordinator codex` exits 2 with `usage`, as does a repeated `--coordinator`, `--session-label`, `--codex-profile` or `--refine-owner`. Takeover also adds one `hand-written-coordinator-line:` warning for each line outside the region, in the text holding it, that starts after at most three spaces with `Coordinator:` or `**Coordinator:**`, or is a `Batch ledger` heading, and never edits it. Takeover checks its edited header before any local change, and a rebuild checks the same source read that it installs. The header needs exactly one Active coordinator line, at most one Refine line after it, and one routing marker after the `Batch:` line, each where the ledger parser reads it above the task table, and no other line that reads as one of them once its indentation and spacing are ignored. Only `--refine-owner` adds a Refine line to an Active coordinator header that has none; converting a legacy `Coordinator:` line writes the full stage summary, Refine line included. The loop's later writes keep an Active coordinator header's Refine line present or absent as the header has it. Takeover refreshes the existing usage-cap bullet in place. It verifies the rest of the header against the prior ledger, with one decision receipt and the new routing values. If not, if the source lacks the decision receipt that `ledger.last.md` has (never the pending `ledger.next.md`), or if `ledger.last.md` exists but cannot be read, takeover refuses `ledger-region` and changes nothing. Then, in one step under `lease.lock`, it re-reads the source and refuses `decision-deferred` if it differs from the read it checked, or `lease-held` if another takeover installed the batch first. Only then does it install a rebuild's files and take or displace the lease, retiring the old wake registration once the new lease is written (a join keeps the running loop's lease), and then it publishes. So a refused rebuild leaves no batch state, and its retry rebuilds again. No local lock covers GitHub: an edit after that re-read is refused `decision-deferred` at the publish, also when the node-ID lookup of a discussion body reads another body, or when the read after its write differs from the body it wrote; the locked step's local changes stand, and the owner runs takeover again. Use short public identifiers made of letters, digits, dots, underscores or hyphens. A handover records the successor’s name, account directory, model and effort. Takeover can retain the launched model and effort when the session’s listing entry matches the launch receipt in that account. A matching session transcript can supply a missing model from its main-thread assistant messages. Each field without public evidence reads `unknown`. At init the routing marker keeps the batch locator. A loop restart uses the locally recorded identity.
- **Stage arguments.** Each line describes the next launch using the batch’s saved settings. A native refinement worker runs Claude. Explicit coordinator-run refinement is identified separately. The review session runs Claude and launches independent reviewer and fixer phases. A Codex role shows the configured profile. `CLI default` means the batch supplies no override. The Claude pool lists configured candidates after role restrictions. Selection occurs at launch, subject to account availability and usage. Review subscriptions must meet both usage caps. The usage-cap bullet also shows the effective Claude autocompact window (`off` when disabled) and whether coordinator failover is `on` or `off`.
- **Batch line.** The loop state, maximum concurrent workers, merge setting or owner’s full hand-written merge clause, and last write time. With `account_order=pool`, the line includes `account order pool` after the merge clause and before the optional `changed` timestamp. A rebuild resolves `account_order` from its settings sources. The cap counts refine, implement, review and merge workers. The coordinator and the review session’s inner phases occupy no additional slots. Older `Coordinator:` and `cap N` headers remain readable. A hand-written merge clause stays visible alongside the configured merge policy. To clear it, replace the merge clause with exactly `merge auto` or `merge off`. Keep the loop state, worker cap, any account order field and any timestamp in place.
- A routing marker after the roll call retains the public batch locator and worker-account preference for a trusted rebuild, until the takeover records its own identity. A session whose own records name it can display a key-shaped name only when it matches that routing locator, or the generated batch locator when none is recorded. Key-shaped account aliases and profiles stay unknown. A rebuild needs fresh evidence for active identity, resolves its own stage arguments and requires the owner to restore authorization.
- The hidden `dev-batch:decisions` marker stores the active selection digest and keys receipts by a digest of the question permalink. Receipts can include the source digest, presentation state, asking stage and a direct reply digest or ordered interview row digests. Takeover rotates the selection and retains receipts, including the last observed content digest, confirmation of the exact evidence, pickup claim and retry state. Only `shown` acknowledges display. A reservation does not confirm publication. Each question adds a permanent entry to the public body (65,536 characters for issues and comments). If full, ask the owner to free space without removing receipts. The helper rereads the body before writing and verifies the marker afterward. Another host can overwrite changes between reads or after verification. Keep one writer active through takeover and reconcile uncertain writes.
- **Owner authorization line**: present only when the owner recorded it; the full template is in [prompts.md](prompts.md#authorization-line).
- **Roll call**: the count per status, and the judgment events waiting for the coordinator (❗).
- **Columns**: row order, the task issue and title, its dependencies, its Batch layer (with the issue's priority label, if any), Status, the PR and its short head with any observed review progress, the latest session, and Next (a wait reason or a decision link).
- **Log.** The active Log shows the newest 30 events, newest first. In a `v=1` ledger, the helper reads an unmarked `Log` in timestamp order. On the first rewrite it folds imported entries that fall outside the active window into **Earlier log**, including entries displaced by events from the takeover itself. Later writes roll the active window. If the timestamps give conflicting directions, the helper keeps the source intact and asks the owner to put the entries in timestamp order before retrying the import. A `Log, newest first` marker takes precedence over timestamps.
- Public summaries use display labels and stage arguments. Paths, native session IDs, credentials and appended instructions stay out of the summary. Editing the summary grants no authority and selects no worker. The loop regenerates it from local evidence.

On the tick that reads a new marked default in a trusted task PR comment, the Log records the choice and links its finding ID to the comment. One `review-default` event carries the choices newly observed in that comment. The pending and delivered events identify announcements by comment permalink and finding ID, including after the Log rolls over. When takeover rebuilds the state directory, the loop announces the marked defaults on active rows' PRs once more. The row continues without an owner reply.

A trusted report on the PR supplies the round. Its heading or the recorded launch for that run supplies the budget. A missing budget displays as `?`. The maximum includes settled and open findings in the reviewer ledger. An explicitly empty ledger gives 0. A run with no count evidence displays `unknown`. Writer dispositions carry the last reviewer counts forward. Continuing comments and signed formal reviews use the same measurements.

### Checking the 0.10.23 reader

The compatibility check uses the parser and fixtures from commit `f6f96b6ac29c11154b2bc03d1a6dc497e83c4d34`. From a shallow checkout, set `pinned_dev_skills` to the `plugins/dev-skills` directory from a saved copy of that revision with its locked dependencies installed. To prepare a copy from a checkout containing the commit, run the following commands. Use `npm ci --offline` when the locked packages are cached.

```sh
pinned_tree=$(mktemp -d)
git archive f6f96b6ac29c11154b2bc03d1a6dc497e83c4d34 plugins/dev-skills | tar -x -C "$pinned_tree"
pinned_dev_skills="$pinned_tree/plugins/dev-skills"
npm ci --prefix "$pinned_dev_skills"
```

From the proposed tree’s root, compare its `init` (`merge auto`) and `tick` (`merge off`) golden regions with the pinned fixtures. The check compares the literal lines outside the two extended summary lines, the loop, worker cap, merge setting, absence of `mergeClause` and every ordered row.

```sh
node plugins/dev-skills/skills/dev-batch/scripts/check-ledger-0.10.23.mjs "$pinned_dev_skills"
```

## Rows from several repositories (`v=2`)

A batch may take issues from other repositories than its source's. The region stays `v=1` while every row is in the source's repository. The first row of another repository, added by `init` or `add`, turns it into `v=2`, and a `v=2` region stays `v=2`.

```markdown
<!-- dev-batch:ledger v=2 -->
### Batch ledger

…
Owner authorization (…): for every task in this ledger in example-org/example-repo and example-org/example-lib, …
Roll call: 3 tasks · 🔄 1 · 🔍 1 · ⏳ 1 · ❗ 0 events waiting
Repositories: er example-org/example-repo (source) · el example-org/example-lib

…

| # | Task | Deps | Batch | Status | PR · head | Session | Next |
|---|---|---|---|---|---|---|---|
| 1 | example-org/example-repo#7 Export | — | B1 | 🔍 | — | er-i7r | — |
| 2 | example-org/example-lib#7 Parser | — | B1 | 🔄 | [example-org/example-lib#12](https://github.com/example-org/example-lib/issues/12) · `9b0e7d3` · round 1/10 · max reopens 0 | el-pr12 | — |
| 3 | example-org/example-lib#9 Lexer | example-org/example-repo#7 | B2 | ⏳ | — | — | — |
```

- **Row key**: a row is its repository and issue number, so `er#7` and `el#7` are two rows. Task and Deps cells hold `owner/repo#N`. A bare `#N` typed by the owner means the source's repository and an issue URL means its own; the loop writes both back as `owner/repo#N`.
- **PR · head** shows a PR in the row's own repository. In both ledger versions, `—` or an empty cell means no PR. The parser reads a leading `#N` or a leading link to `https://github.com/owner/repo/pull/N` or `https://github.com/owner/repo/issues/N`. Numbers above 9,007,199,254,740,991 are unreadable. The link label must be `#N` or `owner/repo#N` with the same number. Each repository named in the link must match the row's repository, ignoring case. Either form can carry a head as `` · `<head>` ``. The loop writes `#N` for source rows. For rows from another repository it writes `[owner/repo#N](https://github.com/owner/repo/issues/N)` because GitHub resolves a bare `#N` in the source repository. The next write converts older numeric PR cells on those rows to links.
- **Repositories line**: after the roll call, each repository's abbreviation and `owner/repo`, the source marked. Checkout paths never reach GitHub.
- **Names**: a stage session takes its row's repository's abbreviation (`el-i7r`, `el-pr12m`); the coordinator keeps the source's (`er-i40c`).
- **Active coordinator, stage arguments, batch line and roll call** are those of `v=1`: `cap N workers` counts the worker sessions of every repository together, and the roll call counts every row in one line.
- **Checkouts**: each repository other than the source's has its own checkout, recorded locally (`settings.json` `repos`). A row's sessions run in its repository's checkout, and a listed session binds to a row only when it runs there. A row whose repository has no recorded checkout, or whose checkout is gone, waits and raises one `checkout-missing` judgment; the other repositories' rows go on.
- **Dependencies** may name a row of any repository of the batch. One that is not a row counts as met, as in `v=1`.
- **Facts and trust** for active rows are read in each row's own repository, in one grouped query, with further reads for overflowing pages and the final label check before each launch. A failed dispatch fact read makes the tick GitHub-unavailable.
- **Authorization**: the line covers the repositories it names as `owner/repo`, Markdown emphasis, a code span or a link's text (inline or by reference) allowed, never in a URL (with or without a scheme, its query included), a link destination or inside a longer path. A line that names none covers only the source's repository, so a row of a repository the line does not name waits at 👤 "waiting for the owner's authorization", with one `authorization-missing` judgment, until the owner's own `config` names it ([prompts.md](prompts.md#authorization-line)).

## Extra columns

The task table may carry the owner's own columns besides the fixed ones, in `v=1` and `v=2` alike. The table is read by its header row's names, not by position. The fixed columns are `#`, `Task`, `Deps`, `Batch`, `Status`, `PR · head`, `Session` and `Next`: each exactly once, in that order, with `#` first. Every other header cell names an extra column, which may sit anywhere after `#`.

```markdown
| # | Task | Owner | Deps | Batch | Status | PR · head | Session | Next | Notes |
|---|---|---|---|---|---|---|---|---|---|
| 1 | #41 Export | design team | — | B1 | 🔍 | — | er-i41r | — | wait for the \| mockups |
```

- Extra cells belong to the owner. No decision reads them, and no write changes them: each rewrite keeps the header and each row's extra cells as the region read at that rewrite holds them, byte for byte with their padding, keyed by the row. An edit to an extra cell survives the next tick, and a reordered row carries its cells along.
- `add` gives a new row `—` in every extra column. `rm` and a row the owner deletes turn the row ⏭️ removed with the extra cells it had.
- `init` writes the fixed columns only. An older region it replaces stays, extra columns included, unchanged in its "Earlier task list" fold.
- An extra column the owner adds, renames or removes stays so at the next rewrite, with no judgment.
- Without an extra column after `Next`, `Next` takes the rest of the row, as it always has. With one after it, a row whose cell count differs from the header's is unreadable: it keeps its previous row, extra cells included, and raises a `ledger-unreadable-row` event.
- **Refused headers**: a header cell with no name, a name used twice, and a fixed column that is missing, doubled or out of order, including a table whose first row is not a header with `#` first and a region with no task table at all, which is never read as every row deleted. The loop treats such a table as a broken region: one `ledger-region` judgment naming the shape, nothing launched, nothing written, until the owner fixes the header. A `takeover` rebuild from it, `launch` and `config --authorization` refuse `ledger-region`. A `v=1` header that renamed or dropped a fixed column, which earlier versions ignored, is now refused this way.

### Adding an extra column

The owner adds a column in GitHub's editor of the source (the issue or discussion body, or the comment). The coordinator does so only when the owner's own message asks ([SKILL.md](../SKILL.md#authority)).

1. In the header row, add a cell anywhere after `#` without moving a fixed column. Its name must not be empty and must not be the name of another column, fixed or extra.
2. In the separator row below it, add a `---` cell at the same place.
3. In every row, add one cell at the same place: its text, or `—` when it is empty.
4. With the column after `Next`, every row needs exactly as many cells as the header. Without a column after `Next`, a missing cell would shift the cells after it, so count them anyway.

To rename an extra column, change its header cell only, to a name that follows step 1; the cells stay. To remove one, delete its header cell, its separator cell and its cell in every row.

The loop keeps each row's extra cells and never fills them, and a row `add` adds gets `—` in each extra column. A header that breaks step 1 or moves a fixed column is refused as [Refused headers](#extra-columns) says, and nothing is written until it is fixed.

## Status legend

| Status | Meaning | Set by |
|---|---|---|
| 🆕 queued | Waiting for a slot | `init`, `add`, the owner |
| ⏳ waiting | A dependency has yet to merge, or all dependencies are met and a retry is waiting to launch. To reset the attempt count, set the row to ⏸️ and then to 🆕 after the loop records the hold. | The loop |
| 🔍 refining | `/dev-refine-issue` session | The loop |
| 🛠️ implementing | `/goal` session | The loop |
| 🔄 in review | `/dev-review-pr` session, or waiting for checks or the merge lock | The loop |
| 🔀 merging | `/dev-merge` session, or a merge that stopped | The loop |
| ✅ merged | The PR is merged | The loop, from the fact |
| 👤 needs the owner | A question, `merge=off`, or no authorization line | The loop |
| ⛔ blocked | A judgment waits for the coordinator | The loop |
| ⏸️ on hold | Not dispatched; follow-ups start here | The owner, `add --hold` |
| ⏭️ removed | Out of the batch; a running session finishes | `rm`, the owner deleting the row |

A manual hold can show ⏸️ alone before the row has a recorded PR. When the row’s implementation worker reaches its checkpoint, the loop records the task PR selected by rule C1. If the current Codex attempt ended with a handoff and the task still has no PR, Next identifies the attempt for coordinator delivery. Once the PR · head cell names a PR, the loop shows its progress beside the hold.

- `🔄 ⏸️` while the issue and PR are open.
- `👤 ⏸️` while both are open and a trusted owner question on the issue waits for an answer. The question must be newer than the row's latest session start unless the row has no session record.
- `🔀 ⏸️` once the PR merges and the issue is still open.

While the row is held, new launches wait. When the issue is closed as completed and the recorded PR has merged, the row turns ✅. Its dependents can dispatch on that tick. If the recorded PR closed unmerged or the issue closed without meeting the completion rule, the held row keeps its last status.

The loop reads each active row’s recorded PR by number in the row’s repository for label checks and held progress, whoever opened the PR. If that PR cannot be resolved or its labels cannot be read conclusively, the loop reports `github-unavailable` and defers the tick for every row. Review and merge use the task PR selected by rule C1. Preserved PR rows use the separate inspection lookup described under [Owner edits that count](#owner-edits-that-count).

With `merge=off`, an approval-eligible row stays 👤 "waiting for merge authorization": the owner merges by hand (the row turns ✅ from the fact) or grants `config merge=auto`.

The exact GitHub label `hold` is independent of the manual Status hold. Next names each labelled issue and PR in its repository and retains the checkpoint text, including a pending coordinator handoff. Label-held rows are polled even before they have a PR. Clearing one label removes that item’s reason. Once all reasons clear, the loop checks the current stage, dependencies, authorization, capacity and merge lock again.

## Dispatch order

When a slot frees, the loop takes the dispatchable row whose issue has the highest priority, then the lowest Batch, then the earliest row. This holds for every stage's launch; a running session is never stopped for a higher-priority row. A stage that needs a full named slot (`slots`, [SKILL.md](../SKILL.md#usage-and-the-ask-round)) waits as at the cap, and the loop goes on to the next row in this order.

The priority comes from the issue's labels at every tick: `P0`–`P9`, `priority:P1`, `priority/high`, `high priority` and similar. `critical` or `urgent` is P0, `high` P1, `medium` or `normal` P2 and `low` P3. Several labels take the highest, and a bare `high` or `low` is not a priority. An issue without one ranks as P2. A labelled priority shows in the Batch cell (`B2 · P0`); change it on the issue, because the loop overwrites the cell.

A row is dispatchable when every dependency that is a row of this ledger is merged; a dependency outside the ledger counts as met. Batch is a priority among rows of equal issue priority, not a barrier: a B2 row whose dependencies are merged can start while an unrelated B1 row is still in review. Strict order comes from adding a dependency or putting rows on ⏸️ hold.

## Owner edits that count

The loop reads the region at every tick. The owner and the workers usually share one GitHub login, so it recognises an owner edit by what changed, not by who changed it.

- **Row order**, **Deps** and **Batch**.
- **⏸️ holds any row**, alone or beside its progress emoji. Deleting only the ⏸️ beside a progress emoji does not release the row. The loop puts it back at the next write.
- **👤 or ⛔ back to 🆕** on a row without a hold means answered or unblocked. A question asked after the last ledger edit stays open even if its stage is complete. The loop checks the edit time it read at the start of the tick. It uses the source’s `updated_at` for an issue or issue comment and `lastEditedAt` for a discussion or discussion comment. A new comment or label on the ledger’s issue can also advance `updated_at`. If a later change hides the order before the loop sees the question, the loop dismisses it as before. The same rule applies when the times fall in the same second or GitHub gives no edit time.

  A late question puts a waiting row in 👤 with the link in Next, even without a worker record. While an unheld 👤 row links a question, including one raised during normal progress, each tick searches the checkout for the next stage’s worker (merge during checks, refine after `owner` or `not-ready`). The loop adopts a working or blocked worker that started by the question time and shows it in Session. If a late question interrupts a proposed launch outside merge, a later start also qualifies up to the first apparent reply, which could be the worker’s comment. The loop checks again before launch. When the coordinator handles refinement, the search for the asker skips native refiners. Under native refinement, that search can adopt an idle refiner. For a new refinement, the loop adopts a listed native refiner that is working or blocked, except one listed as `working` with `status: idle`. It leaves the idle refiner at its prompt and proceeds with the request or launch. A new verdict from the idle refiner after dispatch still counts. If the loop adopts a refiner before requesting coordinator refinement, it keeps the request and any answered question while that refiner runs or waits for input. An explicit answer pickup keeps the previous verdict as its baseline. For a queued refinement, a missing verdict or one older than the refiner’s listed start leaves the coordinator’s baseline intact. The refiner’s own verdict counts unless 🆕 set it aside. If the adopted refiner ends without a new verdict and refinement is still needed, the coordinator gets one request. A delay before implementation or review cannot reopen the answered question. A new question can still take the row back to 👤. An ended worker can identify the interview stage only if no recorded worker of the row started later and was working when the question appeared. Without a record or match, the loop saves its next-stage guess only after listings recover. A ready verdict settles an earlier question unless the latest record is a refiner or, without a task PR, the listing shows an unrecorded native refiner that started by the question time. A working refiner found with the late question keeps the row in 🔍 until it finishes or reaches its prompt. If the listing recovers when the row is already 👤, the row stays 👤 and the interview names the `refine` stage.

  If merge is next, a listing is unreadable and no recorded worker of the row was working when the question appeared, other merges in that repository wait for readable listings or the owner’s answer. A hold keeps the question link while the worker is unseen, even if a comment looks like a reply. If an account lists an unrecorded merge worker for the row’s PR as `working` or `blocked` and it started by the time of the linked question, the link survives recovery and release. This also applies when the hold and recovery coincide. If no unrecorded merge worker for that PR is listed as `working` or `blocked`, an ended one that started by the question time can keep the link. It cannot do so if Next already says `owner replied` or a recorded worker of the row started later and was working when the question appeared. In either case, the interview uses `merge` unless a stage was already saved. On release the loop reports the apparent reply once without adopting the ended worker. Even if a listing is still unreadable, it reports a reply to the same question again on release only when a new reply was posted after the last report. Removing the last `hold` label from the issue or PR reports a new reply once, just as releasing ⏸️ does. A later start cannot reopen an answered question. If the comment was your answer, use 🆕 to release the hold and 🆕 again if the unheld row still shows 👤. A merge worker listed as `working` or `blocked` for the row’s PR takes the next free lock before any new merge, even after an answer, during checks or with automatic merging off.

  The loop rechecks GitHub and redoes only the missing step. The next launch starts at attempt 1 even if the row waits for a dependency first. If a refiner is still running when 🆕 queues the row, it keeps its name and counts as attempt 1 of 2. A retry gets the next free name. If a refine verdict stopped the row, the loop refines again with the answer. On an open issue without a task PR, 🆕 also continues refinement if Session names a [relaunched refiner](prompts.md#stages) with only its old verdict.

  The verdict rule applies whenever 🆕 queues the row, including on release from ⏸️. A release back to 👤 keeps the question open. On the first tick that sees the reset, the loop saves the key of the current `owner` or `not-ready` verdict only if it is no newer than the ledger edit above. A tie or missing edit time counts as an earlier verdict. The loop uses that key as `launchVerdict` for a live refiner, whether it adopted the refiner before 🆕 or adopts it for the new refinement on that tick or later. A verdict posted after 🆕 counts for an adopted refiner even if it arrived before the first tick. This also applies when the loop adopts the refiner before requesting coordinator refinement. If no refiner is still running, a `not-ready` verdict newer than the ledger edit blocks the row on that first tick, even when paused. A question posted after that edit takes precedence. A refiner listed as `working` or `blocked` in the checkout counts as running even without a record. An unreadable account alone does not delay the verdict. The reset never sets aside `ready`. Adoption without a reset sets no `launchVerdict`.
- **🆕 releases any held row** (`⏸️`, `🔄 ⏸️`, `👤 ⏸️` or `🔀 ⏸️`). Follow-ups added with `add --hold` start on hold. After release the normal dispatch rules apply again, including any remaining GitHub `hold` label.
- **Deleting a row**: the same as `rm`; a running session finishes.
- **Editing or deleting the authorization line**: nothing new launches until it is restored or the owner runs `config` again.
- **Extra columns and their cells** ([Extra columns](#extra-columns)): the exception to the overwrite rule below. The loop keeps them as the owner leaves them and never decides from them.

A ⛔ stalled row that the owner sets back to 🆕 while its session is still working stalls again at once. Stop that session first, or wait for it to end.

The loop owns Status for every other transition, and PR · head, Session and Next. Any other change inside the region, by anyone, is overwritten by the next write; `/dev-merge` editing ledger rows of a tracker is one such change. Text outside the region is never touched.

In a `v=1` Task cell, a bare issue number refers to the source repository. A GitHub issue URL must name that repository, and a numeric Markdown link label must match its destination. A PR or foreign issue triggers a row-specific inspection message. The helper keeps the previous row when available. On rebuild it preserves the original line in place, including extra cells, and lists the reason in the ledger and in `status`. The loop reads the labels of an identifiable PR in the source repository and adds any hold to its inspection note. If that lookup fails, the note keeps the last observed hold and the batch continues. Clearing the label leaves the original row available for inspection. Only issue tasks enter stage launches. When `add` converts a ledger to `v=2`, preserved rows keep their inspection notes.

For hand-resumed work, C1 rechecks the recorded PR on every tick. Candidates must belong to the signed-in login and target the row's repository. C1 keeps an open or merged PR if GitHub lists it as closing the issue or its cross-reference has `willCloseTarget: true`. A PR that only mentions the issue qualifies only when no closing PR takes precedence and the PR was opened at or after the start of the row's first implement session. If a body edit leaves only a mention that fails this test and no other PR qualifies, the loop clears the unheld row's PR · head cell to `—`. If the PR should close the issue, add `Closes #41` to its body for issue `#41` and verify the link before resuming. The loop owns the PR cell. Hand-resuming a session grants no authority to launch, replace or merge.

When a qualifying PR merges but only mentions the open issue, an unheld row shows 🔀 with Next `merged; waiting for the issue to close`. Its dependents still wait and the batch stays open. Once the issue closes as completed (or with no reason), a merged PR by the signed-in login in the row's repository takes precedence if GitHub lists it in `closedByPullRequestsReferences`. If that list contains no merged PR from any account, a merged recorded PR that C1 still keeps counts even if it only mentions the issue. Either match turns the row ✅ and releases its dependents in the same tick, even after an earlier ⛔ `issue-closed`. All other closed issues stop at ⛔ `issue-closed` (C30), including issues closed as not planned or duplicate and those with only another account's merged PR in the list. Releasing a held row with 🆕 reapplies C1 before the next launch.

A hand edit from GitHub's web editor is read tolerantly: CRLF line endings, extra spaces, a missing pipe and reordered rows are fine. A row whose Task cell or Status emoji cannot be read, or whose cell count is wrong while an extra column follows `Next`, keeps its previous value and raises a `ledger-unreadable-row` event; it is never dropped.

An unreadable PR cell raises a `ledger-unreadable-row` event that identifies the row and quotes the cell. In either ledger version, the parser keeps the PR and head from the same task in the previous copy, even if the row moved. When the previous copy has no PR for that task, the loop writes `—`.

## Writes

- The loop writes the region only when its content changes, and `changed` records that time. Each edit fires `issues: edited` or `discussion: edited` workflows, so there is no heartbeat write; the loop's liveness is its local lease.
- Just before writing, the loop fetches the body again. If the region changed since the tick read it, the write is skipped and the next tick applies the owner's edit on top of the decided rows. GitHub has no conditional write, so a concurrent edit within about a second can still be lost.
- `init` writes one region. A task list or an older ledger it replaces is kept unchanged, extra columns included, folded under `<details>` with the summary "Earlier task list", directly after the region. Otherwise the region is appended. No other text changes.
- When the source's author is not `OWNER`, `MEMBER` or `COLLABORATOR`, the ledger goes in a new comment by the signed-in account, and that comment becomes the batch's source.

## Local state

Each batch has a state directory, `${XDG_STATE_HOME:-~/.local/state}/dev-batch/<owner>/<repo>/<key>/`, where `<key>` is `i<N>` (issue), `d<N>` (discussion) or `c<commentId>`. The accounts on one machine share it. Do not commit or publish anything from it.

| File | What it is for |
|---|---|
| `codex/<attempt-id>.json` | Local process identity, row, worktree, native thread ID when emitted, last activity and terminal status of one Codex implement attempt. The helper records each exit in its own journal |
| `worktrees/<owner>/<repo>/<issue>/` | The Codex worktree shared by attempts of that issue in this batch |
| `settings.json` | The resolved settings plus `repo`, `src`, `login`, `abbr`, `authorization`, `extra`, `paused`, each setting's source and `cwd`, the checkout (`git rev-parse --show-toplevel`) that the loop and every `claude` call run in. A `v=2` batch adds `repos`, `{ "<owner/repo>": { "cwd": "<absolute dir>", "abbr": "el" } }` for each repository other than the source's. Its presence makes the directory a batch |
| `coordinator.json` | The batch locator for `session=` lookup (after a takeover, the session’s own name), the preferred worker account (a pool alias only) and its metered status |
| `coordinator-display.json` | The coordinator identity from the session’s own records or the handover, and the refinement owner. A Claude account’s local directory binds it to its current pool alias, else to the settings-file alias stored at init or takeover (`account`, never a pool alias), unless the pool now gives that alias to another directory, else `unknown`. A Claude identity keeps the recorded model and effort and, for a handover, the local launch ID used to identify the successor. A Codex identity keeps its profile. A running loop reads this record when preparing the summary |
| `wake-binding.json` | Optional local Codex coordinator thread ID, checkout, host and owning Unix socket. Handover, takeover and opt-out invalidate it |
| `wake.lock`, `wake-attempt.json` | Kernel lock across timer calls and registration changes, and the last attempt's start time, submission state and receipt. An uncertain attempt survives a restart or change of coordinator |
| `loop-generation.json` | Most recent loop's lease nonce. The timer uses it to identify a missing-loop judgment already pending or delivered for that outage |
| `ledger.last.md` | The last region written to GitHub, with each verified takeover or owner-decision save recording its published header and receipt alongside the existing task rows, or the full published region if the file is missing. |
| `ledger.next.md` | Decided changes whose GitHub write was skipped or failed. While it is pending, the next tick writes it |
| `ledger.seen.md` | The region that `ledger.next.md` was decided from. Owner edits are compared with it, so each applies once |
| `sessions.json` | Each session record includes the name, stage, issue, PR, attempt, account alias, IDs, start, end, when it last left `working` (`idleAt`), and state. Adopted sessions keep the adoption time in `startedAt` and the account’s start time in `listedStart` when available. The loop uses `listedStart` when available, otherwise `startedAt`, to decide when a worker could have asked a question and whether a comment came while it was running. `workSpans` records intervals of main-chain activity after an idle observation, including work seen on the first `stopped` or `failed` listing, as pairs of timestamps in milliseconds since the Unix epoch. A tick that sees the session working clears them. A temporary `reviewStop` records a stop for a review result so an interrupted tick can retry the announcement if the review still requires it. The loop keeps `reviewStop` while the reviewer is working or waiting for input, or its state is unknown. A stalled row keeps its original reason at a prompt. A later approval alone cannot release the stall. The reviewer’s `announcedReview` holds the URL of the last report announced as `blocked` or `budget-exhausted` once the judgment is queued and the blocked row is staged. A 🆕 dismisses that report while this reviewer is the row’s latest. When 🆕 answers the question shown in Next, the loop stores its URL in `resetQuestion` on every record of the row so a later `hold` label or ⏸️ cannot reopen it. Other resets update only that reviewer and records that already have `resetQuestion`, storing the latest question URL or `null` if there is none. A worker adopted from 🆕 or ⏳ records an existing question URL unless the question is late. A session adopted with an open question stores `null` in `resetQuestion`. The question can date from the exact time of its listed start. For a refiner at its prompt with `resetQuestion: null`, the loop also checks the verdict against that start when available. For a late question, existing records keep their previous value or gain `null` if the field was absent. The loop applies this exception on every tick while the row is 🆕 or ⏳ or waits for checks, the merge lock or authorization. If a coordinator refinement ends in one of these waits, the loop also updates the row’s existing `resetQuestion` fields with the URL of the question recorded for that refinement, provided it is still the latest question. When 🆕 becomes ⏳, the loop sets `requeued: true` on the record named in Session so the old attempts stay out of the new count. Native refine launches also save `launchVerdict`, the key of the verdict at launch or `null` if none existed. Adopted sessions and older records omit `launchVerdict` unless 🆕 saved an `owner` or `not-ready` verdict for a live refiner. In a `v=2` batch each record also names its row's `repo`. A record without it belongs to the source repository |
| `loop.json` | Failed GitHub ticks and launches, cooling accounts, hourly login checks, `resetVerdicts` keyed by repository and issue until dispatch, and `failedMerges` for merge launches that reported an error but may have started. Each entry names the row, PR, session, account and launch time |
| `events.jsonl` | Every event ([metrics.md](metrics.md#eventsjsonl)) |
| `pending/` | Judgments not yet delivered to the coordinator |
| `delivered/` | Judgments that `wait` already handed over. They are the recovery source when a coordinator ended before handling them |
| `metrics.jsonl` | One record per finished session ([metrics.md](metrics.md#metricsjsonl)) |
| `summary.json` | Written when the batch completes; its presence marks the batch inactive |
| `lease.json` | The loop's lease: pid, host, account alias, coordinator and start time |
| `loop.log` | The loop's output, one JSON line per tick |

The repository-wide `<owner>/<repo>/merge.lock` admits one merge session at a time across every batch of that repository ([prompts.md](prompts.md#stages)). The loop checks the repository’s checkout for a merge worker for the task PR. If the issue closes or the PR loses its closing link and no task PR is selected, the loop uses the PR number still on the row. An unrecorded worker holds the lock while an account lists it as `working` or `blocked` for the row’s PR in that checkout, even on hold or after approval lapses. The loop releases the lock as soon as it sees the PR merge. If the row holding the lock has a PR but no live, unseen or listed merge worker of its own, the loop moves the lock to another row in the same batch and repository whose merge worker is listed as `working` or `blocked`. That row keeps the lock even if checks or a hold delay adoption. A takeover record that names no account stops holding the lock once its row is ✅ or deleted. A recorded merge on an unreadable account still keeps the lock.

A row holding the lock can have merge workers its current stage does not watch. These include unrecorded workers the loop has yet to adopt and recorded workers while the row is on ⏸️ or back in review. After adoptions, the loop checks these workers on readable accounts. It queues `session-blocked` immediately for a worker waiting for input, otherwise `stall` once the lock has named the row for four hours. A failed stop at a usage limit leaves the lock time unchanged. The loop reports each worker once across these two judgments. Both the loop and `B launch` skip names in these reports when launching a merge. The row’s own stage still reports the worker it watches, even while the batch is paused.

A listed merge worker can also have no matching row or remembered launch. While an account lists it as `working` or `blocked` in this checkout, even a retry under the row’s own lock waits. The listing alone creates no lock. The loop takes the PR number from the session name and checks it once per tick. A failed read keeps the wait. The first tick that sees the worker end or its PR merge can start the next merge. A listing in another checkout has no effect. The loop reports a blocked worker immediately or a working one after four hours from its listed start, once across both judgments, naming a waiting task.

After a launch error, both the loop and `B launch` keep the lock and remember the merge if Claude may have started. The loop searches for the worker by name. For the same row and PR, the search begins with the latest remembered launch whose worker is listed as `working` or `blocked` in this checkout. With an open owner question, the search excludes remembered launches whose workers started after the question. If none qualifies, the search begins with the name for the row’s attempt number. Adoption keeps the row’s attempt number. A confirmed failure to start releases a fresh lock or restores the earlier lock time for the same issue. The batch gives its own missing worker two minutes from launch to appear in the checkout. A listing in another checkout does not count. A listing that shows the worker ended clears the wait immediately. The repository keeps waiting while the account is unreadable or lists the worker as `working` or `blocked` in the checkout, even after another PR of the task merges.

The wait also ends when the loop sees the remembered PR merge, a later merge starts for that row or the account leaves the batch. Adopting a worker that started before the remembered launch does not count as a later merge. The loop uses the worker’s listed start time when available and the adoption time otherwise. The loop checks the remembered PR separately once per tick if the row no longer supplies it, even after deletion. A failed PR read keeps the wait and other rows still advance.

When another PR of the task merges, a recorded merge worker with an account keeps the lock until it ends or its own PR merges. This applies while the issue stays open, while the row is on ⏸️ and after it reaches ✅. The loop checks that PR separately when the row no longer supplies it. A failed read leaves the lock in place. The loop still stops idle workers. If the recorded worker’s account is unreadable after another task PR merges or the row finishes, the loop queues `session-unknown` once. A later `session-blocked` or `stall` can still follow. The judgments in `pending/` and `delivered/` are the only record of these reports. Deleting a judgment can let the loop report that worker again. After row deletion, the loop needs a readable account to confirm that the recorded worker has ended, even if its PR has merged.

A finished row (✅, ⏭️ or deleted) can still have a remembered merge, for example when a different PR closed the issue. It keeps its lock or takes over a released lock in the same tick, even on the batch’s last tick. The oldest such entry in `failedMerges` takes precedence. If no such entry is waiting, a finished row’s recorded merge can take a free or released lock in the same repository. Its worker must have an account and may still be running. A confirmed merge of its own PR rules it out. The loop replaces the lock under `merge.lock.guard` without leaving it free between holders.

After deletion or loss of the PR number, any unrecorded merge worker listed as `working` or `blocked` in that checkout keeps the existing lock, even for another PR. This includes a worker still listed after its PR merges. An unrelated listing alone cannot take a free lock.

At the end of each tick the batch gives back its lock if none of its merges in that repository may still be running. After stopping idle workers, the loop checks whether a finished row still needs its lock. For both active and finished rows, it checks the repository for remembered, listed or possibly unseen merges and for recorded merge workers on active rows still `working`, `blocked`, `unknown` or `limited`. A waiting finished row has first claim on a released lock as above. Otherwise, when the current holder has no merge of its own that may still run, the lock passes directly to the row with a recorded or remembered merge. This also corrects a lock left on a stopped retry, even while paused or when the running worker’s account is unreadable. A possible unseen merge alone leaves a waiting retry’s lock in place. When a finished row releases its lock and no recorded or remembered merge needs it, a listed or possibly unseen merge can take it. A recorded worker on an active row can neither take nor keep a lock once the loop confirms its own PR merged, even if the issue stays open. A pause, a lack of free accounts or a failed start alone cannot reserve the lock. If the guard is busy the loop checks again next tick. Another batch may merge before the row claims the lock again.

Another batch can reclaim the lock only after the holder’s loop stops and every merge it recorded or remembers for the locked issue has ended. The lock stays if the batch cannot read the worker’s account, `sessions.json` or `loop.json`. A missing worker has two minutes from launch to appear in the listing. In a `v=2` batch each row takes its own repository’s lock, shared with batches whose source is in that repository. The lock records the batch’s source repository as `home`. Merges in different repositories can run side by side. The `merge.lock.guard` file exists only while a batch changes the lock. An unreadable `merge.lock`, or a `merge.lock.guard` a crash left behind, keeps every merge waiting until it is deleted by hand.

A session record's `state` is `working`, `done`, `blocked` (needs input), `limited` (blocked on a usage limit or idle after a completed usage-limit grace turn, see [accounts.md](accounts.md#usage-limits)), `stopped`, `failed`, or `unknown`. A session is `unknown` when its account cannot be read or it ran on another machine; the loop never stops or relaunches over it. A limited record keeps its retry mark through the stop so its stage relaunches at the same attempt. The `grace` mark also identifies an interrupted input wait. A listing of actual work clears the mark when the transcript no longer shows a grace stop. The worker’s saved account deadline continues through its reset. A crash between recording a worker and launching it leaves a record without a session ID. Its stage also relaunches at the same attempt. A record the loop or `launch` created keeps the `effort` and `autocompact` it launched with.
