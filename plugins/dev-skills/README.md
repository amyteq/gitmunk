# dev-skills

Seventeen agent skills for development work in Claude Code and Codex.

| Skill | Use it to |
| --- | --- |
| `dev-review-pr` | Run bounded review and fix rounds on a PR with independent Codex or Claude Code sessions, evidence-linked dispositions and a final full review before approval. |
| `dev-refine-issue` | Turn an existing issue into a bounded work order with observable acceptance criteria, a task comment and copyable launch prompts. |
| `dev-explain` | Explain pending human decisions on an issue, PR or discussion comment and append one result comment. It decides nothing. |
| `dev-interview` | Ask the owner's pending decisions on an issue, PR or discussion (optionally its sub-issues and linked threads) in rounds of popups, and record each answer where its item sits before the next round. It never acts on a decision. |
| `dev-reply` | Find the unanswered comments that mention you in open issues, PRs and discussions, settle each question or request with you in popups, and post one confirmed reply per sender in the sender's language, with optional copies elsewhere. |
| `dev-compact` | Compress a long issue, PR or discussion thread into a summary and archive parts, after an explicit request. |
| `dev-merge` | Squash merge one reviewed PR when the owner explicitly asks: gate on the reviewed head, verify the merged tree, clean up branches and worktrees, post a closeout in the PR's language and update linked issues and trackers. Otherwise it runs as a dry run. |
| `dev-clean` | Remove stale `/tmp` leftovers and the worktrees of merged PRs once idle for 3 days, and old Docker containers or orphaned servers when configured. It plans inside the sandbox, runs once outside it on request, and installs as a daily systemd user timer; its script needs Python 3, not Node.js. |
| `dev-track` | Register every unprocessed discussion of one category (such as meeting notes) in that category's tracker discussion: digest it in place, merge its TODOs, mark it done and close it. Drafts by default; writes only with `--apply`. |
| `dev-analyse-rp` | Analyse a request pack into reviewed small units. On explicit approval, materialize planning docs or publish the issues-only preview. |
| `dev-refine-story` | Create the issue for one `STY_<n>` story from its doc, then hand it to `dev-refine-issue`. |
| `dev-batch` | Run a batch of issues through refine, implement, review and squash merge as background sessions across accounts, with one ledger in the source issue or discussion. Merges only under the owner's authorization line. `B coordinators` lists unfinished local batches and coordinator record conflicts. Add `--text` for a line-oriented listing. |
| `dev-export` | Export this account's Claude Code session records into one local zip (archive format `dev-export` version 1) for team review: this session's metrics by default, `project=`, `since=` or `all` for more, redacted transcripts only with `transcripts=yes`, and a `report.md` to read before sharing. Claude Code only; it never uploads the archive. |
| `dev-eval` | Evaluate how one skill performs from Claude Code session records, read from an account's local transcripts or a `/dev-export` zip: goal met, tokens, cost, active and elapsed time, approvals and errors per session, and for `dev-batch` with a local source a per-stage view of each batch (time without the owner's waits, tokens, approvals, review rounds, rework) next to anonymised baselines. An offline script counts; no report is written, posted or uploaded. Claude Code only. |
| [`dev-cloud-bills`](skills/dev-cloud-bills/SKILL.md) | Prints three months of cloud bills or updates a discussion ledger. Includes a monthly systemd timer. |
| [`dev-schedule`](skills/dev-schedule/SKILL.md) | Schedule one literal prompt or slash command for a fresh named local Claude Code session, with a model-free terminal entry point. |
| [`dev-github`](skills/dev-github/SKILL.md) | Plan one repository's GitHub setup (features and merge settings, two rulesets, the Ask workflow's switch variables and Actions permissions, and the six labels these skills use) and apply only the steps you approve by name. A dry run by default; it never reads, prints or sets a secret value. |

The default `ft-sty` work model uses Story keys for refinement. Feats (`docs/feats/FT_<n>_<slug>.md`) and stories (`docs/stories/STY_<n>_<slug>.md`) are source-controlled, and each feat has a GitHub tracking issue with sub-issues and labels. Decisions go in `docs/adrs/`, designs in `docs/specs/`. For issues-only planning set `{"dev-analyse-rp":{"mode":"free"}}` in the shared settings file. The analysis shows the reviewed packet and proposed parent-child mapping. Approve the shown preview to publish, then use `/dev-refine-issue <child-number>`. [Work models](references/work-model.md)

Each skill reads the consuming repository's `AGENTS.md` / `CLAUDE.md` for project rules.

**Authority.** A user's explicit request for a skill authorizes the bounded writes that skill describes (comments, issue edits, commits on the PR branch). A skill the model picks on its own writes nothing without asking. `dev-review-pr` runs the writer and reviewer on different providers; a same-provider pair runs only when the owner chooses it.

## Setup

To install the plugin in Claude Code or Codex, see the [install guide](../../docs/install.md). The helper scripts need Node.js 20+ and one locked npm package. Claude Code installs it from the plugin's `package-lock.json` when the plugin is installed. Codex does not; run the `npm ci --prefix` step in the install guide's [Codex](../../docs/install.md#codex) section after installing or updating.

The skills also need `gh` (authenticated), and `dev-review-pr` needs the `claude` and/or `codex` CLI for the sessions it launches. `dev-merge` reads `dev-review-pr`'s review reports (or a formal approval) as its merge evidence; `dev-hooks`' `guard_pr_merge` still blocks merging a PR the signed-in account did not author.

## Shared JSON settings

With `DEV_SKILLS_CONFIG` unset, helpers read `${XDG_CONFIG_HOME:-~/.config}/gitmunk/dev-skills.json`. Set the variable to an explicit path to select another file, or to an empty string to disable discovery. A missing selected file uses defaults. An unreadable or malformed file, an unknown key anywhere, or a value of the wrong type stops the operation.

- A bare `~` or leading `~/` expands to `HOME` or, if unset, the operating system's home directory. This applies to `DEV_SKILLS_CONFIG`, `XDG_CONFIG_HOME`, account directories in `accounts`, `dev-batch.accounts` and `dev-eval.accounts`, and the paths in `dev-export.out` and `dev-analyse-rp.root`. Helpers leave `~name` and environment variable references such as `$HOME` literal.
- The same expansion applies to the corresponding command arguments and to `DEV_BATCH_ACCOUNTS`, `DEV_EVAL_ACCOUNTS`, `DEV_EXPORT_OUT` and `DEV_ANALYSE_RP_ROOT`. It also applies to the current account directory from `CLAUDE_CONFIG_DIR`, which defaults to `~/.claude`.
- The batch launcher passes a `dev-batch.mcp` path through unchanged, including any leading `~/`.
- Relative account, export and analysis paths in the settings file start in the selected file's directory. With `DEV_SKILLS_CONFIG='~/cfg/dev-skills.json'`, `"out": "archives/"` writes under `~/cfg/archives/` even if `dev-skills.json` is a symlink to a file elsewhere.
- Relative arguments and environment values, including the file selector, start at the caller's working directory.
- Use UTF-8 JSON. Outside strings, `//` starts a line comment and `/* ... */` encloses a block comment. Comments count as whitespace. URLs and comment markers inside strings stay intact. All other JSON syntax remains strict, including the ban on trailing commas.

```json
{
  "accounts": [
    { "alias": "Alpha", "dir": "/example/accounts/alpha" },
    { "alias": "Beta", "dir": "/example/accounts/beta" }
  ],
  "roles": {
    "coordinator": { "agent": "claude", "accounts": ["Alpha"], "model": "opus", "effort": "high" },
    "impl": { "agent": "codex", "profile": "build" },
    "fixer": { "agent": "codex", "profile": "fix" },
    "reviewer": { "agent": "claude", "accounts": ["Beta"], "model": "opus", "effort": "high" }
  },
  "dev-batch": { "cap": 2 },
  "dev-review-pr": { "rounds": 5 }
}
```

Each key resolves independently. Invocation arguments take priority, followed by the skill's environment variable, its JSON section, a shared role or account pool, and the built-in default. All sections are optional. A role names its agent, model, effort, Codex profile or Claude account aliases. When a shared role names an agent, its model, effort and profile apply only while that agent is selected. Declare each referenced alias in the shared pool. The checker validates the file offline. Put provider URLs and key-variable names in the provider configuration, and keep credentials in their existing stores. The advisory `coordinator` role describes a preference. A handover selects the next coordinator from the batch's accounts.

For one release, these old spellings produce a deprecation warning and resolve to the corresponding new key. Using both spellings in one invocation, environment or JSON section is an error. When `config`, `pause` or `resume` writes a batch during that release, it saves both spellings so a loop started before the upgrade can read the updated settings.

| Surface | Old spelling | New spelling |
| --- | --- | --- |
| Batch arguments and JSON | `implement`, `implement_profile` | `impl`, `impl_profile` |
| Batch arguments and JSON | `writer`, `writer_model`, `writer_effort`, `writer_profile` | `fixer`, `fixer_model`, `fixer_effort`, `fixer_profile` |
| Batch environment | `DEV_BATCH_IMPLEMENT`, `DEV_BATCH_IMPLEMENT_PROFILE`, `DEV_BATCH_WRITER` and its suffixes | `DEV_BATCH_IMPL`, `DEV_BATCH_IMPL_PROFILE`, `DEV_BATCH_FIXER` and the corresponding `_MODEL`, `_EFFORT`, `_PROFILE` suffixes |
| Interview arguments and JSON | `ask-lang`, `note-lang` | `ask_lang`, `note_lang`. The existing variables are `DEV_INTERVIEW_ASK_LANG` and `DEV_INTERVIEW_NOTE_LANG`. |

| Section | JSON keys and types |
| --- | --- |
<<<<<<< HEAD
| `dev-batch` | Integer `model_auto_compact_token_limit`. Positive integers `cap` and `rounds`. Integer percentages `usage_cap` and `review_usage_cap` (1–100). An omitted review cap inherits `usage_cap`. Set `coordinator_failover` to `"on"` to hand a limited coordinator over to an eligible Claude subscription. The default is `"off"`. Positive safe integers `review_long_round` (default 5) and `review_long_reopens` (default 2). An account array for `accounts`. A nonblank string for `first_party_provider`. A number greater than 1 or the string `"off"` for `cost_alert`. An integer or string for `autocompact`. Strings for `merge`, `impl`, `impl_profile`, `impl_model`, `impl_effort`, `reviewer`, `fixer`, `model`, `effort`, `reviewer_model`, `reviewer_effort`, `fixer_model`, `fixer_effort`, `reviewer_profile`, `fixer_profile`, `abbr`, `mcp` and `slots`. Each role profile requires that role to resolve to `codex`. |
=======
| `dev-batch` | Integer `model_auto_compact_token_limit`. Positive integers `cap` and `rounds`. Integer percentages `usage_cap`, `review_usage_cap` and `codex_usage_cap` (1–100). Both role caps inherit `usage_cap` when omitted. Positive safe integers `review_long_round` (default 5) and `review_long_reopens` (default 2). An account array for `accounts`. A nonblank string for `first_party_provider`. A number greater than 1 or the string `"off"` for `cost_alert`. An integer or string for `autocompact`. Strings for `merge`, `impl`, `impl_model`, `impl_effort`, `reviewer`, `fixer`, `model`, `effort`, `reviewer_model`, `reviewer_effort`, `fixer_model`, `fixer_effort`, `abbr`, `mcp` and `slots`. Codex roles accept a profile name or an ordered profile array in `impl_profile`, `reviewer_profile` and `fixer_profile`. |
>>>>>>> a3a7db9a3819d68ad0d4917047739e1b3b1516fc
| `dev-clean` | Nonnegative numbers for `min_age_hours`, `container_age_days` and `server_age_hours`. Boolean `docker`. Strings for `tmp_names`, `docker_protect` and `server_ports`, using the flag's list syntax. |
| `dev-explain` | Strings `type` and `lang`. Boolean `branch_helper` also controls the branch lookup used by `dev-interview`. |
| `dev-interview` | Language-tag strings `ask_lang` and `note_lang`. |
| `dev-merge` | Strings `rebuildable` and `scratch` hold comma-separated cleanup patterns. Review cleanup uses the same lists and protected paths. |
| `dev-export` | Strings `out` and `labels`. Labels use the existing comma-separated mapping and also apply to local evaluation records. |
| `dev-eval` | An account array for `accounts`. Email lookup checks `DEV_EVAL_ACCOUNTS`, `DEV_BATCH_ACCOUNTS`, `dev-eval.accounts`, `dev-batch.accounts`, then shared `accounts` before the current config directory. |
| `dev-review-pr` | Integer percentage `usage_cap` (1–100, default 80, `DEV_REVIEW_PR_USAGE_CAP`). Integer `model_auto_compact_token_limit`. Boolean `run_dir_helper`, positive integer `rounds`, and strings `reviewer` and `fixer` with optional `_model` and `_effort` strings. Each Codex role accepts a `_profile` name or ordered array. Integer `codex_usage_cap` (1–100) inherits `usage_cap`. The corresponding environment variables start with `DEV_REVIEW_PR_`. |
| `dev-analyse-rp` | `mode` accepts `ft-sty` (default) or `free`. String `root` selects the parent directory for result packets. |
| `dev-compact` | String `wrap` (`soft` or `keep`) and positive integer `threshold`. The invocation selects the target and the level of content removal. |
| `dev-reply` | String `since` for the lookback, such as `"12h"` or `"5d"`. The invocation selects reply and copy destinations. |
| `dev-track`, `dev-refine-story`, `dev-refine-issue` | No file keys. Tracking categories, destination threads, story and ticket identifiers, operations and write authority come from the invocation or the skill's existing context. |

An account array contains directory strings or objects with a string `dir` and optional string `alias`. In `dev-batch.accounts`, `dev-eval.accounts`, `DEV_BATCH_ACCOUNTS` and `DEV_EVAL_ACCOUNTS`, a string matching a top-level account alias is an error even if that directory exists. This includes positional aliases such as `A1` and `A2` assigned to entries that omit `alias`. Any other string with no `/` and no leading `~` must name an existing directory or a symlink to one. File settings look for that directory beside the settings file. Environment variables use the caller's working directory. To give a directory an alias, use an object such as `{ "alias": "A1", "dir": "acct" }`. Store only preferences in this file. Keep credentials in their existing credential stores. The owner's invocation still supplies all authorization, including the batch merge clause. A batch records its resolved settings and sources at initialization. Use its authorized `config` command to change them.

### Codex profile lists

Set a shared Codex role’s `profile` to an ordered JSON array such as `["chatgpt", "azure"]`. The same array works for `impl_profile`, `reviewer_profile` and `fixer_profile` in `dev-batch`, and for the two review roles in `dev-review-pr`. Use comma-separated names in batch `init` or `config` arguments, the corresponding `DEV_BATCH_*_PROFILE` and `DEV_REVIEW_PR_*_PROFILE` variables, and the phase launcher’s `--profile chatgpt,azure`. Names in a list must be distinct. A plain name fixes the route and skips usage checks. A one-element JSON array still applies the cap.

With a list, the launcher prefers the first available subscription while every reported window for the `CODEX_HOME` login is below `codex_usage_cap`. A provider whose definition names an `env_key` is metered. When any window reaches the cap or the login reports a limit, the launcher takes the first available metered profile. Python 3 and the installed `codex app-server` supply the usage reading. An unavailable reading permits the first subscription outside cooldown. A metered-only list skips the reading.

Set the batch cap with `config codex_usage_cap=70`, `DEV_BATCH_CODEX_USAGE_CAP` or the JSON key. The default follows `usage_cap`, including later batch edits. Standalone reviews accept `DEV_REVIEW_PR_CODEX_USAGE_CAP` or their JSON key and otherwise use the review’s `usage_cap` (default 80). A batch review inherits the batch’s Codex cap. A rate-limit failure cools its selected profile. The batch retries at the same attempt number. A review coordinator reconciles writer changes and relaunches the same phase with the next attempt number.

### Claude account selection

| Launcher | How it selects the account |
| --- | --- |
| dev-batch Claude stage launches | Check login and cooling, then prefer the coordinator's eligible subscription, the lowest usage, unknown usage, and finally a free metered account. Review subscriptions need both windows below the general and review caps. |
| `/dev-batch handover` | Choose another logged-in account by usage under the batch cap and cooling rules. |
| `/dev-batch handover acct=…` | Check the named account's login. A subscription at or above the batch cap can take over with a warning. |
| Standalone `/dev-review-pr` | Choose once for each Claude role with an account list. Prefer the current eligible subscription, then the lowest usage. Both subscription windows must be below `dev-review-pr.usage_cap`. A role without a list keeps the session's account, as does a batch review. |
| `session.mjs launch --account` | Use the named alias or directory and check its login before launch. |
| dev-schedule `--profile` | Resolve the named alias or directory at scheduling time. Check its first-party subscription login at dispatch. |

Subscription usage comes from the status line installed by `/dev-batch setup`. A missing five-hour or seven-day reading makes a subscription ineligible for standalone review. Manual and scheduled launches look up aliases in `DEV_BATCH_ACCOUNTS`, then `dev-batch.accounts`, then shared `accounts`. With no pool configured, `A1` names the current config directory.

### Child compaction

Batch refinement, implementation, review, merge and coordinator handover use the resolved setting for each new child. The independent PR reviewer and fixer resolve it for their own agent. Changes take effect on launch.

| Root preset in `dev-skills.json` | Claude child | Bounded Codex child |
| --- | --- | --- |
| `{}` or `{"model_auto_compact_token_limit":320000}` | `--autocompact 320k` | Requests a 320000-token ceiling |
| `{"model_auto_compact_token_limit":368000}` | `--autocompact 368k` | Requests a 368000-token ceiling |
| `{"model_auto_compact_token_limit":0}` or `{"model_auto_compact_token_limit":-1}` | Sets `DISABLE_AUTO_COMPACT=1` in the child and omits the window flag. Manual `/compact` remains available. | Starts ordinary `codex exec` with both sizing overrides omitted. Native Codex may still compact. |

These examples assume no higher-priority choice. Use JSON integers for the numeric key. Every negative integer selects off. Claude Code 2.1.337 has a 100000-token minimum for a positive window. A request of 64000 therefore launches with `100k`. Claude reserves part of the window before compacting. Its batch setting accepts signed token counts, windows such as `autocompact=300k` and `368k`, or native `auto`. A saved `300k` with explicit or unknown provenance keeps that value. A saved `300k` marked as the former default moves to `320k`. The launcher applies the selected window or disable control to the child environment only. [Claude environment reference](https://code.claude.com/docs/en/env-vars)

For example, a Codex batch with `impl_profile=build` resolves a request in the following order.

1. A batch stage override such as `model_auto_compact_token_limit=250000` wins. The batch also accepts `DEV_BATCH_MODEL_AUTO_COMPACT_TOKEN_LIMIT` and the numeric key in its JSON section. A PR phase accepts `--model-auto-compact-token-limit 250000`, `DEV_REVIEW_PR_MODEL_AUTO_COMPACT_TOKEN_LIMIT` or the numeric key in `dev-review-pr`. Invocation precedes environment and then the skill section. At the same batch layer the Claude-specific `autocompact` wins for Claude.
2. Without the stage override, `model_auto_compact_token_limit = 368000` in the selected Codex profile wins over a root JSON preset of 320000. Batch implementation and PR phases read `$CODEX_HOME/NAME.config.toml` when it is a file. Otherwise they read `[profiles.NAME]` in `config.toml`. Codex 0.174 accepts `codex --profile NAME` only with the file form and the legacy profile selector and table removed from `config.toml`.
3. Without a profile ceiling, the explicit root preset wins over a matching base `config.toml` ceiling of 180000. With an empty root preset, that base ceiling applies. With all four settings absent the child requests 320000.

For positive requests, a native `model_context_window` must be a positive integer for the selected model and provider. A model or provider change drops a window specific to the previous route. For the built-in OpenAI route, the launcher can read the installed binary’s offline catalog with `codex debug models --bundled`. It uses the matching model’s supported larger window when its standard window would constrain the request. For a custom deployment, set the verified window on its model/provider profile. A catalog maximum alone leaves the deployment’s native window choice in place and its effective threshold unknown.

The session or phase record distinguishes the requested ceiling from the calculated native limit. For a resolved window, Codex 0.174.0 uses the smaller of the request and 90% of the window, rounded down. Offline child-process fixtures request 320000 on the subscription model `small` at 128000 (limit 115200) and on the custom `large` deployment at 400000 (limit 320000). An unknown window produces a null limit. The figures describe the expected native model limit. The fixtures capture argv, the child environment, worktree permissions and provider key references without a provider call. [Native model limit](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/protocol/src/openai_models.rs#L565-L586) · [Independent full-window trigger](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/core/src/session/context_window.rs#L85-L118)

## Role worktrees

Run the installed helper from the repository checkout. Give each independent PR review a unique run ID and pass its verified head.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/worktree.mjs" add --pr 7 --role review --ref "$pr_head" --run "$run_id"
node "${CLAUDE_PLUGIN_ROOT}/scripts/worktree.mjs" remove --pr 7 --ref "$pr_head" --run "$run_id"
```

Add returns the registered path and head as JSON. PR roles are `check`, `review` and `writer`. Removal can select one role with `--role`. The run’s clean, detached check and review worktrees can go at closeout. Writer worktrees remain eligible for the separate merge cleanup. The removal results give an outcome and, for a retained path, its reason.

The issue form uses `--issue <n> --role implement --batch <state-dir> --repo <owner/repo>`. A batch recovers its existing registration, including edits from a previous attempt. Issue removal reports `batch-recovery` and keeps the registered worktree.

## Check quoted evidence

To find several literal quotations in saved evidence, write a nonempty JSON array to `checks.json` in the run's private scratch directory.

```json
[
  {"file": "review.md", "literal": "Acceptance criteria"},
  {"file": "review.md", "literal": "Integration tests passed"}
]
```

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/check-text.mjs" --input "/path/to/run/checks.json"
```

Each `file` is a regular UTF-8 file beneath the directory containing the manifest. Use relative paths. The manifest and the entries below its directory must not be symlinks. Each `literal` is a nonempty, single-line string.

The helper returns one `{file, literal, lines}` object per request in a JSON array, preserving order and duplicates. `lines` lists every line that contains the quote, numbered from 1; a missing quote has `lines: []`. Exit 0 means every quote matched exactly one line. Exit 1 returns the full results when at least one quote is missing or ambiguous (on more than one line); lengthen an ambiguous quote until it is unique. Exit 2 indicates invalid input or a file error. For a quote that could appear in any of several snapshots, list each file explicitly and use the per-file matches.

## Test

```bash
npm ci && npm test
```
