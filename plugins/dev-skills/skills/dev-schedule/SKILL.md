---
name: dev-schedule
description: Schedule one literal prompt or slash command for a fresh named local Claude Code session at a specific time. Use the terminal helper to schedule while the subscription is rate limited.
argument-hint: "time=<RFC3339> worktree=<path> profile=<alias-or-directory> prompt-file=<path> name=<name>"
disable-model-invocation: true
---

# Schedule a Claude Code prompt locally

`dev-schedule` accepts one prompt file, an exact time with its UTC
offset, the root of a Git worktree, the Claude Code subscription's
alias or config directory, and a name for a fresh local background session.
The scheduler requires Node.js 20+, Git, and Claude Code
2.1.257 or later with local background sessions available. Run it on
Linux or macOS.

## Use the terminal

From a checkout of this plugin repository, set the helper path with
`SCHEDULER="$PWD/plugins/dev-skills/skills/dev-schedule/scripts/schedule.mjs"`.
From an installed copy, set `SCHEDULER` to the absolute path of
`skills/dev-schedule/scripts/schedule.mjs` in the plugin directory.

Set `PROMPT_FILE` to the path of your UTF-8 prompt file. The example names a fresh
session. Replace the sample timestamp with a future date and the
offset in effect at that date. Use `Z` for UTC.

```sh
node "$SCHEDULER" schedule \
  --at '2027-01-15T09:30:00+11:00' \
  --worktree "$PWD" \
  --profile "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" \
  --prompt-file "$PROMPT_FILE" \
  --name 'scheduled-check'
```

For `--profile`, pass an alias such as `A2` or a directory. A value containing `/`, or exactly `~`, `.` or `..`, selects a directory. Alias lookup uses `DEV_BATCH_ACCOUNTS`, then `dev-batch.accounts`, then shared `accounts`, then the current config directory as `A1`. An unknown alias exits 2 before job creation. The job stores the resolved directory and checks its login at dispatch.

The helper rejects `--session` before creating a job. A pending job
saved with a session UUID records `blocked` with that UUID and the
reason if it reaches dispatch within its window. Both refusals happen
before any Claude Code call. Background resume can send input to a copy
when another client resumes the session concurrently.

`schedule` prints the job directory in its first JSON line and waits
in the foreground. Inspect a job from another terminal with
`node "$SCHEDULER" status "$JOB_DIR"`. To keep waiting after closing the
terminal, run the job under a persistent terminal session or use
`nohup` with output redirected to a private file. If the waiting
process exits, `node "$SCHEDULER" wait "$JOB_DIR"` can continue the
recorded job within its dispatch window. Pass prompt-file paths as
quoted arguments. The helper copies the file as text and passes it to
Claude Code as a single argument after `--`, including embedded
newlines and shell punctuation. The operating system's argument
length limit applies.

## Use the skill from a model session

Read the consuming repository's `AGENTS.md` and `CLAUDE.md`.
Resolve the user's exact time and offset, worktree, profile, target
and prompt file. If the user names an existing session, report that
target as unsupported and stop. Ask for missing dispatch details.
Use the prompt file as provided. If the user supplied the prompt in chat,
write it literally to a private temporary file with a file-writing
tool. Check that the requested one-shot dispatch is authorized.
Resolve the [scheduler helper](scripts/schedule.mjs) relative to the
directory containing this loaded `SKILL.md` and set `SCHEDULER` to its
absolute path. From the caller’s working directory, run
`node "$SCHEDULER" schedule` with the five options in the terminal
example, passing each requested value as a separate quoted argument.
Use a persistent local terminal or
`nohup` with a private output file, then return the captured details
and the job directory from the first JSON line. Never create the same
record again after a launch with an unknown outcome.

Calling the skill takes a model turn and uses quota. Terminal
scheduling, waiting and status inspection make zero Claude Code
calls and work while the subscription is rate limited. At dispatch,
the helper checks the selected profile's subscription and hands the
prompt to Claude Code. Model work then uses that account's normal
quota and permissions. The CLI, workspace trust and subscription
must be available at dispatch. For a slash command, check its effect
in the session after dispatch.

## Read delivery state

- `waiting` means the dispatch claim has yet to be made.
- `submitted` means the background CLI accepted the launch and the
  receipt names the session that started. `attachId` is the id that
  `claude --bg` printed and `sessionId` is that session's full ID. In
  `claude agents --json --all` with the job's profile, they equal one
  entry's `id` and `sessionId`. Claude Code can start the session
  under its own ID instead of the requested one. The helper then takes
  `sessionId` from the single listed entry whose `id` is `attachId`.
  Check the session for turn completion, a rate limit, a permission
  request or an error.
- `blocked` means a preflight check refused dispatch.
- `missed` means the 60-second dispatch window elapsed. A sleeping
  host can send within that window after waking. A host that is
  powered off or a job process that has stopped cannot dispatch
  unless a waiting job resumes in that window.
- `uncertain` means the record has a dispatch claim and lacks a
  confirmed result. A concurrent caller can see this state while
  dispatch is in progress. The receipt keeps `expectedSessionId`, the
  session ID the helper requested. When Claude Code accepted the
  launch but its listing did not name exactly one session, the receipt
  also keeps `attachId`, the id that `claude --bg` printed. Run
  `claude agents --json --all` with `CLAUDE_CONFIG_DIR` set to the
  job's profile and look for the entry whose `id` equals `attachId` or
  whose `sessionId` equals `expectedSessionId` before creating any
  replacement. The helper keeps the claim and will not send this
  record again.

Jobs and their prompt copies remain in
`${XDG_STATE_HOME:-$HOME/.local/state}/dev-schedule`. A dispatched job
also keeps the launch call's exit status, standard output and standard
error in `launch.json`. Keep job records private. Retain the record while delivery is uncertain, then remove
it when you no longer need the evidence.

## Compare a scheduled slash command with manual entry

1. In a trusted test worktree, set `CLAUDE_CONFIG_DIR` to the signed-in
   profile and export it. Record `claude --version`.
2. Put exactly `/rename scheduled-probe` in a UTF-8 file. Use the
   terminal example to schedule it a few seconds ahead with
   `--name probe-before`. Save the job's receipt with its `attachId`
   and `sessionId`.
3. In the same worktree and profile, start a second fresh session
   with a distinct name and enter `/rename scheduled-probe` manually.
4. Record the target mode and the before and after names for both
   sessions. Inspect `claude agents --json --all` in that profile. The
   scheduled session is the entry whose `id` equals the receipt's
   `attachId` and whose `sessionId` equals its `sessionId`. Do not
   match it by name, which the scheduled `/rename` changes. If either
   effect cannot be observed, record the limitation and leave the
   comparison open.
