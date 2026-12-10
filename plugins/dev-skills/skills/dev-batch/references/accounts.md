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

Reading a snapshot: a window whose `resets_at` has passed counts as 0%. Otherwise the last value stands; usage can only have risen since, so it is a lower bound. A subscription with no snapshot has unknown usage. Metered accounts ignore these files, including any windows left by an earlier subscription.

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
- A subscription session that Claude Code stopped with its usage-limit grace note also becomes `limited`, though `claude agents` still lists it `working`. The loop reads the transcript of the native session that listing names (`<sessionId>.jsonl` under the account's `projects/` directory); a `working` listing without a session ID counts as a transcript that cannot be found. The transcript shows the stop when the newest grace note (a `user` entry with `isMeta: true` and `usageLimitNote`) is followed by the `system` entry with subtype `turn_duration` that ends its turn, with no line between them that is not a decoded object with a string `type` (such as a damaged or partly written entry, or a line that is not valid UTF-8), and every later line is a bookkeeping entry such as `pr-link` or `system`/`bridge_status`: a `user` or `assistant` entry, or a line that is not such an object (such as an entry still being written), means no stop. Blank lines are ignored in all three places: between the note and its turn end, after the turn end, and before the note, where they do not start its turn. For each grace note the loop logs one `limit` event and cools the account until the reset a "hit your … limit" line in that turn (from the previous `turn_duration` entry or line that is not such an object, before or after the note) states, read as its next time after the note's `timestamp` (after the tick's time when the note has none), else until the latest future `resets_at` of a window at 100% in the account's usage snapshot, else for one hour from that tick; a stated reset that has passed cools nothing. This cooling, like every other, belongs to the account alias the worker ran under and holds while that alias names the same account: renaming or reordering an alias with `config accounts=…` while it cools releases that cooling, for a grace stop, a `blocked` limit or a coordinator handover alike. The event names the account's cooling end as the tick's dispatch applies it, after every session and an automatic coordinator handover, which another limit can make later than the note's reset. A later deadline that automatic coordinator handover reads for the coordinator's account reaches disk only in `loop.json` at the end of the tick, though the handover's route is saved at once, so a tick interrupted before that write loses that deadline for later ticks and `launch`, even when the event names it; the grace stop's own reset survives on the worker's record. The session record keeps every grace note it has handled, by native session ID and the note's `uuid`, or its line in the append-only transcript when it has none, and its `coolUntil` keeps the latest reset recorded for it, from this or the `blocked` path, even one that has passed; the account choice of every tick and every `launch` applies that reset until it passes, even if `loop.json` lacks it. So the same stop seen again, after a failed `claude agents`, a loop restart or a return to an earlier native session, logs nothing and keeps its reset, and a grace note not yet handled counts anew. A tick that GitHub aborts before it saves its session records keeps the account cooling it reached, in `loop.json`, but neither the note nor its `limit` event, so the next completed tick handles the note again: when that turn states a reset, a note with a `timestamp` (Claude Code writes one on every entry) gives the same deadline, and for a note without one the reset is read from that tick, so a reset that passed in between rolls to the next day; without a stated reset, the deadline comes from the usage snapshot at that tick or one hour from it; and if the worker resumed or switched native sessions in between, no `limit` event is logged for that stop, and the cooling the aborted tick reached stays until it expires. The `limit` event is written with the tick's other events, so a tick interrupted after it saved its session records and before it wrote its events (killed, crashed or out of disk space) can lose that event, as it can lose its `stop` and `launch` events; the reset survives on the record. Once it writes a `user` or `assistant` entry it is `working` again, and the cooling already recorded stays until it expires. For owner answers, the loop judges a grace-limited worker by what it observed, as for any session: a tick that finds it grace-limited gives it no idle time, and it ends at the tick that records its stop (by the loop, or by `launch` at the next tick) or its listing as `done`, `failed`, `stopped` or gone. A worker's own comment counts as an answer only when it falls outside the running time the loop observed, so a worker that acts between two observations, such as one that resumes, comments and ends between ticks, gets the result any session gets, and a comment after the last recorded end counts; setting the row back to 🆕 stays the reliable signal. A transcript or `projects/` directory that cannot be found or read, a metered account, or any other transcript shape is not a limit.
- A limited session is stopped before its replacement launches: a `blocked` one can resume after its reset, and a grace-stopped one never does. So the loop stops it first, then launches its replacement under the next session name, continuing from the pushed branch: at once on another eligible account, or, in a one-account pool, at the first tick after its account's cooling ends. Until the stop succeeds, nothing launches for that row and the stop is retried every tick. The limited session holds its cap slot until it is stopped, and the replacement takes that slot. The relaunch keeps the attempt number, including after a failed launch or a crash during the handoff: a usage limit is not a failed attempt. A row that waits on input of a grace-stopped worker (`<session> needs input`, from a prompt since cleared) is read, before anything is decided for it, as an ordinary row of that worker's stage, with the stage's status, an empty Next and the same Session; a later `blocked` listing of that worker with no usage-limit message in its log is a new prompt, which its row waits on as any row does until a grace note the loop has not handled, dated after the tick that saw the latest prompt in a log the loop read, with or without a grace mark (or undated, in the native session it saw asking; a failed auth check or `claude logs` call decides nothing, as if `claude agents` had not listed that account), stops the worker again. So the worker is replaced the same way, and every wait, deferral, dependency, merge lock, refinement request and closed issue, `launch` included, treats the row as any row of that stage. A tick that replaces a limited session acts on what it read at reconciliation, even if the session writes again before the stop. `launch` stops a limited session of the row the same way once it has chosen an account (with every account cooling it refuses with `no-account` and stops nothing), and refuses with `stop-failed` while it cannot stop it. With an interview pickup it also refuses with `session-working` while `claude agents` lists a limited session of the row `working`, as it lists a grace-stopped one until the loop replaces it, and while a grace-stopped session has no recorded end: listed `done` or no longer listed, it still refuses until a tick records that end, so let the next tick run, or run `B tick`, before retrying the pickup. A limited session listed `blocked` on a usage limit, which has an idle time from the tick that found it, or one whose end a tick recorded, is stopped and replaced. A grace-stopped session listed `blocked` has no recorded idle or end time while the loop finds it grace-limited, so, like `done` or gone, it is refused with `session-working` until a tick records one.
- The loop recognises a message by "hit your … limit" and reads the cooling end from "resets [<D>, ]<T> (<TZ>)". Only the last 20 lines of the log count, and the last reset stated in them: a blocked session can resume after its reset, so an older limit line is history, and a session blocked on anything else is `session-blocked`. A message with no reset time, or with an unknown time zone, cools for one hour.

The shapes seen in real transcripts, normalized: `<T>` is a clock time such as `4:50pm` or `4pm`, `<TZ>` an IANA time zone, and `<D>` a month and day such as `Nov 20`.

- `You've hit your session limit · resets <T> (<TZ>)` (the most common)
- `You've hit your 5-hour limit · resets <T> (<TZ>)`
- `You've hit your individual spend limit · run /usage-credits to ask your admin for a higher limit · your 5-hour limit resets <T> (<TZ>)`
- `You've hit your individual spend limit · run /usage-credits to ask your admin for a higher limit · your weekly limit resets <D>, <T> (<TZ>)`
- `You've hit your individual spend limit · … · your weekly limit resets <T> (<TZ>)`
- `You've hit your monthly spend limit. /model to switch models.` (no reset time, so one hour)

## Coordinator usage limits

`coordinator_failover` defaults to `off`, including for saved batches. Set it to `on` with `config` to enable handover on each unpaused tick. A Claude coordinator qualifies when its account is cooling or a five-hour or seven-day window reaches 100% with a future reset. A uniquely listed, blocked coordinator can establish cooling through the same log check as a worker.

The target is another logged-in, non-cooling Claude subscription with readings in both windows below `usage_cap`. The lowest maximum of the two percentages wins, with ties resolved in pool order. If no target qualifies, the loop logs the reason and one event and checks again at the earliest known reset or in one hour. Launch failures back off from five minutes, doubling to a maximum of one hour. A successful transfer suppresses another from the source until its cooling period or triggering window ends.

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
