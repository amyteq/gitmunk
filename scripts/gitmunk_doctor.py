#!/usr/bin/env python3
"""Inspect and maintain the Claude and Codex installations used by gitmunk dev-skills."""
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
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path

PROC = Path("/proc")
BATCH_HELPER = Path("skills/dev-batch/scripts/batch.mjs")
PROBLEMS, WARNINGS = [], []
OK, BAD, WARN = "✅", "⛔", "⚠️ "
PROFILE_ROLES = {"dev-batch": ("coordinator", "impl", "fixer", "reviewer"), "dev-review-pr": ("reviewer", "fixer")}
# shortcut: keep the allowed provider keys in sync with launch-phase.mjs and codex-worker.py.
PROVIDER_SETTINGS = {"name", "base_url", "env_key", "env_key_instructions", "wire_api", "query_params", "env_http_headers",
                     "requires_openai_auth", "request_max_retries", "stream_max_retries", "stream_idle_timeout_ms"}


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
    if (env or os.environ).get("DEV_SKILLS_CONFIG") == "":
        return {}, None
    reader = Path(plugin_dir) / "scripts" / "settings.mjs"
    if not reader.is_file():
        return None, f"no settings reader in {plugin_dir}"
    code = f"import({json.dumps(reader.as_uri())}).then(m => console.log(JSON.stringify(m.readSettings())))" \
           ".catch(e => { console.error(e.message); process.exit(2); })"
    rc, out, err = run(["node", "--input-type=module", "-e", code], env=env)
    return (json.loads(out), None) if rc == 0 else (None, err or out or f"exit {rc}")


def active_account():
    return expand(os.environ.get("CLAUDE_CONFIG_DIR") or "~/.claude")


def claude_entries(config_dir):
    rc, out, err = run(["claude", "plugin", "list", "--json"], env={"CLAUDE_CONFIG_DIR": str(config_dir)})
    if rc:
        return [], err or "claude plugin list failed"
    return json.loads(out or "[]"), None


def claude_versions(entries):
    return [e["version"] for e in entries if e.get("id", "").startswith("dev-skills@") and e.get("version")]


def current_plugin(entries):
    cwd, best = Path.cwd(), None
    for entry in entries:
        if not entry.get("id", "").startswith("dev-skills@") or not entry.get("enabled"):
            continue
        project = entry.get("projectPath")
        if project and not (cwd == Path(project) or Path(project) in cwd.parents):
            continue
        rank = len(project) if project else 0  # the most specific scope wins
        if best is None or rank > best[0]:
            best = (rank, entry)
    return best[1] if best else {}


def account_lists(settings):
    def named(entries):
        return [(a.get("alias", f"A{i}"), expand(a["dir"])) if isinstance(a, dict) else (f"A{i}", expand(a))
                for i, a in enumerate(entries, 1)]

    declared = named(settings.get("accounts", []))
    pool = named(settings.get("dev-batch", {}).get("accounts", []))
    declared_dirs = {d for _, d in declared}
    accounts = declared + [a for a in pool if a[1] not in declared_dirs]
    active = active_account()
    if active not in {d for _, d in accounts}:
        accounts.append(("-", active))
    return accounts, pool or declared


def claude_auth(config_dir):
    rc, out, _ = run(["claude", "auth", "status", "--json"], env={"CLAUDE_CONFIG_DIR": str(config_dir)})
    try:
        return json.loads(out) if rc == 0 and out.startswith("{") else {}
    except ValueError:
        return {}


def check_account(alias, config_dir, active, plugin, error, auth):
    mark = "▶" if active else " "
    version = plugin.get("version")
    where = f"{plugin['id']}, {plugin['scope']} scope" if plugin else error or "dev-skills is not installed or not enabled"
    login = (f"{auth.get('subscriptionType', '?')}, {auth.get('apiProvider', '?')}, login until "
             f"{(auth.get('loginExpiresAt') or '?')[:10]}") if auth.get("loggedIn") else "not logged in"
    print(f"  {mark} {alias or '-':4} {config_dir}  {login}  dev-skills {version or '-'} ({where})")
    if not auth.get("loggedIn"):
        (problem if active else warn)(f"{alias or config_dir}: not logged in (claude auth login)")
    if not version:
        (problem if active else warn)(f"{alias or config_dir}: {where}")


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
    reply, usage = "", {}
    for line in out.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if event.get("type") == "turn.completed":
            usage = event.get("usage", {})
        if event.get("type") == "item.completed" and event.get("item", {}).get("type") == "agent_message":
            reply = event["item"].get("text", "")
    seconds = time.monotonic() - started
    if rc == 0 and "OK" in reply:
        print(f"    {OK} {profile['name']}: replied {reply!r} in {seconds:.0f}s; tokens in {usage.get('input_tokens', '?')} "
              f"(cached {usage.get('cached_input_tokens', '?')}), out {usage.get('output_tokens', '?')}")
    else:
        detail = (err or out).strip().splitlines()[-3:]
        problem(f"{profile['name']}: Azure test failed (exit {rc}): {' | '.join(detail) or reply or 'no reply'}")


def check(args):
    PROBLEMS.clear()
    WARNINGS.clear()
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
    active_dir = active_account()
    print(f"\nClaude Code ({run(['claude', '--version'])[1] or 'not found'}), active account CLAUDE_CONFIG_DIR={active_dir}")
    entries, list_error = claude_entries(active_dir)
    active = current_plugin(entries)
    claude_dir = active.get("installPath")
    settings, error = read_settings(claude_dir) if claude_dir else (None, list_error or "dev-skills is not installed or not enabled")
    if error:
        problem(f"settings via Claude's dev-skills: {error}")
    claude_settings = active_dir / "settings.json"
    pinned = json_object(claude_settings).get("env", {}).get("DEV_SKILLS_CONFIG")
    if pinned is not None and (source == "default" or selector_path(pinned) != path):
        warn(f"{claude_settings} env.DEV_SKILLS_CONFIG={pinned!r} overrides this shell's value inside Claude sessions")
    # Codex
    codex_home, base, markets = codex_config()
    version_lines = run(["codex", "--version"])[1].splitlines()
    print(f"\nCodex ({version_lines[-1] if version_lines else 'not found'}, home {codex_home})")
    rc, out, err = run(["codex", "login", "status"])
    login = [line for line in (out + "\n" + err).splitlines() if line.strip() and "WARNING" not in line]
    print(f"    login: {login[-1] if login else '?'}")
    launcher_reads_files = False
    codex_settings = None
    market, plugin = newest_install(codex_home, markets)
    if not plugin:
        problem("Codex: dev-skills is not installed (codex plugin add dev-skills@gitmunk)")
    else:
        print(f"    dev-skills {plugin.name} (dev-skills@{market}, {'enabled' if markets[market] else 'disabled'})")
        if not markets[market]:
            problem("Codex: dev-skills is not enabled")
        if has_dependencies(plugin) and not (plugin / "node_modules").is_dir():
            problem(f"Codex: npm dependencies missing; run: npm ci --prefix {plugin}")
        launcher = plugin / "skills" / "dev-review-pr" / "scripts" / "launch-phase.mjs"
        launcher_reads_files = (plugin / "scripts/codex-profiles.mjs").is_file() or (
            launcher.is_file() and ".config.toml" in launcher.read_text())
        codex_settings, error = read_settings(plugin)
        if error:
            problem(f"settings via Codex's dev-skills: {error}")
    settings = settings or codex_settings or {}
    accounts, pool = account_lists(settings)
    pool_dirs = {folder for _, folder in pool}
    installed = []
    print("\nClaude accounts")
    for alias, folder in accounts:
        items, error = (entries, list_error) if folder == active_dir else claude_entries(folder)
        selected = current_plugin(items)
        auth = claude_auth(folder)
        check_account(alias, folder, folder == active_dir, selected, error, auth)
        installed.extend((alias, version) for version in claude_versions(items))
        if folder in pool_dirs and auth.get("loggedIn") and auth.get("apiProvider") in (None, "", "firstParty"):
            check_usage_file(alias, folder)
    if settings.get("dev-batch", {}).get("accounts"):
        print(f"    dev-batch pool: {', '.join(alias for alias, _ in pool)} (dev-batch.accounts)")
    if plugin:
        installed.append(("Codex", plugin.name))
    if len({v for _, v in installed}) > 1:
        problem("dev-skills versions differ: " + ", ".join(f"{label} {v}" for label, v in installed))
    helper = installed_helper(claude_dir, codex_home, markets)
    check_processes(helper, highest_version(v for _, v in installed))

    # shortcut: exclude config.toml's default selector, DEV_BATCH_* / DEV_REVIEW_PR_* variables and invocation arguments.
    print("\nCodex profiles")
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


def codex_config():
    home = expand(os.environ.get("CODEX_HOME") or "~/.codex")
    path = home / "config.toml"
    base = tomllib.loads(path.read_text()) if path.is_file() else {}
    markets = {k.split("@", 1)[1]: v.get("enabled", True) for k, v in base.get("plugins", {}).items()
               if k.startswith("dev-skills@")}
    return home, base, markets


def version_key(version):
    return tuple(map(int, version.split("."))) if re.fullmatch(r"\d+\.\d+\.\d+", version) else ()


def highest_version(versions):
    return max((v for v in versions if version_key(v)), key=version_key, default=None)


def newest_install(home, markets):
    # The Codex CLI also fetches the remote catalog. Its local config and cache answer offline.
    return max(((market, path) for market in markets
                for path in (home / "plugins/cache" / market / "dev-skills").glob("*")
                if path.is_dir() and version_key(path.name)),
               key=lambda pair: (version_key(pair[1].name), pair[0]), default=(None, None))


def has_dependencies(plugin):
    return bool(json_object(plugin / "package.json").get("dependencies"))


def installed_helper(claude_dir, home, markets):
    if claude_dir and (helper := Path(claude_dir) / BATCH_HELPER).is_file():
        return helper
    _, plugin = newest_install(home, [m for m in markets if markets[m]])
    if plugin and (helper := plugin / BATCH_HELPER).is_file():
        return helper
    return None


def check_usage_file(alias, folder):
    path = folder / "dev-batch-usage.json"
    try:
        stamp = json.loads(path.read_text())["at"]
        if not isinstance(stamp, (int, float)) or isinstance(stamp, bool):
            raise ValueError("expected epoch milliseconds in at")
    except (OSError, ValueError, KeyError, TypeError) as error:
        problem(f"{alias}: {path}: {error}")
        return
    if time.time() - stamp / 1000 > 24 * 3600:
        problem(f"{alias}: {path} is older than 24 hours")


def batch_script(process, command):
    """Match an executable and its subcommand as argv, even when the helper path contains spaces."""
    args = os.fsdecode((process / "cmdline").read_bytes()).rstrip("\0").split("\0")
    if args and Path(args[0]).name in ("node", "nodejs"):
        args = args[1:]
    if len(args) >= 2 and Path(args[0]).name == "batch.mjs" and args[1] == command:
        return args[0]
    return None


def orphan_waits():
    for process in PROC.iterdir():
        if not process.name.isdigit():
            continue
        try:
            if not batch_script(process, "wait"):
                continue
            # comm, inside parentheses in stat, may itself contain spaces and ')'.
            ppid = (process / "stat").read_text().rsplit(")", 1)[1].split()[1]
            if ppid == "1" or (PROC / ppid / "comm").read_text().strip() == "systemd":
                problem(f"orphaned batch.mjs wait (PID {process.name}, parent {ppid})")
        except (OSError, IndexError):
            continue  # A process can exit between directory listing and inspection.


def helper_result(helper, *args):
    if not helper:
        raise ValueError("installed dev-batch helper not found")
    rc, out, err = run(["node", str(helper), *args])
    try:
        data = json.loads(out)
    except ValueError:
        raise ValueError(err or out or f"dev-batch returned no JSON (exit {rc})") from None
    if not isinstance(data, dict):
        raise ValueError("expected a JSON object from dev-batch")
    if rc:
        raise ValueError(data.get("error") or err or out or f"dev-batch exited {rc}")
    return data


def check_processes(helper, newest, *, upgrade=False):
    if not PROC.is_dir():
        print("    Loop helper check skipped (/proc unavailable)")
        if not upgrade:
            print("    Orphaned wait check skipped (/proc unavailable)")
        return
    if not upgrade:
        orphan_waits()
    try:
        batches = helper_result(helper, "coordinators")["batches"]
    except (ValueError, KeyError) as error:
        problem(f"cannot inspect coordinators: {error}")
        return
    for batch in batches:
        loop = batch["loop"]
        if loop["state"] != "running":
            continue
        pid = loop["pid"]
        try:
            script = batch_script(PROC / str(pid), "run")
        except OSError:
            script = None
        match = re.search(r"/dev-skills/(\d+\.\d+\.\d+)/", script or "")
        label = f"{batch['dir']} (loop PID {pid})"
        if not match:
            warn(f"{label}: cannot determine helper version")
        elif newest and version_key(match[1]) < version_key(newest):
            message = f"{label}: helper {match[1]} is older than installed dev-skills {newest}"
            if upgrade:
                print(message)
                print("    " + shlex.join(["node", str(helper), "stop", "--batch", batch["dir"]]))
                print("    /dev-skills:dev-batch takeover src=" + shlex.quote(batch["source"] or "<source>"))
            else:
                problem(message)


def json_object(path):
    try:
        obj = json.loads(path.read_text())
    except FileNotFoundError:
        return {}
    except ValueError as error:
        raise ValueError(f"{path}: {error}") from error
    if not isinstance(obj, dict):
        raise ValueError(f"{path}: expected a JSON object")
    return obj


def manifest_install():
    """Find the active Claude install from disk so config-diff runs only ask config."""
    folder = active_account()
    registry = json_object(folder / "plugins/installed_plugins.json").get("plugins", {})
    enabled = json_object(folder / "settings.json").get("enabledPlugins", {})
    entries = []
    for plugin_id, records in registry.items():
        if not plugin_id.startswith("dev-skills@"):
            continue
        for record in records:
            project = record.get("projectPath")
            active = enabled.get(plugin_id, True)
            if project and Path(project) in (Path.cwd(), *Path.cwd().parents):
                for name in ("settings.json", "settings.local.json"):
                    flags = json_object(Path(project) / ".claude" / name).get("enabledPlugins", {})
                    active = flags.get(plugin_id, active)
            entries.append({**record, "id": plugin_id, "enabled": active})
    return current_plugin(entries).get("installPath")


def config_diff(args):
    home, _, markets = codex_config()
    helper = installed_helper(manifest_install(), home, markets)
    path = selector_path(args.file)
    result = helper_result(helper, "ask", "config", "--batch", str(expand(args.batch)), f"from={path}")
    if not isinstance(result.get("changes"), list):
        raise ValueError("installed dev-batch helper did not return config changes")
    if not result["changes"]:
        print("Nothing would change.")
        return 0
    for change in result["changes"]:
        print(f"{change['key']}: {json.dumps(change['saved'])} -> {json.dumps(change['value'])} ({change['source']})")
    # This is a skill invocation. Its parser uses double quotes for values with spaces.
    value = f'"{path}"' if re.search(r"\s", str(path)) else str(path)
    print("/dev-batch config from=" + value)
    return 0


def account_settings(claude_dir, codex_plugin, env=None):
    error = "no installed dev-skills settings reader"
    for plugin in (claude_dir, codex_plugin):
        if plugin:
            settings, error = read_settings(plugin, env)
            if settings is not None:
                return settings
    raise ValueError(error)


def export_value(path):
    value = str(path)
    if "\n" in value or "\r" in value:
        # Keep each assignment on one line in bash and zsh.
        escaped = value.replace("\\", "\\\\").replace("'", "\\'").replace("\n", "\\n").replace("\r", "\\r")
        return "$'" + escaped + "'"
    return shlex.quote(value)


def use_account(args):
    path = selector_path(args.config) if args.config is not None else settings_path()[0]
    if not path or not path.is_file():
        raise ValueError(f"settings file does not exist: {path or 'discovery disabled'}")
    # A literal path can be used to recover from an incomplete active installation.
    if not args.account:
        raise ValueError("expected a Claude account alias or folder")
    if "/" in args.account or args.account in ("~", ".", ".."):
        folder = expand(args.account)
    else:
        entries, _ = claude_entries(active_account())
        home, _, markets = codex_config()
        _, cached = newest_install(home, [m for m in markets if markets[m]])
        settings = account_settings(current_plugin(entries).get("installPath"), cached, {"DEV_SKILLS_CONFIG": str(path)})
        accounts, _ = account_lists(settings)
        matches = [d for alias, d in accounts if alias == args.account]
        if not matches:
            raise ValueError(f"unknown Claude account: {args.account}")
        folder = matches[0]
    if not folder.is_dir():
        raise ValueError(f"Claude account folder does not exist: {folder}")
    if claude_auth(folder).get("loggedIn") is not True:
        raise ValueError(f"{folder}: not logged in")
    print("export CLAUDE_CONFIG_DIR=" + export_value(folder))
    print("export DEV_SKILLS_CONFIG=" + export_value(path))
    return 0


@dataclass
class Action:
    argv: list
    env: dict | None = None
    cwd: str | None = None
    refresh_market: str | None = None  # npm targets the newest copy after a marketplace upgrade.

    def display(self):
        prefix = "".join(f"{key}={shlex.quote(value)} " for key, value in (self.env or {}).items())
        where = f"cd {shlex.quote(self.cwd)} && " if self.cwd else ""
        return where + prefix + shlex.join(self.argv)


def execute_plan(actions, apply, home):
    for action in actions:
        print(action.display())
    if not apply:
        return
    for action in actions:
        if action.refresh_market:
            _, newest = newest_install(home, [action.refresh_market])
            if not newest:
                problem(f"{action.refresh_market}: upgraded dev-skills cache not found")
                continue
            action.argv[-1] = str(newest)
        rc, out, err = run(action.argv, env=action.env, cwd=action.cwd, timeout=300)
        message = f"{action.display()} (exit {rc})"
        if rc:
            problem(message + (f": {err or out}" if err or out else ""))
        else:
            print(f"{OK} {message}")


def claude_upgrades(entries, folder):
    actions = []
    skills = [e for e in entries if e["id"].startswith("dev-skills@")]
    if not skills:
        return actions
    env = {"CLAUDE_CONFIG_DIR": str(folder)}
    hooks = [e for e in entries if e["id"].startswith("dev-hooks@") and e.get("enabled")]
    updated = set()
    for entry in skills + hooks:
        market = entry["id"].split("@", 1)[1]
        scope = entry["scope"]
        cwd = entry.get("projectPath") if scope in ("project", "local") else None
        if market not in updated:
            actions.append(Action(["claude", "plugin", "marketplace", "update", market], env, cwd))
            updated.add(market)
        actions.append(Action(["claude", "plugin", "update", entry["id"], "--scope", scope], env, cwd))
    return actions


def has_status_line(folder):
    line = json_object(folder / "settings.json").get("statusLine") or {}
    if not isinstance(line, dict) or line.get("type", "command") != "command":
        return False
    command = line.get("command")
    if not isinstance(command, str):
        return False
    try:
        argv = shlex.split(command)
    except ValueError:
        return False
    return (len(argv) == 2 and argv[0] == "node" and Path(argv[1]).is_absolute()
            and Path(argv[1]).resolve() == (folder / "dev-batch-statusline.mjs").resolve())


def upgrade_plan(accounts, listings, home, markets):
    actions = []
    for alias, folder in accounts:
        entries, error = listings[folder]
        if error:
            problem(f"{alias}: {error}")
        else:
            actions.extend(claude_upgrades(entries, folder))
    for market in markets:
        actions.append(Action(["codex", "plugin", "marketplace", "upgrade", market]))
        _, plugin = newest_install(home, [market])
        if plugin and has_dependencies(plugin):
            actions.append(Action(["npm", "ci", "--prefix", str(plugin)], refresh_market=market))
    return actions


def fix_plan(pool, cached, helper):
    actions = []
    if cached and has_dependencies(cached) and not (cached / "node_modules").is_dir():
        actions.append(Action(["npm", "ci", "--prefix", str(cached)]))
    path, _ = settings_path()
    env = {"DEV_SKILLS_CONFIG": str(path) if path else ""}
    if os.environ.get("DEV_BATCH_ACCOUNTS"):
        env["DEV_BATCH_ACCOUNTS"] = ""  # setup must resolve the same file pool we inspected.
    for alias, folder in pool:
        if has_status_line(folder):
            continue
        claude_settings = folder / "settings.json"
        if path and path.is_file() and claude_settings.is_file() and path.samefile(claude_settings):
            problem(f"{alias}: setup would overwrite the selected dev-skills settings file {path}")
            continue
        if not helper:
            problem(f"{alias}: installed dev-batch helper not found")
            continue
        selector = str(folder) if alias in ("all", "this") else alias
        actions.append(Action(["node", str(helper), "setup", "--acct", selector, "--apply"], env))
    return actions


def maintenance(args):
    PROBLEMS.clear()
    active = active_account()
    listings = {active: claude_entries(active)}
    claude_dir = current_plugin(listings[active][0]).get("installPath")
    home, _, markets = codex_config()
    enabled = [m for m in markets if markets[m]]
    _, cached = newest_install(home, enabled)
    helper = installed_helper(claude_dir, home, markets)
    try:
        settings = account_settings(claude_dir, cached)
    except ValueError as exc:
        problem(f"cannot load account pool: {exc}")
        settings = {}
    accounts, pool = account_lists(settings)
    if args.command == "fix":
        actions = fix_plan(pool, cached, helper)
        if not actions and not PROBLEMS:
            print("Nothing needs fixing.")
        execute_plan(actions, args.apply, home)
    else:
        listings.update({d: claude_entries(d) for _, d in accounts if d != active})
        actions = upgrade_plan(accounts, listings, home, markets)
        if not actions and not PROBLEMS:
            print("Nothing to upgrade.")
        execute_plan(actions, args.apply, home)
        # An update can leave a formerly current loop on its old helper. Inspect the new installations.
        if args.apply and actions:
            listings = {d: claude_entries(d) for _, d in accounts}
            claude_dir = current_plugin(listings[active][0]).get("installPath")
            helper = installed_helper(claude_dir, home, markets)
        _, cached = newest_install(home, markets)
        versions = [version for items, _ in listings.values() for version in claude_versions(items)]
        if cached:
            versions.append(cached.name)
        check_processes(helper, highest_version(versions), upgrade=True)
    return int(bool(PROBLEMS))


KINDS = {"AIServices", "OpenAI"}
METRICS = ["ModelRequests", "InputTokens", "cacheReadInputTokens", "AzureOpenAIContextTokensCacheMatchRate", "OutputTokens"]
SKU_TIER = {"GlobalStandard": "stdgl", "DataZoneStandard": "stddz"}  # shortcut: other SKUs need --price
PRICES_URL = "https://prices.azure.com/api/retail/prices"


def az(*args):
    rc, out, err = run(["az", *args, "-o", "json"], timeout=None)
    if rc:
        sys.exit(f"az {' '.join(args[:3])}: {err or 'failed'}")
    return json.loads(out or "null")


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


def usage_options(p):
    p.add_argument("-d", "--days", type=int, default=7, help="past days, 1-93 (default 7)")
    p.add_argument("-p", "--project", action="append", default=[], help="Foundry project name (repeatable)")
    p.add_argument("-a", "--account", action="append", default=[], help="Foundry/OpenAI account name (repeatable)")
    p.add_argument("-m", "--deployment", action="append", default=[], help="deployment name (repeatable)")
    p.add_argument("-s", "--subscription", help="subscription ID or name (default: az account show)")
    p.add_argument("--daily", action="store_true", help="also list each day")
    p.add_argument("--price", action="append", default=[], metavar="MODEL=IN,CACHED,OUT",
                   help="USD per 1M tokens, overrides the retail lookup (repeatable)")


def usage(args, p):
    if not 1 <= args.days <= 93:
        p.error("--days must be 1-93 (Azure Monitor keeps 93 days of metrics)")
    overrides = {}
    for spec in args.price:
        model, _, values = spec.partition("=")
        try:
            i, c, o = (float(v) for v in values.split(","))
        except ValueError:
            p.error(f"--price {spec}: expected MODEL=IN,CACHED,OUT")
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


def main(argv=None):
    script = str(Path(__file__).resolve()).replace("'", "'\"'\"'")
    shell_help = "gmu() {\n" + f'  eval "$(python3 \'{script}\' use "$@")"' + "\n}"
    p = argparse.ArgumentParser(description=__doc__, epilog=shell_help, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--self-test", action="store_true", help="exercise all commands offline")
    subs = p.add_subparsers(dest="command")
    check_cli = subs.add_parser("check", help="check accounts, settings, installations and batch processes (default)")
    azure = check_cli.add_mutually_exclusive_group()
    azure.add_argument("-y", "--yes", action="store_true", help="run the Azure test without asking")
    azure.add_argument("-n", "--no-test", action="store_true", help="skip the Azure test")
    for cmd, help_text in (("upgrade", "plan plugin updates"), ("fix", "plan repairs to dependencies and status lines")):
        subs.add_parser(cmd, help=help_text).add_argument("--apply", action="store_true", help="execute the printed plan")
    use = subs.add_parser("use", help="print shell exports for a Claude account and settings file",
                          epilog=shell_help, formatter_class=argparse.RawDescriptionHelpFormatter)
    use.add_argument("account", metavar="ALIAS|FOLDER")
    use.add_argument("--config", metavar="FILE")
    diff = subs.add_parser("config-diff", help="preview settings changes for a batch")
    diff.add_argument("batch", help="batch state directory")
    diff.add_argument("file", help="proposed settings file")
    report = subs.add_parser("usage", help="report Azure OpenAI usage and estimated USD cost",
                             description="Report requests, input, cached input and output tokens from Azure Monitor. "
                                         "A Foundry project selects its parent account. Sign in with az login using "
                                         "read access to the accounts. Costs use public USD prices for the model, "
                                         "region and SKU. The est and long columns use short- and long-context prices "
                                         "respectively and exclude cache writes, discounts and taxes.")
    usage_options(report)
    words = list(sys.argv[1:] if argv is None else argv)
    if not words or words[0] in ("-y", "--yes", "-n", "--no-test"):
        words.insert(0, "check")
    args = p.parse_args(words)
    if args.self_test:
        return self_test()
    try:
        if args.command == "check":
            return check(args)
        if args.command in ("upgrade", "fix"):
            return maintenance(args)
        if args.command == "use":
            return use_account(args)
        if args.command == "config-diff":
            return config_diff(args)
        return usage(args, report)
    except (ValueError, OSError) as error:
        print(f"{BAD} {error}", file=sys.stderr)
        return 1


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
        (plugin / "scripts").symlink_to(Path(__file__).resolve().parents[1] / "plugins/dev-skills/scripts")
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
        assert len(problems) == 3 and all(str(selected) in p for p in problems), problems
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


def self_test_check():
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
        launch.return_value = 0, '{"type":"item.completed","item":{"type":"agent_message","text":"OK"}}', ""
        issue.reset_mock()
        with patch("builtins.print") as output:
            azure_test(profile)
            issue.assert_not_called()
            assert "replied 'OK'" in output.call_args.args[0] and "-o" not in launch.call_args.args[0]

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


def usage_fixture():
    model, sku = "gpt-6.2-astra", "GlobalStandard"
    metrics = {"value": [{"name": {"value": "InputTokens"}, "timeseries": [
        {"metadatavalues": [{"name": {"value": "modeldeploymentname"}, "value": "d1"}],
         "data": [{"timeStamp": "2026-12-01T00:00:00Z", "total": 5.0}]}]}]}
    meters = [{"meterName": f"6.2-astra {kind} Std Gl", "type": "Consumption", "unitOfMeasure": "1M", "retailPrice": 1}
              for kind in ("Inp", "Cd Inp", "Opt")]
    account = {"name": "example", "resourceGroup": "group", "location": "region", "id": "account"}
    deployments = [{"name": "lookup", "properties": {"model": {"name": model}}, "sku": {"name": sku}}, {"name": "d1"}]
    return account, deployments, metrics, meters


def self_test_usage():
    from io import BytesIO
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
    account, deployments, metrics, meters = usage_fixture()
    rows = parse_metrics(metrics)
    assert rows[("d1", "2026-12-01")]["input"] == 5.0
    for bad_page, detail in ((OSError("offline"), "offline"), (BytesIO(b"!"), "Expecting value")):
        cache, notes = {}, set()
        first = BytesIO(json.dumps({"Items": meters, "NextPageLink": "page-2"}).encode())
        with patch.object(urllib.request, "urlopen", side_effect=[first, bad_page, BytesIO(b"{}")]) as fetch:
            assert retail_prices("region", model, sku, cache, notes.add) is None
            assert any("Retail Prices API" in note and detail in note for note in notes)
            assert retail_prices("region", model, sku, cache, notes.add) is None and fetch.call_count == 2
    retry = BytesIO(json.dumps({"Items": meters}).encode())
    with patch.object(sys, "argv", ["doctor", "usage", "--price", "d1=2000,1,1", "-m", "lookup", "-m", "d1"]), \
            patch(f"{__name__}.select_accounts", return_value=([account], [])), \
            patch(f"{__name__}.az", side_effect=[deployments, metrics] * 2), patch(f"{__name__}.table") as render, \
            patch.object(urllib.request, "urlopen", side_effect=[OSError("offline"), retry]), patch("builtins.print") as output:
        for price, total in (("n/a", "0.01 (partial)"), ("0.00", "0.01")):
            main()
            assert render.call_args.args[0][0][-2:] == [price, price]
            assert render.call_args.args[0][-1][-2:] == [total, total]
        assert any("offline" in str(call) for call in output.call_args_list)


def fixture_report(entry, argv):
    """Run the original offline-price and retry cases with a fixed reporting window."""
    from io import BytesIO
    from unittest.mock import Mock, patch

    account, deployments, metrics, meters = usage_fixture()
    retry = BytesIO(json.dumps({"Items": meters}).encode())
    clock = Mock()
    clock.now.return_value = datetime(2026, 12, 2, 12, 0, tzinfo=timezone.utc)
    with patch.dict(entry.__globals__, datetime=clock, az=Mock(side_effect=[deployments, metrics] * 2),
                    select_accounts=Mock(return_value=([account], []))), \
            patch.object(urllib.request, "urlopen", side_effect=[OSError("offline"), retry]), \
            patch.object(sys, "argv", [*argv, "--price", "d1=2000,1,1", "-m", "lookup", "-m", "d1"]):
        entry()
        entry()


def captured(argv):
    from contextlib import redirect_stderr, redirect_stdout
    from io import StringIO

    out, err = StringIO(), StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        try:
            status = main(argv)
        except SystemExit as exit_:
            status = exit_.code
    return status or 0, out.getvalue(), err.getvalue()


def self_test_usage_cli():
    from contextlib import redirect_stdout
    from io import StringIO

    out = StringIO()
    with redirect_stdout(out):
        fixture_report(main, ["doctor", "usage"])
    assert out.getvalue() == """Azure OpenAI usage 2026-11-25 12:00 - 2026-12-02 12:00 UTC, 1 account(s)

account/deployment  model sku                     requests  input  cached  output         est USD        long USD
------------------  ----------------------------  --------  -----  ------  ------  --------------  --------------
example/lookup      gpt-6.2-astra GlobalStandard         0      0       0       0             n/a             n/a
example/d1          d1 ?                                 0      5       0       0            0.01            0.01
TOTAL                                                    0      5       0       0  0.01 (partial)  0.01 (partial)
note: Retail Prices API lookup for 6.2 in region failed: offline
note: cached input 0: no cache counter or match rate for those days, so 'est' is an upper bound
note: gpt-6.2-astra (GlobalStandard, region): no retail price found; pass --price gpt-6.2-astra=IN,CACHED,OUT
Azure OpenAI usage 2026-11-25 12:00 - 2026-12-02 12:00 UTC, 1 account(s)

account/deployment  model sku                     requests  input  cached  output  est USD  long USD
------------------  ----------------------------  --------  -----  ------  ------  -------  --------
example/lookup      gpt-6.2-astra GlobalStandard         0      0       0       0     0.00      0.00
example/d1          d1 ?                                 0      5       0       0     0.01      0.01
TOTAL                                                    0      5       0       0     0.01      0.01
note: cached input 0: no cache counter or match rate for those days, so 'est' is an upper bound
"""
    status, help_text, _ = captured(["usage", "--help"])
    assert status == 0
    for option in ("-d", "--days", "-p", "--project", "-a", "--account", "-m", "--deployment",
                   "-s", "--subscription", "--daily", "--price"):
        assert option in help_text
    status, _, err = captured(["usage", "-d", "0"])
    assert status == 2 and "--days must be 1-93" in err


class FixtureHost:
    """A host with two marketplaces and an isolated proc tree. All CLI calls go through runner."""
    def __init__(self, root):
        self.root = root
        self.proc = root / "proc"
        self.proc.mkdir()
        self.a1, self.a2, self.a3 = (root / name for name in ("first", "second account", "third"))
        for folder in (self.a1, self.a2, self.a3):
            folder.mkdir()
        self.path = root / "config" / "gitmunk" / "dev-skills.json"
        self.path.parent.mkdir(parents=True)
        self.settings = {"accounts": [str(self.a1), str(self.a2), str(self.a3)],
                         "dev-batch": {"accounts": [str(self.a1), str(self.a2)]}}
        self.path.write_text(json.dumps(self.settings))
        self.home = root / "codex"
        self.home.mkdir()
        (self.home / "config.toml").write_text('[plugins."dev-skills@gitmunk"]\nenabled = true')
        self.cached = self.home / "plugins/cache/gitmunk/dev-skills/0.10.23"
        self.claude = self.a1 / "plugins/cache/gitmunk-beta/dev-skills/0.10.23"
        for plugin in (self.claude, self.cached):
            (plugin / "scripts").mkdir(parents=True)
            (plugin / "scripts/settings.mjs").touch()
            (plugin / BATCH_HELPER).parent.mkdir(parents=True)
            (plugin / BATCH_HELPER).touch()
        self.helper = str(self.claude / BATCH_HELPER)
        (self.cached / "package.json").write_text('{"dependencies":{"example":"1"}}')
        (self.cached / "node_modules").mkdir()
        skills = {"id": "dev-skills@gitmunk-beta", "version": "0.10.23", "scope": "user",
                  "enabled": True, "installPath": str(self.claude)}
        hooks = {**skills, "id": "dev-hooks@gitmunk-beta"}
        self.entries = {self.a1: [skills, hooks], self.a2: [dict(skills), {**hooks, "enabled": False}], self.a3: []}
        (self.a1 / "plugins/installed_plugins.json").write_text(json.dumps({"version": 2, "plugins": {skills["id"]: [skills]}}))
        self.auth = {self.a1: {"loggedIn": True}, self.a2: {"loggedIn": True, "apiProvider": "foundry"},
                     self.a3: {"loggedIn": False}}
        self.usage_age(1)
        self.status_line(self.a2)
        self.env = {"CLAUDE_CONFIG_DIR": str(self.a1), "CODEX_HOME": str(self.home), "DEV_SKILLS_CONFIG": str(self.path),
                    "XDG_CONFIG_HOME": str(self.path.parents[1])}
        self.batches = []
        self.ask = (0, '{"changes":[]}', "")
        self.calls = []
        self.actions = []
        self.fail = None
        self.new_cache = False

    def status_line(self, folder, script="dev-batch-statusline.mjs"):
        command = f'node "{folder}/{script}"'
        (folder / "settings.json").write_text(json.dumps({"statusLine": {"type": "command", "command": command}}))

    def usage_age(self, hours):
        (self.a1 / "dev-batch-usage.json").write_text(json.dumps({"at": (time.time() - 3600 * hours) * 1000}))

    def process(self, pid, command, parent=1, name="node"):
        folder = self.proc / str(pid)
        folder.mkdir(exist_ok=True)
        (folder / "cmdline").write_bytes(os.fsencode("\0".join(command) + "\0"))
        (folder / "stat").write_text(f"{pid} ({name}) S {parent} 0 0 0")
        (folder / "comm").write_text(name + "\n")

    def loop(self, version):
        batch = str(self.root / "batch")
        source = "https://github.com/example-org/example-repo/issues/1"
        self.batches = [{"dir": batch, "source": source, "loop": {"state": "running", "pid": 31}}]
        script = self.root / "dev-skills" / version / BATCH_HELPER
        self.process(31, ["node", str(script), "run", "--batch", batch])
        return batch

    def runner(self, cmd, env=None, cwd=None, **kwargs):
        self.calls.append(list(cmd))
        folder = Path((env or {}).get("CLAUDE_CONFIG_DIR", self.a1))
        if cmd == ["claude", "plugin", "list", "--json"]:
            return 0, json.dumps(self.entries[folder]), ""
        if cmd == ["claude", "auth", "status", "--json"]:
            return 0, json.dumps(self.auth[folder]), ""
        if cmd in (["claude", "--version"], ["codex", "--version"], ["codex", "login", "status"]):
            return 0, "OK", ""
        if cmd[:3] == ["node", "--input-type=module", "-e"]:
            assert any((d / "scripts/settings.mjs").as_uri() in cmd[3] for d in (self.claude, self.cached))
            path = Path((env or {}).get("DEV_SKILLS_CONFIG", os.environ.get("DEV_SKILLS_CONFIG", self.path)))
            return (0, path.read_text(), "") if path.is_file() else (2, "", f"{path}: missing settings")
        if cmd == ["node", self.helper, "coordinators"]:
            return 0, json.dumps({"batches": self.batches}), ""
        if cmd[:4] in (["node", self.helper, "ask", "config"], ["node", str(self.cached / BATCH_HELPER), "ask", "config"]):
            return self.ask
        self.actions.append((list(cmd), env, cwd))
        if self.new_cache and cmd == ["codex", "plugin", "marketplace", "upgrade", "gitmunk"]:
            (self.cached.parent / "0.11.0").mkdir()
        return (17, "", "fixture failure") if (cmd, folder) == self.fail else (0, "", "")

    def snapshot(self):
        return {path: path.read_bytes() if path.is_file() else None for path in self.root.rglob("*")}

    def invoke(self, *args, status=0, readonly=True):
        before = self.snapshot()
        self.calls.clear()
        self.actions.clear()
        code, out, err = captured(list(args))
        assert code == status, (args, code, out, err)
        if readonly:
            assert not self.actions, self.actions
            assert self.snapshot() == before, args
        if not args or args[0] in ("check", "-n"):
            allowed = {("claude", "--version"), ("claude", "auth", "status", "--json"), ("claude", "plugin", "list", "--json"),
                       ("codex", "--version"), ("codex", "login", "status"), ("node", self.helper, "coordinators")}
            assert all(tuple(cmd) in allowed or cmd[:3] == ["node", "--input-type=module", "-e"] for cmd in self.calls)
        return out, err


def self_test_host_check(h):
    from unittest.mock import patch

    h.batches.append({"dir": str(h.root / "unfinished"), "loop": {"state": "stopped"}})
    clean, _ = h.invoke("check", "-n")
    assert "0 problem(s)" in clean and clean == h.invoke("-n")[0] == h.invoke()[0]
    assert "\nCodex profiles\n    checking profiles named in dev-skills.json" in clean
    h.entries[h.a2][0]["version"] = "0.10.24"
    out, _ = h.invoke("check", "-n", status=1)
    assert "1 problem(s)" in out and "versions differ: A1 0.10.23, A2 0.10.24, Codex 0.10.23" in out
    batch = h.loop("0.10.23")
    old_helper = f"{batch} (loop PID 31): helper 0.10.23 is older than installed dev-skills 0.10.24"
    assert old_helper in h.invoke("check", "-n", status=1)[0]
    with patch.dict(h.entries[h.a2][0], enabled=False):
        out, _ = h.invoke("check", "-n", status=1)
        assert old_helper in out and "versions differ: A1 0.10.23, A2 0.10.24, Codex 0.10.23" in out
        del h.entries[h.a2][0]["version"]
        assert "0 problem(s)" in h.invoke("check", "-n")[0]
    h.loop("0.10.24")
    assert "1 problem(s)" in h.invoke("check", "-n", status=1)[0]
    h.entries[h.a2][0]["version"] = "0.10.23"
    h.loop("unknown")
    out, _ = h.invoke("check", "-n")
    assert "cannot determine helper version" in out and "0 problem(s)" in out
    h.batches.clear()

    (h.a1 / "dev-batch-usage.json").unlink()
    out, _ = h.invoke("check", "-n", status=1)
    assert str(h.a1 / "dev-batch-usage.json") in out and "1 problem(s)" in out
    with patch.dict(h.auth[h.a1], loggedIn=False):
        assert "dev-batch-usage.json" not in h.invoke("check", "-n", status=1)[0]
    h.usage_age(25)
    assert "older than 24 hours" in h.invoke("check", "-n", status=1)[0]
    h.usage_age(1)
    assert "0 problem(s)" in h.invoke("check", "-n")[0]  # A2 is metered and has no usage file.
    h.process(42, ["node", h.helper, "wait", "--batch", batch])
    assert "orphaned batch.mjs wait (PID 42, parent 1)" in h.invoke("check", "-n", status=1)[0]
    h.process(42, ["node", h.helper, "wait", "--batch", batch], parent=40)
    h.process(40, ["systemd", "--user"], name="systemd")
    assert "orphaned batch.mjs wait (PID 42, parent 40)" in h.invoke("check", "-n", status=1)[0]
    h.process(40, ["bash"], name="bash")
    assert "0 problem(s)" in h.invoke("check", "-n")[0]
    with patch(f"{__name__}.PROC", h.root / "no-proc"):
        out, _ = h.invoke("check", "-n")
        assert "Loop helper check skipped" in out and "Orphaned wait check skipped" in out
        assert ["node", h.helper, "coordinators"] not in h.calls


def self_test_upgrade(h):
    market = ["claude", "plugin", "marketplace", "update", "gitmunk-beta"]
    update = ["claude", "plugin", "update"]
    skills = [*update, "dev-skills@gitmunk-beta", "--scope", "user"]
    hooks = [*update, "dev-hooks@gitmunk-beta", "--scope", "user"]
    codex = ["codex", "plugin", "marketplace", "upgrade", "gitmunk"]
    npm = ["npm", "ci", "--prefix"]
    a1, a2 = ({"CLAUDE_CONFIG_DIR": str(d)} for d in (h.a1, h.a2))
    expected = [(market, a1, None), (skills, a1, None), (hooks, a1, None), (market, a2, None), (skills, a2, None),
                (codex, None, None), ([*npm, str(h.cached)], None, None)]
    h.entries[h.a2][0]["version"] = "0.10.24"
    batch = h.loop("0.10.23")
    stop = shlex.join(["node", h.helper, "stop", "--batch", batch])
    takeover = "/dev-skills:dev-batch takeover src=" + h.batches[0]["source"]
    out, _ = h.invoke("upgrade")
    commands = ["CLAUDE_CONFIG_DIR=" + shlex.quote(env["CLAUDE_CONFIG_DIR"]) + " " + shlex.join(cmd)
                if env else shlex.join(cmd) for cmd, env, _ in expected]
    assert out.splitlines()[:len(expected)] == commands
    assert stop in out and takeover in out and str(h.a3) not in out
    h.entries[h.a2][0]["enabled"] = False
    (h.home / "config.toml").write_text('[plugins."dev-skills@gitmunk"]\nenabled = false')
    assert h.invoke("upgrade")[0] == out
    h.new_cache = True
    out, _ = h.invoke("upgrade", "--apply", readonly=False)
    newest = h.cached.parent / "0.11.0"
    assert h.actions == expected[:-1] + [([*npm, str(newest)], None, None)], h.actions
    assert out.count(OK) == len(expected) and out.count("(exit 0)") == len(expected)
    assert stop in out and takeover in out
    assert "older than installed dev-skills 0.11.0" in out
    manifest = newest / "package.json"
    manifest.write_text("{}")
    out, _ = h.invoke("upgrade")
    assert "older than installed dev-skills 0.11.0" in out and shlex.join(npm) not in out
    manifest.unlink()
    newest.rmdir()
    h.new_cache = False
    h.fail = market, h.a1
    out, _ = h.invoke("upgrade", "--apply", status=1, readonly=False)
    assert f"{BAD} {commands[0]} (exit 17)" in out and out.count("(exit 0)") == len(expected) - 1 and h.actions == expected
    h.fail = None
    project = str(h.root / "project")
    h.entries[h.a1][1].update(scope="project", projectPath=project)
    h.invoke("upgrade", "--apply", readonly=False)
    assert h.actions[2] == ([*update, "dev-hooks@gitmunk-beta", "--scope", "project"], a1, project)


def self_test_fix(h):
    from unittest.mock import patch

    h.entries[h.a2][0]["version"] = "0.10.24"
    h.loop("0.10.23")
    h.usage_age(25)
    h.process(42, ["node", h.helper, "wait"])
    (h.cached / "node_modules").rmdir()
    npm = (["npm", "ci", "--prefix", str(h.cached)], None, None)
    setup = (["node", h.helper, "setup", "--acct", "A1", "--apply"], {"DEV_SKILLS_CONFIG": str(h.path)}, None)
    expected = [npm, setup]
    plan, _ = h.invoke("fix")
    assert plan.splitlines() == [shlex.join(npm[0]), "DEV_SKILLS_CONFIG=" + shlex.quote(str(h.path)) + " " + shlex.join(setup[0])]
    out, _ = h.invoke("fix", "--apply", readonly=False)
    assert h.actions == expected and out.count(OK) == 2 and out.count("(exit 0)") == 2
    with patch.dict(os.environ, {"DEV_BATCH_ACCOUNTS": str(h.a3)}):
        h.invoke("fix", "--apply", readonly=False)
        assert h.actions[1] == (setup[0], {**setup[1], "DEV_BATCH_ACCOUNTS": ""}, None)
    alias_path = h.a1 / "settings.json"
    alias_path.symlink_to(h.path)
    out, _ = h.invoke("fix", "--apply", readonly=False, status=1)
    assert "overwrite the selected dev-skills settings file" in out and h.actions == [npm]
    alias_path.unlink()
    h.path.unlink()
    out, _ = h.invoke("fix", "--apply", readonly=False, status=1)
    assert "cannot load account pool" in out and h.actions == [npm]
    h.path.write_text(json.dumps(h.settings))
    (h.cached / "node_modules").mkdir()
    h.status_line(h.a1)
    assert h.invoke("fix", "--apply") == ("Nothing needs fixing.\n", "")
    (h.cached / "node_modules").rmdir()
    (h.cached / "package.json").write_text("{}")
    h.status_line(h.a1, "custom-status.mjs")
    h.invoke("fix", "--apply", readonly=False)
    assert h.actions == [setup]
    alias_path.write_text('{"statusLine": ')
    for args in (("check", "-n"), ("fix",)):
        _, err = h.invoke(*args, status=1)
        assert f"{alias_path}: Expecting value" in err


def self_test_use(h):
    from contextlib import chdir
    from unittest.mock import patch

    # Both selectors need shell quoting. Use an independent file for the explicit selection.
    selected = h.root / "user's settings.json"
    selected.write_text(json.dumps({"accounts": [{"alias": "~work", "dir": str(h.a1)}, str(h.a2)]}))
    export = f"export CLAUDE_CONFIG_DIR={shlex.quote(str(h.a2))}\n"
    def exports(path):
        return export + "export DEV_SKILLS_CONFIG=" + shlex.quote(str(path)) + "\n"

    out, err = h.invoke("use", "A2", "--config", str(selected))
    assert (out, err) == (exports(selected), "")
    evaluated = subprocess.check_output(["bash", "-c", 'eval "$1" && printf "%s\\0%s" "$CLAUDE_CONFIG_DIR" "$DEV_SKILLS_CONFIG"',
                                         "bash", out])
    assert evaluated.split(b"\0") == [os.fsencode(h.a2), os.fsencode(selected)]
    assert h.invoke("use", str(h.a2), "--config", str(selected))[0] == out
    assert h.invoke("use", "~work", "--config", str(selected)) == h.invoke("use", str(h.a1), "--config", str(selected))
    unusual = h.root / "user's\nsettings.json"
    unusual.touch()
    out, _ = h.invoke("use", str(h.a2), "--config", str(unusual))
    assert len(out.splitlines()) == 2
    assert subprocess.check_output(["bash", "-c", 'eval "$1" && printf %s "$DEV_SKILLS_CONFIG"', "bash", out]) == os.fsencode(unusual)
    (h.a2 / "A2").symlink_to(h.a1, target_is_directory=True)
    with chdir(h.a2), patch.dict(os.environ, HOME=str(h.a2)):
        for account in ("A2", ".", "~"):
            assert h.invoke("use", account) == (exports(h.path), "")
        assert h.invoke("use", "./A2") == h.invoke("use", str(h.a1))
    with chdir(h.a1 / "plugins"):
        assert h.invoke("use", "..") == h.invoke("use", str(h.a1))
    with chdir(h.root):
        out, err = h.invoke("use", h.a2.name, status=1)
        assert not out and "unknown Claude account" in err
    with patch.dict(os.environ):
        del os.environ["DEV_SKILLS_CONFIG"]
        assert h.invoke("use", "A2")[0] == exports(h.path)
    for args, reason in (([""], "expected a Claude account"), (["no-such-alias"], "unknown Claude account"),
                         ([str(h.root / "missing")], "folder does not exist"),
                         (["A3"], "not logged in"), (["A2", "--config", str(h.root / "missing")], "settings file does not exist")):
        out, err = h.invoke("use", *args, status=1)
        assert out == "" and reason in err
    script = str(Path(__file__).resolve()).replace("'", "'\"'\"'")
    function = "gmu() {\n" + f'  eval "$(python3 \'{script}\' use "$@")"' + "\n}"
    assert function in h.invoke("--help")[0] and function in h.invoke("use", "--help")[0]


def self_test_diff(h):
    batch = h.root / "batch"
    relative = os.path.relpath(h.path)
    args = ["config-diff", os.path.relpath(batch), relative]
    command = ["node", h.helper, "ask", "config", "--batch", str(batch), "from=" + str(h.path)]
    changes = [{"key": "merge", "saved": "off", "value": "auto", "source": "file"},
               {"key": "impl", "saved": "codex", "value": "claude", "source": "shared"}]
    h.ask = 0, json.dumps({"changes": changes}), ""
    out, _ = h.invoke(*args)
    assert h.calls == [command]
    path_arg = f'"{h.path}"' if " " in str(h.path) else str(h.path)
    assert out.splitlines() == ['merge: "off" -> "auto" (file)', 'impl: "codex" -> "claude" (shared)',
                                "/dev-batch config from=" + path_arg]
    spaced = h.root / "proposed settings.json"
    spaced.write_text("{}")
    out, _ = h.invoke("config-diff", str(batch), str(spaced))
    assert h.calls == [[*command[:-1], "from=" + str(spaced)]]
    assert out.splitlines()[-1] == f'/dev-batch config from="{spaced}"'
    h.ask = 0, '{"changes":[]}', ""
    assert h.invoke(*args) == ("Nothing would change.\n", "") and h.calls == [command]
    for code in (1, 2):
        h.ask = code, '{"error":"invalid config"}', ""
        out, err = h.invoke(*args, status=1)
        assert "invalid config" in err and not out and h.calls == [command]
    (h.claude / BATCH_HELPER).unlink()
    h.ask = 0, '{"changes":[]}', ""
    assert h.invoke(*args)[0] == "Nothing would change.\n"
    assert h.calls == [[command[0], str(h.cached / BATCH_HELPER), *command[2:]]]


def self_test():
    from unittest.mock import patch
    with tempfile.TemporaryDirectory() as directory:
        with patch(f"{__name__}.PROC", Path(directory) / "no-proc"):
            self_test_check()
    self_test_usage()
    self_test_usage_cli()
    for test in (self_test_host_check, self_test_upgrade, self_test_fix, self_test_use, self_test_diff):
        with tempfile.TemporaryDirectory() as directory:
            h = FixtureHost(Path(directory))
            with patch.dict(os.environ, h.env, clear=True), patch(f"{__name__}.PROC", h.proc), \
                    patch(f"{__name__}.run", side_effect=h.runner):
                test(h)
    print("self-test OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
