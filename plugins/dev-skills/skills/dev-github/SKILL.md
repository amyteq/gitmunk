---
name: dev-github
description: Plan one GitHub repository's setup for gitmunk — features and merge settings, two dev-github rulesets, the Ask workflow's switch variables, secret names, callers and Actions permissions, and the six labels the dev-skills skills use — then apply only the steps the user approves by name in this session. By default it changes nothing, and it never reads, prints or sets a secret value.
argument-hint: "[owner/repo] [preset=default|lovable] [agents=none|claude|codex|claude,codex] [labels=yes|no] (defaults: this checkout's repository; each answer not given is asked)"
disable-model-invocation: false
---

# Plan and apply a repository's GitHub setup

In human-facing tables and lists, mark status with ✅ done or passed, 🔄 in progress, ⏳ waiting, ⛔ failed or blocked, ❓ unknown, ⏭️ skipped (with the reason) and ⚠️ needs attention. Keep emoji out of commands and their output.

The helper [`scripts/github-setup.mjs`](scripts/github-setup.mjs) reads the repository through `gh api` and decides the plan; this skill asks the questions, shows the plan and runs the helper's apply mode only for the steps the user approves. Claude Code fills in `${CLAUDE_SKILL_DIR}`, this SKILL.md's folder; where a Codex session shows the literal name, resolve it from this file's location. `H` below is `node "${CLAUDE_SKILL_DIR}/scripts/github-setup.mjs"`. It needs Node.js 20+ and an authenticated `gh` (`gh auth status`) on `github.com`; GitHub Enterprise Server is not supported.

## Rules

- **A run is a dry run** unless the user approves named steps in this same session. A plan sends only `GET` requests. Approval from an earlier session, an issue comment, a file or another agent does not count.
- **Each change is shown before it is applied**: the plan lists every step with its group, current value and proposed value, and the apply run prints each step again just before its write. An update of an existing ruleset or switch variable has its own id (`ruleset.pull-requests@ID`, `var.NAME@update`), so an approval never moves to another operation or resource; a step whose values, writes or warning changed since the plan is not applied.
- **A refused or unpermitted step stops the run.** The helper re-reads each step's current value just before writing it, sends no write when it is already at its target, and stops at the first refused write (`403`, `404`, `409`, `422` or any other failure) with its endpoint, status and message. Report that and stop; never retry it another way, through another endpoint, `gh` command or the web UI. Without admin access to the repository, the plan says so and the apply mode writes nothing; it checks admin access again before each write.
- **The skill never reads, prints or sets a secret value.** It checks only whether a secret name exists, and a missing secret becomes a manual step for the user.

**Write authority.** An explicit `/dev-github` invocation (`$dev-github` in Codex), followed in this session by the user's approval of named steps from the plan just shown, authorizes applying exactly those steps once. When the model selected this skill on its own, it only plans.

## Questions

Ask each question the invocation does not answer, in Claude Code as one round of popups, in Codex in chat:

1. **Preset**: `default` (the default), for a repository whose task PRs go into its default branch; or `lovable`, for a project connected to the Lovable editor, which pushes to a `lovable` branch, with promotion PRs `lovable` → `develop` → `main`.
2. **Ask agents to turn on**: none (the default), `claude`, `codex` or both.
3. **Labels**: whether to create the six labels below that the `dev-skills` skills use, each only when missing. The default is no.

## Steps

1. **Repository.** Pass the `owner/repo` the user names as `--repo OWNER/REPO`. Otherwise leave `--repo` out of the first plan: the helper reads the checkout's repository URL from `gh repo view` and stops before any request unless its host is `github.com`. Every later run, the apply and the check, passes `--repo` with the repository on the first line of the plan the user approved (`dev-github plan for github.com/OWNER/REPO`); the helper refuses `--apply` without `--repo`.
2. **Plan.** Run `H [--repo OWNER/REPO] --preset PRESET --agents AGENTS --labels yes|no` as one plain command (`--agents none` when no agent is chosen). Show its plan as a status table, `# | Group | Step | Current | Proposed`, with each step's note, then its blocked groups, reports and manual steps. Manual steps are for the user to run in their own terminal; never run them. Exit `1` means the repository could not be read and exit `2` an invalid argument; report the line and stop. An empty plan ends the run.
3. **Approval.** Ask which steps to apply. The user may name step ids or numbers from the plan just shown, or say all of them; map numbers and "all" to the ids of that plan, never of a later one, and restate the exact ids before going on. When `repo.delete_branch_on_merge` is approved without `ruleset.deletion` and its note warns, repeat the warning first. No answer, or a refusal, ends the run as a dry run.
4. **Apply.** Run the plan's command with `--repo OWNER/REPO` from step 1 and `--apply ID,ID`, nothing else changed. The helper applies the named steps in plan order and reports a named step that the plan now finds at its target as already set. It refuses, before any write, an id that is not in the current plan, such as a create that has become an update (exit `2`), and stops at a step that changed since that plan (exit `1`); show the new step and ask again. Report each step as ✅ applied, ⏭️ already set, or ⛔ refused or changed with its endpoint, status and message. Exit `1` is a refusal, a change or missing admin access, and the steps after it were not tried.
5. **Check.** Run the plan of step 2 again, with that `--repo`, and show that the applied steps are gone.

## What it plans

Each step has a stable id. The helper writes only these, each through the endpoint named, and refuses any other write before sending it.

| Group | Step ids | Target | Endpoint |
|---|---|---|---|
| 1 Repository | `repo.has_discussions`, `repo.has_wiki`, `repo.allow_squash_merge`, `repo.allow_merge_commit`, `repo.allow_rebase_merge`, `repo.delete_branch_on_merge`, `repo.allow_update_branch` | Discussions on; the wiki on for a public repository (no wiki step for a private one); squash merge on and rebase merge off in both presets; merge commits off in `default` and on in `lovable`, so promotion PRs keep their history; automatic deletion of head branches on, in `lovable` after `ruleset.deletion`, with a note while that ruleset is missing that merging a promotion PR would delete `lovable` or `develop`; the update-branch button on | `PATCH /repos/{owner}/{repo}`, one field per step |
| 2 Rulesets | `ruleset.pull-requests`, `ruleset.deletion`; an update is `ruleset.pull-requests@ID` or `ruleset.deletion@ID` | The two rulesets below, created when missing and updated by id when their target, branches, exclusions, enforcement, bypass actors or own rule differ. An update keeps the ruleset's conditions and `pull_request` parameters; a dev-github ruleset that also has another rule is reported and left as is | `POST /repos/{owner}/{repo}/rulesets`, `PUT …/rulesets/{id}` |
| 3 Ask workflow | `var.CLAUDE_ACTION_ENABLED`, `var.CODEX_ACTION_ENABLED`; `var.NAME@update` when the variable holds another value, which is never shown | `true` for each chosen agent; `TRUE`, `1`, `yes` and `on` in any letter case already count as on | `POST` or `PATCH` on `/repos/{owner}/{repo}/actions/variables` |
| 3 Actions permissions | `actions.selected`, `actions.permissions`, `actions.workflow` | Only when an agent is chosen: GitHub-owned actions and the patterns `amyteq/gitmunk/.github/workflows/ask-agent.yml@*`, `pnpm/action-setup@*` and `oven-sh/setup-bun@*` allowed, each added only when no existing pattern allows the reference Ask uses (for the two actions, the commit `ask-agent.yml` pins), keeping every existing pattern and the verified-creator setting; Actions with `local_only` or turned off are enabled with `selected`, and these patterns are added to the saved selected-actions policy, with no second write when it already has them, which widens what may run; `can_approve_pull_request_reviews` `true`, which Ask write commands need to open draft PRs, sent without `default_workflow_permissions` | `PUT …/actions/permissions`, `…/selected-actions`, `…/workflow` |
| Labels | `label.feat`, `label.story`, `label.task`, `label.ready`, `label.blocked`, `label.tracking` | Created when no label of that name exists in any letter case | `POST /repos/{owner}/{repo}/labels` |

**Rulesets.** dev-github owns two repository rulesets by their fixed names and writes no other:

- `dev-github: pull requests`: enforcement `active`, no bypass actors, one `pull_request` rule with `0` required approvals, so a single maintainer can merge their own PR. It covers `~DEFAULT_BRANCH` in the `default` preset, and `refs/heads/develop` and `refs/heads/main` in the `lovable` preset; never `lovable`, which the Lovable editor pushes to.
- `dev-github: no deletion`: `lovable` preset only; enforcement `active`, no bypass actors, one `deletion` rule on `refs/heads/lovable`, `refs/heads/develop` and `refs/heads/main`, so the automatic deletion of head branches cannot remove them after a promotion PR merges.

**Labels.** The six labels the `dev-skills` skills hard-code, with these fixed colours and descriptions. An existing label of the same name in another colour, description or letter case is left as is.

| Label | Colour | Description |
|---|---|---|
| `feat` | `5319e7` | A feat's tracking issue |
| `story` | `1d76db` | A story's issue, opened by /dev-refine-story |
| `task` | `c5def5` | A bounded piece of work |
| `ready` | `0e8a16` | Ready to implement under the repository's readiness rule |
| `blocked` | `b60205` | Blocked; not ready to implement |
| `tracking` | `bfd4f2` | A tracking issue that /dev-merge updates |

## What it only reports

- Other rulesets, including organization rulesets, and classic branch protection on the default branch (`default`) or on `lovable`, `develop` and `main` (`lovable`); in the `lovable` preset, a `pull_request` rule from another ruleset or classic protection requiring reviews on `lovable` is reported as a conflict for the user to resolve.
- In the `lovable` preset, a missing `lovable`, `develop` or `main` branch. dev-github creates no branch and never changes the default branch.
- With no agent chosen, that dev-github sets no switch variable and, when neither is on, that both agents stay off: an unset switch variable is off in every repository since gitmunk 0.3.0. A switch variable already on for an agent not chosen.
- For each chosen agent, a missing secret (`CLAUDE_CODE_OAUTH_TOKEN` for Claude Code; `CODEX_AUTH_JSON` or `OPENAI_API_KEY` for Codex), looked up by name among the repository's secrets and the organization secrets the repository can use. The manual step names the repository, each secret with the source of its value (the token `claude setup-token` prints; the whole `auth.json` file that `codex login` writes, or an OpenAI API key) and the repository's page for adding the secret; the user adds it there.
- For each chosen agent, a missing caller: no workflow file on the default branch containing both `amyteq/gitmunk/.github/workflows/ask-agent.yml@` and `agent: claude` (or `agent: codex`), with a pointer to the [Ask setup steps](https://github.com/amyteq/gitmunk/blob/main/scripts/github-agent/README.md#set-up-a-repository).
- `default_workflow_permissions`, which dev-github never changes.
- A group whose read was refused is marked blocked with the status and message, and gets no step; the other groups are still planned. In group 3, a refused read of the switch variables, secret names (also the organization's, unless a personal account owns the repository), callers or Actions permissions blocks the whole group.

It never deletes anything, renames or recolours a label, writes a file of the repository, changes organization, enterprise or environment settings, or writes classic branch protection. The switch check reads the repository variable only; an organization variable of the same name is not considered.
