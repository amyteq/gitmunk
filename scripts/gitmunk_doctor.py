#!/usr/bin/env python3
"""Check, upgrade and fix the agent setup that gitmunk dev-skills uses on this host.

  check (default)        show and check the setup; exit 1 when a check fails (check --help)
  upgrade [--apply]      update dev-skills, and dev-hooks where enabled, in every listed Claude account and in Codex
  fix [--apply]          install Codex's missing npm dependencies and each pool account's dev-batch status line
  use <alias|folder> [--config <file>]
                         print `export` lines for CLAUDE_CONFIG_DIR and DEV_SKILLS_CONFIG
  config-diff <batch> <file>
                         show the settings a batch would change with `/dev-batch config from=<file>`
  usage [options]        Azure OpenAI token usage and estimated cost (usage --help)

`check` and `config-diff` change nothing. `upgrade` and `fix` print their plan and run it only with --apply.
No subcommand stops or starts a loop, a session or a process, deletes a plugin cache or edits the dev-skills
settings file. Needs Python 3.11+, node, claude and codex.
"""
import argparse
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
import time
import tomllib
import urllib.parse
import urllib.request
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

PROBLEMS, WARNINGS = [], []
OK, BAD, WARN = "✅", "⛔", "⚠️ "
PROFILE_ROLES = {"dev-batch": ("coordinator", "impl", "fixer", "reviewer"), "dev-review-pr": ("reviewer", "fixer")}
# shortcut: keep the allowed provider keys in sync with launch-phase.mjs and codex-worker.py.
PROVIDER_SETTINGS = {"name", "base_url", "env_key", "env_key_instructions", "wire_api", "query_params", "env_http_headers",
                     "requires_openai_auth", "request_max_retries", "stream_max_retries", "stream_idle_timeout_ms"}
PROC = "/proc"  # the self-test points this at a fixture tree
READERS = ("settings.mjs", "codex-profiles.mjs")  # the base check's fixture readers
HELPER = Path("skills/dev-batch/scripts/batch.mjs")
USAGE_FILE, STATUS_LINE = "dev-batch-usage.json", "dev-batch-statusline.mjs"
SELF = Path(__file__).resolve()
CHECK_DOC = """Show and check the agent setup that gitmunk dev-skills uses on this host.

- Claude: the active account (CLAUDE_CONFIG_DIR), its login and dev-skills version, and every account
  in the settings file's pool.
- Codex: CLI version, login, dev-skills version and npm dependencies, and each Codex profile named
  by the dev-batch or dev-review-pr file settings: its location, provider and API-key variable status.
- The dev-skills settings file (DEV_SKILLS_CONFIG or ~/.config/gitmunk/dev-skills.json), checked by the
  installed plugin's own reader for both agents.
- dev-batch: dev-skills versions that differ across the listed Claude accounts and Codex, pool accounts whose
  usage file is missing or older than 24 hours, loops running a helper older than the installed plugin, and
  `B wait` processes whose parent is init. The two process checks need /proc.
- Optionally one small Azure call per API-key profile, after `Run a quick azure test [Y/n]?`.

Read-only apart from that call. Exit 1 when a check fails.
"""


def gmu(path=SELF):
    """The `gmu` help. The script path is single-quoted for bash and zsh, with '$'\\n'' and %''( so argparse cannot change it."""
    quoted = "'" + str(path).replace("'", "'\\''").replace("\n", "'$'\\n''").replace("%(", "%''(") + "'"
    return f"""To switch a terminal to an account and a settings file, add this function to ~/.bashrc or ~/.zshrc
and run `gmu <alias|folder> [--config <file>]`:

gmu() {{
  eval "$(python3 {quoted} use "$@")"
}}
"""


def run(cmd, env=None, timeout=60, cwd=None):
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, cwd=cwd, env={**os.environ, **(env or {})})
        return out.returncode, out.stdout.strip(), out.stderr.strip()
    except (OSError, subprocess.TimeoutExpired) as error:
        return 127, "", str(error)


def problem(text):
    PROBLEMS.append(text)
    print(f"    {BAD} {text}")


def warn(text):
    WARNINGS.append(text)
    print(f"    {WARN}{text}")


def expand(path):
    return Path(os.path.expanduser(path)).resolve() if path else None


def json_object(text):
    try:
        value = json.loads(text)
    except ValueError:
        return {}
    return value if isinstance(value, dict) else {}


def version_key(version):
    return tuple(int(n) for n in re.findall(r"\d+", version))


def selector_path(raw):
    if not raw:
        return None
    if raw == "~" or raw.startswith("~/"):
        raw = os.path.expanduser(raw)
    return Path(os.path.abspath(raw))  # File-relative settings use the selector's directory, including symlinks.


def settings_path():
    raw = os.environ.get("DEV_SKILLS_CONFIG")
    if raw is not None:
        return selector_path(raw), "DEV_SKILLS_CONFIG"
    base = os.environ.get("XDG_CONFIG_HOME") or "~/.config"
    return selector_path(os.path.join(base, "gitmunk", "dev-skills.json")), "default"


def read_settings(plugin_dir, env=None):
    """The plugin's own reader: (settings, error). Older plugins that cannot read the file report it."""
    if {**os.environ, **(env or {})}.get("DEV_SKILLS_CONFIG") == "":
        return {}, None
    reader = Path(plugin_dir) / "scripts" / "settings.mjs"
    if not reader.is_file():
        return None, f"no settings reader in {plugin_dir}"
    code = f"import({json.dumps(reader.as_uri())}).then(m => console.log(JSON.stringify(m.readSettings())))" \
           ".catch(e => { console.error(e.message); process.exit(2); })"
    rc, out, err = run(["node", "--input-type=module", "-e", code], env=env)
    return (json.loads(out), None) if rc == 0 else (None, err or out or f"exit {rc}")


def plugin_list(config_dir):
    """(entries, error) of `claude plugin list --json` for one config directory."""
    rc, out, err = run(["claude", "plugin", "list", "--json"], env={"CLAUDE_CONFIG_DIR": str(config_dir)})
    return (None, err or "claude plugin list failed") if rc else (json.loads(out or "[]"), None)


def live(entry):
    """False for a project or local install whose project folder no longer exists (no command can reach it)."""
    return not entry.get("projectPath") or Path(entry["projectPath"]).is_dir()


def effective(entries):
    """The entry Claude Code loads here: the most specific scope whose project holds the working directory."""
    cwd = Path.cwd()
    here = [e for e in entries if not e.get("projectPath") or Path(e["projectPath"]) in (cwd, *cwd.parents)]
    return max(here, key=lambda e: len(e.get("projectPath") or ""), default=None)


def claude_plugin(config_dir):
    """(version, install path, where) of the dev-skills copy Claude Code loads in this directory, and every dev-skills
    version installed there in any scope (D6)."""
    entries, error = plugin_list(config_dir)
    if error:
        return None, None, error, []
    skills = [e for e in entries if e.get("id", "").startswith("dev-skills@")]
    installed = sorted({e["version"] for e in skills if e.get("version") and live(e)}, key=version_key)
    e = effective([e for e in skills if e.get("enabled")])
    if not e:
        return None, None, "dev-skills is not installed or not enabled", installed
    return e["version"], e["installPath"], f"{e['id']}, {e['scope']} scope", installed


def auth_status(config_dir):
    rc, out, _ = run(["claude", "auth", "status", "--json"], env={"CLAUDE_CONFIG_DIR": str(config_dir)})
    return json_object(out) if rc == 0 else {}


def claude_account(alias, config_dir, active):
    """Print one account; return (every dev-skills version installed in it, its auth status)."""
    mark = "▶" if active else " "
    auth = auth_status(config_dir)
    version, path, where, installed = claude_plugin(config_dir)
    login = (f"{auth.get('subscriptionType', '?')}, {auth.get('apiProvider', '?')}, login until "
             f"{auth.get('loginExpiresAt', '?')[:10]}") if auth.get("loggedIn") else "not logged in"
    print(f"  {mark} {alias or '-':4} {config_dir}  {login}  dev-skills {version or '-'} ({where})")
    if not auth.get("loggedIn"):
        (problem if active else warn)(f"{alias or config_dir}: not logged in (claude auth login)")
    if not version:
        (problem if active else warn)(f"{alias or config_dir}: {where}")
    return installed, auth


def named(pool):
    return [(a.get("alias", f"A{i + 1}"), expand(a["dir"])) if isinstance(a, dict) else (f"A{i + 1}", expand(a))
            for i, a in enumerate(pool or [])]


def listed_accounts(settings, active_dir=None):
    """(the Claude accounts the doctor lists, the dev-batch pool).

    Listed: the settings file's `accounts`, then `dev-batch.accounts` entries not among them, plus the active account
    as `-` when given. Pool: `dev-batch.accounts`, else `accounts`, as dev-batch resolves it."""
    declared = named(settings.get("accounts"))
    batch_pool = named(settings.get("dev-batch", {}).get("accounts"))
    accounts = declared + [a for a in batch_pool if a[1] not in {d for _, d in declared}]
    if active_dir and active_dir not in {d for _, d in accounts}:
        accounts.insert(0, ("-", active_dir))
    return accounts, batch_pool or declared


def active_dir():
    return expand(os.environ.get("CLAUDE_CONFIG_DIR") or "~/.claude")


def codex_dir():
    return expand(os.environ.get("CODEX_HOME") or "~/.codex")


def codex_install(codex_home):
    """(config.toml, {marketplace: enabled} of dev-skills, cached copies oldest first as (version, marketplace, dir))."""
    base_file = codex_home / "config.toml"
    base = tomllib.loads(base_file.read_text()) if base_file.is_file() else {}
    # `codex plugin list` also fetches the remote catalog (minutes); config.toml and the cache answer offline.
    # shortcut: the newest cached version is taken as the loaded one; check `codex plugin list` if they differ.
    enabled = {k.split("@", 1)[1]: v.get("enabled", True) for k, v in base.get("plugins", {}).items() if k.startswith("dev-skills@")}
    copies = sorted((tuple(int(n) for n in d.name.split(".")), market, d)
                    for market in enabled for d in (codex_home / "plugins" / "cache" / market / "dev-skills").glob("*")
                    if re.fullmatch(r"\d+\.\d+\.\d+", d.name))
    return base, enabled, copies


def newest_enabled(enabled, copies):
    return next((d for _, market, d in reversed(copies) if enabled[market]), None)


def project_root():
    """Where Claude Code reads a project's settings: the nearest folder holding the working directory that has a `.git`
    folder or worktree file, else the working directory."""
    cwd = Path.cwd()
    return next((d for d in (cwd, *cwd.parents) if (d / ".git").exists()), cwd)


def claude_install(config_dir):
    """The account's dev-skills install Claude Code loads here, from files alone: the entries of
    plugins/installed_plugins.json whose key `enabledPlugins` enables, where the project's .claude/settings.local.json
    overrides its .claude/settings.json, which overrides the account's settings.json."""
    enabled, project = {}, project_root() / ".claude"
    for file in (config_dir / "settings.json", project / "settings.json", project / "settings.local.json"):
        try:
            enabled.update(json.loads(file.read_text())["enabledPlugins"])
        except (OSError, ValueError, KeyError, TypeError):
            pass
    try:
        record = json.loads((config_dir / "plugins/installed_plugins.json").read_text())["plugins"]
        return effective([e for k, v in record.items() if k.startswith("dev-skills@") and enabled.get(k) is True for e in v])
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return None


def plugins():
    """The dev-skills copies the doctor reads settings with and runs the helper of, in D8's order: the active Claude
    account's enabled install, then Codex's newest enabled copy. Read from files, so no command runs."""
    _, enabled, copies = codex_install(codex_dir())
    return [Path(p) for p in ((claude_install(active_dir()) or {}).get("installPath"), newest_enabled(enabled, copies)) if p]


def plugin_settings(env=None):
    """(settings, error, the installed copies): the settings file as the first installed reader that can read it reads it."""
    found, error = plugins(), "dev-skills is not installed"
    for plugin in found:
        settings, error = read_settings(plugin, env)
        if not error:
            return settings, None, found
    return None, error, found


def installed_versions(accounts):
    """Every dev-skills version installed in the listed Claude accounts, and Codex's newest cached copy (D6)."""
    copies = codex_install(codex_dir())[2]
    return [v for _, folder in accounts for v in claude_plugin(folder)[3]] + [c[2].name for c in copies[-1:]]


def helper_in(found):
    """The dev-batch helper of the first of these copies that has one (D8)."""
    return next((Path(p) / HELPER for p in found if (Path(p) / HELPER).is_file()), None)


def codex_npm(codex_home, missing=False):
    """`npm ci` for Codex's newest cached dev-skills when it declares dependencies (with missing: and lacks node_modules)."""
    copies = codex_install(codex_home)[2]
    if not copies:
        return None
    plugin = copies[-1][2]
    try:
        needed = json.loads((plugin / "package.json").read_text()).get("dependencies")
    except (OSError, ValueError):
        return None
    if needed and not (missing and (plugin / "node_modules").is_dir()):
        return ["npm", "ci", "--prefix", str(plugin)]
    return None


def status_command(config_dir):
    """The account's status-line command, or None. Installed only when it is exactly the command setup writes for this
    folder; setup rewrites any other form and saves another script's command in its chain file."""
    try:
        return json.loads((config_dir / "settings.json").read_text())["statusLine"]["command"]
    except (OSError, ValueError, KeyError, TypeError):
        return None


def same_file(path, other):
    """D10: one file, by resolved path or, when both exist, by device and inode (a hard link or bind mount)."""
    try:
        return path.resolve() == other.resolve() or path.samefile(other)
    except OSError:
        return False


def toml_value(value):
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return str(value)
    if isinstance(value, dict):
        key = lambda k: k if re.fullmatch(r"[A-Za-z0-9_-]+", k) else json.dumps(k)
        return "{" + ", ".join(f"{key(k)} = {toml_value(v)}" for k, v in value.items()) + "}"
    return json.dumps(str(value))


def codex_profiles(settings, skill="dev-batch"):
    """Configured Codex roles for one skill, preserving fixed names, ordered lists and the default (None)."""
    roles, section = settings.get("roles", {}), settings.get(skill, {})
    used = {}
    configured = roles.keys() | {key.partition("_")[0] for key in section}
    for role in PROFILE_ROLES[skill]:
        if role not in configured:
            continue
        spec = roles.get(role, {})
        agent = section.get(role, spec.get("agent", "codex" if role == "reviewer" else "claude"))
        if agent == "codex":
            profile = section.get(f"{role}_profile", spec.get("profile", "none"))
            used[role] = None if profile == "none" else profile
    return used


def overlay(base, profile):
    """Match the batch worker's recursive overlay of TOML tables."""
    merged = dict(base)
    for key, value in profile.items():
        if isinstance(value, dict) and isinstance(base.get(key), dict):
            value = overlay(base[key], value)
        merged[key] = value
    return merged


def valid_provider(name, provider, definition, impl_phase=False):
    allowed = PROVIDER_SETTINGS - {"env_key_instructions"} if impl_phase else PROVIDER_SETTINGS
    if not isinstance(definition, dict):
        problem(f"profile {name}: invalid provider definition")
    elif unsupported := definition.keys() - allowed:
        problem(f"profile {name}: unsupported provider settings: {', '.join(sorted(unsupported))}")
    elif not re.fullmatch(r"[A-Za-z0-9_-]+", provider):
        problem(f"profile {name}: invalid provider name")
    else:
        return True
    return False


def check_profile(name, base, codex_home, launcher_reads_files, *, review_phase=False, impl_phase=False):
    """Check the profile location, provider definition and key variable. Return route details for the test."""
    table = base.get("profiles", {}).get(name)
    file = codex_home / f"{name}.config.toml"
    layer = tomllib.loads(file.read_text()) if file.is_file() else None
    places = [p for p, hit in (("[profiles.%s] in config.toml" % name, table), (file.name, layer)) if hit is not None]
    if not places:
        problem(f"profile {name}: defined nowhere (config.toml table or {file.name})")
        return None
    profile = layer if layer is not None else table
    if review_phase:
        # shortcut: keep this pattern in sync with MODEL_SETTING in launch-phase.mjs.
        extra = [key for key in profile if not re.fullmatch(r"model(?:_(?!providers$)[a-z_]+)?", key)]
        if extra:
            problem(f"profile {name} also sets {', '.join(extra)} (review and fix phases accept only model settings)")
            return None
    cfg = {**base, **profile}
    provider = cfg.get("model_provider")
    definition = overlay(base.get("model_providers", {}), profile.get("model_providers", {})).get(provider)
    if (review_phase or impl_phase) and definition is not None and not valid_provider(name, provider, definition, impl_phase):
        return None
    key = definition.get("env_key") if isinstance(definition, dict) else None
    route = f"provider {provider or 'openai (ChatGPT login)'}, model {cfg.get('model', '?')}, effort {cfg.get('model_reasoning_effort', '-')}"
    print(f"    {name}: {' + '.join(places)}; {route}")
    if provider and definition is None and provider not in ("openai", "oss"):
        problem(f"profile {name}: provider {provider} has no [model_providers.{provider}]")
    if key:
        (print(f"      {OK} {key} is set") if os.environ.get(key) else problem(f"profile {name}: {key} is not set in this environment"))
    if table is not None and layer is not None:
        problem(f"profile {name}: both forms exist. File-capable launchers prefer {file.name}. "
                f"Migrate legacy profile tables and remove the profile selector for `codex --profile {name}`")
    elif layer is not None and not launcher_reads_files:
        problem(f"profile {name}: upgrade dev-skills to read {file.name}")
    elif table is not None:
        print(f"      note: with file-capable dev-skills, move [profiles.{name}] to {file.name}. "
              f"Migrate remaining legacy tables and remove the profile selector for `codex --profile {name}`")
    return {"name": name, "provider": provider, "definition": definition, "key": key,
            "model": cfg.get("model"), "effort": cfg.get("model_reasoning_effort")}


def azure_test(profile):
    """Try the pinned model with the selected provider and low reasoning effort."""
    if not isinstance(profile["model"], str) or not profile["model"]:
        problem(f"{profile['name']}: no model is pinned for the Azure test")
        return
    if not valid_provider(profile["name"], profile["provider"], profile["definition"]):
        return
    cmd = ["codex", "exec", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only", "--json",
           "-c", f"model={toml_value(profile['model'])}", "-c", f"model_provider={toml_value(profile['provider'])}",
           "-c", f"model_providers.{profile['provider']}={toml_value(profile['definition'])}",
           "-c", 'model_reasoning_effort="low"']
    started = time.monotonic()
    rc, out, err = run([*cmd, "Reply with exactly: OK"], timeout=180)
    usage, reply = {}, ""
    for event in map(json_object, out.splitlines()):  # the reply comes from the JSON events: no file is written
        if event.get("type") == "turn.completed":
            usage = event.get("usage", {})
        elif event.get("type") == "item.completed" and (event.get("item") or {}).get("type") == "agent_message":
            reply = str(event["item"].get("text", "")).strip()
    seconds = time.monotonic() - started
    if rc == 0 and "OK" in reply:
        print(f"    {OK} {profile['name']}: replied {reply!r} in {seconds:.0f}s; tokens in {usage.get('input_tokens', '?')} "
              f"(cached {usage.get('cached_input_tokens', '?')}), out {usage.get('output_tokens', '?')}")
    else:
        detail = (err or out).strip().splitlines()[-3:]
        problem(f"{profile['name']}: Azure test failed (exit {rc}): {' | '.join(detail) or reply or 'no reply'}")


def running_loops(helper):
    """(batch, pid, dev-skills version or None) for each loop the helper's `coordinators` reports running here."""
    if helper is None:
        print("    loop check skipped: no installed dev-batch helper")
        return []
    rc, out, err = run(["node", str(helper), "coordinators"])
    batches = json_object(out).get("batches")
    if rc or not isinstance(batches, list):
        warn(f"loop check: coordinators failed (exit {rc}): {err or out}")
        return []
    loops = []
    for batch in batches:
        loop = batch.get("loop") or {}
        if loop.get("state") != "running":
            continue
        try:
            argv = (Path(PROC) / str(loop["pid"]) / "cmdline").read_bytes().decode(errors="replace").rstrip("\0").split("\0")
        except (OSError, KeyError):
            continue  # the loop ended since coordinators looked
        if argv[-3:] != ["run", "--batch", batch["dir"]]:
            continue  # the helper's own test: the pid now runs another command, so this loop ended
        # D6: only the version folder directly above batch.mjs in the helper argument, never the batch or an outer folder
        found = re.search(rf"/dev-skills/(\d+\.\d+\.\d+)/{re.escape(str(HELPER))}\Z", "".join(argv[-4:-3]))
        loops.append((batch, loop["pid"], found and found.group(1)))
    return loops


def old_loops(helper, highest):
    """Running loops whose helper is older than the highest installed dev-skills; warn about an unreadable version."""
    old = []
    for batch, pid, version in running_loops(helper):
        if version is None:
            warn(f"loop {batch['dir']} (pid {pid}): no dev-skills version in its command line")
        elif highest and version_key(version) < version_key(highest):
            old.append((batch, pid, version))
    return old


def orphaned_waits():
    """PIDs of `batch.mjs wait` processes whose parent is PID 1 or the systemd user manager (dev-clean's orphan rule)."""
    proc, found = Path(PROC), []
    for entry in proc.iterdir():
        if not entry.name.isdigit():
            continue
        try:
            argv = (entry / "cmdline").read_bytes().decode(errors="replace").split("\0")
            if not any(arg.endswith(f"/{HELPER}") and argv[i + 1:i + 2] == ["wait"] for i, arg in enumerate(argv)):
                continue
            ppid = (entry / "stat").read_text().rsplit(")", 1)[1].split()[1]
            if ppid == "1" or (proc / ppid / "comm").read_text().strip() == "systemd":
                found.append(int(entry.name))
        except (OSError, IndexError):
            continue
    return sorted(found)


def batch_checks(installs, pool, auths, helper):
    """The dev-batch checks: versions that differ, stale usage files, loops on an older helper, orphaned `B wait`."""
    print("\ndev-batch")
    versions = {version for _, version in installs}
    if len(versions) > 1:
        problem("dev-skills versions differ: " + ", ".join(f"{name} {version}" for name, version in installs)
                + " (gitmunk_doctor.py upgrade)")
    elif versions:
        print(f"    {OK} dev-skills {versions.pop()} in every install")
    now = time.time() * 1000
    for alias, folder in pool:
        auth = auths.get(folder, {})
        if not auth.get("loggedIn") or auth.get("apiProvider", "firstParty") != "firstParty":
            continue  # metered accounts ignore usage files
        file = folder / USAGE_FILE
        try:
            hours = (now - json.loads(file.read_text())["at"]) / 3_600_000
        except (OSError, ValueError, KeyError, TypeError):
            problem(f"{alias}: no readable {file}, so dev-batch cannot tell its usage (gitmunk_doctor.py fix)")
            continue
        if hours > 24:
            problem(f"{alias}: {file} is {hours:.0f} hours old, so dev-batch reads stale usage")
        else:
            print(f"    {OK} {alias}: usage file {hours:.0f} hours old")
    if not Path(PROC).is_dir():
        print(f"    process checks skipped: no {PROC} on this host")
        return
    highest = max((version for _, version in installs), key=version_key, default=None)
    for batch, pid, version in old_loops(helper, highest):
        problem(f"loop {batch['dir']} (pid {pid}) runs dev-skills {version}, older than the installed {highest} "
                "(gitmunk_doctor.py upgrade)")
    for pid in orphaned_waits():
        problem(f"`B wait` pid {pid} outlived its coordinator (its parent is init) and moves events from pending/ to delivered/")


def check(args):
    path, source = settings_path()
    print(f"dev-skills settings: {path or 'discovery disabled'} ({source})")
    if path is not None:
        try:
            path.stat()
        except FileNotFoundError:
            if source == "default":
                warn("the file does not exist: every skill uses its defaults")
            else:
                problem(f"{path}: settings file does not exist")
        except OSError:
            pass  # The installed readers report other read errors.

    # Claude
    active = active_dir()
    print(f"\nClaude Code ({run(['claude', '--version'])[1] or 'not found'}), active account CLAUDE_CONFIG_DIR={active}")
    _, claude_dir, where, _ = claude_plugin(active)
    settings, error = read_settings(claude_dir) if claude_dir else (None, where)
    if error:
        problem(f"settings via Claude's dev-skills: {error}")
    codex_home = codex_dir()
    base, enabled, versions = codex_install(codex_home)
    # Read before listing the accounts, so that Codex's reader names them when Claude's cannot (D1).
    codex_settings, codex_error = read_settings(versions[-1][2]) if versions else (None, None)
    claude_settings = active / "settings.json"
    if claude_settings.is_file():
        pinned = json.loads(claude_settings.read_text()).get("env", {}).get("DEV_SKILLS_CONFIG")
        if pinned is not None and (source == "default" or selector_path(pinned) != path):
            warn(f"{claude_settings} env.DEV_SKILLS_CONFIG={pinned!r} overrides this shell's value inside Claude sessions")
    accounts, pool = listed_accounts(settings or codex_settings or {}, active)
    installs, auths = [], {}
    for alias, folder in accounts:
        installed, auths[folder] = claude_account(alias, folder, folder == active)
        installs += [(folder if alias == "-" else alias, version) for version in installed]
    if pool:
        print(f"    dev-batch pool: {', '.join(alias for alias, _ in pool)} (dev-batch.accounts, else accounts)")

    # Codex
    version_lines = run(["codex", "--version"])[1].splitlines()
    print(f"\nCodex ({version_lines[-1] if version_lines else 'not found'}, home {codex_home})")
    rc, out, err = run(["codex", "login", "status"])
    login = [line for line in (out + "\n" + err).splitlines() if line.strip() and "WARNING" not in line]
    print(f"    login: {login[-1] if login else '?'}")
    launcher_reads_files = False
    if not versions:
        problem("Codex: dev-skills is not installed (codex plugin add dev-skills@gitmunk)")
    else:
        _, market, plugin = versions[-1]
        installs.append(("Codex", plugin.name))
        print(f"    dev-skills {plugin.name} (dev-skills@{market}, {'enabled' if enabled[market] else 'disabled'})")
        if not enabled[market]:
            problem("Codex: dev-skills is not enabled")
        if json.loads((plugin / "package.json").read_text()).get("dependencies") and not (plugin / "node_modules").is_dir():
            problem(f"Codex: npm dependencies missing; run: npm ci --prefix {plugin}")
        launcher = plugin / "skills" / "dev-review-pr" / "scripts" / "launch-phase.mjs"
        launcher_reads_files = (plugin / "scripts/codex-profiles.mjs").is_file() or (
            launcher.is_file() and ".config.toml" in launcher.read_text())
        if codex_error:
            problem(f"settings via Codex's dev-skills: {codex_error}")
    settings = settings or codex_settings or {}
    # shortcut: exclude config.toml's default selector, DEV_BATCH_* / DEV_REVIEW_PR_* variables and invocation arguments.
    print("    checking profiles named in dev-skills.json (excludes config.toml's default selector, "
          "DEV_BATCH_* / DEV_REVIEW_PR_* variables and invocation arguments)")
    used = {f"{skill}.{role}": value for skill in PROFILE_ROLES for role, value in codex_profiles(settings, skill).items()}
    profiles = []
    if used:
        print("    roles in Codex: " + ", ".join(f"{r}={p or 'default'}" for r, p in used.items()))
        roles_by_name = {}
        for role, value in used.items():
            if value is None:
                continue
            for name in value if isinstance(value, list) else [value]:
                roles_by_name.setdefault(name, set()).add(role)
        for name, roles in roles_by_name.items():
            review_phase = any(role.endswith((".reviewer", ".fixer")) for role in roles)
            profile = check_profile(name, base, codex_home, launcher_reads_files,
                                    review_phase=review_phase, impl_phase="dev-batch.impl" in roles)
            if profile:
                profiles.append(profile)
    else:
        print("    no Codex role is configured")

    batch_checks(installs, pool, auths, helper_in(plugins()))

    # Azure test
    keyed = [pr for pr in profiles if pr["key"] and os.environ.get(pr["key"]) and pr["definition"]]
    if keyed and not args.no_test:
        print("\nAzure test")
        answer = "y" if args.yes else (input("    Run a quick azure test [Y/n]? ").strip().lower() if sys.stdin.isatty() else "n")
        if answer in ("", "y", "yes"):
            for profile in keyed:
                azure_test(profile)
        else:
            print("    skipped")

    print(f"\n{BAD if PROBLEMS else OK} {len(PROBLEMS)} problem(s), {len(WARNINGS)} warning(s)")
    return 1 if PROBLEMS else 0


def context():
    """(listed Claude accounts, dev-batch pool, dev-batch helper, settings error) as the installed plugin reads the file."""
    settings, error, found = plugin_settings()
    if error:
        print(f"    {WARN}settings: {error}")
    accounts, pool = listed_accounts(settings or {}, active_dir())
    return accounts, pool, helper_in(found), error


def shown(cmd, env=None, cwd=None):
    """One shell line for a planned command, with its environment and working directory."""
    line = " ".join([*(f"{key}={shlex.quote(value)}" for key, value in (env or {}).items()), shlex.join(cmd)])
    return f"cd {shlex.quote(cwd)} && {line}" if cwd else line


def execute(plan, apply):
    """Print the plan of (command, env, cwd) steps, or with apply print each command, run it and report its result, in
    order; 1 if one failed. A (resolver, note) command depends on the steps before it and is resolved at its turn."""
    print("Running:" if apply else "Plan (run again with --apply to run it):")
    failed = False
    for cmd, env, cwd in plan:
        note = None
        if isinstance(cmd, tuple):
            resolve, note = cmd
            cmd = resolve()
        if cmd:
            print(f"    $ {shown(cmd, env, cwd)}", flush=True)
        if not apply:
            if note:
                print(f"      {note}")
            continue
        if not cmd:
            continue
        rc, out, err = run(cmd, env=env, cwd=cwd, timeout=900)
        print(f"      {OK if rc == 0 else BAD} exit {rc}")
        if rc:
            failed = True
            for line in (err or out).splitlines()[-3:]:
                print(f"        {line}")
    return 1 if failed else 0


def upgrade(args):
    accounts = context()[0]
    plan = []
    for alias, folder in accounts:
        entries, error = plugin_list(folder)
        if error:
            print(f"    {WARN}{alias} {folder}: {error}")
            continue
        skills = [e for e in entries if e.get("id", "").startswith("dev-skills@")]
        if not skills:
            continue
        hooks = [e for e in entries if e.get("id", "").startswith("dev-hooks@") and e.get("enabled")]
        env = {"CLAUDE_CONFIG_DIR": str(folder)}
        plan += [(["claude", "plugin", "marketplace", "update", market], env, None)
                 for market in dict.fromkeys(e["id"].split("@", 1)[1] for e in skills + hooks)]
        for e in skills + hooks:
            if not live(e):
                print(f"    {WARN}{alias}: skipped {e['id']} ({e['scope']} scope): {e['projectPath']} no longer exists")
                continue  # a project or local install is updated from its project directory
            plan.append((["claude", "plugin", "update", e["id"], "--scope", e["scope"]], env, e.get("projectPath")))
    codex_home = codex_dir()
    markets = codex_install(codex_home)[1]
    plan += [(["codex", "plugin", "marketplace", "upgrade", market], None, None) for market in markets]
    if markets:
        plan.append(((lambda: codex_npm(codex_home), "with --apply, `npm ci` runs for the copy the Codex upgrade leaves "
                      "newest, when it declares dependencies"), None, None))
    if plan:
        status = execute(plan, args.apply)
    else:
        print("No upgrade commands planned.")
        status = 0

    if not Path(PROC).is_dir():
        print(f"\nLoop check skipped: no {PROC} on this host")
        return status
    # The installs and the helper as they are now, after an --apply.
    highest = max(installed_versions(accounts), key=version_key, default=None)
    helper = helper_in(plugins())
    old = old_loops(helper, highest)
    if old:
        print(f"\nLoops still running a dev-skills helper older than {highest}. "
              "Stop each loop, then take its batch over from its coordinator session:")
    for batch, pid, version in old:
        print(f"    {batch['dir']} (pid {pid}, dev-skills {version})")
        print(f"      {shlex.join(['node', str(helper), 'stop', '--batch', batch['dir']])}")
        print(f"      /dev-skills:dev-batch takeover src={batch.get('source')}")
    return status


def fix(args):
    _, pool, helper, unread = context()
    plan = []
    npm = codex_npm(codex_dir(), missing=True)
    if npm:
        plan.append((npm, None, None))
    config = settings_path()[0]
    for alias, folder in pool:
        command = status_command(folder)
        if command == f'node "{folder / STATUS_LINE}"':
            continue
        if helper is None:
            warn(f"{alias}: no dev-batch status line, and no installed dev-batch helper to add it")
            continue
        chain = isinstance(command, str) and STATUS_LINE not in command  # setup saves it in its chain file
        writes = ["settings.json", STATUS_LINE] + ["dev-batch-statusline.json"] * chain
        if any(same_file(folder / name, config) for name in writes):
            warn(f"{alias}: setup skipped: it would write {config}, the dev-skills settings file fix never edits")
            continue
        # setup backs up and rewrites this account's Claude settings.json, copies the status-line script into its folder
        # and may record the previous status line beside it; no key=value words. A one-account pool makes --acct select
        # exactly this folder, whatever DEV_BATCH_ACCOUNTS the shell exports or however the alias reads.
        pinned = {"DEV_SKILLS_CONFIG": str(config), "DEV_BATCH_ACCOUNTS": json.dumps([{"alias": alias, "dir": str(folder)}])}
        plan.append((["node", str(helper), "setup", "--acct", alias, "--apply"], pinned, None))
    if not plan:
        print("No fix to run: each repair above was skipped." if WARNINGS else  # unread settings: the pool is unknown
              "No fix commands planned." if unread else "Nothing needs fixing.")
        return 0
    return execute(plan, args.apply)


def use(args):
    def fail(reason):
        print(f"gitmunk_doctor.py use: {reason}", file=sys.stderr)
        return 1

    config = selector_path(args.config) if args.config is not None else settings_path()[0]
    if config is None or not config.is_file():
        return fail(f"settings file {config or '(discovery disabled)'} does not exist")
    settings, error, _ = plugin_settings({"DEV_SKILLS_CONFIG": str(config)})  # a folder argument works without it
    aliases = dict(reversed(listed_accounts(settings or {})[0]))  # declared aliases only, `-` included; the file's `accounts`
    folder = aliases.get(args.account) or expand(args.account)  # keep their aliases ahead of batch-only entries (D1)
    if args.account not in aliases and "/" not in args.account and not folder.is_dir():
        return fail(f"settings file {config}: {error}" if error else
                    f"{args.account} is neither an account alias ({', '.join(sorted(aliases)) or 'none'}) nor a folder")
    if not folder.is_dir():
        return fail(f"folder {folder} does not exist")
    if not auth_status(folder).get("loggedIn"):
        return fail(f"{folder} is not logged in (CLAUDE_CONFIG_DIR={shlex.quote(str(folder))} claude auth login)")
    for name, path in (("CLAUDE_CONFIG_DIR", folder), ("DEV_SKILLS_CONFIG", config)):  # a line break as '$'\n'' keeps
        print(f"export {name}=" + shlex.quote(str(path)).replace("\n", "'$'\\n''"))  # each export one line in bash and zsh
    return 0


def config_diff(args):
    helper = helper_in(plugins())
    if helper is None:
        print(f"{BAD} no installed dev-batch helper")
        return 1
    batch, file = os.path.abspath(args.batch), os.path.abspath(args.file)
    rc, out, err = run(["node", str(helper), "ask", "config", "--batch", batch, f"from={file}"])
    result = json_object(out)
    changes = result.get("changes")
    if rc or not isinstance(changes, list):
        detail = f": {result['detail']}" if result.get("detail") else ""
        print(f"{BAD} ask config (exit {rc}): {result.get('error') or err or out or 'no result'}{detail}")
        return 1
    if not changes:
        print(f"Nothing would change in {batch}.")
        return 0
    print(f"Settings that {file} would change in {batch}:")
    for change in changes:
        print(f"    {change['key']}: {json.dumps(change.get('saved'))} -> {json.dumps(change.get('value'))} "
              f"(source {change.get('source')})")
    word = f'from="{file}"' if re.search(r"[^\S\x1c-\x1f\x85]|\ufeff", file) else f"from={file}"  # JavaScript's \s, as
    tail = f"run in the batch's coordinator session:\n    /dev-batch config {word}" if word[5] != '"' or '"' not in file \
        else "save the file under a path without a double quote: dev-batch cannot read a path with whitespace and a double quote"
    print(f"\nTo apply them, {tail}")  # dev-batch's invocation words read it; "…" ends at the next ", so none holds both
    return 0


# usage: Azure OpenAI token usage and estimated cost

USAGE_DOC = """Azure OpenAI token usage and estimated cost per deployment, from Azure Monitor metrics.

The same counters as a deployment's Monitor tab in the Foundry portal: requests, input, cached input
and output tokens. Needs the Azure CLI signed in (`az login`) with read access to the accounts.
Metrics belong to the Foundry (AIServices / OpenAI) account, so a project selects its parent account.

The cost is an estimate: tokens x the public list price (Azure Retail Prices API, USD) for the
deployment's model, region and SKU. "est" uses short-context prices, "long" the long-context ones.
Cache writes, discounts and taxes are not included; the invoice is in Cost Management.

Examples:
  gitmunk_doctor.py usage                          # every account in the subscription, last 7 days
  gitmunk_doctor.py usage -d 30 -p my-project      # the project's account, 30 days
  gitmunk_doctor.py usage -a my-account -m gpt-6.2-astra --daily
  gitmunk_doctor.py usage --price gpt-6.2-astra=8,0.4,40   # USD per 1M input, cached, output
"""
KINDS = {"AIServices", "OpenAI"}
METRICS = ["ModelRequests", "InputTokens", "cacheReadInputTokens", "AzureOpenAIContextTokensCacheMatchRate", "OutputTokens"]
SKU_TIER = {"GlobalStandard": "stdgl", "DataZoneStandard": "stddz"}  # shortcut: other SKUs need --price
PRICES_URL = "https://prices.azure.com/api/retail/prices"


def az(*args):
    run = subprocess.run(["az", *args, "-o", "json"], capture_output=True, text=True)
    if run.returncode:
        sys.exit(f"az {' '.join(args[:3])}: {run.stderr.strip() or 'failed'}")
    return json.loads(run.stdout or "null")


def norm(text):
    return re.sub(r"[^a-z0-9]", "", text.lower())


def classify(meter, model, sku):
    """('short'|'long', 'input'|'cached'|'output') for a retail meter of this model and SKU, else None."""
    key = norm(re.sub(r"^gpt-", "", model, flags=re.I))
    name = norm(meter)
    if not name.startswith(key):
        return None
    hit = re.match(r"(shco|shortco|loco|longco)?(cdinp|inp|opt)(.*)", name[len(key):])
    tier = SKU_TIER.get(sku)
    if not hit or not tier or not hit.group(3).startswith(tier):
        return None
    context = "long" if hit.group(1) in ("loco", "longco") else "short"
    return context, {"cdinp": "cached", "inp": "input", "opt": "output"}[hit.group(2)]


def retail_prices(region, model, sku, cache={}, note=print):
    """USD per 1M tokens: {'short': {...}, 'long': {...}}, or None when prices are unavailable."""
    token = re.sub(r"^gpt-", "", model, flags=re.I).split("-")[0]
    if (region, token) not in cache:
        query = f"serviceName eq 'Foundry Models' and armRegionName eq '{region}' and contains(meterName, '{token}')"
        url, items = f"{PRICES_URL}?{urllib.parse.urlencode({'$filter': query})}", []
        try:
            while url:
                with urllib.request.urlopen(url, timeout=30) as response:
                    page = json.load(response)
                items += page.get("Items", [])
                url = page.get("NextPageLink")
        except (OSError, ValueError) as error:
            note(f"Retail Prices API lookup for {token} in {region} failed: {error}")
            items = []  # Discard incomplete pages and skip this lookup for the rest of this report.
        cache[(region, token)] = items
    found = defaultdict(dict)
    for item in cache[(region, token)]:
        unit = {"1M": 1, "1K": 1000}.get(item.get("unitOfMeasure"))
        kind = classify(item["meterName"], model, sku)
        if kind and unit and item.get("type") == "Consumption":
            found[kind[0]][kind[1]] = item["retailPrice"] * unit
    if not found:
        return None
    if "long" not in found:
        found["long"] = found["short"]
    return found if all(len(found[c]) == 3 for c in ("short", "long")) else None


def cost(usage, price):
    uncached = usage["input"] - usage["cached"]
    return (uncached * price["input"] + usage["cached"] * price["cached"] + usage["output"] * price["output"]) / 1e6


def parse_metrics(result):
    """{(deployment, day): {requests, input, cached, rate, output}} from one `az monitor metrics list`."""
    rows = defaultdict(lambda: defaultdict(float))
    field = {"ModelRequests": "requests", "InputTokens": "input", "cacheReadInputTokens": "cached",
             "AzureOpenAIContextTokensCacheMatchRate": "rate", "OutputTokens": "output"}
    for metric in result.get("value", []):
        name = field[metric["name"]["value"]]
        for series in metric.get("timeseries", []):
            labels = {m["name"]["value"].lower(): m["value"] for m in series.get("metadatavalues", [])}
            deployment = labels.get("modeldeploymentname", "?")
            for point in series.get("data", []):
                value = point.get("average") if name == "rate" else point.get("total")
                if value:
                    rows[(deployment, point["timeStamp"][:10])][name] += value
    return rows


def settle(day):
    """Cached tokens: the cache-read counter when present, else input x the day's cache match rate."""
    cached, source = day["cached"], "metric"
    if not cached and day["rate"]:
        cached, source = day["input"] * day["rate"] / 100, "rate"
    return {"requests": day["requests"], "input": day["input"], "cached": min(cached, day["input"]),
            "output": day["output"], "source": source if cached else "none"}


def select_accounts(args):
    sub = ["--subscription", args.subscription] if args.subscription else []
    accounts = [a for a in az("resource", "list", "--resource-type", "Microsoft.CognitiveServices/accounts", *sub)
                if a.get("kind") in KINDS]
    wanted = set(args.account)
    if args.project:
        projects = az("resource", "list", "--resource-type", "Microsoft.CognitiveServices/accounts/projects", *sub)
        for name in args.project:
            parents = {p["name"].split("/")[0] for p in projects if p["name"] == name or p["name"].endswith("/" + name)}
            if not parents:
                sys.exit(f"project {name}: not found in the subscription")
            wanted |= parents
    if wanted:
        missing = wanted - {a["name"] for a in accounts}
        if missing:
            sys.exit(f"account not found: {', '.join(sorted(missing))}")
        accounts = [a for a in accounts if a["name"] in wanted]
    return accounts, sub


def fmt(n):
    return f"{n:,.0f}"


def table(rows, headers):
    widths = [max(len(str(r[i])) for r in [headers, *rows]) for i in range(len(headers))]
    for r in [headers, ["-" * w for w in widths], *rows]:
        print("  ".join(str(c).ljust(w) if i < 2 else str(c).rjust(w) for i, (c, w) in enumerate(zip(r, widths))))


def usage(args):
    if not 1 <= args.days <= 93:
        args.error("--days must be 1-93 (Azure Monitor keeps 93 days of metrics)")
    overrides = {}
    for spec in args.price:
        model, _, values = spec.partition("=")
        try:
            i, c, o = (float(v) for v in values.split(","))
        except ValueError:
            args.error(f"--price {spec}: expected MODEL=IN,CACHED,OUT")
        overrides[model] = {"input": i, "cached": c, "output": o}

    end = datetime.now(timezone.utc).replace(microsecond=0)
    start = end - timedelta(days=args.days)
    accounts, sub = select_accounts(args)
    print(f"Azure OpenAI usage {start:%Y-%m-%d %H:%M} - {end:%Y-%m-%d %H:%M} UTC, {len(accounts)} account(s)\n")
    summary, daily, notes, totals = [], [], set(), defaultdict(float)
    price_cache, cost_suffix = {}, ""
    for account in accounts:
        deployments = {d["name"]: d for d in az("cognitiveservices", "account", "deployment", "list", *sub,
                                                "-g", account["resourceGroup"], "-n", account["name"])}
        result = az("monitor", "metrics", "list", "--resource", account["id"], "--metrics", *METRICS,
                    "--aggregation", "Total", "Average", "--interval", "P1D", "--filter", "ModelDeploymentName eq '*'",
                    "--start-time", start.isoformat(), "--end-time", end.isoformat())
        per_deployment = defaultdict(list)
        for (name, day), values in sorted(parse_metrics(result).items()):
            per_deployment[name].append((day, settle(values)))
        names = args.deployment or sorted(per_deployment)
        for name in names:
            if args.deployment and name not in deployments and name not in per_deployment:
                continue
            info = deployments.get(name, {})
            model = info.get("properties", {}).get("model", {}).get("name", name)
            sku = info.get("sku", {}).get("name", "?")
            if model in overrides:
                prices = {"short": overrides[model], "long": overrides[model]}
            else:
                prices = retail_prices(account["location"], model, sku, price_cache, notes.add)
                if not prices:
                    cost_suffix = " (partial)"
                    notes.add(f"{model} ({sku}, {account['location']}): no retail price found; pass --price {model}=IN,CACHED,OUT")
            usage = defaultdict(float)
            for day, values in per_deployment.get(name, []):
                for k in ("requests", "input", "cached", "output"):
                    usage[k] += values[k]
                if values["source"] == "rate":
                    notes.add("~ cached input estimated from the cache match rate (no cache-read counter)")
                if values["source"] == "none" and values["input"]:
                    notes.add("cached input 0: no cache counter or match rate for those days, so 'est' is an upper bound")
                if args.daily:
                    daily.append([day, f"{account['name']}/{name}", fmt(values["requests"]), fmt(values["input"]),
                                  ("~" if values["source"] == "rate" else "") + fmt(values["cached"]), fmt(values["output"]),
                                  f"{cost(values, prices['short']):.2f}" if prices else "n/a"])
            est = cost(usage, prices["short"]) if prices else None
            high = cost(usage, prices["long"]) if prices else None
            for k in ("requests", "input", "cached", "output"):
                totals[k] += usage[k]
            totals["est"] += est or 0
            totals["high"] += high or 0
            summary.append([f"{account['name']}/{name}", f"{model} {sku}", fmt(usage["requests"]), fmt(usage["input"]),
                            fmt(usage["cached"]), fmt(usage["output"]),
                            f"{est:.2f}" if est is not None else "n/a", f"{high:.2f}" if high is not None else "n/a"])
    if not summary:
        print("No usage in this period.")
        return
    summary.append(["TOTAL", "", fmt(totals["requests"]), fmt(totals["input"]), fmt(totals["cached"]), fmt(totals["output"]),
                    f"{totals['est']:.2f}{cost_suffix}", f"{totals['high']:.2f}{cost_suffix}"])
    table(summary, ["account/deployment", "model sku", "requests", "input", "cached", "output", "est USD", "long USD"])
    if daily:
        print()
        table(daily, ["day (UTC)", "account/deployment", "requests", "input", "cached", "output", "est USD"])
    for note in sorted(notes):
        print(f"note: {note}")


COMMANDS = ("check", "upgrade", "fix", "use", "config-diff", "usage")


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if not argv or argv[0] not in (*COMMANDS, "-h", "--help", "--self-test"):
        argv = ["check", *argv]  # `gitmunk_doctor.py -n` is `check -n`
    raw = argparse.RawDescriptionHelpFormatter
    p = argparse.ArgumentParser(prog="gitmunk_doctor.py", description=__doc__, epilog=gmu(), formatter_class=raw)
    p.add_argument("--self-test", action="store_true", help=argparse.SUPPRESS)
    sub = p.add_subparsers(dest="command", metavar="{check,upgrade,fix,use,config-diff,usage}")
    s = sub.add_parser("check", help="show and check the setup (default)", description=CHECK_DOC, formatter_class=raw)
    s.add_argument("-y", "--yes", action="store_true", help="run the Azure test without asking")
    s.add_argument("-n", "--no-test", action="store_true", help="skip the Azure test")
    s.set_defaults(run=check)
    for name, run_it, summary, text in (
            ("upgrade", upgrade, "update dev-skills and dev-hooks in every install",
             "Update dev-skills, and dev-hooks where installed and enabled, in every listed Claude account from its "
             "marketplace, then Codex's marketplace and npm dependencies. List the loops still running an older helper "
             "with the steps to move them."),
            ("fix", fix, "install missing Codex dependencies and dev-batch status lines",
             "Install Codex's missing npm dependencies, and run the installed dev-batch setup for each pool account "
             "without the dev-batch status line. Nothing else.")):
        s = sub.add_parser(name, help=summary, description=text, allow_abbrev=False)  # `--a` is no --apply
        s.add_argument("--apply", action="store_true", help="run the plan instead of only printing it")
        s.set_defaults(run=run_it)
    s = sub.add_parser("use", help="print `export` lines for an account and a settings file", epilog=gmu(), formatter_class=raw,
                       description="Check an account folder, its login and a settings file, then print "
                                   "`export CLAUDE_CONFIG_DIR=…` and `export DEV_SKILLS_CONFIG=…`. "
                                   "A failed check exits 1 and prints nothing on stdout.")
    s.add_argument("account", metavar="alias|folder", help="an alias of the settings file's accounts, or a Claude config folder")
    s.add_argument("--config", metavar="FILE",
                   help="dev-skills settings file (default: DEV_SKILLS_CONFIG, else ~/.config/gitmunk/dev-skills.json)")
    s.set_defaults(run=use)
    s = sub.add_parser("config-diff", help="show the settings a batch would change from a file",
                       description="Preview `/dev-batch config from=<file>` through the installed helper's "
                                   "`ask config --batch <dir> from=<file>`. Writes nothing.")
    s.add_argument("batch", help="the batch state directory, as the helper's `coordinators` lists it")
    s.add_argument("file", help="the dev-skills settings file to compare")
    s.set_defaults(run=config_diff)
    s = sub.add_parser("usage", help="Azure OpenAI token usage and estimated cost", description=USAGE_DOC, formatter_class=raw)
    s.add_argument("-d", "--days", type=int, default=7, help="past days, 1-93 (default 7)")
    s.add_argument("-p", "--project", action="append", default=[], help="Foundry project name (repeatable)")
    s.add_argument("-a", "--account", action="append", default=[], help="Foundry/OpenAI account name (repeatable)")
    s.add_argument("-m", "--deployment", action="append", default=[], help="deployment name (repeatable)")
    s.add_argument("-s", "--subscription", help="subscription ID or name (default: az account show)")
    s.add_argument("--daily", action="store_true", help="also list each day")
    s.add_argument("--price", action="append", default=[], metavar="MODEL=IN,CACHED,OUT",
                   help="USD per 1M tokens, overrides the retail lookup (repeatable)")
    s.set_defaults(run=usage, error=s.error)
    args = p.parse_args(argv)
    if args.self_test:
        return self_test()
    if not args.command:
        p.error("name a subcommand")
    return args.run(args)


def self_test_settings():
    from unittest.mock import patch

    real_run = run

    def offline(cmd, **kwargs):
        if cmd[0] == "node":
            return real_run(cmd, **kwargs)
        if cmd[:3] == ["claude", "plugin", "list"]:
            entry = {"id": "dev-skills@test", "enabled": True, "version": "1.0.0", "scope": "user", "installPath": str(plugin)}
            return 0, json.dumps([entry]), ""
        if cmd[:3] == ["claude", "auth", "status"]:
            return 0, '{"loggedIn":true}', ""
        return 0, "", ""

    def check():
        with patch(f"{__name__}.PROBLEMS", []) as problems, patch(f"{__name__}.WARNINGS", []) as warnings:
            return main(), problems, warnings

    with tempfile.TemporaryDirectory() as scratch, patch.dict(os.environ, {
            "DEV_SKILLS_CONFIG": "", "XDG_CONFIG_HOME": scratch, "CODEX_HOME": scratch, "CLAUDE_CONFIG_DIR": scratch,
            "PATH": os.environ["PATH"]}, clear=True), patch(f"{__name__}.run", side_effect=offline), \
            patch("builtins.print") as output, patch.object(sys, "argv", ["check", "-n"]):
        home = Path(scratch)
        plugin = home / "plugins/cache/test/dev-skills/1.0.0"
        plugin.mkdir(parents=True)
        (plugin / "scripts").mkdir(), [(plugin / "scripts" / n).symlink_to(SELF.parents[1] / "plugins/dev-skills/scripts" / n) for n in READERS]
        (plugin / "package.json").write_text("{}")
        (home / "config.toml").write_text('[plugins."dev-skills@test"]\nenabled = true')
        path, source = settings_path()
        assert (path, source) == (None, "DEV_SKILLS_CONFIG") and read_settings(scratch) == ({}, None)
        local = home / "settings.json"
        local.write_text('{"env": {"DEV_SKILLS_CONFIG": ""}}')
        assert check() == (0, [], [])
        output.assert_any_call("dev-skills settings: discovery disabled (DEV_SKILLS_CONFIG)")

        del os.environ["DEV_SKILLS_CONFIG"]
        default = home / "gitmunk/dev-skills.json"
        assert settings_path() == (default, "default")
        defaults_warning = "the file does not exist: every skill uses its defaults"
        local.write_text("{}")
        assert check() == (0, [], [defaults_warning])
        default.parent.touch()
        status, problems, warnings = check()
        error = f"{default}: cannot read settings (ENOTDIR)"
        expected = [f"settings via {agent}'s dev-skills: {error}" for agent in ("Claude", "Codex")]
        assert sorted(problems) == expected, problems
        assert (status, warnings) == (1, []), (status, warnings)
        default.parent.unlink()

        def pin(path):
            local.write_text(json.dumps({"env": {"DEV_SKILLS_CONFIG": str(path)}}))
            return f"{local} env.DEV_SKILLS_CONFIG={str(path)!r} overrides this shell's value inside Claude sessions"

        override_warning = pin(default)
        assert check() == (0, [], [defaults_warning, override_warning])
        selected = home / "missing.json"
        selected.symlink_to(default)
        os.environ["DEV_SKILLS_CONFIG"] = str(selected)
        assert settings_path() == (selected, "DEV_SKILLS_CONFIG")
        assert read_settings(scratch) == (None, f"no settings reader in {scratch}")
        code, problems, warnings = check()
        assert code == 1 and warnings == [override_warning]
        unread = f"{selected}: cannot read settings (ENOENT)"
        assert sorted(problems) == [f"{selected}: settings file does not exist"] + [
            f"settings via {a}'s dev-skills: {unread}" for a in ("Claude", "Codex")], problems
        for agent in ("Claude", "Codex"):
            assert any(p.startswith(f"settings via {agent}'s dev-skills:") for p in problems)
        override_warning = pin("")
        assert check()[2] == [override_warning]
        link = home / "link"
        link.symlink_to(plugin)
        selector = link / ".." / selected.name
        os.environ["DEV_SKILLS_CONFIG"] = str(selector)
        pin(selector)
        assert settings_path()[0] == selected
        assert check()[2] == []


def check_self_test():
    from unittest.mock import patch

    assert overlay({"a": {}}, {"a": 1, "b": {}}) == {"a": 1, "b": {}}
    assert toml_value({"name": "A (b)", "query_params": {"api-version": "preview", "a.b": 1}, "b": True}) == \
        '{name = "A (b)", query_params = {api-version = "preview", "a.b" = 1}, b = true}'
    assert codex_profiles({"roles": {"impl": {"agent": "codex", "profile": "azure"}, "reviewer": {"agent": "claude"}},
                           "dev-batch": {"fixer": "codex", "fixer_profile": "chatgpt"}}) == {"impl": "azure", "fixer": "chatgpt"}
    assert codex_profiles({"roles": {"impl": {"agent": "codex"}}, "dev-batch": {"impl": "claude"}}) == {}
    assert codex_profiles({"roles": {"reviewer": {"profile": "azure"}}}) == {"reviewer": "azure"}
    assert codex_profiles({"dev-batch": {"reviewer_profile": "azure"}}) == {"reviewer": "azure"}
    assert codex_profiles({"roles": {"impl": {"profile": "azure"}, "fixer": {"profile": "azure"}}}) == {}
    assert codex_profiles({"roles": {"reviewer": {"profile": "azure"}}, "dev-batch": {"reviewer": "claude"}}) == {}
    pr = "dev-review-pr"
    assert codex_profiles({pr: {"reviewer_profile": "azure"}}, pr) == {"reviewer": "azure"}
    assert codex_profiles({pr: {"fixer": "codex"}}, pr) == {"fixer": None}
    assert codex_profiles({pr: {"reviewer_profile": ["none"]}}, pr) == {"reviewer": ["none"]}
    assert codex_profiles({pr: {"reviewer": "claude", "fixer": "codex", "fixer_profile": ["fix"]}}, pr) == {"fixer": ["fix"]}
    routes = {"roles": {"coordinator": {"agent": "codex", "profile": "coord"},
                        "impl": {"agent": "codex", "profile": ["build", "batch"]},
                        "reviewer": {"profile": ["chatgpt", "azure"]},
                        "fixer": {"agent": "codex", "profile": "shared"}},
              "dev-batch": {"fixer_profile": ["batch"]}, pr: {"reviewer_profile": ["azure", "standalone"], "fixer_profile": "none"}}
    assert codex_profiles({"roles": routes["roles"]}, pr) == {"reviewer": ["chatgpt", "azure"], "fixer": "shared"}
    assert codex_profiles({"roles": {"coordinator": {"agent": "codex", "profile": "coord"}}}) == {"coordinator": "coord"}

    profile = {"name": "example", "provider": "azure", "model": "test-model", "definition": {"env_key": "TEST_KEY"}}
    with patch(f"{__name__}.run", return_value=(0, "", "")) as launch, patch(f"{__name__}.problem") as issue:
        for model in (None, "", 42):
            azure_test({**profile, "model": model})
            issue.assert_called_with("example: no model is pinned for the Azure test")
        azure_test({**profile, "definition": {"http_headers": {"test": "literal"}}})
        issue.assert_called_with("profile example: unsupported provider settings: http_headers")
        azure_test({**profile, "provider": "example.invalid"})
        issue.assert_called_with("profile example: invalid provider name")
        launch.assert_not_called()
        azure_test(profile)
        assert 'model_providers.azure={env_key = "TEST_KEY"}' in launch.call_args.args[0]
        events = [{"type": "item.completed", "item": {"type": "agent_message", "text": "OK"}},
                  {"type": "turn.completed", "usage": {"input_tokens": 7}}]
        launch.return_value = (0, "\n".join(map(json.dumps, events)), "")
        issue.reset_mock()
        with patch("builtins.print") as said:
            azure_test(profile)  # the reply comes from the JSON events on stdout: no output file
        assert "-o" not in launch.call_args.args[0] and not issue.called and "replied 'OK'" in said.call_args.args[0]
        assert "tokens in 7" in said.call_args.args[0]

    self_test_settings()
    with tempfile.TemporaryDirectory() as scratch, patch.dict(os.environ, {
            "DEV_SKILLS_CONFIG": "", "CODEX_HOME": scratch, "CLAUDE_CONFIG_DIR": scratch}, clear=True), \
            patch(f"{__name__}.run", return_value=(0, "", "")), patch(f"{__name__}.problem"), \
            patch(f"{__name__}.warn"), patch("builtins.print") as output, patch.object(sys, "argv", ["check", "-n"]):
        home = Path(scratch)
        table = {"profiles": {"test": {"model": "table"}}}
        with patch(f"{__name__}.problem") as location:
            assert check_profile("test", table, home, False)["model"] == "table"
            output.assert_any_call("      note: with file-capable dev-skills, move [profiles.test] to test.config.toml. "
                                   "Migrate remaining legacy tables and remove the profile selector for `codex --profile test`")
            (home / "test.config.toml").write_text('model = "file"')
            output.reset_mock()
            result = check_profile("test", {}, home, True)
            assert result["model"] == "file" and result["definition"] is None
            assert output.call_count == 1  # Only the file and route are reported.
            for provider in ("openai", "oss", "Azure-2_test"):
                cfg = {"model_provider": provider, "model_providers": {"Azure-2_test": {}}}
                assert (route := check_profile("test", cfg, home, True, review_phase=True)) and route["definition"] == cfg["model_providers"].get(provider)
            location.assert_not_called()
            check_profile("test", {}, home, False)
            location.assert_called_once_with("profile test: upgrade dev-skills to read test.config.toml")
            assert check_profile("test", table, home, True)["model"] == "file"
            location.assert_called_with("profile test: both forms exist. File-capable launchers prefer test.config.toml. "
                                        "Migrate legacy profile tables and remove the profile selector for `codex --profile test`")
            check_profile("test", {"model_provider": "custom"}, home, True)
            location.assert_called_with("profile test: provider custom has no [model_providers.custom]")

        providers = {"azure": {"name": "Base", "base_url": "base", "env_key": "TEST_KEY", "query_params": {"a": "1", "b": "2"}}}
        os.environ["TEST_KEY"] = "set"
        file = home / "review.config.toml"
        settings = 'model = "test"\nmodel_provider = "azure"\nmodel_providers_extra = true\n'
        file.write_text(settings)
        with patch(f"{__name__}.problem") as issue:
            review = check_profile("review", {"model_providers": providers}, home, True, review_phase=True)
            assert review and review["definition"] == providers["azure"]
            file.write_text(settings + '[model_providers.azure]\nbase_url = "override"\nquery_params.b = "3"')
            assert check_profile("review", {}, home, True)["definition"] == {"base_url": "override", "query_params": {"b": "3"}}
            impl = check_profile("review", {"model_providers": providers}, home, True, impl_phase=True)
            assert impl["key"] == "TEST_KEY" and impl["definition"] == {**providers["azure"], "base_url": "override",
                                                                       "query_params": {"a": "1", "b": "3"}}
            assert providers["azure"]["query_params"]["b"] == "2"
            issue.assert_not_called()
            assert check_profile("review", {}, home, True, review_phase=True) is None
            issue.assert_called_once_with("profile review also sets model_providers (review and fix phases accept only model settings)")
            for keys in (("approval_policy",), ("model_", "model_v2", "model_X", "submodel_x")):
                legacy = {"model": "test", "model_provider": "azure", **dict.fromkeys(keys, "on-request")}
                base = {"profiles": {"legacy": legacy}, "model_providers": providers}
                assert check_profile("legacy", base, home, True, review_phase=True) is None
                issue.assert_called_with(f"profile legacy also sets {', '.join(keys)} (review and fix phases accept only model settings)")
            for provider, entry, key, error in (
                    ("azure", {"http_headers": {"test": "literal"}, "env_key": "TEST_KEY"}, "TEST_KEY", "unsupported provider settings: http_headers"),
                    ("bad.name", {}, None, "invalid provider name"), ("azure", "scalar", None, "invalid provider definition")):
                base = {"model_provider": provider, "model_providers": {provider: entry}}
                assert (coord := check_profile("test", base, home, True)) and coord["definition"] == entry and coord["key"] == key
                for phase in ({"review_phase": True}, {"impl_phase": True}):
                    assert check_profile("test", base, home, True, **phase) is None
                    issue.assert_called_with(f"profile test: {error}")
            base = {"model_provider": "azure", "model_providers": {"azure": {"env_key_instructions": "Set the key"}}}
            issue.reset_mock()
            assert check_profile("test", base, home, True, review_phase=True)["definition"] == base["model_providers"]["azure"]
            issue.assert_not_called()
            assert check_profile("test", base, home, True, review_phase=True, impl_phase=True) is None
            issue.assert_called_once_with("profile test: unsupported provider settings: env_key_instructions")
        plugin = home / "plugins/cache/test/dev-skills/1.0.0"
        launcher = plugin / "skills/dev-review-pr/scripts/launch-phase.mjs"
        reader = plugin / "scripts/codex-profiles.mjs"
        launcher.parent.mkdir(parents=True)
        reader.parent.mkdir()
        (home / "config.toml").write_text('[plugins."dev-skills@test"]\nenabled = true')
        with patch(f"{__name__}.read_settings", return_value=(routes, None)), \
                patch(f"{__name__}.check_profile", return_value=None) as checked:
            for source_file, content, reads_files in ((plugin / "package.json", "{}", False), (launcher, ".config.toml", True),
                                                       (launcher, "import { loadCodexProfile }", False), (reader, "", True)):
                source_file.write_text(content)
                checked.reset_mock()
                assert main() == 0
                assert [(c.args[0], c.args[3], c.kwargs["review_phase"], c.kwargs["impl_phase"]) for c in checked.call_args_list] == [
                    (name, reads_files, name not in ("coord", "build"), name in ("build", "batch"))
                    for name in ("coord", "build", "batch", "chatgpt", "azure", "standalone")]
            output.assert_any_call("    roles in Codex: dev-batch.coordinator=coord, dev-batch.impl=['build', 'batch'], "
                                   "dev-batch.fixer=['batch'], dev-batch.reviewer=['chatgpt', 'azure'], "
                                   "dev-review-pr.reviewer=['azure', 'standalone'], "
                                   "dev-review-pr.fixer=default")
            routes[pr]["fixer_profile"] = ["none"]
            checked.reset_mock()
            assert main() == 0
            assert checked.call_args.args[0] == "none" and checked.call_args.kwargs["review_phase"] is True


# What the former standalone Azure report printed at the base for usage_self_test's mocks and clock.
USAGE_REPORT = """\
Azure OpenAI usage 2026-12-01 06:30 - 2026-12-08 06:30 UTC, 1 account(s)

account/deployment  model sku                     requests  input  cached  output         est USD        long USD
------------------  ----------------------------  --------  -----  ------  ------  --------------  --------------
example/lookup      gpt-6.2-astra GlobalStandard         0      0       0       0             n/a             n/a
example/d1          d1 ?                                 0      5       0       0            0.01            0.01
TOTAL                                                    0      5       0       0  0.01 (partial)  0.01 (partial)
note: Retail Prices API lookup for 6.2 in region failed: offline
note: cached input 0: no cache counter or match rate for those days, so 'est' is an upper bound
note: gpt-6.2-astra (GlobalStandard, region): no retail price found; pass --price gpt-6.2-astra=IN,CACHED,OUT
Azure OpenAI usage 2026-12-01 06:30 - 2026-12-08 06:30 UTC, 1 account(s)

account/deployment  model sku                     requests  input  cached  output  est USD  long USD
------------------  ----------------------------  --------  -----  ------  ------  -------  --------
example/lookup      gpt-6.2-astra GlobalStandard         0      0       0       0     0.00      0.00
example/d1          d1 ?                                 0      5       0       0     0.01      0.01
TOTAL                                                    0      5       0       0     0.01      0.01
note: cached input 0: no cache counter or match rate for those days, so 'est' is an upper bound
"""


def usage_self_test():
    from contextlib import redirect_stderr, redirect_stdout
    from io import BytesIO, StringIO
    from unittest.mock import patch

    model, sku = "gpt-6.2-astra", "GlobalStandard"
    assert classify("6.2-astra ShCo Inp Std Gl 1M Tokens", model, sku) == ("short", "input")
    assert classify("6.2-astra LoCo Cd Inp Std Gl 1M Tokens", model, sku) == ("long", "cached")
    assert classify("6.2-astra ShCo Opt Std DZ 1M Tokens", model, sku) is None
    assert classify("6.2-astra ShCo Cd Wr Std Gl 1M Tokens", model, sku) is None
    assert classify("6.2-astra ShCo Inp Flex Gl 1M Tokens", model, sku) is None
    assert classify("5.6 terra LongCo Cd Inp Std Gl 1M Tokens", "gpt-5.6-terra", sku) == ("long", "cached")
    assert classify("6.2-sol ShCo Inp Std Gl 1M Tokens", model, sku) is None
    usage = {"input": 1_000_000, "cached": 800_000, "output": 100_000}
    assert abs(cost(usage, {"input": 8, "cached": 0.4, "output": 40}) - (1.6 + 0.32 + 4.0)) < 1e-9
    day = settle({"requests": 2, "input": 1000, "cached": 0, "rate": 50, "output": 10})
    assert day["cached"] == 500 and day["source"] == "rate"
    metrics = {"value": [{"name": {"value": "InputTokens"}, "timeseries": [
        {"metadatavalues": [{"name": {"value": "modeldeploymentname"}, "value": "d1"}],
         "data": [{"timeStamp": "2026-12-01T00:00:00Z", "total": 5.0}]}]}]}
    rows = parse_metrics(metrics)
    assert rows[("d1", "2026-12-01")]["input"] == 5.0
    meters = [{"meterName": f"6.2-astra {kind} Std Gl", "type": "Consumption", "unitOfMeasure": "1M", "retailPrice": 1}
              for kind in ("Inp", "Cd Inp", "Opt")]
    for bad_page, detail in ((OSError("offline"), "offline"), (BytesIO(b"!"), "Expecting value")):
        cache, notes = {}, set()
        first = BytesIO(json.dumps({"Items": meters, "NextPageLink": "page-2"}).encode())
        with patch.object(urllib.request, "urlopen", side_effect=[first, bad_page, BytesIO(b"{}")]) as fetch:
            assert retail_prices("region", model, sku, cache, notes.add) is None
            assert any("Retail Prices API" in note and detail in note for note in notes)
            assert retail_prices("region", model, sku, cache, notes.add) is None and fetch.call_count == 2
    account = {"name": "example", "resourceGroup": "group", "location": "region", "id": "account"}
    deployments = [{"name": "lookup", "properties": {"model": {"name": model}}, "sku": {"name": sku}}, {"name": "d1"}]
    argv = ["usage", "--price", "d1=2000,1,1", "-m", "lookup", "-m", "d1"]
    retry = BytesIO(json.dumps({"Items": meters}).encode())
    with patch(f"{__name__}.select_accounts", return_value=([account], [])), \
            patch(f"{__name__}.az", side_effect=[deployments, metrics] * 2), patch(f"{__name__}.table") as render, \
            patch.object(urllib.request, "urlopen", side_effect=[OSError("offline"), retry]), patch("builtins.print") as output:
        for price, total in (("n/a", "0.01 (partial)"), ("0.00", "0.01")):
            main(argv)
            assert render.call_args.args[0][0][-2:] == [price, price]
            assert render.call_args.args[0][-1][-2:] == [total, total]
        assert any("offline" in str(call) for call in output.call_args_list)

    # The same two reports, printed in full with a fixed clock, match the former script's text.
    fixed = datetime(2026, 12, 8, 6, 30, tzinfo=timezone.utc)

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return fixed

    retry = BytesIO(json.dumps({"Items": meters}).encode())
    with patch(f"{__name__}.select_accounts", return_value=([account], [])), \
            patch(f"{__name__}.az", side_effect=[deployments, metrics] * 2), patch(f"{__name__}.datetime", Clock), \
            patch.object(urllib.request, "urlopen", side_effect=[OSError("offline"), retry]), \
            redirect_stdout(StringIO()) as report:
        main(argv)
        main(argv)
    assert report.getvalue() == USAGE_REPORT, report.getvalue()

    with redirect_stdout(StringIO()) as text:
        try:
            main(["usage", "--help"])
        except SystemExit as done:
            assert done.code == 0
    for option in ("-d", "--days", "-p", "--project", "-a", "--account", "-m", "--deployment", "-s", "--subscription",
                   "--daily", "--price"):
        assert re.search(rf"(^|[\s,]){option}\b", text.getvalue()), option
    for days in ("0", "94"):
        with redirect_stderr(StringIO()) as error, patch(f"{__name__}.az", side_effect=AssertionError("no live az call")):
            try:
                main(["usage", "-d", days])
            except SystemExit as done:
                assert done.code == 2
        assert "--days must be 1-93" in error.getvalue(), days


def doctor_self_test():
    """The new dev-batch checks and the upgrade, fix, use and config-diff subcommands, on fixtures and a mocked runner."""
    import shutil
    from contextlib import chdir, redirect_stderr, redirect_stdout, suppress
    from io import StringIO
    from unittest.mock import patch

    hour, now, q = 3_600_000, 1_800_000_000_000, shlex.quote  # a fixed clock in epoch milliseconds
    reads = (["claude", "--version"], ["claude", "auth", "status", "--json"], ["claude", "plugin", "list", "--json"],
             ["codex", "--version"], ["codex", "login", "status"])
    copies = []  # every fixture dev-skills copy

    def reader(plugin):
        return ["node", "--input-type=module", "-e", f"import({json.dumps((plugin / 'scripts/settings.mjs').as_uri())})"
                ".then(m => console.log(JSON.stringify(m.readSettings()))).catch(e => { console.error(e.message); process.exit(2); })"]

    def is_read(cmd):  # exactly the read-only commands check may run: these, a copy's settings reader and its coordinators
        return cmd in reads or any(cmd in (reader(p), ["node", str(p / HELPER), "coordinators"]) for p in copies)

    with tempfile.TemporaryDirectory() as scratch:
        root = Path(scratch).resolve()
        a1, a2, a3, proc, project = (root / name for name in ("a1", "account two", "a3", "proc", "project"))
        settings_file = root / "dev-skills.json"
        for folder in (a1, a2, a3, proc, project, root / ".git"):  # the working directory is a repository's root
            folder.mkdir()
        settings_file.write_text("{}")  # the mocked reader answers with host["settings"]
        def plugin_copy(path):  # the helper and settings reader files; the mocked runner answers for them
            copies.append(path)
            for file in (HELPER, Path("scripts/settings.mjs")):
                (path / file).parent.mkdir(parents=True, exist_ok=True)
                (path / file).write_text("")

        for version in ("0.10.23", "0.10.24", "0.10.25"):
            plugin_copy(root / "claude" / version)

        def codex(version, modules=True, name=None, deps='{"example": "1.0.0"}'):
            home = root / (name or f"codex-{version}-{modules}")
            copy = home / "plugins/cache/gitmunk/dev-skills" / version
            if not copy.exists():
                plugin_copy(copy)
                (copy / "package.json").write_text(f'{{"dependencies": {deps}}}')
                if modules:
                    (copy / "node_modules").mkdir()
                (home / "config.toml").write_text('[plugins."dev-skills@gitmunk"]\nenabled = true\n')
            return home, copy

        def entry(plugin, version="0.10.24", **more):
            return {"id": f"{plugin}@gitmunk-beta", "version": version, "scope": "user", "enabled": True,
                    "installPath": str(root / "claude" / version), **more}

        def process(pid, argv, ppid, comm="node"):
            (proc / str(pid)).mkdir(exist_ok=True)
            (proc / str(pid) / "cmdline").write_bytes("\0".join(argv).encode() + b"\0")
            (proc / str(pid) / "stat").write_text(f"{pid} ({comm}) S {ppid} {pid} {pid} 0 -1")
            (proc / str(pid) / "comm").write_text(comm + "\n")

        def sync():  # the active account's install record and enabledPlugins, as its mocked `claude plugin list` lists them
            listed, record, user = host["plugins"].get(str(a1), []), a1 / "plugins/installed_plugins.json", a1 / "settings.json"
            record.unlink(missing_ok=True)
            if listed:
                plugins = {}
                for e in listed:
                    plugins.setdefault(e["id"], []).append({k: v for k, v in e.items() if k not in ("id", "enabled")})
                record.parent.mkdir(exist_ok=True)
                record.write_text(json.dumps({"version": 2, "plugins": plugins}))
                enabled = {e["id"]: e["enabled"] for e in listed if "enabled" in e}
                user.write_text(json.dumps({**json_object(user.read_text() if user.is_file() else ""), "enabledPlugins": enabled}))

        host, calls, printed = {}, [], []
        unread = "{}: no readable {}, so dev-batch cannot tell its usage (gitmunk_doctor.py fix)".format
        wait = ["node", str(root / "claude/0.10.24" / HELPER), "wait", "--batch", str(root / "state/b1")]

        def reset():
            host.clear()
            host.update(plugins={str(a1): [entry("dev-skills")], str(a2): [entry("dev-skills")]},
                        auth={str(a): {"loggedIn": True, "subscriptionType": "max", "apiProvider": "firstParty",
                                       "loginExpiresAt": "2027-01-01T00:00:00Z"} for a in (a1, a2)},
                        settings={"accounts": [{"alias": "A1", "dir": str(a1)}, {"alias": "A2", "dir": str(a2)}]},
                        coordinators={"batches": []}, results={}, effects={})
            for folder in (a1, a2, a3):
                for name in (USAGE_FILE, "settings.json"):
                    (folder / name).unlink(missing_ok=True)
            for folder in (a1, a2):
                (folder / USAGE_FILE).write_text(json.dumps({"at": now - hour}))
            shutil.rmtree(root / ".claude", ignore_errors=True)  # the working directory's project settings
            for pid in proc.iterdir():
                for file in pid.iterdir():
                    file.unlink()
                pid.rmdir()
            process(300, ["-bash"], 299, "bash")
            process(301, wait, 300)  # a `B wait` whose shell still runs

        def runner(cmd, env=None, timeout=60, cwd=None):
            calls.append((cmd, env, cwd))
            if not is_read(cmd):  # the doctor's whole output before it ran this command
                printed.append(sys.stdout.getvalue())
            config = (env or {}).get("CLAUDE_CONFIG_DIR")
            reply = {("claude", "--version"): "2.1.0 (Claude Code)", ("codex", "--version"): "codex-cli 0.177.0",
                     ("codex", "login", "status"): "Logged in using ChatGPT"}.get(tuple(cmd))
            if reply:
                return 0, reply, ""
            if cmd == ["claude", "auth", "status", "--json"]:
                return 0, json.dumps(host["auth"].get(config, {"loggedIn": False})), ""
            if cmd == ["claude", "plugin", "list", "--json"]:
                return host["results"].get((*cmd, config), (0, json.dumps(host["plugins"].get(config, [])), ""))
            if cmd[:2] == ["node", "--input-type=module"]:
                selected = {**os.environ, **(env or {})}.get("DEV_SKILLS_CONFIG") or ""
                if not Path(selected).is_file():
                    return 2, "", f"{selected}: cannot read settings (ENOENT)"
                return 0, json.dumps(host.get("files", {}).get(selected, host["settings"])), ""
            if cmd[0] == "node" and cmd[2:] == ["coordinators"]:
                return 0, json.dumps(host["coordinators"]), ""
            key = (*cmd, config)
            host["effects"].get(key, lambda: None)()
            return host["results"].get(key, (0, "", ""))

        def tree():
            return {str(p): p.read_bytes() if p.is_file() else None for p in sorted(root.rglob("*"))}

        default_codex = codex("0.10.24")[0]

        def doctor(*argv, env=None, proc_dir=proc, reads_only=True, writes=False, cwd=root):
            calls.clear()
            printed.clear()
            sync()
            before = tree()
            environ = {"PATH": os.environ["PATH"], "HOME": str(root), "CLAUDE_CONFIG_DIR": str(a1),
                       "CODEX_HOME": str(default_codex), "DEV_SKILLS_CONFIG": str(settings_file), **(env or {})}
            with patch.dict(os.environ, {k: v for k, v in environ.items() if v is not None}, clear=True), \
                    patch(f"{__name__}.run", runner), patch(f"{__name__}.PROC", str(proc_dir)), chdir(cwd), \
                    patch("time.time", return_value=now / 1000), patch("builtins.print", wraps=print) as said, \
                    patch(f"{__name__}.PROBLEMS", []) as problems, patch(f"{__name__}.WARNINGS", []) as warnings, \
                    redirect_stdout(StringIO()) as out, redirect_stderr(StringIO()) as err:
                code = main(list(argv))
            shown = [c.args for c in said.call_args_list]  # each problem and warning reaches the operator as a print (AC-2)
            assert all((f"    ⛔ {p}",) in shown for p in problems) and all((f"    ⚠️ {w}",) in shown for w in warnings), shown
            assert not reads_only or all(is_read(cmd) for cmd, _, _ in calls), calls
            assert writes or tree() == before, "the fixture changed"
            return code, out.getvalue(), err.getvalue(), problems, warnings

        def actions():
            return [call for call in calls if not is_read(call[0])]

        def planned(plan, *more, ran=False):  # execute()'s whole output, each command with its result when run, then more
            shown = [f"    $ {line}" + "\n      ✅ exit 0" * ran for line in plan]
            return "\n".join(["Running:" if ran else "Plan (run again with --apply to run it):", *shown, *more]) + "\n"

        # AC-2: check reports each new condition and passes on a clean host, read-only.
        reset()
        code, out, _, problems, warnings = doctor("check", "-n")
        assert (code, problems, warnings) == (0, [], []), (problems, warnings, out)
        assert out.endswith("\n\ndev-batch\n    ✅ dev-skills 0.10.24 in every install\n    ✅ A1: usage file 1 hours old\n"
                            "    ✅ A2: usage file 1 hours old\n\n✅ 0 problem(s), 0 warning(s)\n"), out
        assert all(probe in [cmd for cmd, _, _ in calls] for probe in reads), calls
        assert doctor("-n")[:2] == (0, out)  # check is the default subcommand
        assert any(cmd[2:] == ["coordinators"] for cmd, _, _ in calls)

        host["plugins"][str(a1)] = [entry("dev-skills", "0.10.23")]
        code, _, _, problems, _ = doctor("check", "-n", env={"CODEX_HOME": str(codex("0.10.23")[0])})
        assert code == 1 and problems == ["dev-skills versions differ: A1 0.10.23, A2 0.10.24, Codex 0.10.23 (gitmunk_doctor.py upgrade)"], problems
        reset()
        host["plugins"][str(a1)] = []  # without the active account's dev-skills, Codex's reader names the accounts (D1)
        (a2 / USAGE_FILE).unlink()
        code, out, _, problems, _ = doctor("check", "-n")
        assert code == 1 and unread("A2", a2 / USAGE_FILE) in problems, problems
        reset()
        (a1 / USAGE_FILE).unlink()
        del host["auth"][str(a1)]["apiProvider"]  # a subscription login without the field is not metered (D3)
        code, _, _, problems, _ = doctor("check", "-n")
        assert code == 1 and problems == [unread("A1", a1 / USAGE_FILE)], problems
        for age, expected in ((25 * hour, "is 25 hours old"), (24 * hour + 1, "is 24 hours old"), (24 * hour, None), (hour, None)):
            (a1 / USAGE_FILE).write_text(json.dumps({"at": now - age}))
            problems = doctor("check", "-n")[3]
            assert problems == ([f"A1: {a1 / USAGE_FILE} {expected}, so dev-batch reads stale usage"] if expected else []), age
        host["auth"][str(a2)]["apiProvider"] = "bedrock"
        (a2 / USAGE_FILE).unlink()
        code, _, _, problems, warnings = doctor("check", "-n")
        assert (code, problems, warnings) == (0, [], []), problems  # a metered account needs no usage file
        host["auth"][str(a2)] = {"loggedIn": False}
        code, _, _, problems, warnings = doctor("check", "-n")
        assert (code, problems) == (0, []) and warnings == ["A2: not logged in (claude auth login)"], (problems, warnings)
        host["plugins"][str(a2)] = [entry("dev-skills", enabled=False)]
        assert doctor("check", "-n")[4][-1] == "A2: dev-skills is not installed or not enabled"
        reset()
        batch = {"dir": str(root / "dev-skills/0.10.20/b1"), "source": "https://github.com/example-org/example-repo/issues/7",
                 "loop": {"state": "running", "pid": 4242}}
        stale = f"loop {batch['dir']} (pid 4242) runs dev-skills 0.10.23, older than the installed 0.10.24 (gitmunk_doctor.py upgrade)"
        host["coordinators"] = {"batches": [batch, {"dir": str(root / "state/b2"), "loop": {"state": "stopped"}},
                                            {"dir": str(root / "state/b3"), "loop": {"state": "stopped", "pid": 4243}}]}

        def loop(version, pid=4242):  # the batch folder and a folder above the helper's version folder hold other versions
            helper = "/dev-skills/0.10.25/" + (f"cache/gitmunk-beta/dev-skills/{version}/{HELPER}" if version else f"opt/{HELPER}")
            process(pid, ["node", helper, "run", "--batch", batch["dir"]], 1)  # a detached loop's parent is init

        loop("0.10.23", 4243)  # a stopped loop whose old pid still reads is no running loop
        loop("0.10.23")
        host["plugins"][str(a1)] = [entry("dev-skills", "0.10.23")]  # 0.10.23 and 0.10.24 installed: 0.10.24 is the highest
        code, _, _, problems, _ = doctor("check", "-n")
        assert code == 1 and problems == ["dev-skills versions differ: A1 0.10.23, A2 0.10.24, Codex 0.10.24 "
                                          "(gitmunk_doctor.py upgrade)", stale], problems
        host["plugins"][str(a1)] = [entry("dev-skills")]
        loop("0.10.24")
        assert doctor("check", "-n")[3] == []
        loop(None)
        code, _, _, problems, warnings = doctor("check", "-n")
        assert (code, problems, warnings) == (0, [], [f"loop {batch['dir']} (pid 4242): no dev-skills version in its command line"])
        process(4242, ["node", f"/dev-skills/0.10.23/{HELPER}", "run", "--batch", str(root / "state/b9")], 1)
        assert doctor("check", "-n")[3:] == ([], [])  # the pid now runs another batch's loop, so this one ended
        reset()  # every account loads 0.10.23 here; A1 also has 0.10.24 for a project, A2 0.10.20 for a removed one
        old = [entry("dev-skills", "0.10.23")]
        host["plugins"].update({str(a1): [*old, entry("dev-skills", scope="project", projectPath=str(project))],
                                str(a2): [*old, entry("dev-skills", "0.10.20", scope="local", projectPath=str(root / "gone"))]})
        host["coordinators"] = {"batches": [batch]}
        loop("0.10.23")
        code, out, _, problems, _ = doctor("check", "-n", env={"CODEX_HOME": str(codex("0.10.23")[0])})
        assert code == 1 and problems == ["dev-skills versions differ: A1 0.10.23, A1 0.10.24, A2 0.10.23, Codex 0.10.23 "
                                          "(gitmunk_doctor.py upgrade)", stale], problems
        assert out.startswith(f"dev-skills settings: {settings_file} (DEV_SKILLS_CONFIG)\n\nClaude Code (2.1.0 (Claude Code)), active "
                              f"account CLAUDE_CONFIG_DIR={a1}\n  ▶ A1   {a1}  max, firstParty, login until 2027-01-01  dev-skills "
                              "0.10.23 (dev-skills@gitmunk-beta, user scope)\n"), out
        reset()
        process(501, wait, 1)
        process(600, ["/usr/lib/systemd/systemd", "--user"], 1, "systemd")
        process(502, wait, 600)
        process(503, [*wait[:2], "status", *wait[3:]], 1)  # another helper command under init is no orphaned wait
        process(504, ["node", "/srv/nightly-batch.mjs", "wait"], 1)  # neither is another script named like the helper
        code, _, _, problems, _ = doctor("check", "-n")
        assert code == 1 and problems == [f"`B wait` pid {pid} outlived its coordinator (its parent is init) and moves events "
                                          "from pending/ to delivered/" for pid in (501, 502)], problems
        loop("0.10.23")
        code, out, _, problems, _ = doctor("check", "-n", proc_dir=root / "no-proc")
        assert (code, problems) == (0, []) and out.endswith(f"\n    process checks skipped: no {root / 'no-proc'} on this host\n\n"
                                                            "✅ 0 problem(s), 0 warning(s)\n"), out
        assert not any(cmd[2:] == ["coordinators"] for cmd, _, _ in calls)

        # AC-3: upgrade plans per account and for Codex, prints each command before it runs, and runs only with --apply.
        reset()
        host["settings"]["accounts"].append({"alias": "A3", "dir": str(a3)})
        host["plugins"][str(a1)].append(entry("dev-hooks"))
        host["plugins"][str(a2)].append(entry("dev-hooks", enabled=False))
        host["plugins"][str(a3)] = [entry("dev-hooks")]
        env1, env2 = {"CLAUDE_CONFIG_DIR": str(a1)}, {"CLAUDE_CONFIG_DIR": str(a2)}
        market, update = ["claude", "plugin", "marketplace", "update", "gitmunk-beta"], ["claude", "plugin", "update"]
        steps = [(market, env1, None), ([*update, "dev-skills@gitmunk-beta", "--scope", "user"], env1, None),
                 ([*update, "dev-hooks@gitmunk-beta", "--scope", "user"], env1, None),
                 (market, env2, None), ([*update, "dev-skills@gitmunk-beta", "--scope", "user"], env2, None),
                 (["codex", "plugin", "marketplace", "upgrade", "gitmunk"], None, None), (["npm", "ci", "--prefix", str(codex("0.10.24")[1])], None, None)]
        e1, e2 = f"CLAUDE_CONFIG_DIR={q(str(a1))}", f"CLAUDE_CONFIG_DIR={q(str(a2))}"
        plan = [f"{e1} claude plugin marketplace update gitmunk-beta", f"{e1} claude plugin update dev-skills@gitmunk-beta --scope user",
                f"{e1} claude plugin update dev-hooks@gitmunk-beta --scope user", f"{e2} claude plugin marketplace update gitmunk-beta",
                f"{e2} claude plugin update dev-skills@gitmunk-beta --scope user", "codex plugin marketplace upgrade gitmunk",
                f"npm ci --prefix {q(str(codex('0.10.24')[1]))}"]
        note = "      with --apply, `npm ci` runs for the copy the Codex upgrade leaves newest, when it declares dependencies"
        code, out, *_ = doctor("upgrade")
        assert (code, out) == (0, planned(plan, note)), out
        code, out, *_ = doctor("upgrade", "--apply", reads_only=False)
        assert code == 0 and actions() == steps and out == planned(plan, ran=True), out
        assert printed == [planned(plan[:i], f"    $ {line}", ran=True) for i, line in enumerate(plan)], printed  # shown, then run

        home, _ = codex("0.10.24", name="codex-upgraded", deps="{}")  # dependencies first appear with the upgrade
        assert doctor("upgrade", env={"CODEX_HOME": str(home)})[1] == planned(plan[:-1], note)
        doctor("upgrade", "--apply", env={"CODEX_HOME": str(home)}, reads_only=False)
        assert actions()[-1][0][0] == "codex", actions()
        newer = home / "plugins/cache/gitmunk/dev-skills/0.10.25"
        host["effects"][("codex", "plugin", "marketplace", "upgrade", "gitmunk", None)] = \
            lambda: (newer.mkdir(), (newer / "package.json").write_text('{"dependencies": {"example": "1.0.0"}}'))
        doctor("upgrade", "--apply", env={"CODEX_HOME": str(home)}, reads_only=False, writes=True)
        assert actions()[-1] == (["npm", "ci", "--prefix", str(newer)], None, None), actions()
        assert printed[-1] == planned(plan[:-1], f"    $ npm ci --prefix {q(str(newer))}", ran=True), printed
        host["effects"].clear()

        host["results"][(*market, str(a1))] = (1, "", "marketplace unreachable")
        code, out, *_ = doctor("upgrade", "--apply", reads_only=False)
        assert code == 1 and actions() == steps and out.startswith(planned([], f"    $ {plan[0]}", "      ⛔ exit 1", ran=True)), out
        host["results"].clear()

        host["plugins"][str(a2)] = [entry("dev-skills", scope="project", projectPath=str(project)),
                                    entry("dev-hooks", scope="local", projectPath=str(root / "gone"))]
        step = ([*update, "dev-skills@gitmunk-beta", "--scope", "project"], env2, str(project))
        out = doctor("upgrade")[1]
        assert out == f"    ⚠️ A2: skipped dev-hooks@gitmunk-beta (local scope): {root / 'gone'} no longer exists\n" + planned(
            [*plan[:4], f"cd {q(str(project))} && {e2} claude plugin update dev-skills@gitmunk-beta --scope project", *plan[5:]], note), out
        doctor("upgrade", "--apply", reads_only=False)
        assert step in actions(), actions()
        host["plugins"][str(a2)], host["results"][("claude", "plugin", "list", "--json", str(a1))] = [], (1, "", "timed out")
        code, out, *_ = doctor("upgrade", env={"CODEX_HOME": str(root / "no-codex")})  # a failed listing shows no absence
        assert (code, out) == (0, f"    ⚠️ A1 {a1}: timed out\nNo upgrade commands planned.\n"), out
        host["results"].clear()

        host["coordinators"] = {"batches": [batch]}
        host["plugins"].update({str(a): [entry("dev-skills", "0.10.23")] for a in (a1, a2)})  # Codex has 0.10.24, the highest
        loop("0.10.23")

        def moving(helper, version="0.10.23"):  # upgrade's trailing block for the old-helper loop: its stop and takeover lines
            return (f"\n    {batch['dir']} (pid 4242, dev-skills {version})\n      " + shlex.join(["node", str(helper), "stop", "--batch",
                    batch["dir"]]) + f"\n      /dev-skills:dev-batch takeover src={batch['source']}\n")
        for argv in (["upgrade"], ["upgrade", "--apply"]):
            out = doctor(*argv, reads_only=False)[1]
            assert out.endswith(moving(root / "claude/0.10.23" / HELPER)), out
            assert actions() == ([steps[i] for i in (0, 1, 3, 4, 5, 6)] if "--apply" in argv else []), actions()

        reset()  # every install goes from 0.10.24 to 0.10.25 while a 0.10.24 loop runs
        host["coordinators"] = {"batches": [batch]}
        loop("0.10.24")
        for folder in (a1, a2):
            host["effects"][(*update, "dev-skills@gitmunk-beta", "--scope", "user", str(folder))] = \
                lambda folder=folder: (host["plugins"].update({str(folder): [entry("dev-skills", "0.10.25")]}), sync())
        assert doctor("upgrade")[1].endswith(f"\n{note}\n")  # no loop runs a helper older than 0.10.24
        out = doctor("upgrade", "--apply", reads_only=False, writes=True)[1]
        assert out.endswith(moving(root / "claude/0.10.25" / HELPER, "0.10.24")), out

        # AC-4: fix plans and runs only Codex's npm ci and the dev-batch setup of a pool account without the status line.
        reset()
        home, copy = codex("0.10.24", modules=False)

        def setup(helper, alias, folder, config=settings_file):  # the shown line; a one-account pool pins --acct to the folder
            pin = json.dumps([{"alias": alias, "dir": str(folder)}])
            return (f"DEV_SKILLS_CONFIG={q(str(config))} DEV_BATCH_ACCOUNTS={q(pin)} node {q(str(helper))} setup "
                    f"--acct {alias} --apply"), {"DEV_SKILLS_CONFIG": str(config), "DEV_BATCH_ACCOUNTS": pin}

        helper = root / "claude/0.10.24" / HELPER
        (a1 / "settings.json").write_text('{"statusLine": {"type": "command", "command": "echo earlier"}}')
        line = {"statusLine": {"type": "command", "command": f'node "{a2 / STATUS_LINE}"'}}
        (a2 / "settings.json").write_text(json.dumps(line))
        plan = [f"npm ci --prefix {q(str(copy))}", setup(helper, "A1", a1)[0]]
        fixes = [(["npm", "ci", "--prefix", str(copy)], None, None),
                 (["node", str(helper), "setup", "--acct", "A1", "--apply"], setup(helper, "A1", a1)[1], None)]
        inherited = {"CODEX_HOME": str(home), "DEV_BATCH_ACCOUNTS": json.dumps([{"alias": "A1", "dir": str(a3)}])}
        code, out, *_ = doctor("fix", env=inherited)
        assert (code, out) == (0, planned(plan)), out
        for argv in (["upgrade", "--a"], ["fix", "--app"]):  # F043: an abbreviated --apply stops at the parser, before any command
            with suppress(SystemExit):
                assert not doctor(*argv), argv  # not reached: the parser exits 2 first
        code, out, *_ = doctor("fix", "--apply", env=inherited, reads_only=False)
        assert code == 0 and actions() == fixes and out == planned(plan, ran=True), out
        line["statusLine"]["command"] = f'node "{a1 / STATUS_LINE}"'
        for folder in (a1, a2):
            (folder / "settings.json").write_text(json.dumps(line))
        assert doctor("fix")[1] == planned([setup(helper, "A2", a2)[0]])  # A2 runs A1's script, which records A1's usage
        for command in (f"node '{a2 / STATUS_LINE}'", f'node "~/{a2.name}/{STATUS_LINE}"'):  # setup rewrites other forms
            (a2 / "settings.json").write_text(json.dumps({"statusLine": {"command": command}}))
            assert doctor("fix")[1] == planned([setup(helper, "A2", a2)[0]]), command
        (a2 / "settings.json").write_text(json.dumps({"statusLine": {"command": f'node "{a2 / STATUS_LINE}"'}}))
        for argv in (["fix"], ["fix", "--apply"]):
            code, out, *_ = doctor(*argv)
            assert (code, out, actions()) == (0, "Nothing needs fixing.\n", []), out
        link, chain = root / "selected.json", a2 / "dev-batch-statusline.json"
        for name in ("settings.json", STATUS_LINE, chain.name):  # D10: setup would write the selected file
            for alias in (link.symlink_to, link.hardlink_to):  # by its resolved path, or as the same file on disk
                (a2 / "settings.json").write_text('{"statusLine": {"command": "echo earlier"}}')  # setup chains it
                (a2 / name).touch()
                link.unlink(missing_ok=True)
                alias(a2 / name)
                code, out, _, _, warnings = doctor("fix", env={"DEV_SKILLS_CONFIG": str(link)})
                skipped = f"A2: setup skipped: it would write {link}, the dev-skills settings file fix never edits"
                assert (code, out, warnings) == (0, f"    ⚠️ {skipped}\nNo fix to run: each repair above was skipped.\n", [skipped]), out
        assert same_file(a2 / "new.json", a3 / "../account two/new.json")  # one resolved path, before the file exists
        for line in ({}, {"statusLine": {"command": f'node "{a1 / STATUS_LINE}"'}}):  # nothing to chain: setup keeps it
            (a2 / "settings.json").write_text(json.dumps(line))
            code, out, _, _, warnings = doctor("fix", env={"DEV_SKILLS_CONFIG": str(link)})
            assert (out, warnings) == (planned([setup(helper, "A2", a2, link)[0]]), []), out
        for file in (chain, a2 / STATUS_LINE):
            file.unlink()
        host["settings"]["dev-batch"] = {"accounts": [str(a1)]}  # the pool: A2 is listed but outside it
        assert doctor("fix")[1] == "Nothing needs fixing.\n"
        out = doctor("fix", env={"DEV_SKILLS_CONFIG": str(missing := root / "missing.json")})[1]  # an unread pool is no clean one
        assert out == f"    {WARN}settings: {missing}: cannot read settings (ENOENT)\nNo fix commands planned.\n"

        (a1 / "settings.json").unlink()
        host["plugins"][str(a1)] = [entry("dev-skills", "0.10.23")]
        (a1 / USAGE_FILE).write_text(json.dumps({"at": now - 25 * hour}))
        host["coordinators"] = {"batches": [batch]}
        loop("0.10.23")
        process(501, wait, 1)
        plan[1] = setup(root / "claude/0.10.23" / HELPER, "A1", a1)[0]
        assert doctor("check", "-n", env={"CODEX_HOME": str(home)})[0] == 1
        assert doctor("fix", env={"CODEX_HOME": str(home)})[1] == planned(plan)
        out = doctor("fix", env={"CODEX_HOME": str(home), "DEV_SKILLS_CONFIG": str(root / "missing.json")})[1]
        assert out == f"    {WARN}settings: {root / 'missing.json'}: cannot read settings (ENOENT)\n" + planned(plan[:1]), out

        # AC-5: use prints the two export lines, or exits 1 with nothing on stdout.
        reset()  # positional aliases (D1); the batch-only a3 is A1 of dev-batch.accounts, after the file's own A1
        host["settings"] = {"accounts": [str(a1), {"dir": str(a2)}], "dev-batch": {"accounts": [str(a3)]}}
        host["files"] = {str(settings_file): {"accounts": [str(a2), str(a1)]}}  # the shell's file has A2 = a1
        config, broken = root / "beta settings.json", root / "beta\nsettings.json"
        host["files"][str(broken)] = {"accounts": [{"alias": "-", "dir": str(a2)}, str(a2)]}  # `-` declared, the active a1 not
        for file in (config, broken):
            file.write_text("{}")

        def export(name, path):  # use's rule: shell-quoted, with a line break as '$'\n'' so that each export is one line
            return f"export {name}=" + q(str(path)).replace("\n", "'$'\\n''") + "\n"
        exports = (first := export("CLAUDE_CONFIG_DIR", a2)) + (second := export("DEV_SKILLS_CONFIG", config))
        for account in ("A2", str(a2)):
            assert doctor("use", account, "--config", str(config))[:3] == (0, exports, "")
        assert doctor("use", "A1", "--config", str(config))[1] == export("CLAUDE_CONFIG_DIR", a1) + second
        assert (two := doctor("use", "A2", "--config", str(broken))[1]) == first + export("DEV_SKILLS_CONFIG", broken)  # two lines
        assert doctor("use", "-", "--config", str(broken))[1] == two  # the declared alias `-`, not the active account
        shell = subprocess.run(["bash", "-c", 'for e; do eval "$e"; printf "%s\\n" "$CLAUDE_CONFIG_DIR" "$DEV_SKILLS_CONFIG"; done', "-",
                                exports, two], capture_output=True, text=True)
        assert shell.stdout == f"{a2}\n{config}\n{a2}\n{broken}\n", shell
        assert doctor("use", "A2")[1] == export("CLAUDE_CONFIG_DIR", a1) + export("DEV_SKILLS_CONFIG", settings_file)
        default = root / "xdg/gitmunk/dev-skills.json"
        unset = {"DEV_SKILLS_CONFIG": None, "XDG_CONFIG_HOME": str(root / "xdg")}
        assert doctor("use", "A2", env=unset)[:2] == (1, "")
        default.parent.mkdir(parents=True)
        default.write_text("{}")
        assert doctor("use", "A2", env=unset)[1] == first + export("DEV_SKILLS_CONFIG", default)
        for argv, reason in ((["A9"], "A9 is neither an account alias (A1, A2) nor a folder"),
                             ([str(root / "missing")], f"folder {root / 'missing'} does not exist"),
                             ([str(a3)], f"{a3} is not logged in (CLAUDE_CONFIG_DIR={q(str(a3))} claude auth login)"),
                             (["A2", "--config", str(root / "missing.json")], f"settings file {root / 'missing.json'} does not exist")):
            assert doctor("use", *argv)[:3] == (1, "", f"gitmunk_doctor.py use: {reason}\n"), argv
        host["plugins"][str(a1)] = [entry("dev-skills", installPath=str(root / "no-reader"))]
        assert doctor("use", "A2", "--config", str(config))[:2] == (0, exports)  # Codex's reader reads it instead
        host["plugins"][str(a1)] = []  # no installed settings reader: a folder still works, an alias cannot be read
        bare = {"CODEX_HOME": str(root / "no-codex")}
        assert doctor("use", str(a2), "--config", str(config), env=bare)[:3] == (0, exports, "")
        assert doctor("use", "A2", "--config", str(config), env=bare)[:3] == (
            1, "", f"gitmunk_doctor.py use: settings file {config}: dev-skills is not installed\n")
        with redirect_stdout(StringIO()) as text:
            try:
                main(["--help"])
            except SystemExit as done:
                assert done.code == 0
        script = "'" + str(SELF).replace("'", "'\\''").replace("\n", "'$'\\n''").replace("%(", "%''(") + "'"  # gmu's rule
        function = f"gmu() {{\n  eval \"$(python3 {script} use \"$@\")\"\n}}\n"
        assert text.getvalue().endswith("\n" + function), text.getvalue()  # the help's trailing block
        odd = Path("/srv/team's\n%(prog)s checkout/gitmunk_doctor.py")
        quoted = gmu(odd)[gmu(odd).index("gmu() {"):]
        for shell, text in [(s, t) for s in ("bash", "zsh") if s == "bash" or shutil.which(s) for t in (function, quoted)]:
            assert subprocess.run([shell, "-n", "-c", text]).returncode == 0, (shell, text)
        stub = 'python3() { printf "printf %%s %q" "$1"; }\n'  # prints the script path gmu passes
        assert subprocess.run(["bash", "-c", stub + quoted + "gmu"], capture_output=True, text=True).stdout == str(odd)

        # AC-6: config-diff previews through the installed helper's ask config and writes nothing. The helper is found from
        # files alone (D8), so with Claude's record, a record without dev-skills or none, the runner receives only `ask config`.
        reset()
        batch_dir, codex_copy = str(root / "state/b1"), codex("0.10.24")[1]
        (root / "state/b1").mkdir(parents=True, exist_ok=True)  # the batch's saved settings and every proposed file
        for file in ("state/b1/settings.json", *(names := ("next.json", "next settings.json", 'say"next".json', 'say "next".json',
                     "next\u00a0settings.json", 'say\ufeff"next".json', 'say\x85\x1c\x1f"next".json'))):
            (root / file).write_text('{"merge": "off"}\n')
        changes = [{"key": "merge", "saved": "off", "value": "auto", "source": "file"},
                   {"key": "impl", "saved": "codex", "value": "claude", "source": "shared"}]
        hooks = entry("dev-hooks", "0.10.25", scope="project", projectPath=str(root))
        for listed, plugin in (([hooks, entry("dev-skills", "0.10.23"), entry("dev-skills", scope="project", projectPath=str(root))],
                                root / "claude/0.10.24"), ([hooks], codex_copy), ([], codex_copy)):
            host["plugins"][str(a1)] = listed  # the project scope covering the working directory wins
            for file in names:  # relative, inside the compared tree
                path = str(root / file)
                ask = ["node", str(plugin / HELPER), "ask", "config", "--batch", batch_dir, f"from={path}"]
                host["results"][(*ask, None)] = (0, json.dumps({"sub": "config", "changes": changes}), "")
                code, out, *_ = doctor("config-diff", "state/b1", file, reads_only=False)
                word = f'from="{path}"' if re.search(r"[^\S\x1c-\x1f\x85]|\ufeff", path) else f"from={path}"  # config_diff's rule
                tail = "save the file under a path without a double quote: dev-batch cannot read a path with whitespace and a " \
                    "double quote" if '"' in path and word[5] == '"' else f"run in the batch's coordinator session:\n    /dev-batch config {word}"
                assert (calls, code) == ([(ask, None, None)], 0) and out == "\n".join([
                    f"Settings that {path} would change in {batch_dir}:", '    merge: "off" -> "auto" (source file)',
                    '    impl: "codex" -> "claude" (source shared)', "", f"To apply them, {tail}", ""]), out
            for reply, expected in (
                    ((0, json.dumps({"changes": []}), ""), (0, f"Nothing would change in {batch_dir}.")),
                    ((1, json.dumps({"error": "no-batch"}), ""), (1, "⛔ ask config (exit 1): no-batch")),
                    ((1, json.dumps({"error": "lease-held", "changes": []}), ""), (1, "⛔ ask config (exit 1): lease-held")),
                    ((2, json.dumps({"error": "usage", "detail": "unexpected argument"}), ""), (1, "⛔ ask config (exit 2): usage: unexpected argument"))):
                host["results"][(*ask, None)] = reply
                code, out, *_ = doctor("config-diff", "state/b1", file, reads_only=False)
                assert (calls, code, out) == ([(ask, None, None)], expected[0], expected[1] + "\n"), out

        # D8: enabledPlugins chooses between two marketplaces' installs in either record order: the account's settings.json,
        # then the working directory's .claude/settings.json, then .claude/settings.local.json. A key it omits is disabled.
        host["results"].clear()
        stable = {**{k: v for k, v in entry("dev-skills", "0.10.23").items() if k != "enabled"}, "id": "dev-skills@gitmunk"}
        shared = root / ".claude/settings.json"

        def asked(cwd=root):  # the helper config-diff runs
            doctor("config-diff", "state/b1", "next.json", reads_only=False, cwd=cwd)
            return [cmd[1] for cmd, _, _ in calls]

        for listed in ([stable, entry("dev-skills")], [entry("dev-skills"), stable]):
            host["plugins"][str(a1)] = listed
            assert asked() == [str(root / "claude/0.10.24" / HELPER)], listed
        shared.parent.mkdir()
        shared.write_text(json.dumps({"enabledPlugins": {"dev-skills@gitmunk": True, "dev-skills@gitmunk-beta": False}}))
        assert asked() == [str(root / "claude/0.10.23" / HELPER)]
        deeper, git = root / "sub/deeper", root / ".git"  # a repository's root project settings reach its subfolders
        deeper.mkdir(parents=True)
        assert asked(deeper) == [str(root / "claude/0.10.23" / HELPER)]
        git.rmdir()  # outside a repository, the working directory's own .claude counts, a parent's does not
        assert asked(deeper) == [str(root / "claude/0.10.24" / HELPER)] and asked() == [str(root / "claude/0.10.23" / HELPER)]
        git.write_text("gitdir: /srv/example-repo/.git/worktrees/root\n")  # a worktree's .git file
        assert asked(deeper) == [str(root / "claude/0.10.23" / HELPER)]
        git.unlink(), git.mkdir()
        (shared.parent / "settings.local.json").write_text(json.dumps({"enabledPlugins": {"dev-skills@gitmunk": False, "dev-skills@gitmunk-beta": True}}))
        assert asked() == [str(root / "claude/0.10.24" / HELPER)]

        # D8: an enabled Claude install without the helper passes to Codex's copy in check, upgrade, fix and config-diff.
        reset()
        plugin_copy(root / "no-helper")
        (root / "no-helper" / HELPER).unlink()
        host["plugins"][str(a1)] = [entry("dev-skills", installPath=str(root / "no-helper"))]
        host["coordinators"] = {"batches": [batch]}
        loop("0.10.23")
        helper = codex_copy / HELPER
        problems = doctor("check", "-n")[3]
        assert problems == [stale], problems
        assert doctor("upgrade")[1].endswith(moving(helper))
        assert doctor("fix")[1] == planned([setup(helper, "A1", a1)[0], setup(helper, "A2", a2)[0]])
        assert asked() == [str(helper)]
        _, out, _, _, warnings = doctor("fix", env={"CODEX_HOME": str(root / "no-codex")})  # a reader but no helper: no fix
        assert warnings == [f"{a}: no dev-batch status line, and no installed dev-batch helper to add it" for a in ("A1", "A2")]
        assert out.endswith("\nNo fix to run: each repair above was skipped.\n"), out


def self_test():
    from contextlib import chdir
    from unittest.mock import patch

    outer, gate = [], {}  # each open, listing, glob or probe whose resolved path or entry is outside the fixture root and the exemptions

    def audit(event, args):  # every open and listing by any route (Path methods, builtin and io open(), os.open), probes and globs
        event, args = ("probe", (Path(*args),)) if event in ("pathlib.Path.glob", "pathlib.Path.rglob") else (event, args)  # (root, pattern)
        if gate and event in ("os.listdir", "os.scandir") and not isinstance(args[0], (str, bytes, os.PathLike)):  # implicit or by descriptor:
            args = (os.readlink(fd) if os.path.islink(fd := f"/proc/self/fd/{args[0]}") else os.getcwd(),)  # its folder, where /proc shows it
        if gate and event in ("open", "os.listdir", "os.scandir", "probe") and isinstance(args[0], (str, bytes, os.PathLike)):
            name = os.fsdecode(args[0])  # the entry is the resolved folder and the final name: a link counts, followed or not
            where = Path(os.path.realpath(name)), Path(os.path.realpath(os.path.dirname(name)), os.path.basename(name))  # a relative name resolves in the
            known = os.path.isabs(name) or args[1:2] != (None,) or sys._getframe(1).f_globals.get("__name__") == "shutil"  # working directory, but
            if not (known and all(w.is_relative_to(top) or w in readers or w.is_relative_to(library) for w in where)):  # os.open's (mode None) may use
                outer.append(str(args[0]))  # a dir_fd the event omits: outside, but for shutil.rmtree's walk
            elif event.startswith("os.") and where[0].is_relative_to(top):  # a listing in the root shows its links: each counts where it leads
                [audit("probe", (entry.path,)) for entry in patch.dict(gate, clear=True)(os.scandir)(name) if entry.is_symlink()]  # gate off to list

    def disk(real):  # the existence and type probes, which raise no audit event
        return lambda path, *args, **kwargs: (audit("probe", (path,)), real(path, *args, **kwargs))[1]

    def exists(path, **kwargs):  # every case's search for a project's .git stops at the fixture root
        return (path.name != ".git" or Path(os.path.abspath(path)).is_relative_to(top)) and probe(path, **kwargs)

    probe, folder = disk(Path.exists), SELF.parents[1] / "plugins/dev-skills/scripts"
    sys.addaudithook(audit)  # a hook stays for the whole process: `gate` turns it on only while the cases run
    with tempfile.TemporaryDirectory() as scratch, chdir(scratch):  # every case's files and working directory lie under it
        top, library = Path(scratch).resolve(), Path(os.__file__).resolve().parent  # exempt: Python's standard library, for imports
        readers = {(folder / name).resolve() for name in READERS}  # exempt: the base check's fixture readers
        probes = ("stat", "lstat", "is_file", "is_dir", "is_symlink", "is_mount", "readlink", "resolve")  # direct disk probes, 3.11-3.14
        info = {"info": property(disk(Path.info.fget))} if hasattr(Path, "info") else {}  # Path.info's type queries, from 3.14
        with patch.dict(gate, on=True), patch.dict(os.environ, PYTHON_COLORS="0", NO_COLOR="1"), patch("tempfile.tempdir", str(top)), \
                patch.object(Path, "exists", exists), patch.multiple(Path, **{name: disk(getattr(Path, name)) for name in probes}, **info):
            with tempfile.TemporaryDirectory() as empty, patch(f"{__name__}.PROC", empty):
                check_self_test()  # the base check's cases, with no process in the fixture /proc
            usage_self_test()
            doctor_self_test()
            os.listdir(folder), os.scandir(folder).close(), open(SELF).close(), os.close(os.open(".", os.O_RDONLY))  # each seen
            (link := top / "in/out").parent.mkdir(), link.symlink_to(SELF), open(link).close(), os.listdir(link.parent)  # a link in the root out
            with chdir(link.parent): os.listdir(), os.listdir(fd := os.open(link.parent, os.O_RDONLY)), os.close(fd)  # implicit, by descriptor
            routes = ("stat", "lstat", "is_file", "is_dir", "is_symlink", "is_mount", "readlink", "resolve", "exists", "glob")  # each
            for name in (names := routes + ("info",) * hasattr(Path, "info")):  # route once, listed apart from probes, on its own link
                (path := top.with_name(f"{top.name}-{name}")).symlink_to(top)  # beside the root, named after it and into it: outside only as an entry
                list(top.parent.glob(path.name)) if name == "glob" else path.info if name == "info" else getattr(path, name)(), path.unlink()
    assert outer[:8] == [str(folder), str(folder), str(SELF), ".", *[str(link)] * 4] and set(outer[8:]) - {str(top.parent)} == {  # 3.11, 3.12 read it
        str(top.with_name(f"{top.name}-{name}")) for name in names}, outer  # the recorder's own check, and nothing from the cases
    print("self-test OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
