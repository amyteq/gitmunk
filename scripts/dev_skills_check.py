#!/usr/bin/env python3
"""Show and check the agent setup that gitmunk dev-skills uses on this host.

- Claude: the active account (CLAUDE_CONFIG_DIR), its login and dev-skills version, and every account
  in the settings file's pool.
- Codex: CLI version, login, dev-skills version and npm dependencies, and each Codex profile named
  by the dev-batch or dev-review-pr file settings: its location, provider and API-key variable status.
- The dev-skills settings file (DEV_SKILLS_CONFIG or ~/.config/gitmunk/dev-skills.json), checked by the
  installed plugin's own reader for both agents.
- Optionally one small Azure call per API-key profile, after `Run a quick azure test [Y/n]?`.

Read-only apart from that call. Exit 1 when a check fails. Needs Python 3.11+, node, claude and codex.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import tomllib
from pathlib import Path

PROBLEMS, WARNINGS = [], []
OK, BAD, WARN = "✅", "⛔", "⚠️ "
PROFILE_ROLES = {"dev-batch": ("coordinator", "impl", "fixer", "reviewer"), "dev-review-pr": ("reviewer", "fixer")}
# shortcut: keep the allowed provider keys in sync with launch-phase.mjs and codex-worker.py.
PROVIDER_SETTINGS = {"name", "base_url", "env_key", "env_key_instructions", "wire_api", "query_params", "env_http_headers",
                     "requires_openai_auth", "request_max_retries", "stream_max_retries", "stream_idle_timeout_ms"}


def run(cmd, env=None, timeout=60):
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, env={**os.environ, **(env or {})})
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


def settings_path():
    raw = os.environ.get("DEV_SKILLS_CONFIG")
    # Absolute with links kept, as the helpers name the selected file: a dangling link is named, not its target.
    absolute = lambda path: Path(os.path.abspath(os.path.expanduser(path))) if path else None
    if raw is not None:
        return absolute(raw), "DEV_SKILLS_CONFIG"
    base = os.environ.get("XDG_CONFIG_HOME") or "~/.config"
    return absolute(f"{base}/gitmunk/dev-skills.json"), "default"


def read_settings(plugin_dir, path):
    """The plugin's own reader: (settings, error). Older plugins that cannot read the file report it."""
    if path is None:
        return {}, None
    reader = Path(plugin_dir) / "scripts" / "settings.mjs"
    if not reader.is_file():
        return None, f"no settings reader in {plugin_dir}"
    code = f"import({json.dumps(reader.as_uri())}).then(m => console.log(JSON.stringify(m.readSettings())))" \
           ".catch(e => { console.error(e.message); process.exit(2); })"
    # This shell's selector as set: a discovered default passed as DEV_SKILLS_CONFIG would be explicit and stop the reader.
    rc, out, err = run(["node", "--input-type=module", "-e", code])
    return (json.loads(out), None) if rc == 0 else (None, err or out or f"exit {rc}")


def claude_plugin(config_dir):
    """(version, install path, where) of the dev-skills copy Claude Code loads in this directory."""
    rc, out, err = run(["claude", "plugin", "list", "--json"], env={"CLAUDE_CONFIG_DIR": str(config_dir)})
    if rc:
        return None, None, err or "claude plugin list failed"
    cwd, best = Path.cwd(), None
    for entry in json.loads(out or "[]"):
        if not entry.get("id", "").startswith("dev-skills@") or not entry.get("enabled"):
            continue
        project = entry.get("projectPath")
        if project and not (cwd == Path(project) or Path(project) in cwd.parents):
            continue
        rank = len(project) if project else 0  # the most specific scope wins
        if best is None or rank > best[0]:
            best = (rank, entry)
    if not best:
        return None, None, "dev-skills is not installed or not enabled"
    e = best[1]
    return e["version"], e["installPath"], f"{e['id']}, {e['scope']} scope"


def claude_account(alias, config_dir, active):
    mark = "▶" if active else " "
    rc, out, _ = run(["claude", "auth", "status", "--json"], env={"CLAUDE_CONFIG_DIR": str(config_dir)})
    auth = json.loads(out) if rc == 0 and out.startswith("{") else {}
    version, path, where = claude_plugin(config_dir)
    login = (f"{auth.get('subscriptionType', '?')}, {auth.get('apiProvider', '?')}, login until "
             f"{auth.get('loginExpiresAt', '?')[:10]}") if auth.get("loggedIn") else "not logged in"
    print(f"  {mark} {alias or '-':4} {config_dir}  {login}  dev-skills {version or '-'} ({where})")
    if not auth.get("loggedIn"):
        (problem if active else warn)(f"{alias or config_dir}: not logged in (claude auth login)")
    if not version:
        (problem if active else warn)(f"{alias or config_dir}: {where}")
    return path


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
    with tempfile.TemporaryDirectory() as scratch:
        last = Path(scratch) / "last.txt"
        started = time.monotonic()
        rc, out, err = run([*cmd, "-o", str(last), "Reply with exactly: OK"], timeout=180)
        reply = last.read_text().strip() if last.is_file() else ""
    usage = {}
    for line in out.splitlines():
        if '"turn.completed"' in line:
            usage = json.loads(line).get("usage", {})
    seconds = time.monotonic() - started
    if rc == 0 and "OK" in reply:
        print(f"    {OK} {profile['name']}: replied {reply!r} in {seconds:.0f}s; tokens in {usage.get('input_tokens', '?')} "
              f"(cached {usage.get('cached_input_tokens', '?')}), out {usage.get('output_tokens', '?')}")
    else:
        detail = (err or out).strip().splitlines()[-3:]
        problem(f"{profile['name']}: Azure test failed (exit {rc}): {' | '.join(detail) or reply or 'no reply'}")


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("-y", "--yes", action="store_true", help="run the Azure test without asking")
    p.add_argument("-n", "--no-test", action="store_true", help="skip the Azure test")
    p.add_argument("--self-test", action="store_true", help=argparse.SUPPRESS)
    args = p.parse_args()
    if args.self_test:
        return self_test()

    path, source = settings_path()
    print(f"dev-skills settings: {path or 'discovery disabled'} ({source})")
    try:
        path and path.stat()
    except FileNotFoundError:
        if source == "default":
            warn("the file does not exist: every skill uses its defaults")
        else:
            problem(f"{path}: DEV_SKILLS_CONFIG names a settings file that does not exist")
    except OSError:
        pass  # ENOTDIR and other read errors stop the helpers too; the plugin readers below report them

    # Claude
    active_dir = expand(os.environ.get("CLAUDE_CONFIG_DIR") or "~/.claude")
    print(f"\nClaude Code ({run(['claude', '--version'])[1] or 'not found'}), active account CLAUDE_CONFIG_DIR={active_dir}")
    _, claude_dir, where = claude_plugin(active_dir)
    settings, error = read_settings(claude_dir, path) if claude_dir else (None, where)
    if error:
        problem(f"settings via Claude's dev-skills: {error}")
    claude_settings = active_dir / "settings.json"
    if claude_settings.is_file():
        pinned = json.loads(claude_settings.read_text()).get("env", {}).get("DEV_SKILLS_CONFIG")
        if pinned is not None and expand(pinned) != expand(path):
            warn(f"{claude_settings} env.DEV_SKILLS_CONFIG={pinned!r} overrides this shell's value inside Claude sessions")
    named = lambda pool: [(a.get("alias", f"A{i + 1}"), expand(a["dir"])) if isinstance(a, dict) else (f"A{i + 1}", expand(a))
                          for i, a in enumerate(pool or [])]
    declared = named((settings or {}).get("accounts"))
    batch_pool = named((settings or {}).get("dev-batch", {}).get("accounts"))
    accounts = declared + [a for a in batch_pool if a[1] not in {d for _, d in declared}]
    if active_dir not in {d for _, d in accounts}:
        accounts.insert(0, ("-", active_dir))
    for alias, folder in accounts:
        claude_account(alias, folder, folder == active_dir)
    if batch_pool:
        print(f"    dev-batch pool: {', '.join(alias for alias, _ in batch_pool)} (dev-batch.accounts)")

    # Codex
    codex_home = expand(os.environ.get("CODEX_HOME") or "~/.codex")
    version_lines = run(["codex", "--version"])[1].splitlines()
    print(f"\nCodex ({version_lines[-1] if version_lines else 'not found'}, home {codex_home})")
    rc, out, err = run(["codex", "login", "status"])
    login = [line for line in (out + "\n" + err).splitlines() if line.strip() and "WARNING" not in line]
    print(f"    login: {login[-1] if login else '?'}")
    base_file = codex_home / "config.toml"
    base = tomllib.loads(base_file.read_text()) if base_file.is_file() else {}
    # `codex plugin list` also fetches the remote catalog (minutes); config.toml and the cache answer offline.
    # shortcut: the newest cached version is taken as the loaded one; check `codex plugin list` if they differ.
    enabled = {k.split("@", 1)[1]: v.get("enabled", True) for k, v in base.get("plugins", {}).items() if k.startswith("dev-skills@")}
    launcher_reads_files = False
    codex_settings = None
    versions = sorted((tuple(int(n) for n in d.name.split(".")), market, d)
                      for market in enabled for d in (codex_home / "plugins" / "cache" / market / "dev-skills").glob("*")
                      if re.fullmatch(r"\d+\.\d+\.\d+", d.name))
    if not versions:
        problem("Codex: dev-skills is not installed (codex plugin add dev-skills@gitmunk)")
    else:
        _, market, plugin = versions[-1]
        print(f"    dev-skills {plugin.name} (dev-skills@{market}, {'enabled' if enabled[market] else 'disabled'})")
        if not enabled[market]:
            problem("Codex: dev-skills is not enabled")
        if json.loads((plugin / "package.json").read_text()).get("dependencies") and not (plugin / "node_modules").is_dir():
            problem(f"Codex: npm dependencies missing; run: npm ci --prefix {plugin}")
        launcher = plugin / "skills" / "dev-review-pr" / "scripts" / "launch-phase.mjs"
        launcher_reads_files = (plugin / "scripts/codex-profiles.mjs").is_file() or (
            launcher.is_file() and ".config.toml" in launcher.read_text())
        codex_settings, error = read_settings(plugin, path)
        if error:
            problem(f"settings via Codex's dev-skills: {error}")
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


def self_test():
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

    with tempfile.TemporaryDirectory() as scratch, patch.dict(os.environ, {"XDG_CONFIG_HOME": scratch}):
        os.environ.pop("DEV_SKILLS_CONFIG", None)  # this checkout's reader, selector unset: a missing default file is empty
        assert read_settings(Path(__file__).resolve().parents[1] / "plugins/dev-skills", settings_path()[0]) == ({}, None)

    with tempfile.TemporaryDirectory() as scratch, patch.dict(os.environ, {
            "DEV_SKILLS_CONFIG": "", "CODEX_HOME": scratch, "CLAUDE_CONFIG_DIR": scratch}, clear=True), \
            patch(f"{__name__}.run", return_value=(0, "", "")), patch(f"{__name__}.problem") as issue, \
            patch(f"{__name__}.warn") as warning, patch("builtins.print") as output, patch.object(sys, "argv", ["check", "-n"]):
        path, source = settings_path()
        assert (path, source) == (None, "DEV_SKILLS_CONFIG") and read_settings(scratch, path) == ({}, None)
        local = Path(scratch) / "settings.json"
        local.write_text('{"env": {"DEV_SKILLS_CONFIG": ""}}')
        main()
        output.assert_any_call("dev-skills settings: discovery disabled (DEV_SKILLS_CONFIG)")
        warning.assert_not_called()
        del os.environ["DEV_SKILLS_CONFIG"]
        os.environ["XDG_CONFIG_HOME"] = scratch
        assert settings_path() == (Path(scratch) / "gitmunk" / "dev-skills.json", "default")
        selected = Path(scratch) / "missing.json"
        selected.symlink_to("retired.json")  # dangling: named as selected, as the helpers do
        os.environ["DEV_SKILLS_CONFIG"] = str(selected)
        assert settings_path() == (selected, "DEV_SKILLS_CONFIG")
        assert read_settings(scratch, selected) == (None, f"no settings reader in {scratch}")
        local.write_text(json.dumps({"env": {"DEV_SKILLS_CONFIG": str(selected)}}))
        with patch(f"{__name__}.claude_plugin", return_value=("1.0", scratch, "test")), \
                patch(f"{__name__}.read_settings", return_value=({}, None)) as reader:
            main()
            issue.assert_any_call(f"{selected}: DEV_SKILLS_CONFIG names a settings file that does not exist")
            warning.assert_not_called()  # no defaults promise, and the same pinned selector overrides nothing
            del os.environ["DEV_SKILLS_CONFIG"]
            issue.reset_mock()
            main()  # a missing default file: only the warning, and the reader still runs
            reader.assert_called_with(scratch, settings_path()[0])
            Path(scratch, "gitmunk").touch()  # a file in place of the folder is not missing: the readers report ENOTDIR
            main()
        defaults = "the file does not exist: every skill uses its defaults"
        assert [c.args[0] for c in warning.call_args_list].count(defaults) == 1 and "names a settings file" not in str(issue.call_args_list)
        warning.assert_any_call(f"{local} env.DEV_SKILLS_CONFIG={str(selected)!r} overrides this shell's value inside Claude sessions")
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
        with patch(f"{__name__}.read_settings", return_value=(routes, None)) as reading, \
                patch(f"{__name__}.check_profile", return_value=None) as checked:
            for source_file, content, reads_files in ((plugin / "package.json", "{}", False), (launcher, ".config.toml", True),
                                                       (launcher, "import { loadCodexProfile }", False), (reader, "", True)):
                source_file.write_text(content)
                checked.reset_mock()
                assert main() == 0
                assert [(c.args[0], c.args[3], c.kwargs["review_phase"], c.kwargs["impl_phase"]) for c in checked.call_args_list] == [
                    (name, reads_files, name not in ("coord", "build"), name in ("build", "batch"))
                    for name in ("coord", "build", "batch", "chatgpt", "azure", "standalone")]
                assert reading.call_args.args[1] == settings_path()[0]  # the Codex reader runs for the discovered default too
            output.assert_any_call("    roles in Codex: dev-batch.coordinator=coord, dev-batch.impl=['build', 'batch'], "
                                   "dev-batch.fixer=['batch'], dev-batch.reviewer=['chatgpt', 'azure'], "
                                   "dev-review-pr.reviewer=['azure', 'standalone'], "
                                   "dev-review-pr.fixer=default")
            routes[pr]["fixer_profile"] = ["none"]
            checked.reset_mock()
            assert main() == 0
            assert checked.call_args.args[0] == "none" and checked.call_args.kwargs["review_phase"] is True
    print("self-test OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
