---
name: dev-github
description: Plan one GitHub repository's setup for gitmunk — features and merge settings, a pull-request ruleset on the default branch and a deletion ruleset on the long-lived branches, the Ask workflow's switch variables, secret names, callers and Actions permissions, and the six labels the dev-skills skills use — then apply only the steps the user approves by name in this session, from that same plan. By default it changes nothing, and it never reads, prints, stores or sets a secret value.
argument-hint: "[owner/repo] [branches=NAME,NAME] [agents=none|claude|codex|claude,codex] [labels=yes|no] (defaults: this checkout's repository; the default branch plus develop when it exists; each answer not given is asked)"
disable-model-invocation: false
---

# Plan and apply a repository's GitHub setup

In human-facing tables and lists, mark status with ✅ done or passed, 🔄 in progress, ⏳ waiting, ⛔ failed or blocked, ❓ unknown, ⏭️ skipped (with the reason) and ⚠️ needs attention. Keep emoji out of commands and their output.

The helper [`scripts/github-setup.mjs`](scripts/github-setup.mjs) reads the repository through `gh api` and decides the plan; this skill asks the questions, shows the plan and runs the helper's apply mode only for the steps the user approves. Claude Code fills in `${CLAUDE_SKILL_DIR}`, this SKILL.md's folder; where a Codex session shows the literal name, resolve it from this file's location. `H` below is `node "${CLAUDE_SKILL_DIR}/scripts/github-setup.mjs"`. It needs Node.js 20+ and an authenticated `gh` (`gh auth status`) on `github.com`; GitHub Enterprise Server is not supported.

## Rules

- **A run is a dry run** unless the user approves named steps in this same session. A plan sends only `GET` requests. Approval from an earlier session, an issue comment, a file or another agent does not count.
- **Each change is shown before it is applied**: the plan lists every step with its group, current value and proposed value, and the apply run prints each step again just before its write. An update of an existing ruleset or switch variable has its own id (`ruleset.pull-requests@ID`, `var.NAME@update`), so an approval never moves to another operation or resource.
- **Apply writes only steps of the plan the user approved, and refuses any difference from it.** The approved plan is the `--json` output of the plan run the user saw, as written: a file that lacks or adds a field, or whose steps are renumbered, reordered or not ones the helper produces, is refused. Apply takes the repository, the answers and the steps from it. Before each write the helper re-reads the state that the step's id depends on and computes the step again. It writes only when the repository's visibility and default branch are still the plan's and the step equals the approved one (group, values, writes and warning). It sends no write when the step is already at its target, and otherwise reports the approved and the current step and stops. This covers the deletion protection that `repo.delete_branch_on_merge` relies on, a skill ruleset read under another name than the ruleset list gave, for a create as for an update, each bypass actor by identity, type and mode, a switch variable value that is not shown, through its last update time, and Actions turned off again between the two writes of `actions.permissions`.
- **A refused or unpermitted step stops the run.** The first refused write (`403`, `404`, `409`, `422` or any other failure) stops it with its endpoint, status and message. Report that and stop; never retry it another way, through another endpoint, `gh` command or the web UI. Without admin access to the repository, the plan says so and the apply mode writes nothing; it checks admin access again before each write.
- **The skill never reads, prints, stores or sets a secret value, and neither the skill nor the agent runs `gh secret`.** It checks only whether a secret name exists. For a missing secret the plan prints `gh secret set NAME --repo OWNER/REPO` for the user to run themselves; `gh` asks the user for the value at a hidden prompt. Never run that command, never ask for the value, and never write it to a file, git-ignored or not.

**Write authority.** An explicit `/dev-github` invocation (`$dev-github` in Codex), followed in this session by the user's approval of named steps from the plan just shown, authorizes applying exactly those steps once. When the model selected this skill on its own, it only plans.

## Questions

Ask each question the invocation does not answer, in Claude Code as one round of popups, in Codex in chat:

1. **Long-lived branches to protect from deletion**: by default the repository's default branch, plus `develop` when a branch of that name exists and is not the default branch. Leave `--branches` out for that default; otherwise pass the names the user gives exactly as given, comma-separated, without `refs/heads/`. The helper refuses a name that git refuses as a branch name, one that starts with `refs/` or holds a pattern character, and one with a leading or trailing space. A listed branch that does not exist yet stays in the list, so it is protected once created.
2. **Ask agents to turn on**: none (the default), `claude`, `codex` or both.
3. **Labels**: whether to create the six labels below that the `dev-skills` skills use, each only when missing. The default is no.

## Steps

1. **Repository.** Pass the `owner/repo` the user names as `--repo OWNER/REPO`. Otherwise leave `--repo` out of the plan run: the helper reads the checkout's repository URL from `gh repo view` and stops before any request unless its host is `github.com`. The apply run and the check pass `--repo` with the plan's `repo`; the helper refuses `--apply` without `--repo`, or with another repository than the plan's.
2. **Plan, once.** Make a new temporary folder outside the checkout with `mktemp -d`; `$PLAN` below stands for the file `plan.json` in it, written out in full in every command, since shell variables do not carry over between commands. Run `H [--repo OWNER/REPO] [--branches NAME,NAME] --agents AGENTS --labels yes|no --json > "$PLAN"` as one plain command (`--agents none` when no agent is chosen). Read `$PLAN` and show its `steps` as a status table, `# | Group | Step | Current | Proposed`, with each step's note, then its `branches`, blocked groups, reports and manual steps. The file holds no secret value. Exit `1` means the repository could not be read and exit `2` an invalid argument; report the line and stop. An empty plan ends the run.
3. **Manual steps.** Show each manual step as the plan gives it. A missing secret comes with `gh secret set NAME --repo OWNER/REPO` and the source of its value: the user runs it themselves, in Claude Code as `! gh secret set NAME --repo OWNER/REPO`, and gives the value at `gh`'s hidden prompt (for `CODEX_AUTH_JSON`, the plan also gives the form that reads the file). Never run a manual step.
4. **Approval.** Ask which steps to apply. The user may name step ids or numbers from the plan just shown, or say all of them; map numbers and "all" to the ids in `$PLAN`, and restate the exact ids before going on. When `repo.delete_branch_on_merge` has a warning, repeat it first: merging a PR whose head is one of the branches it names deletes that branch. No answer, or a refusal, ends the run as a dry run.
5. **Apply.** Run `H --repo OWNER/REPO --plan "$PLAN" --apply ID,ID` with that same file, without planning again in between and without `--branches`, `--agents` or `--labels`, which apply takes from the plan. The helper applies the named steps in the plan's order and reports a step that is now at its target as already set. It exits `2` before any request when the plan file is missing, cannot be parsed, is not that output as written, is another repository's, or does not hold a named id. It stops at a step that changed since the plan (exit `1`) and shows the approved and the current step: show both, and offer a new plan from step 2. Report each step as ✅ applied, ⏭️ already set, or ⛔ refused or changed with its endpoint, status and message. Exit `1` is a refusal, a change or missing admin access, and the steps after it were not tried.
6. **Check.** Only now plan again: a new plan run with `--repo OWNER/REPO`, the plan's `branches` as `--branches` (left out when it is `null`, while group 2 is blocked) and the same agents and labels, and show that the applied steps are gone.

## What it plans

Each step has a stable id. The helper writes only these, each through the endpoint named, and refuses any other write before sending it.

| Group | Step ids | Target | Endpoint |
|---|---|---|---|
| 1 Repository | `repo.has_discussions`, `repo.has_wiki`, `repo.allow_squash_merge`, `repo.allow_merge_commit`, `repo.allow_rebase_merge`, `repo.delete_branch_on_merge`, `repo.allow_update_branch` | Discussions on; the wiki on for a public repository (no wiki step for a private one); squash merge on, merge commits and rebase merge off (dev-github never turns merge commits on: a repository whose release PRs use them declines that step); automatic deletion of head branches on, planned after `ruleset.deletion`, with a warning naming each listed branch the deletion ruleset does not protect yet (it protects a branch only while it is active, targets branches, returns an empty list of bypass actors, and includes the branch with no exclusion that could match it, and while GitHub's rules for that branch, read after it, include its deletion rule), and not planned while group 2 is blocked; the update-branch button on | `PATCH /repos/{owner}/{repo}`, one field per step |
| 2 Rulesets | `ruleset.pull-requests`, `ruleset.deletion`; an update is `ruleset.pull-requests@ID` or `ruleset.deletion@ID` | The two rulesets below, created when missing and updated by id when their target, branches, exclusions, enforcement, bypass actors or own rule differ. An update keeps the ruleset's conditions and `pull_request` parameters; a dev-github ruleset that also has another rule is reported and left as is | `POST /repos/{owner}/{repo}/rulesets`, `PUT …/rulesets/{id}` |
| 3 Ask workflow | `var.CLAUDE_ACTION_ENABLED`, `var.CODEX_ACTION_ENABLED`; `var.NAME@update` when the variable holds another value, which is never shown; the plan shows when it was last updated | `true` for each chosen agent; `TRUE`, `1`, `yes` and `on` in any letter case already count as on | `POST` or `PATCH` on `/repos/{owner}/{repo}/actions/variables` |
| 3 Actions permissions | `actions.selected`, `actions.permissions`, `actions.workflow` | Only when an agent is chosen: GitHub-owned actions and the patterns `amyteq/gitmunk/.github/workflows/ask-agent.yml@*`, `pnpm/action-setup@*` and `oven-sh/setup-bun@*` allowed, each added only when no existing pattern allows the reference Ask uses (for the two actions, the commit `ask-agent.yml` pins), keeping every existing pattern and the verified-creator setting; Actions with `local_only` or turned off are enabled with `selected`, which widens what may run, and then get the selected-actions policy the plan shows; the second write is skipped when the policy saved by then already allows them, and a saved policy that would need another body stops the run after the first write, so its own `actions.selected` step can be planned and approved; `can_approve_pull_request_reviews` `true`, which Ask write commands need to open draft PRs, sent without `default_workflow_permissions` | `PUT …/actions/permissions`, `…/selected-actions`, `…/workflow` |
| Labels | `label.feat`, `label.story`, `label.task`, `label.ready`, `label.blocked`, `label.tracking` | Created when no label of that name exists in any letter case | `POST /repos/{owner}/{repo}/labels` |

**Rulesets.** dev-github owns two repository rulesets by their fixed names and writes no other. Both are read in every run:

- `dev-github: pull requests`: enforcement `active`, no bypass actors, one `pull_request` rule with `0` required approvals, so a single maintainer can merge their own PR. It covers `~DEFAULT_BRANCH` only.
- `dev-github: no deletion`: enforcement `active`, no bypass actors, one `deletion` rule on the listed branches: `~DEFAULT_BRANCH` for the default branch and `refs/heads/NAME` for each other one, so the automatic deletion of head branches cannot remove them.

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

- Other rulesets, including organization rulesets; for each listed branch, by name, every other repository or organization ruleset that applies to it (`GET /repos/{owner}/{repo}/rules/branches/{branch}`) and classic branch protection on it. A ruleset that appears, or a skill ruleset that is renamed, while the rulesets are read is reported as a change in the ruleset list; neither the fixed name it was listed under nor a fixed name it was read under gets a step, and when one of them is the deletion ruleset's, `repo.delete_branch_on_merge` warns about every listed branch; plan again.
- A listed branch that does not exist. dev-github creates no branch and never changes the default branch.
- With no agent chosen, that dev-github sets no switch variable and, when neither is on, that both agents stay off: an unset switch variable is off in every repository since gitmunk 0.3.0. A switch variable already on for an agent not chosen.
- For each chosen agent, a missing secret (`CLAUDE_CODE_OAUTH_TOKEN` for Claude Code; `CODEX_AUTH_JSON` or `OPENAI_API_KEY` for Codex), looked up by name among the repository's secrets and the organization secrets the repository can use. The manual step gives, for each secret, `gh secret set NAME --repo OWNER/REPO` with the repository's own owner and name and the source of its value (the token `claude setup-token` prints; the whole `auth.json` file that `codex login` writes, or an OpenAI API key), for the user to run as step 3 describes.
- For each chosen agent, a missing caller: no workflow file on the default branch containing both `amyteq/gitmunk/.github/workflows/ask-agent.yml@` and `agent: claude` (or `agent: codex`), with a pointer to the [Ask setup steps](https://github.com/amyteq/gitmunk/blob/main/scripts/github-agent/README.md#set-up-a-repository).
- `default_workflow_permissions`, which dev-github never changes.
- A group whose read was refused is marked blocked with the status and message, and gets no step; the other groups are still planned, and an otherwise empty plan says that only the readable groups would not change. Without `--branches`, a refused read of `develop` for the default branch list blocks group 2. While group 2 is blocked, `repo.delete_branch_on_merge` is not planned either, since it depends on the deletion ruleset. In group 3, a refused read of the switch variables, secret names (also the organization's, unless a personal account owns the repository), callers or Actions permissions blocks the whole group.

It never deletes anything, renames or recolours a label, writes a file of the repository, changes organization, enterprise or environment settings, or writes classic branch protection. The switch check reads the repository variable only; an organization variable of the same name is not considered.
