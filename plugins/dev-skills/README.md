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
| `dev-analyse-rp` | Analyse a requirements programme into a reviewed proposal of feats and stories, then, on explicit authorization, materialize the docs, labels and tracking issues in one docs PR. |
| `dev-refine-story` | Create the issue for one `STY_<n>` story from its doc, then hand it to `dev-refine-issue`. |
| `dev-batch` | Run a batch of issues through refine, implement, review and squash merge as background sessions across accounts, with one ledger in the source issue or discussion. Merges only under the owner's authorization line. |
| `dev-export` | Export this account's Claude Code session records into one local zip (archive format `dev-export` version 1) for team review: this session's metrics by default, `project=`, `since=` or `all` for more, redacted transcripts only with `transcripts=yes`, and a `report.md` to read before sharing. Claude Code only; it never uploads the archive. |
| `dev-eval` | Evaluate how one skill performs from Claude Code session records, read from an account's local transcripts or a `/dev-export` zip: goal met, tokens, cost, active and elapsed time, approvals and errors per session, and for `dev-batch` with a local source a per-stage view of each batch (time without the owner's waits, tokens, approvals, review rounds, rework) next to anonymised baselines. An offline script counts; no report is written, posted or uploaded. Claude Code only. |
| [`dev-cloud-bills`](skills/dev-cloud-bills/SKILL.md) | Prints three months of cloud bills or updates a discussion ledger. Includes a monthly systemd timer. |
| [`dev-schedule`](skills/dev-schedule/SKILL.md) | Schedule one literal prompt or slash command for a fresh named local Claude Code session, with a model-free terminal entry point. |
| [`dev-github`](skills/dev-github/SKILL.md) | Plan one repository's GitHub setup (features and merge settings, two rulesets, the Ask workflow's switch variables and Actions permissions, and the six labels these skills use) and apply only the steps you approve by name. A dry run by default; it never reads, prints or sets a secret value. |

`dev-analyse-rp` and `dev-refine-story` follow the `ft-sty` work model: feats (`docs/feats/FT_<n>_<slug>.md`) and stories (`docs/stories/STY_<n>_<slug>.md`) are source-controlled, and each feat has a GitHub tracking issue with sub-issues and labels. Decisions go in `docs/adrs/`, designs in `docs/specs/`. Paths, labels and key formats are fixed to the `ft-sty` defaults; see [`references/work-model.md`](references/work-model.md).

Each skill reads the consuming repository's `AGENTS.md` / `CLAUDE.md` for project rules.

**Authority.** A user's explicit request for a skill authorizes the bounded writes that skill describes (comments, issue edits, commits on the PR branch). A skill the model picks on its own writes nothing without asking. `dev-review-pr` runs the writer and reviewer on different providers; a same-provider pair runs only when the owner chooses it.

## Setup

To install the plugin in Claude Code or Codex, see the [install guide](../../docs/install.md). The helper scripts need Node.js 20+ and one locked npm package. Claude Code installs it from the plugin's `package-lock.json` when the plugin is installed. Codex does not; run the `npm ci --prefix` step in the install guide's [Codex](../../docs/install.md#codex) section after installing or updating.

The skills also need `gh` (authenticated), and `dev-review-pr` needs the `claude` and/or `codex` CLI for the sessions it launches. `dev-merge` reads `dev-review-pr`'s review reports (or a formal approval) as its merge evidence; `dev-hooks`' `guard_pr_merge` still blocks merging a PR the signed-in account did not author.

## Shared JSON settings

With `DEV_SKILLS_CONFIG` unset, helpers read `${XDG_CONFIG_HOME:-~/.config}/gitmunk/dev-skills.json`. Set the variable to an explicit path to select another file, or to an empty string to disable discovery. Use absolute paths across working directories. A missing selected file uses defaults. An unreadable or malformed file, an unknown key anywhere, or a value of the wrong type stops the operation. The file must be UTF-8 JSON.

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

Each key resolves independently. Invocation arguments take priority, followed by the skill's environment variable, its JSON section, a shared role or account pool, and the built-in default. All sections are optional. A role names its agent, model, effort, Codex profile or Claude account aliases. When a shared role names an agent, its model, effort and profile apply only while that agent is selected. Declare each referenced alias in the shared pool. The checker validates the file offline. Put provider URLs and key-variable names in the provider configuration, and keep credentials in their existing stores. The advisory `coordinator` role describes a preference. The active session and explicit `handover acct=…` select the coordinator.

For one release, these old spellings produce a deprecation warning and resolve to the corresponding new key. Using both spellings in one invocation, environment or JSON section is an error. When `config`, `pause` or `resume` writes a batch during that release, it saves both spellings so a loop started before the upgrade can read the updated settings.

| Surface | Old spelling | New spelling |
| --- | --- | --- |
| Batch arguments and JSON | `implement`, `implement_profile` | `impl`, `impl_profile` |
| Batch arguments and JSON | `writer`, `writer_model`, `writer_effort`, `writer_profile` | `fixer`, `fixer_model`, `fixer_effort`, `fixer_profile` |
| Batch environment | `DEV_BATCH_IMPLEMENT`, `DEV_BATCH_IMPLEMENT_PROFILE`, `DEV_BATCH_WRITER` and its suffixes | `DEV_BATCH_IMPL`, `DEV_BATCH_IMPL_PROFILE`, `DEV_BATCH_FIXER` and the corresponding `_MODEL`, `_EFFORT`, `_PROFILE` suffixes |
| Interview arguments and JSON | `ask-lang`, `note-lang` | `ask_lang`, `note_lang`. The existing variables are `DEV_INTERVIEW_ASK_LANG` and `DEV_INTERVIEW_NOTE_LANG`. |

| Section | JSON keys and types |
| --- | --- |
| `dev-batch` | Positive integers `cap` and `rounds`. Integer percentages `usage_cap` and `review_usage_cap` (1–100). An omitted review cap inherits `usage_cap`. Positive safe integers `review_long_round` (default 5) and `review_long_reopens` (default 2). An account array for `accounts`. A nonblank string for `first_party_provider`. A number greater than 1 or the string `"off"` for `cost_alert`. Strings for `merge`, `impl`, `impl_profile`, `impl_model`, `impl_effort`, `reviewer`, `fixer`, `model`, `effort`, `reviewer_model`, `reviewer_effort`, `fixer_model`, `fixer_effort`, `reviewer_profile`, `fixer_profile`, `autocompact`, `abbr`, `mcp` and `slots`. Each role profile requires that role to resolve to `codex`. |
| `dev-clean` | Nonnegative numbers for `min_age_hours`, `container_age_days` and `server_age_hours`. Boolean `docker`. Strings for `tmp_names`, `docker_protect` and `server_ports`, using the flag's list syntax. |
| `dev-explain` | Strings `type` and `lang`. Boolean `branch_helper` also controls the branch lookup used by `dev-interview`. |
| `dev-interview` | Language-tag strings `ask_lang` and `note_lang`. |
| `dev-merge` | Strings `rebuildable` and `scratch` hold comma-separated cleanup patterns. Review cleanup uses the same lists and protected paths. |
| `dev-export` | Strings `out` and `labels`. Labels use the existing comma-separated mapping and also apply to local evaluation records. |
| `dev-eval` | An account array for `accounts`. Email lookup checks `DEV_EVAL_ACCOUNTS`, `DEV_BATCH_ACCOUNTS`, `dev-eval.accounts`, `dev-batch.accounts`, then shared `accounts` before the current config directory. |
| `dev-review-pr` | Boolean `run_dir_helper`, positive integer `rounds`, and strings `reviewer` and `fixer` with optional `_model`, `_effort` and `_profile` keys for each. The corresponding environment variables start with `DEV_REVIEW_PR_`. |
| `dev-analyse-rp` | String `root`, the parent directory for result packets. |
| `dev-compact` | String `wrap` (`soft` or `keep`) and positive integer `threshold`. The invocation selects the target and the level of content removal. |
| `dev-reply` | String `since` for the lookback, such as `"12h"` or `"5d"`. The invocation selects reply and copy destinations. |
| `dev-track`, `dev-refine-story`, `dev-refine-issue` | No file keys. Tracking categories, destination threads, story and ticket identifiers, operations and write authority come from the invocation or the skill's existing context. |

An account array contains directory strings or objects with a string `dir` and optional string `alias`. Store only preferences in this file. Keep credentials in their existing credential stores. The owner's invocation still supplies all authorization, including the batch merge clause. A batch records its resolved settings and sources at initialization. Use its authorized `config` command to change them.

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
