# Review and disposition reports

Write the prose, headings and table labels in the language of the PR body; the English placeholders below only instruct the agent. Keep the `Base:`, `Reviewed head:`, `Ledger:` and `Verdict:` labels in English exactly as shown, because the batch and merge helpers parse them, and keep markers, IDs, phase/status tokens and CLI metadata unchanged.

Use these formats as Markdown comments. Replace placeholders with observed facts; omit no-findings rows rather than inventing findings. Empty tables may be replaced by "No new findings" / "No fixes required" plus the ledger summary. Escape pipes inside table cells. Link exact file lines at the reviewed commit, tests, and prior comments. Include the run/round/phase marker to reconcile uncertain publication.

Do not repeat the PR URL — the comment already lives on the PR. Write each SHA as a short hash linked to its exact full-SHA commit URL, and carry every other reference on descriptive link text; no bare URLs in comment prose. Both signatures are defined in [Signature fields](#signature-fields).

Write every published comment as **soft-wrapped Markdown**: one paragraph, list item or table row per line, with no hard line breaks inside a paragraph. GitHub wraps to the reader's viewport, so a hard-wrapped paragraph renders ragged at every other width.

## Before publishing: the publication check

Leave a blank line before any `---`. Without it the preceding paragraph parses as a setext H2 and renders as a heading, which is how a signature separator silently turns the line above it bold.

That rule does not enforce itself, so check it. Both skills share one checker at the plugin root. Write the Markdown body with the host's file tool (Claude Code `Write` or `Edit`, Codex `apply_patch`) at a literal path in the run's private scratch directory, never through a shell heredoc or `echo`; a host without a file tool writes that literal file as before. A script the coordinator will execute is not such a draft and keeps the shell route and its normal checks. Then run the checker as its own Bash call naming that literal path, against the exact payload about to be published, and call `gh` only on exit `0`:

```sh
node "${CLAUDE_PLUGIN_ROOT}/scripts/check-publication.mjs" --body-file "/absolute/path/to/body.md"
node "${CLAUDE_PLUGIN_ROOT}/scripts/check-publication.mjs" --review-json "/absolute/path/to/review.json"
```

`CLAUDE_PLUGIN_ROOT` is the plugin root named in [SKILL.md](../SKILL.md). Run it with Node.js 20+ after installing the plugin's locked dependencies with `npm ci --prefix "${CLAUDE_PLUGIN_ROOT}"`. The checker takes exactly one payload: `--body-file` for the Markdown bound to `gh --body-file`, and `--review-json` for the reviews-API JSON input whose `body` field carries the signed report. A bare path is still accepted as `--body-file`. It prints one `file:line` per offending separator — `file#body:line` for the JSON form — and exits `1`; on a clean payload it prints nothing and exits `0`. Usage, read and parse errors exit `2` and must block publication exactly as a finding does, because a check that did not run is not a check that passed. It preserves original line numbers for LF, CRLF and CR inputs and never modifies the payload.

The rule itself lives in `${CLAUDE_PLUGIN_ROOT}/scripts/check-separators.mjs` and uses the plugin's Markdown parser (`mdast-util-from-markdown`) to exclude code blocks, including fences nested in lists or quotes, tabs, mixed indentation, wider delimiters and unclosed fences. It does not approximate container or fence state. The rule (`check-separators.test.mjs`) and entry-point (`check-publication.test.mjs`) regression tests beside them include the tab-indented list-fence AC2 failure and run through `npm test` in the plugin root.

Outside parsed code blocks, the established publication rule remains deliberately stricter than the rendering defect: `---`, `***`, `___`, longer or spaced runs, with up to three leading spaces measured from column zero, require a blank preceding line. A first-line separator is allowed; a space/tab-only line is blank. Separators after lists, tables or closing fences are checked even when they render as `<hr>`. Widening the transports this check covers did not widen the rule it enforces. This command is for assembled comments; a file with YAML frontmatter will flag its closing delimiter.

The existing policy does not cover quoted separators (`> ---`), list-relative separators indented more than three spaces from column zero, or short setext underlines (`-` / `--`). Those remain a reader's responsibility; parsing code blocks does not expand the separator rule.

Check the **assembled** body, never the template. Both templates below are correct as written, and the Writer template already carries its blank line before the signature separator. A body still fails when the coordinator inserts sections the template does not show — a `Validation:` block, or the scope proposals [SKILL.md](../SKILL.md) asks for — between the findings table and the signature, and the template's blank line does not survive that assembly.

The requirement follows the Markdown, not the transport. The terminal formal approval never reaches `--body-file`: it serialises the signed full-review Markdown into the `body` field of the reviews-API JSON input described in [GitHub publication](agents.md#github-publication). Pass that payload to `--review-json`, which checks the stored Markdown rather than the escaped text, because JSON escaping collapses every newline into `\n` and hides the defect from anything reading the payload, while GitHub renders the stored Markdown exactly as it renders a comment.

## Severity

Use this rubric for the review loop: a coverage, consistency or decision gap is material, and therefore P0/P1, when it matches a P0 or P1 row below.

| Level | Meaning | Blocks approval |
|---|---|---|
| **P0** | Irreversible harm or an action outside authority on a realistic path: permanent data loss, an exposed secret, a write to the wrong repository or branch, a merge, force-push or destructive operation, an auth/RLS bypass | Yes |
| **P1** | On a realistic path: a wrong authorized write, human data loss that needs manual recovery, or a listed acceptance case that fails. Also: a required test or check fails at the exact head; a fixed P0/P1 has no regression test; a listed AC case whose only test is missing or cannot fail | Yes |
| **P2** | Recoverable wrong output, such as a duplicate comment, over-reporting or a misleading message; a missing edge-case test | No. It is recorded `residual` when a closing full review leaves no valid P0/P1 or `requirement-gap` open, or when a verification-only review first raises it ([routing](../SKILL.md#findings-and-dispositions)); otherwise, while still `open` after a numbered round's review, it starts that round's writer phase, which dispositions it; once `residual`, it reaches a writer only after new evidence reopens it |
| **P3** | Crafted or improbable input, precision, naming, wording | No. It is recorded `residual` when only P3s are open and nothing is pending after a numbered round's adjudication, when a closing full review leaves no valid P0/P1 or `requirement-gap` open, or when a verification-only review first raises it; otherwise, while still `open`, it goes to the writer phase that a P0, P1 or P2 starts in a numbered round; once `residual`, it reaches a writer only after new evidence reopens it |

- A P0/P1 defect states actor → steps → harm on a realistic path; without one it is capped at P3. The evidence P1s — a failing required check, a missing regression test, an unevidenced AC case — cite the check output or the AC case instead; for a change with no executable surface, a recorded walkthrough of the case is its test.
- Test code is evidence, not product: raise no finding on its quality, structure, naming or duplication beyond the test rows above.
- A shape outside the task's closed case list that ends in a stop is fail-closed behaviour, not a finding.
- A merge conflict with the base is a blocking gate routed to the writer, not a severity.

Use `requirement-gap` in the finding column when the approved AC leaves the required ordering unspecified. Give the gap a dash in Priority. Assign each independently evidenced defect its own ID and priority under the rubric. Show both orderings and the owner question under the gap ID, as in the [reviewer packet](agents.md#handoff-packet-both-roles).

### Residual after a clean delta

In round 4 of 10, a delta review verifies the fix for F009, the last open finding. It leaves no open or pending work and no valid P0/P1, so it would end the loop, and the round's step 2 runs the closing full review of that same base/head. That review raises one new P2, F011, a missing test for an empty list, and no P0/P1 or `requirement-gap`. The coordinator records F011 `residual` under the [routing rules](../SKILL.md#findings-and-dispositions) and goes to the terminal approval check. No writer phase starts after that review. Step 3 then publishes one round 4 report, which also records the delta's settlement of F009:

```markdown
<!-- dev-review-pr: sample round=4 phase=review -->
## PR review — round 4 / 10 — full

Base: [bbbbbbb](https://github.com/example-org/example-repo/commit/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb) · Reviewed head: [ccccccc](https://github.com/example-org/example-repo/commit/cccccccccccccccccccccccccccccccccccccccc) · [Scope / AC](https://github.com/example-org/example-repo/issues/1)

| ID | Priority | Finding / concrete impact / smallest remedy | Evidence at reviewed head | Ledger state / adjudication |
|---|---|---|---|---|
| F011 | P2 | No test covers an empty list; add one. | [`list.test.mjs`](https://github.com/example-org/example-repo/blob/cccccccccccccccccccccccccccccccccccccccc/list.test.mjs#L1-L20) has no empty-list case. | residual |

Ledger: F009 reopens=0 resolved by this round's delta · F011 reopens=0 residual
Verdict: approval-eligible
Unresolved P0/P1: none. Residual P2/P3: F011.
Defaults in use: none
```

In the control case the same closing full review also raises F012, a valid P1. F011 then stays `open`, the verdict is `continue`, and round 4's writer phase starts for F012 and takes F011 with it. The run reaches the terminal approval check only after a later full review of the latest writer's result head leaves no valid P0/P1 open: round 5's closing full review when its delta would end the loop, or step 6's verification-only review after the last writer phase.

## Growth

Review-driven growth compares the PR's non-test added lines at the current head with the same count at the first reviewed head, as a percentage of the first. Count the added column of `git diff --numstat <base> <head>`, skipping `*.test.*`, `*_test.*` and `*.spec.*` files and anything under a `test/`, `tests/`, `__tests__/` or `fixtures/` directory. Round 1 reports `0%`; a zero first count makes any later non-test line exceed the ordinary limit. The ordinary ceiling is +20%. An explicit owner exception changes the ceiling only for the named structural change in that run. Keep measuring against the first reviewed head. Each later run starts with the ordinary rule.

### Reports after an interruption

A replacement session given an existing run ID continues at the next numbered round after the last published round of that run. Read all pages of trusted marked comments and submitted reviews, including the writer’s dispositions. Use the round 1 review’s base and first reviewed head to recover the growth baseline, and keep the original `R / LIMIT` denominator. Follow the [resumption preflight](../SKILL.md#resuming-an-interrupted-run) before starting a numbered round. At the limit the remaining closing reports keep `round=LIMIT` and their distinct phase tokens.

For example, session A publishes rounds 1–4 and records F001. Its first reviewed head has 100 non-test additions. Session B opens with a full review at round 5 of the same run, carries F001 and its disposition, and assigns F002 to the next new finding. A head with 121 non-test additions measures +21%. If a writer would run, apply [step 4’s growth rule](../SKILL.md#round-step-4).

### Repeated-invariant decision

In this walkthrough, the approved AC requires the newer read's result to survive. The reviewer verified a fix for F001, a P1 where an older successful read overwrote the newer result. In a later round F004, a valid P1 in the error handler, shows an older read timing out and clearing that same result. Both break the same invariant. The coordinator applies [round step 4](../SKILL.md#round-step-4) and reports `blocked` before launching a writer, even though measured growth is only +19%.

With 100 non-test additions at the first reviewed head and 119 now, the coordinator estimates 11 more for a shared queue that handles both success and timeout. The coordinator includes the design and ceiling choices in one question in the terminal review.

> F001 and F004 show that an older read can erase a newer result. I recommend serializing reads through one queue for both completion paths. The first head had 100 non-test additions and this head has 119. The queue would bring the estimated total to 130. May we serialize reads with a one-time ceiling of 130 (+30%) for that change, or would you keep 120 (+20%)? At 120 you can limit the AC to “the newest requested value survives overlapping successful reads, but a timed-out read may clear the display”, or retain the full guarantee and wait for a fix that fits.

Use measured counts and explain the estimate for the actual change. With no answer the ceiling stays at 120 and the writer stays stopped. Explicit approval of the queue and 130 allows that change up to 130 in this run. A recommendation that only narrows the criterion needs an explicit answer on the wording and no ceiling increase.

Two controls under [step 4](../SKILL.md#round-step-4) isolate the invariant trigger. If the second P1 instead shows that retry is disabled after a timeout, the two failed guarantees are independent even when both handlers live in the same file. Ordinary defect review continues within the ceiling. If the only remaining item is an accepted P2 residual for a duplicate status message, proceed to the terminal eligibility check.

## Batch review defaults

When the batch policy authorizes a default, keep the run/round/phase marker on the first line of the PR comment. Give each newly adopted choice its own marker with the actual finding ID. Immediately below it, write one short line of visible prose naming the choice and identifying it as the default in use until the owner changes it. For example, a repeated-invariant remedy that fits the existing ceiling could appear in the review as follows.

```markdown
<!-- dev-review-pr:default F004 -->
Use one queue for both read paths as the default in use until the owner changes it.
```

Confirm the publication before routing F004 to the writer. For a growth stop, suppose a writer would otherwise run with 123 additions against a ceiling of 120. A recommendation to remove duplicated logic and meet the same criterion within 120 can proceed after the coordinator publishes its marker and choice. A refused or unconfirmed publication ends the batch review with `state=owner` and no writer.

The coordinator lists each newly adopted choice and its finding ID on the same comment's `Defaults in use:` line and keeps the finding ID, choice and comment link in the run ledger. Summaries refer back to that declaration. Emit the marker only when adopting a default. An owner question uses the batch's question procedure.

## Reviewer

```markdown
<!-- dev-review-pr: RUN_ID round=R phase=review|closing-review|final-review -->
## PR review — round R / LIMIT — full|delta|closing-full|final-full

Base: [BASE_SHA_SHORT](BASE_COMMIT_URL) · Reviewed head: [HEAD_SHA_SHORT](HEAD_COMMIT_URL) · [Scope / AC](SCOPE_URL)
[Previous review](PREVIOUS_REVIEW_URL) · [Writer disposition](DISPOSITION_URL) · Delta range: [PREVIOUS_HEAD_SHORT..HEAD_SHA_SHORT](COMPARE_URL) (full reviews: complete PR diff)

| ID | Priority | Finding / concrete impact / smallest remedy | Evidence at reviewed head | Ledger state / adjudication |
|---|---|---|---|---|
| F001 | P1 | Trigger, resulting defect and smallest remedy | file:line + test/reproduction | open |

Ledger: Start each settled or unsettled entry with two plain-text fields, e.g. F001 reopens=2. Keep both fields outside Markdown links and code spans. Follow them with the status, residual severity or new evidence as applicable. Link the status words to the settling review or mark the entry settled by this review. For an empty ledger write exactly “Ledger: none”.
Invariant: for each P1, the invariant it breaks; for the first P1 against that invariant, also its sibling instances in the same function.
Growth: PERCENT non-test added lines over the first reviewed head (FIRST_COUNT → CURRENT_COUNT).
Validation: the coordinator-run exact-head checks with exit codes, labelled coordinator-run, plus any probe this review ran; a check that could not run is `not run` with its reason, never a pass. Name only tools and commands that actually ran — an invented tool, harness or wrapper name is a defect in the report itself.
Verdict: continue / approval-eligible / blocked / budget-exhausted.
Unresolved P0/P1: IDs or none. Residual P2/P3: IDs or none.
Defaults in use: DEFAULTS

Open proposals in two-cell rows, or none. When declaring eligibility, include the linked beyond-AC rows from all rounds too.

---
🔎 ACTUAL_AGENT·ACTUAL_MODEL·ACTUAL_EFFORT · read-only head: [HEAD_SHA_SHORT](HEAD_COMMIT_URL) · context: OBSERVED_CONTEXT_OR_NA · STARTED_TIMESTAMP TZ · MEASURED_ELAPSED · USAGE · VERDICT
```

In round 1 write `previous review: none` and `writer disposition: none` as plain text rather than empty links, and drop the delta range from a full review. Write exactly one `Verdict:` line, outside any code block: a merge gate reads the verdict and both SHAs from the report.

The findings table shows only unsettled work: one row for each ID in `open` (new or reopened), `fixed-pending-review`, `rebutted-pending-review`, `deferred-pending-review` or `residual`. `resolved`, `rebuttal-accepted` and `deferred-accepted` IDs appear only on the `Ledger:` line and return as rows only on new evidence that reopens them. An accepted deferred P0/P1 also stays on the `Unresolved P0/P1:` line, because deferral is not resolution.

For historical or malformed ledgers, batch progress shows the highest readable count observed in the same run. If some entries are unreadable, that count is a lower bound. It stays unknown until a reviewer supplies a readable pair or an explicit `Ledger: none`.

Keep the observed `R / LIMIT` in the first report heading in every language. Here is a continuing reviewer comment with localized prose. F002 still contributes its two reopens after settlement.

```markdown
<!-- dev-review-pr: sample round=3 phase=review -->
## Revisión — ronda 3 / 8 — delta

| ID | Prioridad | Hallazgo | Evidencia | Estado |
|---|---|---|---|---|
| F001 | P1 | Un resultado anterior sustituye al más reciente. | La prueba de orden falla. | open |

Ledger: F001 reopens=1 abierto · F002 reopens=2 [resuelto en la ronda anterior](https://github.com/example-org/example-repo/pull/2#issuecomment-2)
Verdict: continue
```

### Terminal reopen history

Keep the literal `reopens=` spelling in every language. The [ledger rules](../SKILL.md#findings-and-dispositions) give the following counts for this sample history.

| ID | Adjudications in order |
|---|---|
| F001 | Opened, fixed and verified. A regression at a later head reopened F001. The reviewer verified the second fix. Quoting that adjudication in this review leaves the count at one. |
| F002 | Opened. The reviewer rejected a pending rebuttal on a failing case and returned F002 to open (first return). Carrying the open finding into another round kept the count at one. A verified fix settled it. New evidence reopened it (second return), and the reviewer verified the repair in this review. |
| F003 | Opened in this review for an unspecified ordering. Adding the opposite ordering to the evidence kept it open. |

The following excerpt shows the terminal comment after those adjudications. The findings table has one row. The `Ledger:` line retains all three counts. For a clean run with no IDs, write “No new findings” and “Ledger: none” with no finding rows.

<!-- dev-review-pr: sample round=5 phase=review -->
## PR review — round 5 / 8 — full

Base: [bbbbbbb](https://github.com/example-org/example-repo/commit/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb) · Reviewed head: [aaaaaaa](https://github.com/example-org/example-repo/commit/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa) · [Scope / AC](https://github.com/example-org/example-repo/issues/1)

| ID | Priority | Finding / concrete impact / smallest remedy | Evidence at reviewed head | Ledger state / adjudication |
|---|---|---|---|---|
| F003 | — | requirement-gap · AC-Read leaves the winner unspecified. Should the newest request win or may the last completion win? | With A requested before B, A finishing first leaves B visible. B finishing first leaves A visible. | open |

Ledger: F001 reopens=1 [resolved in round 4](https://github.com/example-org/example-repo/pull/2#issuecomment-4) · F002 reopens=2 resolved by this review · F003 reopens=0 open

Verdict: blocked

Unresolved P0/P1: none. Residual P2/P3: none.

Defaults in use: none

## Terminal report

Fill `DEFAULTS` with the finding ID and choice for each default still in use. Link each ID to its declaration and omit choices the owner has superseded. With no active defaults, write `Defaults in use: none`. Use the same list in the signed terminal review.

```markdown
Delivery gaps: GAPS_OR_NONE
PR: PR_URL · Base: BASE_SHA · Reviewed head: HEAD_SHA
Rounds and writer phases used: COUNTS · Reports: REPORT_LINKS
Unresolved P0/P1: IDS_OR_NONE. Residual P2/P3: IDS_OR_NONE.
Defaults in use: DEFAULTS

TERMINAL_REVIEW_ITEM_ROWS_OR_NONE

Verdict: VERDICT
Validation/CI: CHECKS · Formal approval: APPROVAL · Merge: MERGE_STATE
Worktree cleanup: RESULTS · Next action: ACTION
```

### Approval-eligible note

When formal approval is unavailable, include the defaults in the approval-eligible note. Keep the signed report's marker, base, reviewed head, ledger, verdict and residual findings in their existing formats.

```markdown
approval-eligible; formal approval blocked: REASON; residual: RESIDUAL
Defaults in use: DEFAULTS

APPROVAL_REVIEW_ITEM_ROWS_OR_NONE
```

## Writer

```markdown
<!-- dev-review-pr: RUN_ID round=R phase=writer|closing-writer -->
## Fix dispositions — round R / LIMIT

Base: [BASE_SHA_SHORT](BASE_COMMIT_URL) · Input head: [REVIEWED_SHA_SHORT](REVIEWED_COMMIT_URL) · Result head: [RESULT_SHA_SHORT](RESULT_COMMIT_URL) · [Review](REVIEW_URL) · [Scope / AC](SCOPE_URL)
Push: verified remote head / no code changes / blocked (reason)

| ID | Disposition | Review item | Change or rebuttal/deferral reasoning | Smaller alternative considered | Evidence / commit / tests | Residual risk / next action |
|---|---|---|---|---|---|---|
| F001 | fixed-pending-review | — | Concrete fix; for a safety fix, the invariant it restores | delete / narrow / reuse, and why | commit link + test result | reviewer verification |
| F001 | fixed-pending-review | beyond-AC B1 | An unreadable input now exits with code 2. | smaller alternative and why | commit link + test result | reviewer verification |
| F002 | deferred-pending-review | — | Scope or effort reason | why no smaller change fits | supporting evidence | impact, follow-up proposal |

Cover every open finding handed to this phase. Prefer removal or narrowing to a new guard. A safety fix repairs its invariant wherever it is broken, not only the reported reproduction. Propose follow-ups without filing new issues unless authorized. State failed or unrun tests; do not imply a rebuttal/deferral is accepted.

---
✏️ ACTUAL_AGENT·ACTUAL_MODEL·ACTUAL_EFFORT · head: [RESULT_SHA_SHORT](RESULT_COMMIT_URL) · context: OBSERVED_CONTEXT_OR_NA · STARTED_TIMESTAMP TZ · MEASURED_ELAPSED · USAGE
```

The closing phases keep `round=LIMIT` under their own tokens: `closing-review` and `final-review` carry the `closing-full` and `final-full` labels, and `closing-writer` heads its report `## Fix dispositions — closing — R / LIMIT`. Every published report therefore has one marker identity to reconcile an uncertain write against.

### Beyond-AC changes and scope proposals

Describe the concrete fix and any restored invariant on the finding's own row, with a dash in the Review item cell. For each extra user-visible behaviour the fix adds outside the named acceptance cases, add a row for the same finding with its own mark, such as `beyond-AC B1`. The marked row's change cell describes only that extra behaviour. A fix that only restores the named behaviour needs just the unmarked row. The reviewer compares the actual fix diff with the named cases, confirms each mark and identifies any missing mark with the behaviour and evidence. Keep the marked change when its finding is settled.

Give each open scope proposal a separate two-cell row outside the findings table, for example `| Scope proposal S1 | Should the preview also list ignored files? |`. Keep the marks and IDs in English and write the descriptions in the report language. Use an unused B-number for a change or S-number for a proposal within its originating publication. The origin's GitHub permalink and that ID identify the item across rounds. Once published, link the ID to that permalink in every repetition. To record a resolution, use `Scope proposal resolved` with the linked original ID and give the decision in the next cell. Only open proposals go in the terminal list.

The full review that declares eligibility, the approval-eligible note, the signed review body when submitting `APPROVE`, and the terminal report to the owner each carry the linked rows from all rounds. After F001 settles in this example, each includes the extra exit behaviour and the open proposal with their original links.

| Review item | Change or open proposal |
|---|---|
| beyond-AC [B1](https://github.com/example-org/example-repo/pull/7#issuecomment-12) | An unreadable input now exits with code 2. |
| Scope proposal [S1](https://github.com/example-org/example-repo/pull/7#issuecomment-11) | Should the preview also list ignored files? |

## Signature fields

Each signature is a single rendered line: fields joined by ` · `, with the provider triple joined by `·` without spaces. The coordinator fills it from that phase's record, never from estimates or from the launch command text.

| Field | Meaning | Example |
|---|---|---|
| `ACTUAL_AGENT·ACTUAL_MODEL·ACTUAL_EFFORT` | Provider value, which names the route, then the model and reasoning effort for the session | `codex·pinned-model (requested)·high (requested)`, `claude·observed-model·high (requested)` |
| `OBSERVED_CONTEXT_OR_NA` | Context window available to that session as reported — not tokens consumed | `context: 1M`, `context: 200k`, `context: N/A (not emitted)` |
| `STARTED_TIMESTAMP TZ` | Coordinator wall clock when the phase started, `yyyy-MM-dd HH:mm`, zone named | `2026-09-16 08:24 AEST` |
| `MEASURED_ELAPSED` | Measured duration of that phase as `H:mm` | `0:04` (4 minutes), `1:37` (1 hour 37 minutes) |
| `USAGE` | Token usage from the phase record's `usage`, written `in <input> (cached <cached_input>) · out <output>`: a number below 1,000 exact, below 1,000,000 rounded to whole `k`, from 1,000,000 in `M` with two decimals. Before `VERDICT` in a reviewer signature, last in a writer signature; omitted with its separator when `usage` is `null` | `in 1.24M (cached 1.10M) · out 18k`, `in 950 (cached 0) · out 120` |
| `VERDICT` (reviewer only) | Outcome label for this review; always the last field | `CHANGE REQUIRED`, `APPROVAL ELIGIBLE`, `APPROVED`, `BLOCKED`, `BUDGET EXHAUSTED` |

The end timestamp, the requested profile and the rest of the [phase record](agents.md#phase-record) stay in scratch rather than being published here. Elapsed hours are unbounded and minutes are rounded, so a sub-minute phase shows `0:00`; keep raw ISO timestamps and seconds in the record instead of inflating the published value. Use the phase's own wall time, not total loop time.

`ACTUAL_EFFORT` is the value the CLI reported; an unreported effort is published as the requested value plus ` (requested)`, or `N/A (not emitted)` when none was requested, and does not block. A Codex phase's model and effort are the launch values the helper passed, marked ` (requested)`, not values the CLI reported ([phase record](agents.md#phase-record)). Agent, model and phase timing are verify-or-block: mark an unobservable one `unverified` and stop. `N/A (not emitted)` belongs only to a context field the CLI never reports, and a value contradicting the request is a blocker ([phase record](agents.md#phase-record)). Publish only the non-secret summary, never raw transcripts, tokens or credentials; a phase that failed before model execution is "not run", not signed.

The body `Verdict:` line records loop state; the footer `VERDICT` labels the review outcome. Keep them consistent:

| Body `Verdict:` | Footer `VERDICT` |
|---|---|
| `continue` | `CHANGE REQUIRED` |
| `approval-eligible` | `APPROVAL ELIGIBLE`, becoming `APPROVED` only in a review GitHub actually accepted at that head |
| `blocked` | `BLOCKED` |
| `budget-exhausted` | `BUDGET EXHAUSTED` |

`APPROVED` therefore never appears on a plain comment. Self-authored or permission-blocked eligibility stays `APPROVAL ELIGIBLE`, and the terminal coordinator summary states whether GitHub accepted the approval.

`APPROVAL ELIGIBLE` is the same code judgement as `APPROVED` where a formal approval was unavailable or not authorized, normally because the signed-in account authored the PR. It is the terminal success state, not a provisional pass: the loop stops on it, and `APPROVED` differs only in being a review object branch protection can count.
