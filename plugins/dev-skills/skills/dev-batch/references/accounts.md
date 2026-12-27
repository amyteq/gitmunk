# Accounts and usage

## Accounts

- **`accounts`** (`DEV_BATCH_ACCOUNTS`) lists Claude config directories: a JSON array of paths or of `{ "alias": "A1", "dir": "<config dir>" }` objects, or a comma-separated list of paths. They are shown as A1, A2, … in that order unless an entry names its alias. The per-skill account list overrides the shared JSON pool. Without either, the default is the current `CLAUDE_CONFIG_DIR`, else `~/.claude`. The list is fixed at `init` and changes only through `config`. Claude implementation and review roles can limit eligible accounts to declared aliases: `init` copies `roles.<role>.accounts` from the shared file, and `config` shows and changes each list as `impl_accounts`, `reviewer_accounts` or `fixer_accounts` (`none` clears it). Worker accounts come from the batch pool and these lists, not from the coordinator's account.
- Only aliases reach GitHub; directories stay in the local state.
- **Validity** is `claude auth status --json` run with that `CLAUDE_CONFIG_DIR`, reading `loggedIn` and `apiProvider`. `init` warns about an account that is not logged in, `handover` refuses one, and the loop checks before choosing a launch or interpreting a blocked worker. It shares one probe per account within a tick and can reuse it for display for an hour. Failed probes and invalid JSON make the account ineligible.
- An account whose `claude agents --json --all` fails is **unreadable**. Its sessions show as unknown until it answers, nothing relaunches over them, and one `account-unreadable` event is logged.

## Account transport

Claude Code reports the provider selected by each account's own routing configuration. `first_party_provider` names the provider with subscription windows. At `init`, the argument takes precedence over `DEV_BATCH_FIRST_PARTY_PROVIDER`, followed by `first_party_provider` in the `dev-batch` section of the file selected by `DEV_SKILLS_CONFIG`. The default is `firstParty`. To update a saved batch, use `config first_party_provider=<provider>`.

Any other nonempty provider is metered, including `foundry`, `bedrock`, `vertex` and further providers. To switch a fallback account, change its Claude Code routing configuration. The batch reads the new provider before its next scheduling decision. A legacy response without a provider follows the subscription rules.

## Usage snapshots

Each account's status line writes `<config dir>/dev-batch-usage.json` at every refresh:

```json
{ "at": 1763460000000, "five_hour": { "used_percentage": 42, "resets_at": 1763470800 }, "seven_day": { "used_percentage": 18, "resets_at": 1763900000 } }
```

`at` is in epoch milliseconds and `resets_at` in epoch seconds. A window missing from Claude Code's status-line input keeps its previous value. The status line prints the owner's previous status line first, if any, then `5h 42% · 7d 18%`.

When the batch chooses an account, a window whose `resets_at` has passed counts as 0%. Until then, the last value is a lower bound on current usage. A subscription with no snapshot has unknown usage. Metered accounts ignore these files, including any windows left by an earlier subscription.

`/dev-batch status` lists a warning under `warnings` for each configured subscription whose snapshot `at` is more than seven days old. The warning names the account alias and reports `usage unknown` even when the account has no worker. It clears when the status line refreshes the snapshot.

## Account choice

A Codex implement attempt uses the batch cap and any named slots assigned to the issue. Its eligibility is independent of Claude account usage and login.

For Claude workers, the loop and explicit stage launches skip logged-out and unreadable accounts. The default `account_order=usage` selects among the remaining accounts in this order.

1. The coordinator's subscription, matched by the alias the batch records for the coordinator, if it is in the stage’s pool, has a usage reading below `usage_cap` in every known window and is available.
2. The available subscription with the lowest usage below `usage_cap`.
3. An available subscription with unknown usage, one exploratory worker at a time.
4. The first free metered account in configured `accounts` order, one worker per account. The coordinator itself uses no worker slot.

With `account_order=pool`, the first eligible subscription with known usage in `accounts` order takes the worker. When that subscription reaches the cap or starts cooling, new workers use the next eligible account. Once the earlier subscription qualifies again, new workers return to it. Both orders use steps 3 and 4 for fallbacks. Use `config account_order=pool` to apply pool order on the next tick. `config` shows the value and its source, and `status` shows the active value.

For review launches in either order, including explicit launches and replacements, both the five-hour and seven-day percentages must be known and strictly below the smaller of `usage_cap` and `review_usage_cap`. The review cap is an integer from 1 through 100 and inherits the general cap when omitted, including for older batches. For example, with caps of 80 and 70, 69% in both windows qualifies. Either window at 70% defers that subscription. A lower review cap leaves room for a longer run. Snapshots measure usage already observed, so a worker may still reach a limit during review.

If only the review rule excludes an otherwise available subscription, the row waits before using a metered fallback. A configured metered-only pool still offers one worker per free account. The loop retries a deferred review on later ticks. An explicit launch returns `no-account` when the pool has no eligible account.

Cooling subscriptions wait until their reset. An occupied metered account waits until its worker stops. Both kinds of account obey the batch cap and applicable named slots. If no account can take a worker, the loop raises one `accounts-at-cap` judgment and retries on later ticks.

With no `acct=`, `/dev-batch handover` applies the batch's `usage_cap` and cooling records to accounts other than the current one. With `usage` it prefers the subscription with the lowest known usage. With `pool` it prefers the first eligible subscription with known usage in `accounts` order. Both then try unknown usage followed by metered accounts. If none qualifies, the helper exits 1 before pausing the batch. With `acct=`, it checks the named target's login and proceeds even if a subscription window has reached the cap. Its success result includes a usage warning in that case.

`B status` labels a metered account, for example `A3 metered`. The ledger places `metered` beside the coordinator alias.

## Codex profile choice

An ordered list in `impl_profile` enables usage selection. All subscription profiles share the `CODEX_HOME` login. The batch reads its usage at most once per tick and only when needed. The first subscription outside cooldown is eligible if every window is below `codex_usage_cap` and the login reports no limit. It is also eligible when the reading fails. Otherwise the batch tries the first available metered profile, identified by an `env_key` on its effective provider. An explicit launch with a subscription in the list takes its own reading.

With a fixed `impl_profile` or none set, the loop and explicit launches skip the login usage reading and `codex_usage_cap`. If the worker exits with a rate limit, that profile cools for one hour from the exit. `B status` shows the default Codex profile as `(default)` in `codexCooling`. Switching to another eligible profile lets the next tick retry immediately.

When a worker exits nonzero, the loop records a `limit` event if a JSON `error` or `turn.failed` message or a stderr diagnostic reports a rate limit (including HTTP 429). For a listed subscription, the usage reading can also establish the limit. A listed subscription cools until the latest reset of the exceeded windows, or one hour from the exit when no reset is available. A metered profile cools for one hour. The next launch keeps its attempt number. `B status` shows saved Codex windows or the read error, the observation time and profile cooldowns.

When no Codex profile is available, the loop shows the earliest retry time in Next, logs it and raises one `accounts-at-cap` judgment. For a fixed profile, the default or a list, the loop announces another wait once the announced time arrives and the new retry time is later. If a list reading gives no reset time, the loop estimates one hour ahead and repeats the notice at most once an hour. Selecting an eligible profile clears the wait.

For a fixed or default profile, Next and Log show the rate limit, profile and UTC retry time. During cooldown `B launch --stage implement` refuses with `no-account` and the retry time. Both the ledger and the refusal show `unknown` for fixed or listed profile names that the public display filter rejects.

## Usage limits

- A metered worker blocked on a limit stays visible as `session-blocked` and retains its worker slot. Only subscriptions acquire a window cooldown.
- A subscription worker listed `blocked` becomes `limited` when the last 20 lines of `claude logs` contain “hit your … limit”. Its account cools until the last stated reset, or for one hour if the reset is missing or uses an unknown time zone.
- A subscription worker can finish its grace allowance and stay listed `working`. The loop reads the listed native session’s transcript. A `user` entry with `isMeta: true` and `usageLimitNote` must reach a `system` / `turn_duration` entry. The worker can use tools and write messages inside that turn. After the turn ends, bookkeeping such as `pr-link` or `bridge_status` can follow. A later user or assistant entry clears the worker limit. A missing transcript, an unfinished turn, or an unreadable entry between the note and the end of the transcript supplies insufficient evidence.
- The loop uses the reset in a “hit your … limit” message anywhere in the grace turn, relative to the note’s timestamp or the observation time for an undated note. A stale quotation in the turn can therefore supply the reset. With no usable stated reset, it takes the latest future reset of a 100% usage window, then falls back to one hour from observation. One note produces one deadline and one queued `limit` event. The worker retains the later deadline from either limit path. Resumed work keeps its account cooling through that deadline.
- At a usage limit, the loop checks the reviewer’s own run for `blocked` or `budget-exhausted` even if another run started later. For an adopted reviewer without a run ID, the newest run’s latest reviewer report counts as its result only if it was published at or after the session’s listed start, or the adoption time if the listing has no start. The loop announces either result once and stops the reviewer without launching a replacement. This includes rows blocked on a stall or launch failure and rows showing the owner’s reply to the current question. An unanswered question or another session’s input wait takes precedence. If the owner sets 🆕 after the announcement, the loop dismisses that report and remembers the latest question unless it came after the [last edit of the ledger](ledger.md#owner-edits-that-count) read for that tick. A question that arrives while the row waits for a launch gets the same check on each tick. Once seen, a late question stays open even if the loop writes the ledger again. The reset survives failed stops, unreadable listings and resumed work. A new question still needs an answer. The replacement starts at attempt 1. A later report, even from another run selected for the row, or a four-hour stall still counts on its own.
- Both the loop and `B launch` resume the unfinished run of the reviewer interrupted by a usage limit, even after a failed replacement launch. Otherwise they resume the PR’s newest run if it is unfinished. A run ends when its latest reviewer report says `approval-eligible`, `blocked` or `budget-exhausted`. A replacement keeps the run ID and original round budget. It starts a new run if neither run is unfinished, no ID is recorded or published, or either role’s provider, model or effort changed.
- A limited reviewer still waiting for input keeps that wait. A limited worker awaiting replacement holds its slot until an eligible account can take the stage. The loop stops the worker and launches the next session name at the same attempt, immediately on a second eligible account or after the reset on the original account. A failed stop keeps the slot and retries on the next tick. Explicit `launch` uses the same cooling and refuses with `stop-failed` if the stop fails. Cooling is keyed by alias. Renaming or reassigning an alias can release the original account early.
- A grace stop that interrupts an input wait returns the row to its worker’s stage. A subsequent readable prompt keeps its question. A new note clears that wait only if it follows the last completed prompt observation, or is undated in the native session seen asking. A grace-marked worker whose blocked log or subscription status cannot be verified follows the failed-listing rules. The loop still observes its siblings and excludes that account from new workers and automatic handover targets for the tick.
- For a refiner listed as `working` with `status: idle` on an open issue, the loop stops the session once it sees a task PR or a `ready`, `owner` or `not-ready` verdict for the current revision posted after launch or adoption. A verdict set aside by 🆕 does not count. If the loop adopted the refiner with an open question, it counts verdicts posted after the session’s listed start instead. It uses the adoption time if the listing gives no start. The loop skips a `stopped` record with an end time and metrics when the same agent and native session are listed as `done` or, for refine, implement, review or merge, with `status: idle`. If that session resumes as `working` with status `idle`, the loop misses any new grace note. It emits no `limit` event and starts no cooldown, so other rows can launch on that account. After a failed replacement launch, the same skip drops a readable `blocked` prompt with status `idle`. The row relaunches and the question is lost.
- For owner replies, a grace-stopped worker counts as running until the loop observes it idle or ended. An adopted worker counts as running from its listed start, or from adoption if the listing gives no start. If the loop sees the worker resume, the earlier idle period counts as running too. After observing a listed Claude worker idle, the loop reads its transcript at each subsequent idle tick and on the first tick that lists it as `stopped` or `failed`. The loop stops reading when it records the session’s end. Each recorded interval from the first to the last new main-chain user or assistant entry still counts as running after that. Comments outside that interval can count as replies. Without a readable transcript the window ends at the observed idle time. Setting 🆕 remains the reliable answer. Interview pickup may return `session-working` for a grace-stopped worker listed `working` or `blocked` until a tick records it idle or ended.
- The worker’s note and deadline reach disk before a stop. An interruption after this checkpoint and before events are flushed can lose the event. An earlier GitHub abort can save account cooling alone. A retry can move an undated reset or fallback deadline, or miss the event if the worker resumed or changed native sessions. A later reset learned only during coordinator handover can be lost between saving the route and finishing the tick.
- Prompt time, asking native session and the narrowed limit mark commit after the tick’s final GitHub check. A failed ledger read or PATCH, late label read, or GitHub failure during interview pickup preserves the previous completed prompt and login cache entries changed solely by grace probes. A prompt seen only on an aborted tick can be overtaken by an older note. Its replacement asks again at the same attempt.

For a time-only reset reported by a `blocked` session, the loop uses the timestamp of the matching limit message in that account’s native session transcript. The deadline is the next occurrence of the reported clock time in the named zone after that entry. At or after the deadline, the message contributes no cooling. A worker still blocked on that limit remains `limited` and can retry at the same attempt on any eligible account, including its own. Any other active cooldown still applies. If the matching timestamp is unavailable, the loop interprets the clock time from the current tick.

The shapes seen in real transcripts, normalized: `<T>` is a clock time such as `4:50pm` or `4pm`, `<TZ>` an IANA time zone, and `<D>` a month and day such as `Nov 20`.

- `You've hit your session limit · resets <T> (<TZ>)` (the most common)
- `You've hit your 5-hour limit · resets <T> (<TZ>)`
- `You've hit your individual spend limit · run /usage-credits to ask your admin for a higher limit · your 5-hour limit resets <T> (<TZ>)`
- `You've hit your individual spend limit · run /usage-credits to ask your admin for a higher limit · your weekly limit resets <D>, <T> (<TZ>)`
- `You've hit your individual spend limit · … · your weekly limit resets <T> (<TZ>)`
- `You've hit your monthly spend limit. /model to switch models.` (no reset time, so one hour)

## Coordinator usage limits

On every unpaused tick the loop checks the Claude coordinator’s account in the batch pool. It watches for cooling or a five-hour or seven-day window at 100% with a future reset. A uniquely listed, blocked coordinator can establish cooling through the same log check as a worker.

With `coordinator_failover=off` (the default, including for saved batches), the loop quietly records the reset time for a coordinator with a known name and account directory. It skips target selection, successor launch, handover deferral notices and retirement stops.

Set `coordinator_failover=on` with `config` to allow automatic handover. The target is another logged-in, non-cooling Claude subscription with readings in both windows below `usage_cap`. With `account_order=usage`, the lowest maximum of the two percentages wins, with ties resolved in pool order. With `account_order=pool`, the first eligible target in `accounts` order wins. If no target qualifies, the loop logs the deferral and its retry time. For a Claude coordinator with a recorded name and account directory, the single-account retry is due at the source window’s end. With other accounts the loop retries at their earliest known reset or in one hour, whichever applies, capped at the source reset. Before that reset an eligible account can take over. A successful transfer suppresses another from the source until its cooling period or triggering window ends.

With either setting, the loop checks the source on the first unpaused tick at or after the reset. If the limit extends to a later reset, that becomes the new deadline. With `on` the loop also checks for a handover target again. An edited authorization line holds the reset and later retries until the owner re-records it with `config --authorization`. A different coordinator selection cancels the old retry. A logged-out or metered account, an ambiguous or missing session in the checkout or unreadable activity clears the retry with a reason in the ledger.

At the first check, a working session or any transcript entry since the reset clears the retry silently. Otherwise the loop queues one `coordinator-reset` judgment per window for that selection and logs it. An armed background `wait` returns the judgment. Pick up deferred work and re-arm the wait without `--timeout` after handling events, on a resumed turn and before ending a turn on a usage-limit note.

With either setting, a usage limit or pending reset takes precedence over API error recovery. Otherwise, after successful GitHub source and task reads, the first authorized tick can resume a uniquely listed Claude coordinator in its recorded checkout and account. The account must be a logged-in subscription and the listing must say `idle`, `done` or `blocked`, but a coordinator the loop stopped in this sequence keeps its retry until a confirmed resume. The last main-chain user or assistant entry must be an assistant API error (`isApiErrorMessage: true`) with `apiError` equal to `connection_failed` or `stream_idle_timeout`, or an integer `apiErrorStatus` from 500 through 599. Usage limits stay on the reset path. The loop ignores sidechains, subagents and bookkeeping. It launches no successor and queues no judgment for an API error.

Before each stop the loop matches the session ID in the account’s `sessions/*.json` records. A `busy` record or an armed wait prevents a stop. A wait counts only when a descendant of the recorded PID runs `batch.mjs wait` with `--batch <dir>` or `--batch=<dir>` naming this batch’s absolute state directory. The loop reads Linux procfs `stat` and `cmdline` without saving arguments. A missing live record means no busy status or armed wait. Malformed or duplicate records and an unreadable process table also prevent a stop. After a reset, these checks clear the retry and the loop logs any unreadable activity. On the API error path a prevented stop or unreadable transcript leaves the coordinator alone for another tick without logging or counting a failure.

For an idle coordinator without an armed wait the loop runs `claude stop <id>`. After a successful stop, the loop waits up to 30 seconds for the session process to exit, checking the PID from the live record every 100 ms. If the process is still running at the deadline, the loop skips `--resume` and counts a failed resume. Once the process exits, or immediately after the stop if there was no matching record, the loop runs `claude --bg --resume <sessionId> -- "<message>"` in the checkout under the same account. The single message says the dev-batch loop resumed the session, gives the usage limit reset time in UTC or the API error kind, and asks the coordinator to check `delivered/` and the ledger rows for unfinished judgments before re-arming its background `wait`. The receipt must name the original ID. The session keeps its name, context and selection. If the receipt identifies a copy, the loop stops the copy. A replacement session, takeover or new selection cancels the retry.

After a confirmed resume the loop waits while the coordinator is working. After a usage reset, an assistant entry without `isApiErrorMessage: true` since the latest resume clears the retry, including a response to the owner during backoff. A turn with only API errors or no assistant entry counts as one failure. After an API error, the loop counts another qualifying error or an unanswered user prompt as one failure. A model reply or any other API error ends that sequence. During backoff a new main-chain entry ends the API error sequence and a fresh qualifying error can start another immediately.

On both paths, failed stops, exit timeouts, unconfirmed resumes and failed resumed turns share one failure count per usage window or API error episode. The delays from the tick recording each failure are 5, 10, 15 and 20 minutes, then 20 minutes each. A failed source or task read postpones the check without counting a failure. No attempt starts more than six hours after the first failure. The final `coordinator-resume-failed` line says no further resume follows. The same transcript entry cannot restart recovery. Failed successor launches retain their separate delays of 5, 10, 20, and 40 minutes, then 60 minutes each.

The loop keeps dispatching workers. With automatic handover enabled it stops the old background coordinator by ID when exactly one matching session is listed and idle. A working session is checked on later ticks. The owner handles missing, ambiguous or unreadable listings. A wait using the retired selection exits 1 with `inactive-coordinator`. Manual handovers leave the old session to end itself.

For a wake-bound Codex coordinator only the newest app-server turn counts. A failure with `usageLimitExceeded` on a turn started at or after the last submitted wake requests handover on the next tick. The loop uses the same Claude eligibility and retry rules. On success it retires the binding and leaves the thread unarchived. Rate-limit and spend-limit errors leave the coordinator in place.

Use `B coordinators` or `B coordinators --text` to inspect local coordinator identities, accounts, loop and pause state, and discrepancies across records for every unfinished batch.

## Setup

Each account’s config directory stores its own workspace trust. A worker stops at `Workspace not trusted` until you accept the workspace. For each account, run `CLAUDE_CONFIG_DIR="<config dir>" claude` once in each checkout and accept the trust prompt.

The status line is a standalone script, [`scripts/statusline.mjs`](../scripts/statusline.mjs), with only `node:` imports. `setup` copies it into each config directory as `dev-batch-statusline.mjs`, because the plugin cache path changes with every plugin version.

`B setup` changes each chosen account's user `settings.json`:

- `statusLine` becomes `{ "type": "command", "command": "node \"<config dir>/dev-batch-statusline.mjs\"" }`. An existing status-line command is kept as `chain` in `<config dir>/dev-batch-statusline.json` and still runs, its output above the usage text.
- `env` gains the `DEV_BATCH_*` values the owner chose, given as `key=value` words.
- `cleanupPeriodDays` is raised to 365 when it is lower or unset, so transcripts survive for evaluation.

Without `--apply` it only lists the changes per account. With `--apply` it first copies `settings.json` to `settings.json.dev-batch-backup-<YYYYMMDDhhmmss>` beside it, then writes. It changes nothing already in place, so a second run lists no changes. A `settings.json` that is not a JSON object is refused with `unreadable-settings`; the owner fixes it by hand first.

To do it by hand for one account:

1. Copy `${CLAUDE_SKILL_DIR}/scripts/statusline.mjs` to `<config dir>/dev-batch-statusline.mjs`.
2. To keep an existing status line, write `{ "chain": "<its command>" }` to `<config dir>/dev-batch-statusline.json`.
3. In `<config dir>/settings.json`, set `"statusLine": { "type": "command", "command": "node \"<config dir>/dev-batch-statusline.mjs\"" }` and `"cleanupPeriodDays": 365`.
