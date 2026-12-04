---
name: dev-export
description: Export Claude Code session records of this account into one local zip for team retros, analysis and evaluation — this session's metrics by default (counts, Claude Code's own names, the session title, git branches and PR links, no message text), wider scopes with project=, since= or all, and redacted transcripts only with transcripts=yes — plus a report.md the owner reads before sharing. Read-only and offline; it never uploads, attaches or posts the archive.
argument-hint: "[project=<path>] [since=YYYY-MM-DD] [all] [transcripts=yes] [out=<path>] (defaults: this session; no transcripts; out=$DEV_EXPORT_OUT, else <config dir>/exports/dev-export-<UTC time>.zip)"
disable-model-invocation: true
---

# Export session records

In human-facing tables and lists, mark status with ✅ done or passed, 🔄 in progress, ⏳ waiting, ⛔ failed or blocked, ❓ unknown, ⏭️ skipped (with the reason) and ⚠️ needs attention. Keep emoji out of machine markers, parser tokens, AC ids, code, commit messages and branch names.

Write one local zip of this account's Claude Code session records, in archive format `dev-export` version 1 ([references/archive.md](references/archive.md)), so the owner can share it with the team for a retro, an analysis or an evaluation such as `/dev-eval`. The [export script](scripts/export.mjs) does all the work: it reads the transcripts under the config dir's `projects/` and the settings files, read-only, opens no connection and writes nothing but the archive.

**The archive stays on this machine.** This skill never uploads, attaches, posts or sends the archive, or any part of it, anywhere: not to GitHub, a chat, a cloud drive or another tool. Sharing is the owner's own step, after they read the archive's `report.md`.

Claude Code only: it reads Claude Code transcripts of the current config dir (`CLAUDE_CONFIG_DIR`, else `~/.claude`). Codex session files, other accounts' config dirs and `dev-batch`'s state files are not read.

Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/check-settings.mjs"` before creating scratch files or starting the operation. It checks the explicit or discovered [settings file](../../README.md#shared-json-settings). Stop on a nonzero exit.

## Inputs

Usage: `/dev-export [project=<path>] [since=YYYY-MM-DD] [all] [transcripts=yes] [out=<path>]`.

| Input | Meaning | Default |
|---|---|---|
| none of `project=`, `since=`, `all` | This session only | ✅ the default scope |
| `project=<path>` | The sessions whose recorded working directory is that path or a folder below it | — |
| `since=YYYY-MM-DD` | The sessions whose last timestamp is on or after that UTC date; combines with `project=` | — |
| `all` | Every session of this config dir; combines with neither `project=` nor `since=` | — |
| `transcripts=yes` | Add the redacted transcripts of the selected sessions | metrics only |
| `out=<path>` | The archive's path; a path ending in `/` or naming a folder gets the default file name inside it. An existing file is never overwritten | `DEV_EXPORT_OUT`, then JSON `out`, else `<config dir>/exports/dev-export-<YYYYMMDDTHHMMSSZ>.zip` |

Environment: `DEV_EXPORT_OUT`, the output path when `out=` is absent, and `DEV_EXPORT_LABELS`, comma-separated `<absolute path or owner/repo>=<label>` pairs such as `~/work/repo=P1,example-org/example-repo=P2`. A labelled path names the sessions in it by that label instead of `project-<n>`; with transcripts, every labelled path (below the home directory also in its `~/` spelling) and `owner/repo` is also replaced by its label.

The `dev-export` section of `DEV_SKILLS_CONFIG` accepts strings `out` and `labels` with the same path and mapping syntax. See [shared JSON settings](../../README.md#shared-json-settings).

**Opt-in only by the invocation.** Transcripts are included only when this invocation says `transcripts=yes`, and the scope widens beyond this session only through this invocation's `project=`, `since=` or `all`. No environment variable turns transcripts on or widens the scope. Never add `transcripts=yes`, `project=`, `since=` or `all` that the invocation did not give.

## Procedure

1. Create one scratch directory outside the checkout and reuse its literal path: `mktemp -d "${TMPDIR:-/tmp}/dev-export.XXXXXX"`; it is `$S` below.
2. Write the invocation's arguments, the text after `/dev-export`, verbatim to `$S/args.txt` with the host's file-writing tool; an empty file when there are none. Never interpolate them into a shell command.
3. Run the script once. Claude Code substitutes this session's id for `${CLAUDE_SESSION_ID}` and this skill's folder for `${CLAUDE_SKILL_DIR}`:

```bash
node "${CLAUDE_SKILL_DIR}/scripts/export.mjs" "${CLAUDE_SESSION_ID}" $S/args.txt
```

4. Exit `0`: the first stdout line is the archive's absolute path; after a blank line comes the summary table of the archive's `report.md`. Report to the owner as a status table: ✅ the archive path, then each row of that summary (scope, sessions, first and last timestamps, contents, the counts of project labels, session titles, branches, PR links, models, skills and tools, and the redaction counts). Then say, in one or two sentences, that the archive was written locally and nothing was uploaded, and that the owner should read the full `report.md` inside the zip, which lists every name the archive holds, before sharing it; with `transcripts=yes`, that pattern redaction cannot prove that free text, file contents or command output hold nothing private, so the transcripts need a read too.
5. Exit `2` is a usage problem, such as an unknown argument, `all` combined with a filter, a bad date, an existing output file, a missing transcript or a scope that selects no session. Exit `1` is a content guard: a record field of an unexpected shape, a settings file whose `env` values cannot be read, or a redacted transcript that still matches a rule. Either way no archive was written: report ⛔ with the script's one stderr line, and do not retry with other arguments unless the owner asks.

Never open, print or quote transcript contents or the archive's entries in the session beyond the summary the script prints.
