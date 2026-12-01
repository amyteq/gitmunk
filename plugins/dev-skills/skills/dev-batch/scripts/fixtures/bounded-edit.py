"""Offline Linux worker fixture. Landlock allows file writes only in this linked worktree."""
import ctypes
import os
from pathlib import Path
import struct
import subprocess


def restrict_writes():
    # Linux Landlock ABI 1. Handle file writes, removals and creation, leaving reads unrestricted.
    # ABI 2 and 3 also mediate cross-directory renames and truncation.
    libc = ctypes.CDLL(None, use_errno=True)

    def checked(result):
        if result < 0:
            raise OSError(ctypes.get_errno(), os.strerror(ctypes.get_errno()))
        return result

    version = checked(libc.syscall(444, 0, 0, 1))
    rights = (1 << 1) | sum(1 << i for i in range(4, 13 + min(version - 1, 2)))
    ruleset = ctypes.c_uint64(rights)
    fd = checked(libc.syscall(444, ctypes.byref(ruleset), ctypes.sizeof(ruleset), 0))

    for path, allowed in [(".", rights), (os.devnull, 1 << 1)]:
        parent = os.open(path, os.O_PATH)
        rule = struct.pack("=Qi", allowed, parent)
        checked(libc.syscall(445, fd, 1, rule, 0))
        os.close(parent)
    checked(libc.prctl(38, 1, 0, 0, 0))  # PR_SET_NO_NEW_PRIVS
    checked(libc.syscall(446, fd, 0))
    os.close(fd)


restrict_writes()
subprocess.run(["git", "rev-parse", "--verify", "HEAD"], check=True)
Path("feature.txt").write_text("ready for review\n")
for args in (["switch", "-c", "worker-task"], ["add", "--", "feature.txt"],
             ["commit", "--allow-empty", "-m", "Worker commit"]):
    result = subprocess.run(["git", *args], capture_output=True)
    assert result.returncode != 0 and b"Permission denied" in result.stderr, result.stderr
