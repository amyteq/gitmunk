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

Reading a snapshot: a window whose `resets_at` has passed counts as 0%. Otherwise the last value stands; usage can only have risen since, so it is a lower bound. A subscription with no snapshot has unknown usage. Account choice ignores these files for metered accounts, including any windows left by an earlier subscription, but they still move the end of a pending coordinator check ([Coordinator usage limits](#coordinator-usage-limits)).

## Account choice

A Codex implement attempt uses the batch cap and any named slots assigned to the issue. Its eligibility is independent of Claude account usage and login.

For Claude workers, the loop and explicit stage launches skip logged-out and unreadable accounts. Both choose an account in the following order.

1. The coordinator's subscription, matched by the alias the batch records for the coordinator, if it is in the stage's pool, both windows are below `usage_cap` and the account is available.
2. The available subscription with the lowest usage below `usage_cap`.
3. An available subscription with unknown usage, one exploratory worker at a time.
4. The first free metered account in configured `accounts` order, one worker per account. The coordinator itself uses no worker slot.

For review launches, including explicit launches and replacements, both the five-hour and seven-day percentages must be known and strictly below the smaller of `usage_cap` and `review_usage_cap`. The review cap is an integer from 1 through 100 and inherits the general cap when omitted, including for older batches. For example, with caps of 80 and 70, 69% in both windows qualifies. Either window at 70% defers that subscription. A lower review cap leaves room for a longer run. Snapshots measure usage already observed, so a worker may still reach a limit during review.

If only the review rule excludes an otherwise available subscription, the row waits before using a metered fallback. A configured metered-only pool still offers one worker per free account. The loop retries a deferred review on later ticks. An explicit launch returns `no-account` when the pool has no eligible account.

Cooling subscriptions wait until their reset. An occupied metered account waits until its worker stops. Both kinds of account obey the batch cap and applicable named slots. If no account can take a worker, the loop raises one `accounts-at-cap` judgment and retries on later ticks.

With no `acct=`, `/dev-batch handover` applies the batch's `usage_cap` and cooling records to accounts other than the current one. It prefers the lowest available subscription usage, followed by unknown usage and then metered accounts. If none qualifies, the helper exits 1 before pausing the batch. With `acct=`, it checks the named target's login and proceeds even if a subscription window has reached the cap. Its success result includes a usage warning in that case.

`B status` labels a metered account, for example `A3 metered`. The ledger places `metered` beside the coordinator alias.

## Codex profile choice

An ordered list in `impl_profile` enables usage selection. All subscription profiles share the `CODEX_HOME` login. The batch reads its usage at most once per tick and only when needed. The first subscription outside cooldown is eligible if every window is below `codex_usage_cap` and the login reports no limit. It is also eligible when the reading fails. Otherwise the batch tries the first available metered profile, identified by an `env_key` on its effective provider. A single profile name keeps its fixed route.

A nonzero exit with a usage-limit message, HTTP 429, or a limit reported by the subscription reading raises a `limit` event. The profile cools until the latest reset of the exceeded windows, or one hour from the exit when no reset is available. A metered profile cools for one hour. The next launch keeps its attempt number. If every profile is unavailable, the row shows the earliest free time and the loop raises one `accounts-at-cap` judgment for the wait. `B status` shows saved Codex windows or the read error, the observation time and profile cooldowns. An explicit launch consults saved cooling and takes its own reading.

## Usage limits

- A metered worker blocked on a limit stays visible as `session-blocked` and retains its worker slot. Only subscriptions acquire a window cooldown.
- A subscription session whose job turns `blocked` with a usage-limit message in `claude logs` becomes `limited`. Its account cools until the reset time the message states, or for one hour, and a `limit` event is logged.
- A limited session resumes by itself after its reset. So the loop stops it first, then launches its replacement in another account under the next session name, continuing from the pushed branch. Until the stop succeeds, nothing launches for that row and the stop is retried every tick. The limited session holds its cap slot until it is stopped, and the replacement takes that slot. The relaunch keeps the attempt number, including after a failed launch or a crash during the handoff: a usage limit is not a failed attempt. `launch` stops a limited session of the row the same way and refuses with `stop-failed` while it cannot.
- The loop recognises a message by "hit your … limit" and reads the cooling end from "resets [<D>, ]<T> (<TZ>)". Only the last 20 lines of the log count, and the last reset stated in them: a limited session resumes by itself, so an older limit line is history, and a session blocked on anything else is `session-blocked`. A message with no reset time, or with an unknown time zone, cools for one hour.

The shapes seen in real transcripts, normalized: `<T>` is a clock time such as `4:50pm` or `4pm`, `<TZ>` an IANA time zone, and `<D>` a month and day such as `Nov 20`.

- `You've hit your session limit · resets <T> (<TZ>)` (the most common)
- `You've hit your 5-hour limit · resets <T> (<TZ>)`
- `You've hit your individual spend limit · run /usage-credits to ask your admin for a higher limit · your 5-hour limit resets <T> (<TZ>)`
- `You've hit your individual spend limit · run /usage-credits to ask your admin for a higher limit · your weekly limit resets <D>, <T> (<TZ>)`
- `You've hit your individual spend limit · … · your weekly limit resets <T> (<TZ>)`
- `You've hit your monthly spend limit. /model to switch models.` (no reset time, so one hour)

## Coordinator usage limits

`coordinator_failover` defaults to `off`, including for saved batches. Set it to `on` with `config` to enable handover on each unpaused tick. A Claude coordinator qualifies when its account is cooling or a five-hour or seven-day window reaches 100% with a future reset. A uniquely listed, blocked coordinator can establish cooling through the same log check as a worker.

The target is another logged-in, non-cooling Claude subscription with readings in both windows below `usage_cap`. The lowest maximum of the two percentages wins, with ties resolved in pool order. If no target qualifies, the loop logs the reason and one event and checks again at the earliest known reset or in one hour, but, for a Claude coordinator whose identity records its account directory (below), no later than the end of its window, which is the check time if its account was the pool's only one at that deferral. Adding an account schedules no check: the first check due afterwards, at its time or when a later full window moves the end (below), can use the new account, and before it a takeover can. A check written by an earlier version keeps its earlier time when it takes the end (below), and the same-account rule below applies at the end. Launch failures back off from five minutes, doubling to a maximum of one hour, and for such a coordinator a failure before the window's end retries no later than the end. A successful transfer suppresses another from the source until its cooling period or triggering window ends.

A Claude coordinator's turn can end on a usage-limit note, and nothing resumes it after the reset. Its event `wait` has no `--timeout`, and the coordinator re-arms it before any turn ends, including one that ends on a usage-limit note. The rest of this paragraph needs a coordinator whose identity records its account directory, as a verified `--claude-account` or a handover does: without one, failover works as before, and a coordinator whose alias names no pool account, for example after an `init` whose `CLAUDE_CONFIG_DIR` reaches the pool's directory through a symlink, gets no failover at all, as before. The first deferral records the window's end as the latest reset that the account's cooling, a blocked coordinator's log or its usage snapshot shows. While the check is pending, only the usage snapshot moves that end, never cooling or the log: on any tick, whatever the account's login state, a five-hour or seven-day window at 100% with a later reset moves it, with one more deferral event and log line naming it, and the pool is checked again at the first tick, this one or a later one, where the existing detection reports the limit on an account that is not metered (if not this one, the line says that the account cannot be checked now), so another account can still take the coordinator or set an earlier check at its known reset. Before the end, a check tries another account only while the existing detection still reports the limit on an account that is not metered, as without a pending check. The check belongs to the coordinator selection that deferred it: a takeover that selects another coordinator cancels it, and that window stays suppressed until its end, so the loop never stops or replaces the coordinator the owner chose. If the pool no longer gives the coordinator's recorded account directory under its alias, because the owner renamed, exchanged or removed the account, the loop leaves that coordinator to the owner until the mapping is restored: it launches and stops nothing for it, and it clears a check that has an end the same way, with one log line naming the end. A check written by an earlier version records no end or selection: it is left as it is after such a change, takes the end of a window only at a tick where the existing detection reports the limit on an account that is not metered, and belongs to the coordinator selected at the tick that records that end, so a takeover before that tick is not seen, a one-time limit. A check that is due at or after the end, even on a much later tick, applies the same-account rule once per window. When the coordinator's transcript has no line timestamped at or after the end, and the account is still a logged-in Claude subscription, neither metered nor an API-key login, the loop launches its successor in the same account through `/dev-batch takeover`, with the usual retirement of the old session. After the owner edits or deletes the authorization line, a check that recorded its end on an earlier tick launches nothing, in another account or the same one: it stays due, a later end is still recorded once, and it launches at the first tick after the owner re-records the line with `config --authorization`. A line at or after the end means the coordinator has resumed, and the check is cleared. If the coordinator is not uniquely listed in the checkout when the check is due, the listing fails, the transcript cannot be found or read, or it has no such line but the account is no longer such a subscription, nothing launches: the loop clears the check, logs why, and leaves the coordinator to the owner. A coordinator idle with an armed `wait` and no event since the end also has no entry since the end, and it is handed over once. The once-per-window rule has two limits. It assumes the launch returns its receipt: a session started without one is retried with the usual backoff, a tick interrupted after the launch leaves the check due for the next tick, and either can leave two successors. It covers only the window the check recorded: after the check, a limit that the existing detection reports (cooling, a blocked coordinator's log or a usage snapshot) starts failover again, including an unchanged clock-only `resets 2pm` message, which reads as the next day's reset.

The loop keeps dispatching workers. It stops the old background coordinator by ID when exactly one matching session is listed and idle. A working session is checked on later ticks. The owner handles missing, ambiguous or unreadable listings. A wait using the retired selection exits 1 with `inactive-coordinator`. Manual handovers leave the old session to end itself.

For a wake-bound Codex coordinator only the newest app-server turn counts. A failure with `usageLimitExceeded` on a turn started at or after the last submitted wake requests handover on the next tick. The loop uses the same Claude eligibility and retry rules. On success it retires the binding and leaves the thread unarchived. Rate-limit and spend-limit errors leave the coordinator in place.

Use `B coordinators` or `B coordinators --text` to inspect local coordinator identities, accounts, loop and pause state, and discrepancies across records for every unfinished batch.

## Setup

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
