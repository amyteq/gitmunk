"""Start one detached Codex attempt. Its parent owns the process group and records its exit."""
import json
import os
import re
import selectors
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import tomllib
from datetime import datetime, timezone
from pathlib import Path


def now():
    return datetime.now(timezone.utc).isoformat()


def toml(value):
    if isinstance(value, dict):
        return "{" + ", ".join(f"{json.dumps(k)}={toml(v)}" for k, v in value.items()) + "}"
    return json.dumps(value)


def config(path):
    with path.open("rb") as source:
        return tomllib.load(source)


def overlay(base, profile):
    merged = dict(base)
    for key, value in profile.items():
        merged[key] = overlay(base[key], value) if isinstance(base.get(key), dict) and isinstance(value, dict) else value
    return merged


def project_policy(worktree):
    path = Path(worktree) / ".codex" / "config.toml"
    if path.parent.is_symlink() or path.is_symlink() or (path.exists() and not path.is_file()):
        raise ValueError("unsupported linked or non-regular project config")
    project = config(path) if path.exists() else {}
    workspace = project.get("sandbox_workspace_write", {})
    if (set(project) - {"approval_policy", "approvals_reviewer", "sandbox_mode", "sandbox_workspace_write"}
            or project.get("approval_policy", "never") not in ("never", "on-request")
            or project.get("approvals_reviewer", "auto_review") != "auto_review"
            or project.get("sandbox_mode", "workspace-write") != "workspace-write"
            or not isinstance(workspace, dict) or set(workspace) - {"network_access"}
            or type(workspace.get("network_access", False)) is not bool):
        raise ValueError("the project config has unsupported tool or permission settings")
    return project


def arguments(request, attempt, executable, project):
    if request["mcp"] != "none":
        raise ValueError("Codex implementation requires mcp=none")
    home = Path(os.environ.get("CODEX_HOME", Path.home() / ".codex"))
    base = config(home / "config.toml") if (home / "config.toml").exists() else {}
    name = attempt["profile"] or base.get("profile")
    profile = {}
    if name is not None:
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", name):
            raise ValueError("invalid Codex profile name")
        file = home / f"{name}.config.toml"
        profile = config(file) if file.is_file() else base.get("profiles", {}).get(name)
        if not isinstance(profile, dict):
            raise ValueError(f"missing Codex profile {name}")
    host_policy = base.get("default_permissions")
    if attempt["profile"]:
        if isinstance(host_policy, str):
            del base["default_permissions"]
        for key in ("writable_roots", "network_access"):
            base.get("sandbox_workspace_write", {}).pop(key, None)
    cfg = overlay(base, profile)
    mode = cfg.get("sandbox_mode", "workspace-write")
    if mode != "workspace-write" or cfg.get("default_permissions"):
        raise ValueError("Codex implementation needs a writable bounded workspace")
    if cfg.get("approval_policy", "never") not in ("never", "on-request", "untrusted", "on-failure"):
        raise ValueError("unsupported unattended approval policy")
    # Pass only route settings. Loading the original config would also start its MCP servers and hooks.
    route = {"model", "model_provider", "model_reasoning_effort", "model_verbosity", "cli_auth_credentials_store"}
    sizing = {"model_auto_compact_token_limit", "model_context_window"}
    supported = route | sizing | {"model_providers", "sandbox_mode", "sandbox_workspace_write", "approval_policy", "shell_environment_policy"}
    if set(profile) - supported:
        raise ValueError("the selected Codex profile has unsupported tool or permission settings")
    settings = {k: cfg[k] for k in route if k in cfg}
    if request.get("model"):
        settings["model"] = request["model"]
    if request.get("effort"):
        settings["model_reasoning_effort"] = request["effort"]
    provider = cfg.get("model_provider")
    providers = cfg.get("model_providers", {})
    if provider in providers:
        definition = providers[provider]
        allowed = {"name", "base_url", "wire_api", "requires_openai_auth", "env_key", "env_http_headers",
                   "query_params", "request_max_retries", "stream_max_retries", "stream_idle_timeout_ms"}
        if not re.fullmatch(r"[A-Za-z0-9_-]+", provider) or set(definition) - allowed:
            raise ValueError("unsupported Codex provider definition")
        settings[f"model_providers.{provider}"] = definition
    workspace = cfg.get("sandbox_workspace_write", {})
    if workspace.get("writable_roots") or set(workspace) - {"writable_roots", "network_access", "exclude_tmpdir_env_var", "exclude_slash_tmp"}:
        raise ValueError("Codex implementation cannot grant filesystem access outside the worktree")
    network_access = workspace.get("network_access", False)
    if type(network_access) is not bool:
        raise ValueError("invalid worker network_access setting")
    if network_access and host_policy:
        raise ValueError("Codex profile network access conflicts with the host's named permissions policy")
    bounds = {"sandbox_mode": mode, "approval_policy": "never", "sandbox_workspace_write.exclude_slash_tmp": True,
              "sandbox_workspace_write.exclude_tmpdir_env_var": True,
              "sandbox_workspace_write.network_access": network_access and project.get("sandbox_workspace_write", {}).get("network_access", True)}
    if "approvals_reviewer" in project:
        bounds["approvals_reviewer"] = project["approvals_reviewer"]
    if "shell_environment_policy" in cfg:
        if cfg["shell_environment_policy"].get("set"):
            raise ValueError("cannot pass literal shell environment values on the Codex command line")
        bounds["shell_environment_policy"] = cfg["shell_environment_policy"]

    # This resolver sees route identity and sizing fields only. Provider definitions stay in this loader.
    fields = sizing | {"model", "model_provider"}

    def metadata(layer):
        # TOML also permits dates and non-finite floats. An invalid active override is rejected by the resolver.
        return {k: (v if k not in sizing or type(v) is int else None) for k, v in layer.items() if k in fields}

    selected = dict(base=metadata(base), profile=metadata(profile), model=settings.get("model"), provider=provider,
                    executable=executable, customProvider=provider in providers or bool(os.environ.get("OPENAI_BASE_URL")),
                    baseProviderChanged=base.get("model_providers", {}).get(provider) != providers.get(provider),
                    **request["compaction"])
    helper = Path(__file__).resolve().parents[3] / "scripts" / "compaction.mjs"
    result = subprocess.run([request["node"], str(helper)], input=json.dumps(selected), capture_output=True, text=True)
    if result.returncode:
        raise ValueError(result.stderr.strip() or "could not resolve Codex compaction")
    compaction = json.loads(result.stdout)
    settings.update(compaction["settings"])
    attempt["compaction"] = compaction["evidence"]

    def flags(pairs):
        return [part for key, value in pairs.items() for part in ("-c", f"{key}={toml(value)}")]

    message = Path(request["journal"]).with_suffix(".message")
    prompt = "\n\n".join([request["prompt"], request["scope"],
        "The selected task comment is supplied on stdin. Edit and test its files in this worktree. "
        "The coordinator owns branch creation, commit, push and PR. "
        "End your part of the Goal with READY FOR PR on the first line of your final message only when your edits are ready. "
        "List the changed paths and check results for the coordinator. Report any blocker in your final message."])
    return flags(bounds), ["exec", "--json", "-o", str(message), "--ignore-user-config", "--ignore-rules",
                           "--disable", "apps", "--disable", "plugins", "--disable", "hooks", "--disable", "skill_mcp_dependency_install",
                           *flags(settings), *flags(bounds), "--", prompt]


def publish(path, record):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(record))
    temporary.replace(path)


def birth(pid):
    return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[19]


def supervise(child, path, record, limit_patterns):
    stop = path.with_suffix(".stop")
    stream = child.stdout
    poll = selectors.DefaultSelector()
    poll.register(stream, selectors.EVENT_READ)
    pending = b""
    oversized = False
    last_write = 0
    stop_at = None
    rename = None

    def finish_rename():
        error = rename.stdout.read().strip()
        rename.stdout.close()
        if rename.wait():
            record["renameError"] = error or "name request failed"
        else:
            record["named"] = True
        publish(path, record)

    while True:
        if poll.select(0.2):
            chunk = os.read(stream.fileno(), 65536)
            if chunk:
                record["lastActivity"] = now()
                for index, part in enumerate(chunk.split(b"\n")):
                    if index:
                        if not oversized and not record.get("identityError"):
                            try:
                                event = json.loads(pending)
                                if limit_patterns and event.get("type") in ("error", "turn.failed"):
                                    error = event.get("error") if event["type"] == "turn.failed" else event
                                    message = error.get("message") if isinstance(error, dict) else None
                                    if isinstance(message, str) and re.search(limit_patterns["event"], message, re.I):
                                        record["rateLimitSign"] = True
                                if event.get("type") == "thread.started":
                                    thread = event.get("thread_id")
                                    if record.get("sessionId") and thread != record["sessionId"]:
                                        record["identityError"] = "ambiguous native thread IDs"
                                    elif isinstance(thread, str) and thread:
                                        record["sessionId"] = thread
                                    else:
                                        record["identityError"] = "missing native thread ID"
                                    last_write = 0
                            except (ValueError, AttributeError):
                                pass
                        pending, oversized = b"", False
                    if not oversized:
                        pending += part
                        oversized = len(pending) > 65536
                if time.monotonic() - last_write >= 1:
                    publish(path, record)
                    last_write = time.monotonic()
            else:
                poll.unregister(stream)
        if record.get("sessionId") and not (record.get("identityError") or record.get("renameError")) and rename is None:
            # Persist the binding before the RPC. The worker can continue and receive stops during naming.
            publish(path, record)
            try:
                rename = subprocess.Popen([sys.executable, "-I", str(Path(__file__).with_name("codex-thread.py")),
                                           "name", str(path), record["id"], record["attempt"]["name"], record["sessionId"]],
                                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, text=True)
            except OSError as error:
                record["renameError"] = str(error)
                publish(path, record)
        if rename is not None and rename.poll() is not None and not rename.stdout.closed:
            finish_rename()
        # Only the parent signals this group, before reaping its leader. A recycled PID cannot receive the signal.
        if stop_at is None and stop.exists():
            os.killpg(child.pid, signal.SIGTERM)
            stop_at = time.monotonic()
        elif stop_at is not None and time.monotonic() - stop_at >= 1:
            os.killpg(child.pid, signal.SIGKILL)
        if os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT):
            os.killpg(child.pid, signal.SIGKILL)
            if poll.get_map():  # Drain final thread events, including from a worker that exited immediately.
                continue
            code = child.wait()
            record.update(exitCode=code if code >= 0 else None, signal=-code if code < 0 else None, endedAt=now())
            if code > 0 and limit_patterns and not record.get("rateLimitSign"):
                with path.with_suffix(".stderr").open("rb") as log:
                    log.seek(max(0, log.seek(0, os.SEEK_END) - 65536))
                    if re.search(limit_patterns["stderr"], log.read().decode("utf8", errors="replace"), re.I | re.M):
                        record["rateLimitSign"] = True
            if stop_at is not None:
                record["stopRequested"] = True
            if code == 0 and stop_at is None:
                try:
                    with path.with_suffix(".message").open("rb") as message:
                        record["handoff"] = message.readline(64).rstrip(b"\r\n") == b"READY FOR PR"
                except OSError:
                    pass
            publish(path, record)
            if rename is not None and not rename.stdout.closed:
                finish_rename()
            return


def launch(request):
    os.umask(0o077)
    path = Path(request["journal"])
    path.parent.mkdir(parents=True, exist_ok=True)
    exe = shutil.which("codex")
    if not exe:
        raise ValueError("codex executable unavailable")
    attempt = request["attempt"]
    cwd = attempt["worktree"]
    project = project_policy(cwd)
    bounds, args = arguments(request, attempt, exe, project)
    boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
    namespace = os.readlink("/proc/self/ns/pid")
    with tempfile.TemporaryDirectory() as scratch:
        probe = subprocess.run([exe, "sandbox", *bounds, "--", sys.executable, "-I", "-c",
                                "import tempfile; tempfile.NamedTemporaryFile(dir='.').close()"], cwd=cwd, timeout=15,
                               env={**os.environ, "CODEX_HOME": scratch}, stdin=subprocess.DEVNULL,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if probe.returncode:
            raise ValueError("Codex could not run the bounded sandbox probe")
    if project_policy(cwd) != project:
        raise ValueError("project config changed during the bounded sandbox probe")
    if os.fork():
        return
    os.setsid()
    with tempfile.TemporaryFile() as task, path.with_suffix(".stderr").open("xb") as log:
        task.write(request["taskBody"].encode("utf-8"))
        task.seek(0)
        home = Path(os.environ.get("CODEX_HOME", Path.home() / ".codex")).resolve()
        store = dict(home=str(home), sqlite=str(Path(os.environ.get("CODEX_SQLITE_HOME", home)).resolve()),
                     executable=exe, host=os.uname().nodename)
        env = {**os.environ, "CODEX_HOME": store["home"], "CODEX_SQLITE_HOME": store["sqlite"]}
        child = subprocess.Popen([exe, *args], cwd=cwd, env=env, stdin=task, stdout=subprocess.PIPE,
                                 stderr=log, start_new_session=True)
    try:
        record = dict(store=store, id=attempt["id"], attempt=attempt, pid=child.pid, birth=birth(child.pid), boot=boot, namespace=namespace,
                      supervisor=os.getpid(), supervisorBirth=birth(os.getpid()), lastActivity=now())
        publish(path, record)
        try:
            print(json.dumps({"id": record["id"], "compaction": attempt["compaction"]}), flush=True)
        except BrokenPipeError:
            pass  # The launch is durable even if the loop died before receiving its acknowledgement.
        with open(os.devnull, "rb+") as null:
            for fd in (0, 1, 2):
                os.dup2(null.fileno(), fd)
        supervise(child, path, record, request.get("limitPatterns"))
    finally:
        if child.returncode is None:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()


if __name__ == "__main__":
    try:
        launch(json.load(sys.stdin))
    except (OSError, ValueError, TypeError, subprocess.SubprocessError) as error:
        print(json.dumps({"error": str(error)}), flush=True)
