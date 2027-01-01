---
name: dev-clean
description: Remove stale /tmp leftovers and the worktrees of merged PRs, and, when configured, old Docker containers and orphaned servers. By default it plans: it runs the sweep script with --dry-run inside the sandbox and reports what would go and why the rest stays. apply runs the sweep once outside the sandbox; install sets it up as a daily systemd user timer.
argument-hint: "[plan|apply|install|uninstall] [--min-age-hours N] [--tmp-names 'RE …'] [--docker] [--docker-protect a,b] [--server-ports p,q] (defaults: plan; DEV_CLEAN_MIN_AGE_HOURS=72, DEV_CLEAN_TMP_NAMES none, DEV_CLEAN_DOCKER=off, DEV_CLEAN_DOCKER_PROTECT none, DEV_CLEAN_SERVER_PORTS none)"
disable-model-invocation: false
---

# Clean up stale worktrees and /tmp leftovers

In human-facing tables and lists, mark status with ✅ done or passed, 🔄 in progress, ⏳ waiting, ⛔ failed or blocked, ❓ unknown, ⏭️ skipped (with the reason) and ⚠️ needs attention. Keep emoji out of commands and their output.

The sweep script [`scripts/dev_clean.py`](scripts/dev_clean.py) does the work; this skill plans with it, runs it once on request, and installs it as a daily timer. Only a run outside the sandbox can see every process of the user, so the skill plans inside the sandbox and leaves each removal to one visible command run outside it.

Claude Code fills in `${CLAUDE_SKILL_DIR}`, this SKILL.md's folder; where a Codex session shows the literal name, resolve it from this file's location. `D` below is `python3 "${CLAUDE_SKILL_DIR}/scripts/dev_clean.py"` and `I` is `bash "${CLAUDE_SKILL_DIR}/scripts/install-timer.sh"`.

**Write authority.** `plan` writes nothing. An explicit `/dev-clean apply`, `install` or `uninstall` invocation (`$dev-clean …` in Codex), or the user's own request in this session to run the cleanup or set up the timer, authorizes that one command. When the model selected this skill on its own, it only plans.

## Inputs

Usage: `/dev-clean [mode] [flags…]` in Claude Code, or `$dev-clean …` in Codex.

| Input | Meaning | Default |
|---|---|---|
| `plan` | Run `D --dry-run` inside the sandbox and report | the default mode |
| `apply` | Plan, then run `D` once outside the sandbox | — |
| `install`, `uninstall` | Set up or remove the daily timer with `I` (`I --uninstall`), once outside the sandbox | — |
| flags | Passed to `D` as given, each as its own quoted argument; see [Settings](#settings) | none |

## Steps

1. **Plan.** Run `D --dry-run [flags]` as one plain command inside the sandbox. Exit `2` is an invalid setting: report its stderr line and stop. Otherwise report one status table, `Kind | Path | Status | Why`: ⏳ for each `would remove` line, with the size and, for a worktree, the ignored paths that go with it; ⏭️ for each `kept` line with its reason. Group kept items by reason with a count when there are more than about twenty. Inside the sandbox every `would remove` line ends with `[process-check-unavailable]`: the sandbox hides other sessions' processes, so a real run there removes nothing. Say that `apply` checks again outside it, and stop here in `plan` mode.
2. **Apply** (only under the write authority above). Run `D [flags]` once, outside the sandbox, through the host's normal escalation: in Claude Code the Bash call with `dangerouslyDisableSandbox: true`, in Codex the command with escalated permissions. It is one visible command with the script's full path, not a wrapper. Report `removed` and `kept` lines as a status table, ✅ for removed. Exit `1`: some removals failed; list each stderr line as ⛔. Exit `3` (`process-check-unavailable`): the command still ran inside a sandbox; nothing was removed.
3. **Install or uninstall** (only under the write authority above). Show the steps with `I --dry-run` (or `I --dry-run --uninstall`) inside the sandbox, then run `I` (or `I --uninstall`) once outside it, as in step 2. A non-zero exit names the failed step; report it. After an install, tell the user that the timer runs daily, that `systemctl --user start dev-clean.service` runs it now, that `journalctl --user -u dev-clean` shows its runs, and that the installed copy does not follow plugin updates, so `install` should run again after each update.

**A refused command** (the user declines, the classifier or a rule blocks it, exit `3`) is recorded with the owner command to run it in their own terminal, the same command line without the sandbox: `D [flags]`, `I` or `I --uninstall` with the full path. Never retry it in another form, through another wrapper or bundled into another script, and never remove an item yourself with `rm`, `git worktree remove` or `docker`.

## What it removes

The Python worktree scan reads the PR worktree directory from the installed shared `scripts/worktree-layout.json`. It also checks legacy names under its existing roots.

Each kind is judged on its own; anything it cannot read or judge stays. The idle threshold is `--min-age-hours` (72 by default) for `/tmp` entries, worktrees and scratch run directories.

| Kind | Told stale when | Kept when |
|---|---|---|
| `/tmp` entry | A top-level directory or regular file in `/tmp`, owned by you, whose name fully matches a built-in name or a `DEV_CLEAN_TMP_NAMES` expression; nothing in it changed (mtime or ctime) within the threshold. Built-in names: the `mkdtemp` names `playwright-artifacts-`, `playwright_chromiumdev_profile-` and `.org.chromium.Chromium.` followed by 6 letters or digits, `playwright-transform-cache-<your uid>`, and pytest's base temp `pytest-of-<your login name>`. | Another owner; a symlink, FIFO or other type; any other name; a recent change; an unreadable part; a socket or mount point inside; a process you can inspect uses it as cwd or root or holds a file open in it; it changes between the scan and the removal (it is renamed to `.dev-clean.<name>`, checked again and renamed back). |
| Worktree | A linked worktree under `<repo>/.claude/worktrees/` of a repository one or two levels below `$HOME`, or under the Claude Code scratch roots `/tmp/claude-<uid>/` and `~/.local/temp/claude-<uid>/`; clean and unlocked; its `HEAD` is in a merged GitHub PR (looked up with `gh` on `github.com` whatever `GH_HOST` says, so it was pushed); its directory, `HEAD`, index and reflog unchanged within the threshold; unused. Removed with `git worktree remove`, without `--force`, together with its ignored files, such as build output, `.local/`, `.env` and `.claude/settings.local.json`; the plan lists its ignored top-level paths and their size. | Modified or untracked files, including those git's settings would hide (`status.showUntrackedFiles=no`, `core.ignoreCase`, assume-unchanged or skip-worktree entries); a lock; `HEAD` in no merged PR, a failed PR lookup or an `origin` not on GitHub (a URL whose host is not `github.com`, such as a local mirror, or whose user name has characters other than ASCII letters, digits, `.`, `_` and `-`, any user name in a `git://` URL, or a port outside 1 to 9999 or with a leading zero); a recent change; another checkout or an unreadable directory inside; in use; reached through a symlink. The sweep keeps a worktree that Git has `registered at another path`. This covers copies and worktrees moved by hand. `git worktree repair` registers a moved worktree at its new path. |
| Scratch run directory | A directory strictly inside a scratch root whose checkouts were all removed in this run, the rest of it passing the `/tmp` checks. | Another checkout or a kept worktree inside; a recent change, including any change to it while `git` removes its worktrees; a socket or mount point; in use. |
| Docker container | Only with `DEV_CLEAN_DOCKER` on: exited at least `--container-age-days` (14) ago and mounts no anonymous volume, so its data in bind mounts and named volumes survives. | Running; exited recently; it mounts an anonymous volume; its name, Compose project or Supabase project is in `DEV_CLEAN_DOCKER_PROTECT`. |
| Anonymous volume | Only with `DEV_CLEAN_DOCKER` on: an anonymous volume no container uses. | A named volume, used or not; a volume in use. |
| Orphaned server | Only with `DEV_CLEAN_SERVER_PORTS` set: a process of yours listening on a listed port whose parent is init or the user manager, older than `--server-age-hours` (3); it gets `SIGTERM`. | Younger; another parent; another port; another user's process. |

It never deletes a branch, runs `git worktree prune` or `--force`, or touches another user's files. Each item is checked again immediately before its own removal, after the slow steps (`gh` lookups, `/proc` walks, earlier removals); use that starts after that last check is not detected.

`/dev-clean` keeps its own rules and reads no `DEV_MERGE_*` setting: a merged worktree idle for the threshold goes with all of its ignored files, including the `.env`, `.env.*`, `.claude/settings.local.json` and `.local/` that keep a worktree from `/dev-merge`.

## Settings

Flags win over `DEV_CLEAN_*` environment variables, followed by the `dev-clean` section of `DEV_SKILLS_CONFIG` and the defaults; an invalid value stops the run with exit `2` before anything is listed. The timer reads the same variables from `~/.config/dev-clean.env`, one `KEY=value` per line; write that file only when the user asks. To select the JSON for the installed copy, add `DEV_SKILLS_CONFIG=<absolute path to the JSON file>` there, replacing the placeholder with the file's actual path. The service passes the path through its existing `EnvironmentFile`. Python uses the same default file under the XDG or home config directory. An explicitly empty selector disables discovery. See [shared JSON settings](../../README.md#shared-json-settings).

| JSON key and type | Flag | Variable | Default | Meaning |
|---|---|---|---|---|
| `min_age_hours` (number) | `--min-age-hours` | `DEV_CLEAN_MIN_AGE_HOURS` | `72` | Idle threshold for `/tmp` entries, worktrees and scratch run directories |
| `tmp_names` (string) | `--tmp-names` | `DEV_CLEAN_TMP_NAMES` | none | More `/tmp` names: whitespace-separated regular expressions, each matching a whole name. Keep them narrow: a matching entry goes whatever it holds |
| `docker` (boolean) | `--docker` | `DEV_CLEAN_DOCKER` | `off` | `on`, `true`, `yes` or `1` turns the Docker part on |
| `docker_protect` (string) | `--docker-protect` | `DEV_CLEAN_DOCKER_PROTECT` | none | Comma-separated container names, Compose projects or Supabase projects never removed |
| `container_age_days` (number) | `--container-age-days` | `DEV_CLEAN_CONTAINER_AGE_DAYS` | `14` | Time since a container exited before it goes |
| `server_ports` (string) | `--server-ports` | `DEV_CLEAN_SERVER_PORTS` | none | Comma-separated ports whose orphaned listeners get `SIGTERM` |
| `server_age_hours` (number) | `--server-age-hours` | `DEV_CLEAN_SERVER_AGE_HOURS` | `3` | Age before an orphaned server is stopped |

## Known host limits

- Inside Claude Code's or Codex's sandbox `/proc/1` is not init and other sessions' processes are hidden, so a real run there removes nothing and prints `process-check-unavailable` with the command to run outside it. `/dev-merge` records the same reason for the same cause.
- Linux with `/proc` and a systemd user manager; Python 3, `git` and an authenticated `gh` (`gh auth status`). Without inotify a scratch run directory stays after its worktrees go. Without `docker` or its daemon the Docker part is skipped with a message and the rest runs. macOS, Windows and a system-level unit are not supported.
- Processes of other users and non-dumpable ones are invisible to a user service and do not keep an entry.
