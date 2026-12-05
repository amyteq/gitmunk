"""Name or archive a persisted Codex exec thread using its launch journal and app-server v2."""
import json
import os
import re
import signal
import subprocess
import sys
from pathlib import Path


def manage(operation, path, attempt_id, name, thread_id):
    if operation not in ("name", "archive"):
        raise ValueError("expected name or archive")
    journal = json.loads(Path(path).read_text())
    attempt = journal["attempt"]
    if (journal["id"] != attempt_id or attempt["id"] != attempt_id or attempt["name"] != name
            or not attempt.get("managedThread") or attempt["stage"] != "implement"):
        raise ValueError("attempt journal does not match the managed job")
    if journal.get("identityError"):
        raise ValueError(journal["identityError"])
    if not re.fullmatch(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", thread_id):
        raise ValueError("missing or invalid native thread ID")
    if journal.get("sessionId") != thread_id:
        raise ValueError("ambiguous native thread ID: journal and session index disagree")
    if operation == "archive" and (not journal.get("endedAt") or journal.get("exitCode") != 0
                                   or journal.get("stopRequested")):
        raise ValueError("worker has no successful terminal exit")
    store = journal["store"]
    if store["host"] != os.uname().nodename or not Path(store["home"]).is_dir():
        raise ValueError("launch host or Codex account directory is unavailable")
    env = {**os.environ, "CODEX_HOME": store["home"], "CODEX_SQLITE_HOME": store["sqlite"]}
    server = subprocess.Popen([store["executable"], "app-server", "--listen", "stdio://"],
                              cwd=store["home"], env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, text=True)
    serial = 0

    def send(message):
        server.stdin.write(json.dumps(message) + "\n")
        server.stdin.flush()

    def rpc(method, params):
        nonlocal serial
        serial += 1
        send(dict(id=serial, method=method, params=params))
        for line in server.stdout:
            reply = json.loads(line)
            if "method" in reply or reply.get("id") != serial:
                continue
            if "error" in reply or not isinstance(reply.get("result"), dict):
                raise ValueError(f"app-server refused {method}")
            return reply["result"]
        raise ValueError(f"app-server disconnected during {method}")

    def read():
        thread = rpc("thread/read", {"threadId": thread_id})["thread"]
        if (thread["id"] != thread_id or thread["source"] != "exec"
                or Path(thread["cwd"]) != Path(attempt["worktree"]).resolve()):
            raise ValueError("native thread does not match the launched worker")
        return thread

    def listed(archived):
        page = rpc("thread/list", dict(includedThreadIds=[thread_id], sourceKinds=["exec"],
                                       modelProviders=[], archived=archived))
        ids = [item["id"] for item in page["data"]]
        if page.get("nextCursor") or ids not in ([], [thread_id]):
            raise ValueError("ambiguous app-server thread listing")
        return bool(ids)

    try:
        rpc("initialize", {"clientInfo": {"name": "gitmunk-dev-batch", "version": "1"},
                           "capabilities": {"experimentalApi": True}})
        send({"method": "initialized"})
        if read().get("name") != name:
            rpc("thread/name/set", {"threadId": thread_id, "name": name})
            if read().get("name") != name:
                raise ValueError("native thread name did not match the ledger after rename")
        if operation == "archive":
            if not listed(True):
                if not listed(False):
                    raise ValueError("native thread missing from active and archived lists")
                rpc("thread/archive", {"threadId": thread_id})
            if listed(False) or not listed(True):
                raise ValueError("archive did not move the native thread out of the active list")
            if not rpc("thread/turns/list", {"threadId": thread_id, "limit": 1})["data"]:
                raise ValueError("archived thread has no readable history")
    finally:
        signal.alarm(0)
        server.stdin.close()
        try:
            server.wait(timeout=1)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait()


def timed_out(signum, frame):
    raise TimeoutError("app-server request timed out")


if __name__ == "__main__":
    signal.signal(signal.SIGALRM, timed_out)
    signal.alarm(10)
    try:
        manage(*sys.argv[1:])
    except (OSError, KeyError, ValueError, TypeError) as error:
        print(str(error))
        sys.exit(1)
