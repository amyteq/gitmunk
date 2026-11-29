# Archive format `dev-export` version 1

`/dev-export` writes one zip per run. This document is the contract for every reader of those archives, such as `/dev-eval`. [scripts/export.mjs](../scripts/export.mjs) is the writer.

## Reading an archive

1. Open the zip and read `manifest.json`.
2. Stop, without reading further, when `format` is not `"dev-export"` or when `version` is greater than the highest version the reader knows. A reader of this document knows version `1`.
3. Optionally check each entry listed in `files` against its `bytes` and `sha256`.
4. Read `metrics.jsonl` and, when `contents` holds `"transcripts"`, the `transcripts/` entries.

A later incompatible change raises `version`. A compatible addition (a new field, a new entry) keeps version `1`, so a reader ignores fields and entries it does not know. Entry order inside the zip is not part of the format. Every entry is UTF-8 text, stored with deflate; entry paths use `/`.

## Entries

```text
dev-export-<YYYYMMDDTHHMMSSZ>.zip
├── manifest.json                         what the archive holds
├── metrics.jsonl                         one record per session
├── report.md                             what the archive holds, for the owner to read before sharing
└── transcripts/                          only when contents holds "transcripts"
    ├── <sessionId>.jsonl
    └── <sessionId>/subagents/<file>.jsonl
```

The file name is the writer's default, the UTC time of the run; the owner may have chosen another name. Nothing in the format depends on it.

| Entry | Content |
|---|---|
| `manifest.json` | One JSON object, the fields below |
| `metrics.jsonl` | One JSON object per line, one line per selected session, as many lines as `sessions`, ordered by `startedAt` (sessions without one last) |
| `report.md` | Markdown for the owner: the scope, the number of sessions, the first and last timestamps, every distinct project label, session title, branch, PR link, model, skill and tool the archive holds (with transcripts, also those of the redacted transcripts, such as earlier custom titles and every `message.model`, `<synthetic>` included, and every label the redaction wrote), and, with transcripts, the replacements per session and rule. Not a machine contract |
| `transcripts/<sessionId>.jsonl` | The session's main transcript, redacted (below) |
| `transcripts/<sessionId>/subagents/<file>.jsonl` | Each of the session's subagent transcripts, redacted, under its file name in Claude Code's `subagents/` folder: letters, digits, `_`, `.` and `-`, starting with a letter or digit. Files with other names are not read |

## manifest.json

| Field | Type | Content |
|---|---|---|
| `format` | string | Always `"dev-export"` |
| `version` | number | Always `1` for this format |
| `createdAt` | string | ISO 8601 UTC time of the run, such as `2026-11-29T10:11:12.345Z` |
| `plugin` | string | `"dev-skills <version>"`, the writer's plugin version |
| `scope` | object | `{ kind, project, since }` |
| `scope.kind` | string | `"session"` (the session that ran `/dev-export`), `"filter"` (`project=` or `since=`, or both) or `"all"` (every session of the config dir) |
| `scope.project` | string or null | The label of the `project=` path, the same way records get theirs (below; a `project-<n>` number of its own when no selected session's working directory is that path); null without `project=` |
| `scope.since` | string or null | The `since=` date, `YYYY-MM-DD`, a UTC day; null without `since=` |
| `contents` | array | `["metrics"]` or `["metrics", "transcripts"]` |
| `sessions` | number | The number of records in `metrics.jsonl` |
| `files` | array | `{ path, bytes, sha256 }` for every entry except `manifest.json`: its path in the zip, its uncompressed size in bytes, and the lowercase hex SHA-256 of its uncompressed content |

A session is a main transcript, `<config dir>/projects/<slug>/<session id>.jsonl` with a UUID as its name. Below `projects/` only regular files and folders count: a project folder, transcript, session folder, `subagents/` folder or subagent transcript that is a symlink is not read. `projects/` itself may be a link. `"filter"` selects the sessions whose recorded working directory is the `project=` path or a folder below it, and whose last timestamp is on or after the `since=` day; a given filter must hold.

## metrics.jsonl

Each record has exactly these keys, in this order. The fields from `models` to `denials` are `dev-batch`'s `summarizeTranscript` output for the session's main transcript and its subagent transcripts ([dev-batch metrics](../../dev-batch/references/metrics.md#metricsjsonl)).

| Field | Type | Content |
|---|---|---|
| `sessionId` | string | The session's UUID |
| `project` | string | The label of the session's working directory (the first `cwd` its main transcript records): the `DEV_EXPORT_LABELS` label of that path or of the nearest folder above it, else `project-<n>`, numbered from 1 per distinct directory in order of the sessions' `startedAt`. Numbers are per archive: `project-1` in two archives may be different projects |
| `title` | string or null | The session's last custom title, as recorded, or null without one |
| `branches` | array of strings | The distinct `gitBranch` values of the main and subagent transcripts, in order of first appearance, as recorded |
| `prLinks` | array of strings | The distinct PR URLs of the session's `pr-link` records, in order of first appearance, as recorded |
| `claudeCodeVersion` | string or null | The last Claude Code `version` the main transcript records |
| `entrypoint` | string or null | The last `entrypoint` the main transcript records, such as `cli` |
| `models` | array of strings | The model ids that answered requests |
| `startedAt`, `endedAt` | string or null | The first and last timestamps of the main transcript |
| `activeSeconds` | number | The gaps between API requests, each capped at 300 s, summed |
| `requests` | number | API requests, deduplicated by message id |
| `tokens` | object | `{ input, output, cacheWrite, cacheRead }`, deduplicated by message id |
| `costUsd` | number or null | Claude Code's own cost figure, or null |
| `peakContext` | number | The largest input plus cache tokens of one request |
| `compactions` | array | `{ at, trigger, pre, post }` per compaction: its time, `auto` or `manual`, and the tokens before and after |
| `goal` | object | `{ met, notMet }`: `/goal` checks |
| `rateLimits`, `apiErrors` | number | API error messages: rate limits, and every other error |
| `denials` | number | Tool calls refused for permission |
| `subagents` | number | The number of subagent transcripts |
| `skills` | object | Name to count: each `Skill` tool call by its `skill` input, and each slash command by its name without the `/` |
| `tools` | object | Tool name to count of calls, main and subagent transcripts, deduplicated by tool call id |
| `toolErrors` | object | Tool name to count of tool results marked as errors, denied calls included |
| `permissions` | array | `{ decision, source, reasonCode, count }` per distinct combination of the transcripts' `permissionDecision` records, in order of first appearance; a part a record lacks is null |

Shapes, which the writer checks before it writes anything: `title` is at most 200 characters with no line break, or null; a `branches` entry is at most 255 letters, digits, `_`, `.`, `/` or `-`; a `prLinks` entry matches `https://github.com/<owner>/<repo>/pull/<number>`; every other string value and every object key is a UUID, an ISO 8601 time, or a name of at most 128 letters, digits, `_`, `.`, `:` or `-` that starts with a letter or digit. A record carries no path, agent name, account or organization id, message, prompt or error text.

`title`, `branches` and `prLinks` keep repository names as recorded, even in an archive whose transcripts replace those names with labels.

## Transcripts

Present only when the run said `transcripts=yes`. Each line is a JSON object of the original transcript in which every string value and object key went through these replacements, in this order:

| Rule | Replaces | With |
|---|---|---|
| `env` | Every `env` value of 8 or more characters from the user settings (`<config dir>/settings.json`) and from each selected session's project settings (`<cwd>/.claude/settings.json` and `settings.local.json`) | `[REDACTED:env]` |
| `token` | Values of the token families of `dev-hooks`' `audit_event.py`: a JWT-like `eyJ…` token with its dot-separated parts, an `sk-` key, and a `…KEY…`, `…SECRET…`, `…TOKEN…` or `…PASSWORD…` assignment (`NAME=value`, any letter case) up to the next space | `[REDACTED:token]` |
| `email` | Email addresses | `[REDACTED:email]` |
| `label` | Each path and `owner/repo` named in `DEV_EXPORT_LABELS`, any letter case; a path below the home directory also in its `~/…` spelling | Its label |
| `home` | The home directory | `~` |

The writer then scans the redacted strings with every rule again and writes no archive when one still matches. A line that is not valid JSON, such as a truncated last line, is left out. Nothing else is removed: tool results, file contents and command output are kept, redacted by the same rules. Pattern redaction cannot prove that free text holds nothing private, which is why the owner reads `report.md` before sharing.

The `DEV_EXPORT_LABELS` mapping itself is never written into an archive.
