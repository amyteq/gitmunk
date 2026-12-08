"""Bounded stdio exchange with the selected Codex executable. Only the rate-limit result leaves this process."""
import json
import os
import signal
import subprocess
import sys


def timeout(*_):
    raise TimeoutError()


def read(executable, milliseconds):
    server = subprocess.Popen([executable, "app-server", "--listen", "stdio://"], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
    def send(message):
        server.stdin.write(json.dumps(message).encode() + b"\n")
        server.stdin.flush()

    def rpc(serial, method, params):
        send(dict(id=serial, method=method, params=params))
        while True:
            line = server.stdout.readline(1024 * 1024)
            if not line:
                raise OSError("disconnected")
            if not line.endswith(b"\n"):
                raise ValueError("oversize response")
            response = json.loads(line)
            if "method" in response or response.get("id") != serial:
                continue
            if "error" in response:
                raise OSError("RPC failed")
            if not isinstance(response.get("result"), dict):
                raise ValueError("invalid result")
            return response["result"]

    try:
        signal.setitimer(signal.ITIMER_REAL, milliseconds / 1000)
        rpc(1, "initialize", {"clientInfo": {"name": "gitmunk", "version": "1"}, "capabilities": {"experimentalApi": True}})
        send({"method": "initialized"})
        return rpc(2, "account/rateLimits/read", {})
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        try:
            os.killpg(server.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        server.wait()


if __name__ == "__main__":
    signal.signal(signal.SIGALRM, timeout)
    try:
        print(json.dumps(read(sys.argv[1], int(sys.argv[2]))))
    except TimeoutError:
        sys.exit(2)
    except (ValueError, TypeError, AttributeError):
        sys.exit(3)
    except OSError:
        sys.exit(1)
