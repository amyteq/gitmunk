# Working in gitmunk

This public repository publishes Claude Code / Codex plugins and a reusable GitHub Actions workflow. Consumers install it into private projects, so everything here must stay project-neutral.

## Rules

- Public content only: no private repository names or links, real issue/PR numbers from other projects, people's names, internal hostnames, credentials or machine paths. Tests and examples use `example-org/example-repo`.
- Never write a bare agent mention in Markdown or comments; put it in a code span (`` `@claude` ``) so it does not trigger the Ask workflow.
- Skills load from a plugin cache. Reference consumer files by name ("the repository's `AGENTS.md`") and shared helpers as `${CLAUDE_PLUGIN_ROOT}/scripts/<file>`. A skill can reference its own files as `${CLAUDE_SKILL_DIR}/<path>` or link to them relative to its loaded `SKILL.md`. Invoke a linked helper by its quoted absolute path from the caller's working directory.
- Edit helpers in `shared/` only, then run `node scripts/sync-shared.mjs`.
- A plugin change that consumers should receive bumps that plugin's `version` in `.claude-plugin/plugin.json` and adds a `CHANGELOG.md` entry. Bump the patch number for enhancements and bug fixes to existing skills (`0.2.2` → `0.2.3`), the minor number when adding a new skill (`0.2.2` → `0.3.0`), and the major number for other major changes, such as supporting other agents (`OpenCode`, `Cursor`) or breaking changes that may affect several existing skills (`0.3.10` → `1.0.0`). Never use a pre-release version such as `X.Y.Z-beta.N`: channels and branches share one version line. `/dev-merge`'s plugin version gate checks this against the base branch's current tip in every snapshot: it stops a PR that changes a plugin's files while that plugin's `version` is not above the base's and names the next free patch, so of two parallel PRs the second to merge bumps again. Changes land on `develop`, the beta channel; `main` is the stable channel and receives verified releases from `develop`.
- A new or renamed plugin goes into both `.claude-plugin/marketplace.json` and `channels/beta/.claude-plugin/marketplace.json`.
- New prose and status messages in English.
- `README.md` is the source of the translations in `i18n/`. To update a translation, re-translate it from a newer English commit and change the commit it records under its language bar.

## Checks

```bash
node scripts/sync-shared.mjs --check
node --test bin/gitmunk.test.mjs
node --test scripts/coordinators.test.mjs
(cd plugins/dev-skills && npm ci && npm test)
python3 -m unittest discover -s plugins/dev-hooks/tests
python3 -m unittest discover -s plugins/dev-skills/skills/dev-clean/tests
python3 -m unittest discover -s scripts/github-agent/tests
python3 -m unittest discover -s scripts/release/tests
claude plugin validate .        # when the Claude CLI is available
```

Local tests do not prove live agent launches or GitHub Actions runs.

## GitHub work

Use a task branch and a focused PR. Do not merge or force-push without an explicit request. Release tags (`vX.Y.Z`) are created only by the release process: `.github/workflows/release.yml` checks each PR into `main` (top `CHANGELOG.md` section a plain `## X.Y.Z`, no pre-release version, tag not yet taken) and tags and publishes the release when it reaches `main`.
