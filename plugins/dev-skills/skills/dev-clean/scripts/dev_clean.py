#!/usr/bin/env python3
"""Remove stale /tmp leftovers, worktrees of merged PRs and, when configured, old Docker containers.

1. /tmp: a top-level entry is removed only when all of these hold:
   a. it is a real directory or regular file owned by the running user;
   b. its name is a built-in name (BUILTIN: Playwright and Chromium mkdtemp names, Playwright's transform
      cache and pytest's base temp of the running user) or fully matches a --tmp-names expression;
   c. nothing in it changed (mtime or ctime) within --min-age-hours, all of it is readable, and it
      holds no socket or mount point;
   d. no process we can inspect uses it (cwd, root or an open file). It is then renamed to
      .dev-clean.<name>; use, then identity and staleness are checked again right before removal.
2. Linked worktrees in <repo>/.claude/worktrees/ and the Claude Code scratch roots: `git worktree remove`
   (no --force) once it is clean and unlocked, HEAD belongs to a merged GitHub PR, its git state has been
   idle for --min-age-hours and no inspectable process uses it; use, then idleness are checked again right
   before its removal. Its ignored files go with it. A scratch run dir that holds only such worktrees and is
   otherwise idle goes with them, after those checks are repeated once its worktrees are gone.
3. Docker, only with --docker: containers exited for --container-age-days whose data survives them (bind
   mounts and named volumes only), then anonymous volumes no container uses. Running containers, named
   volumes and the --docker-protect stacks are never touched.
4. Orphaned servers, only with --server-ports: listeners of the running user on those ports whose parent is
   init or the user manager and that are older than --server-age-hours get SIGTERM.

A real run removes nothing unless /proc/1 is init: inside a sandbox /proc hides other sessions' processes.
"""
import argparse
import ctypes
import getpass
import glob
import json
import math
import os
import re
import shlex
import shutil
import signal
import stat
import struct
import subprocess
import sys
import time
from collections import Counter
from datetime import datetime, timezone

UID = os.getuid()
try:
    USER = getpass.getuser()  # pytest names its base temp after this login name
except (KeyError, OSError):
    USER = None
BUILTIN = re.compile(
    r"(?:playwright-artifacts-|playwright_chromiumdev_profile-|\.org\.chromium\.Chromium\.)[A-Za-z0-9]{6}"
    rf"|playwright-transform-cache-{UID}"
    + (rf"|pytest-of-{re.escape(USER)}" if USER else "")
)
QUARANTINE = ".dev-clean."
UNAVAILABLE = "process-check-unavailable"
PROC = "/proc"  # set from --proc by main()
MARK = ""  # main() sets it to " [process-check-unavailable]" for a dry run that a real run here would refuse
# Claude Code's per-user TMPDIRs, where review/fix runs keep worktrees and scratch.
SCRATCH_ROOTS = (f"/tmp/claude-{UID}", os.path.expanduser(f"~/.local/temp/claude-{UID}"))

# Whole URL, host github.com: https, ssh or git URLs (optional user and port) and scp-style user@github.com:o/r.
# A local or file: mirror whose path merely contains github.com/o/r is not on GitHub. The user part takes only
# ASCII letters, digits, . _ and -: git decodes %XX and reads [...] in some transports, so other characters
# (https://example.net?@github.com/o/r, ssh://example.net%2F@github.com/o/r) can make the host another one.
# git:// takes no user part: native git keeps it in the host name (git://git@github.com/o/r), as ssh and git do
# with a port git cannot read (github.com:65536), so a port is 1 to 9999 without a leading zero.
GITHUB = re.compile(r"(?:(?:https?|ssh)://(?:[\w.-]+@)?github\.com(?::[1-9]\d{0,3})?/|git://github\.com(?::[1-9]\d{0,3})?/"
                    r"|(?:[\w.-]+@)?github\.com:)([\w.-]+/[\w.-]+?)(?:\.git)?/?", re.ASCII)


class Keep(OSError):
    """An entry that stays, with the reason; an OSError so that every unreadable-means-keep path keeps it too."""


def run(*cmd):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    except (OSError, subprocess.TimeoutExpired) as exc:
        return subprocess.CompletedProcess(cmd, 127, "", str(exc))


def out(*cmd):
    """stdout of a command, or None if it is missing, fails or times out."""
    r = run(*cmd)
    return r.stdout.strip() if r.returncode == 0 else None


def _raise(exc):
    raise exc


def human(n):
    for unit in ("B", "KiB", "MiB"):
        if n < 1024:
            return f"{n:.0f} {unit}"
        n /= 1024
    return f"{n:.1f} GiB"


def stamps(path):
    """(mtime_ns, ctime_ns) of path, or None if it cannot be read."""
    try:
        st = os.lstat(path)
        return st.st_mtime_ns, st.st_ctime_ns
    except OSError:
        return None


def scan(path, cutoff, own=None):
    """Return (newest mtime/ctime, bytes) under path; stops early once newer than cutoff.

    Raises OSError if part of the tree cannot be read, and Keep for a socket or mount point inside, so the
    caller keeps it. own is the root's stamps() right after our own change to it (a rename, removals inside
    it): the root's stamps are then ours and are ignored, unless they changed since, which counts as recent
    activity.
    """
    st = os.lstat(path)
    dev, size = st.st_dev, st.st_blocks * 512
    if own is not None and (st.st_mtime_ns, st.st_ctime_ns) != own:
        return float("inf"), size
    newest = float("-inf") if own is not None else max(st.st_mtime, st.st_ctime)
    if not stat.S_ISDIR(st.st_mode):
        if not os.access(path, os.R_OK):
            raise PermissionError(f"unreadable: {path}")
        return newest, size
    for dirpath, dirnames, filenames in os.walk(path, onerror=_raise):
        for name in dirnames + filenames:
            p = os.path.join(dirpath, name)
            try:
                st = os.lstat(p)
            except FileNotFoundError:
                continue
            if stat.S_ISREG(st.st_mode) and not os.access(p, os.R_OK):
                raise PermissionError(f"unreadable: {p}")  # lstat and rmtree need only the parent's permissions
            if stat.S_ISSOCK(st.st_mode):
                raise Keep("holds a socket")  # a live socket shows in /proc only as socket:[inode]
            if st.st_dev != dev:
                raise Keep("holds a mount point")  # mounts are not ours
            size += st.st_blocks * 512
            newest = max(newest, st.st_mtime, st.st_ctime)
            if newest > cutoff:
                return newest, size
    return newest, size


def tree_size(path):
    """Bytes under path without following links; parts that vanish or cannot be read count as 0."""
    total = 0
    for p in [path] + [os.path.join(d, n) for d, dirs, files in os.walk(path) for n in dirs + files]:
        try:
            total += os.lstat(p).st_blocks * 512
        except OSError:
            pass
    return total


def process_view_ok():
    """True when /proc/1 is init: only then does /proc show other sessions' processes, not a sandbox's few."""
    try:
        with open(f"{PROC}/1/cmdline", "rb") as f:
            arg0 = f.read().split(b"\0")[0]
    except OSError:
        return False
    return os.path.basename(arg0) in (b"systemd", b"init")


def paths_in_use():
    """cwd, root and open-file targets of every process we can inspect. Processes of other users and
    non-dumpable ones are invisible here; rule d covers only what a user service can see."""
    used = set()
    for pid in filter(str.isdigit, os.listdir(PROC)):
        links = [f"{PROC}/{pid}/cwd", f"{PROC}/{pid}/root"]
        try:
            links += [f"{PROC}/{pid}/fd/{fd}" for fd in os.listdir(f"{PROC}/{pid}/fd")]
        except OSError:
            pass
        for link in links:
            try:
                used.add(os.readlink(link))
            except OSError:
                pass
    return used


def mount_points(mountinfo=None):
    with open(mountinfo or f"{PROC}/self/mountinfo") as f:  # the kernel writes space, tab, newline and \ as \ooo
        return {re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), line.split()[4]) for line in f}


def in_use(path, used):
    """True if path or anything below it is among the used paths (or mount points)."""
    return any(p == path or p.startswith(path + "/") for p in used)


def stale_size(path, uid, cutoff, st, own=None):
    """Bytes under path if rules a and c hold; raises Keep (or another OSError) otherwise."""
    if st.st_uid != uid:
        raise Keep("owned by another user")
    if not (stat.S_ISDIR(st.st_mode) or stat.S_ISREG(st.st_mode)):
        raise Keep("not a directory or regular file")
    newest, size = scan(path, cutoff, own)
    if newest > cutoff:
        raise Keep("changed within the idle threshold")
    return size


def candidates(root, uid, cutoff, names=()):
    """Yield (path, stat, bytes, reason) for every top-level entry with a qualifying name; reason is None
    when it passes rules a-d, else why it stays."""
    mounts = mount_points()
    with os.scandir(root) as entries:
        for entry in entries:
            name = entry.name.removeprefix(QUARANTINE)
            if not (BUILTIN.fullmatch(name) or any(r.fullmatch(name) for r in names)):
                continue
            try:
                # Matching against the mount table also catches same-filesystem bind mounts.
                if in_use(entry.path, mounts):
                    raise Keep("holds a mount point")
                st = entry.stat(follow_symlinks=False)
                size = stale_size(entry.path, uid, cutoff, st)
                if in_use(entry.path, paths_in_use()):
                    raise Keep("in use")
            except FileNotFoundError:
                continue  # vanished
            except OSError as exc:
                yield entry.path, None, 0, str(exc) if isinstance(exc, Keep) else "not fully readable"
                continue
            yield entry.path, st, size, None


def quarantine(root, path, st, uid, cutoff):
    """Rename path to .dev-clean.<name> and check it again; return the new path, or None if it is kept.
    The /proc walk comes first, so a change made during it shows in the final identity/staleness check.
    Neither rename replaces an existing entry: a leftover quarantine or a recreated original is kept.
    Any change to the entry itself since it was judged keeps it too, before and after our rename."""
    name = os.path.basename(path)
    q = path if name.startswith(QUARANTINE) else os.path.join(root, QUARANTINE + name)
    if q != path:
        if os.path.lexists(q) or stamps(path) != (st.st_mtime_ns, st.st_ctime_ns):
            return None  # an earlier run's quarantine (judged on its own), or changed since judged
        os.rename(path, q)
    own = stamps(q) if q != path else (st.st_mtime_ns, st.st_ctime_ns)
    try:
        ok = not in_use(q, paths_in_use() | mount_points())  # a mount made during the walk shows here
        again = os.lstat(q)
        ok = ok and (again.st_ino, again.st_dev) == (st.st_ino, st.st_dev)
        if ok:
            stale_size(q, uid, cutoff, again, own)
    except OSError:
        ok = False
    if not ok and q != path:
        if os.path.lexists(path):  # never replaced: the old entry keeps its quarantine name
            print(f"dev-clean: kept {q}: {path} was recreated during the sweep; a later run judges it again")
        else:
            os.rename(q, path)
    return q if ok else None


def sweep_tmp(root, uid, cutoff, dry_run, names=()):
    count = total = failed = kept = 0
    verb = "would remove" if dry_run else "removed"
    for path, st, size, reason in candidates(root, uid, cutoff, names):
        if reason is None and not dry_run:
            try:
                q = quarantine(root, path, st, uid, cutoff)
                if q is None:
                    reason = "changed or in use during the sweep"
                else:
                    shutil.rmtree(q) if stat.S_ISDIR(st.st_mode) else os.unlink(q)
            except OSError as exc:
                failed += 1
                print(f"dev-clean: cannot remove {path}: {exc}", file=sys.stderr)
                continue
        if reason:
            kept += 1
            print(f"dev-clean: kept {path}: {reason}")
            continue
        count, total = count + 1, total + size
        print(f"dev-clean: {verb} {path} ({human(size)}){MARK}")
    print(f"dev-clean: {verb} {count} stale entries ({human(total)}) from {root}; kept {kept}"
          + (f"; {failed} failed" if failed else ""))
    return failed


def is_worktree(path):
    """A linked git worktree: its .git is a file pointing at the main repository."""
    if os.path.islink(path):
        return False
    try:
        with open(os.path.join(path, ".git")) as f:
            return f.read(8) == "gitdir: "
    except OSError:
        return False


def holds_other_checkout(parent, worktrees):
    """True if parent holds a git checkout besides itself and the given worktrees: it may carry local
    work. Raises OSError if any part of it cannot be listed."""
    for dirpath, dirnames, _ in os.walk(parent, onerror=_raise):
        if dirpath in worktrees:
            dirnames[:] = []
        elif ".git" in dirnames or (dirpath != parent and is_worktree(dirpath)):  # not uv's .git marker
            return True
    return False


def pr_worktree_globs():
    here = os.path.dirname(os.path.realpath(__file__))
    if os.path.basename(__file__) == "dev-clean":  # standalone timer installation
        layout = os.path.join(here, "../share/gitmunk/dev-clean/worktree-layout.json")
    else:
        layout = os.path.join(here, "../../../scripts/worktree-layout.json")
    with open(layout) as f:
        directory = json.load(f)["prDirectory"]
    return [os.path.join(prefix, directory, "*") for prefix in ("*", "*/*")]


def agent_worktrees(home, roots=SCRATCH_ROOTS):
    found = [p for g in pr_worktree_globs() for p in glob.glob(os.path.join(home, g)) if is_worktree(p)]
    for root in roots:
        for dirpath, dirnames, _ in os.walk(root):
            deeper = dirpath.count("/") - root.count("/") < 2  # look at most 3 levels down
            keep = []
            for d in dirnames:
                p = os.path.join(dirpath, d)
                if is_worktree(p):
                    found.append(p)  # never descend into a worktree
                elif deeper and not os.path.islink(p):
                    keep.append(d)
            dirnames[:] = keep
    return [p for p in found if os.path.realpath(p) == p]  # in_use compares with physical /proc paths


def idle(path, gitdir, cutoff):
    """True if neither the worktree dir nor its git state (HEAD, index, reflog) changed after cutoff."""
    seen = []
    for p in (path, f"{gitdir}/HEAD", f"{gitdir}/index", f"{gitdir}/logs/HEAD"):
        try:
            st = os.lstat(p)
            seen.append(max(st.st_mtime, st.st_ctime))
        except FileNotFoundError:
            pass
    return max(seen, default=float("inf")) <= cutoff


def dirty(wt):
    """True unless wt is clean whatever the user's git settings: status.showUntrackedFiles=no, core.ignoreCase
    or a submodule ignore setting cannot hide a change, and an assume-unchanged or skip-worktree entry may hide one."""
    git = ("git", "-C", wt, "--no-optional-locks", "-c", "core.ignoreCase=false")
    status = out(*git, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none")
    flags = out(*git, "ls-files", "-v")  # lowercase tag: assume-unchanged; S: skip-worktree
    return status != "" or flags is None or any(t.islower() or t == "S" for t in (f[:1] for f in flags.splitlines()))


def worktree_state(path, cutoff):
    """((main repository dir, git dir), None) if the worktree may be removed, else (None, reason)."""
    def git(*a):
        return out("git", "-C", path, "--no-optional-locks", *a)
    head, gitdir = git("rev-parse", "HEAD"), git("rev-parse", "--absolute-git-dir")
    common = git("rev-parse", "--path-format=absolute", "--git-common-dir")
    if not (head and gitdir and common):
        return None, "git metadata unreadable"
    # A copy shares the original's Git directory. Its gitdir file points back to the registered .git file.
    try:
        with open(os.path.join(gitdir, "gitdir"), "rb") as f:
            folder, gitfile = os.path.split(f.read().rstrip(b"\r\n"))
        if gitfile != b".git":
            return None, "git metadata unreadable"
        registered_dir = os.path.realpath(os.path.join(gitdir, os.fsdecode(folder)))
    except (OSError, ValueError):
        return None, "git metadata unreadable"
    if registered_dir != path:
        return None, "registered at another path"
    if not idle(path, gitdir, cutoff):
        return None, "active recently"
    # Stricter than `git worktree remove` without --force, which takes a change git settings hide.
    if os.path.lexists(f"{gitdir}/locked") or dirty(path):
        return None, "locked or not clean"
    try:  # e.g. an unmerged agent worktree in its ignored .claude/worktrees/ would go with it
        if holds_other_checkout(path, ()):
            return None, "holds another checkout"
    except OSError:
        return None, "holds an unreadable dir"
    repo = GITHUB.fullmatch(git("remote", "get-url", "origin") or "")
    if not repo:
        return None, "origin not on GitHub"
    # A commit GitHub links to a merged PR has been pushed, so removal loses no commit. --hostname: a GH_HOST
    # set for another server must not answer for a github.com origin.
    merged = out("gh", "api", "--hostname", "github.com", f"repos/{repo[1]}/commits/{head}/pulls",
                 "--jq", "map(select(.merged_at)) | length")
    if merged is None:
        return None, "PR lookup failed"
    if merged in ("", "0"):
        return None, "not in a merged PR"
    return (os.path.dirname(common) if os.path.basename(common) == ".git" else common, gitdir), None


def ignored(wt):
    """wt's top-level ignored paths, which go with it, each with its size."""
    listing = run("git", "-C", wt, "--no-optional-locks", "ls-files", "-z", "--others", "--ignored",
                  "--exclude-standard", "--directory").stdout
    paths = [p for p in listing.split("\0") if p]
    # git may list a directory of ignored files and those files too; count each byte once
    top = [p for p in paths if not any(q.endswith("/") and q != p and p.startswith(q) for q in paths)]
    return ", ".join(f"{p} ({human(tree_size(os.path.join(wt, p)))})" for p in top)


def watch(d):
    """An inotify descriptor for changes to directory d and its entries, or None where Linux gives none."""
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
    except (OSError, AttributeError):
        return None
    # modify, attrib, close-write, moved from/to, create, delete, delete-self, move-self
    if fd >= 0 and libc.inotify_add_watch(fd, os.fsencode(d), 0xFCE) >= 0:
        return fd
    if fd >= 0:
        os.close(fd)
    return None


def only_removed(fd, name):
    """True if the only change watch() saw is the removal of subdirectory name; closes fd."""
    data = b""
    try:
        while chunk := os.read(fd, 65536):
            data += chunk
    except BlockingIOError:
        pass
    finally:
        os.close(fd)
    seen = []
    while data:  # struct inotify_event: wd, mask, cookie, len, then len bytes of NUL-padded name
        _, mask, _, n = struct.unpack_from("iIII", data)
        seen.append((mask, data[16:16 + n].rstrip(b"\0")))
        data = data[16 + n:]
    return seen == [(0x40000200, os.fsencode(name))]  # IN_DELETE | IN_ISDIR


def sweep_worktrees(home, cutoff, dry_run, roots=SCRATCH_ROOTS):
    """Remove merged, clean, idle agent worktrees, and scratch run dirs that held only those."""
    removable, kept = {}, {}
    for wt in agent_worktrees(home, roots):
        dirs, reason = worktree_state(wt, cutoff)
        if dirs and in_use(wt, paths_in_use()):
            dirs, reason = None, "in use"
        if dirs:
            removable[wt] = dirs
        else:
            kept[wt] = reason
    # A scratch run dir (strictly inside a root) goes too when every checkout in it is a removable
    # worktree and the rest of it is idle, readable, socket-free, mount-free and unused.
    # own: each run dir's stamps() as judged, then after our last removal in it, which a watch shows was the
    # only change to it while git ran.
    run_dirs, own = set(), {}
    for parent in sorted({os.path.dirname(wt) for wt in removable}):  # judged once: its stamps stay as judged
        if any(parent.startswith(r + "/") for r in roots) and not in_use(parent, kept):
            try:
                st = os.lstat(parent)
                own[parent] = st.st_mtime_ns, st.st_ctime_ns
                if not holds_other_checkout(parent, removable):
                    stale_size(parent, os.getuid(), cutoff, st)
                    if not in_use(parent, mount_points() | paths_in_use()):
                        run_dirs.add(parent)
            except OSError:
                pass
    verb, removed, failed = "would remove" if dry_run else "removed", 0, 0
    # Each item is checked again right before its own removal, after the gh lookups, /proc walks and
    # earlier removals; use that starts after that check is the documented residual. The slow git status
    # runs first, then the /proc walk, so a change made during either shows in the stamp and checkout checks.
    for wt, (main_dir, gitdir) in sorted(removable.items()):
        extra = ignored(wt)  # before the final checks: sizing node_modules can take a while
        try:
            busy = (os.path.lexists(f"{gitdir}/locked") or dirty(wt)  # locked or dirtied during the gh lookups
                    or in_use(wt, paths_in_use()) or not idle(wt, gitdir, cutoff) or holds_other_checkout(wt, ()))
        except OSError:
            busy = True
        if busy:
            kept[wt] = "active during the sweep"
            run_dirs.discard(os.path.dirname(wt))
            continue
        d = os.path.dirname(wt)
        fd = watch(d) if d in run_dirs and not dry_run else None  # set before the stamp check: no gap
        if stamps(d) != own.get(d):
            run_dirs.discard(d)  # changed by someone else since we last looked
        if not dry_run:
            r = run("git", "-C", main_dir, "worktree", "remove", wt)  # no --force: dirty trees stay
            own[d] = stamps(d)  # read while still watched: a later change shows in the final stamp check
            if fd is None or not only_removed(fd, os.path.basename(wt)):
                run_dirs.discard(d)  # changed by someone else while git ran, or it could not be watched
            if r.returncode:
                failed += 1
                run_dirs.discard(d)  # git may have deleted the worktree before it failed
                msg = (r.stderr.strip().splitlines() or ["failed"])[0]
                print(f"dev-clean: kept worktree {wt}: {msg}", file=sys.stderr)
                continue
        removed += 1
        print(f"dev-clean: {verb} merged worktree {wt}{MARK}" + (f"; with ignored {extra}" if extra else ""))
    # A real run exempts nothing: any checkout still on disk (kept by Git, busy, at any depth) keeps d.
    left = () if not dry_run else removable.keys() - kept.keys()
    for d in sorted(run_dirs):
        try:
            if (in_use(d, paths_in_use() | mount_points()) or holds_other_checkout(d, left)
                    or scan(d, cutoff, own[d])[0] > cutoff):
                print(f"dev-clean: kept scratch dir {d}: active during the sweep")
                continue
        except OSError as exc:
            print(f"dev-clean: kept scratch dir {d}: {exc if isinstance(exc, Keep) else 'not fully readable'}")
            continue
        if not dry_run:
            try:
                shutil.rmtree(d)
            except OSError as exc:
                failed += 1
                print(f"dev-clean: cannot remove scratch dir {d}: {exc}", file=sys.stderr)
                continue
        print(f"dev-clean: {verb} scratch dir {d}{MARK}")
    for wt, reason in sorted(kept.items()):
        print(f"dev-clean: kept worktree {wt}: {reason}")
    reasons = ", ".join(f"{n} {r}" for r, n in Counter(kept.values()).most_common())
    print(f"dev-clean: {verb} {removed} merged worktrees; kept {len(kept)}" + (f" ({reasons})" if reasons else "")
          + (f"; {failed} failed" if failed else ""))
    return failed


def sweep_docker(now, min_age, dry_run, protect=frozenset()):
    """Remove old exited containers whose data survives them, then anonymous volumes no container uses."""
    anon = out("docker", "volume", "ls", "-q", "--filter", "label=com.docker.volume.anonymous")
    ids = out("docker", "ps", "-aq", "--filter", "status=exited")
    if anon is None or ids is None:
        print("dev-clean: docker unavailable; containers and volumes skipped")
        return 0
    anon, failed, verb = set(anon.split()), 0, "would remove" if dry_run else "removed"
    fmt = ('{{.Id}}|{{.State.Status}}|{{.Name}}|{{.State.FinishedAt}}|{{index .Config.Labels "com.docker.compose.project"}}'
           '|{{index .Config.Labels "com.supabase.cli.project"}}'
           '|{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}')  # bind mounts have no Name
    info = out("docker", "inspect", "--format", fmt, *ids.split()) if ids else ""
    if info is None:
        print("dev-clean: docker inspect failed; containers skipped", file=sys.stderr)
        info, failed = "", 1
    for line in info.splitlines():
        cid, status, name, finished, compose, supabase, mounts = line.split("|")
        name = name.lstrip("/")
        try:
            ended = datetime.strptime(finished[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc).timestamp()
        except ValueError:
            continue
        if status != "exited" or now - ended < min_age or {name, compose, supabase} & protect \
                or anon & set(mounts.split()):
            continue  # too recent, protected, or its data is in an anonymous volume it would orphan
        # Removal window: an earlier `docker rm` may have let it restart, exit again or be renamed.
        if not dry_run and out("docker", "inspect", "--format", fmt, cid) != line.strip():
            print(f"dev-clean: kept container {name}: changed during the sweep")
            continue
        if not dry_run and run("docker", "rm", cid).returncode:
            failed += 1
            print(f"dev-clean: cannot remove container {name}", file=sys.stderr)
            continue
        print(f"dev-clean: {verb} container {name} (exited {(now - ended) / 86400:.0f} d ago){MARK}")
    unused = out("docker", "volume", "ls", "-q", "--filter", "dangling=true",
                 "--filter", "label=com.docker.volume.anonymous")
    if unused is None:
        print("dev-clean: docker volume listing failed; volumes skipped", file=sys.stderr)
        return failed + 1
    volumes = unused.split()
    if volumes and not dry_run:
        r = run("docker", "volume", "rm", *volumes)
        volumes = r.stdout.split()  # docker prints the name of each volume it removed
        if r.returncode:
            failed += 1
            print("dev-clean: some anonymous volumes could not be removed", file=sys.stderr)
    print(f"dev-clean: {verb} {len(volumes)} unused anonymous docker volumes{MARK if volumes else ''}")
    return failed


def orphaned_servers(uid, ports, min_age, now):
    """Yield (pid, cmdline) of our listeners on ports whose parent is gone and that are older than min_age."""
    inodes = set()
    for table in (f"{PROC}/net/tcp", f"{PROC}/net/tcp6") if ports else ():
        try:
            with open(table) as f:
                next(f)
                for cols in map(str.split, f):
                    if cols[3] == "0A" and int(cols[1].rsplit(":", 1)[1], 16) in ports:  # 0A = LISTEN
                        inodes.add(f"socket:[{cols[9]}]")
        except OSError:
            pass
    if not inodes:
        return
    with open(f"{PROC}/uptime") as f:
        boot = now - float(f.read().split()[0])
    hz = os.sysconf("SC_CLK_TCK")
    for pid in filter(str.isdigit, os.listdir(PROC)):
        try:
            if os.stat(f"{PROC}/{pid}").st_uid != uid:
                continue
            fds = {os.readlink(f"{PROC}/{pid}/fd/{fd}") for fd in os.listdir(f"{PROC}/{pid}/fd")}
            if not fds & inodes:
                continue
            with open(f"{PROC}/{pid}/stat") as f:
                fields = f.read().rsplit(")", 1)[1].split()
            ppid, started = fields[1], boot + int(fields[19]) / hz
            with open(f"{PROC}/{ppid}/comm") as f:
                parent = f.read().strip()
            with open(f"{PROC}/{pid}/cmdline", "rb") as f:
                cmd = f.read().replace(b"\0", b" ").decode(errors="replace").strip()
        except (OSError, IndexError, ValueError):
            continue
        if (ppid == "1" or parent == "systemd") and now - started > min_age:
            yield int(pid), cmd[:160]


def amount(value):
    try:
        x = float(value)
    except ValueError:
        x = -1.0
    if not (math.isfinite(x) and x >= 0):
        raise argparse.ArgumentTypeError(f"not a number of 0 or more: {value!r}")
    return x


def switch(value):
    v = value.strip().lower()
    if v in ("1", "true", "on", "yes"):
        return True
    if v in ("", "0", "false", "off", "no"):
        return False
    raise argparse.ArgumentTypeError(f"not on or off: {value!r}")


def expressions(value):
    found = []
    for p in value.split():
        try:
            found.append(re.compile(p))
        except re.error as exc:
            raise argparse.ArgumentTypeError(f"invalid regular expression {p!r}: {exc}")
    return found


def port_list(value):
    try:
        found = {int(p) for p in value.replace(",", " ").split()}
    except ValueError:
        found = {0}
    if not all(0 < p < 65536 for p in found):
        raise argparse.ArgumentTypeError(f"not a comma-separated list of TCP ports: {value!r}")
    return found


# The timer installs this script alone. The cross-runtime test compares this inventory with the Node reader's.
SETTINGS_SCHEMA = {
  "model_auto_compact_token_limit": {"type":"integer"},
  "accounts": {"type":"accounts"},
  "roles": {
    "names": ["coordinator", "impl", "fixer", "reviewer"],
    "fields": {
      "agent": {"enum":["codex","claude"]},
      "model": {"pattern":"^(?!.*://)[A-Za-z0-9][A-Za-z0-9._:/\\[\\]-]{0,127}$"},
      "effort": {"pattern":"^[a-z][a-z0-9-]{0,31}$"},
      "profile": {"type":"profile"},
      "accounts": {"type":"aliases"}
    }
  },
  "dev-batch": {
    "model_auto_compact_token_limit": {"type":"integer"},
    "cap": {"type":"integer","min":1},
    "usage_cap": {"type":"integer","min":1,"max":100},
    "account_order": {"enum":["usage","pool"]},
    "coordinator_failover": {"enum":["off","on"]},
    "codex_usage_cap": {"type":"integer","min":1,"max":100},
    "review_usage_cap": {"type":"integer","min":1,"max":100},
    "review_long_round": {"type":"integer","min":1,"max":9007199254740991},
    "review_long_reopens": {"type":"integer","min":1,"max":9007199254740991},
    "accounts": {"type":"accounts"},
    "first_party_provider": {"pattern":"\\S"},
    "merge": {"enum":["auto","off"]},
    "implement": {"aliasFor":"impl"},
    "reviewer": {"enum":["codex","claude"]},
    "writer": {"aliasFor":"fixer"},
    "rounds": {"type":"integer","min":1},
    "model": {"pattern":"\\S"},
    "effort": {"pattern":"\\S"},
    "reviewer_model": {"pattern":"\\S"},
    "reviewer_effort": {"pattern":"\\S"},
    "writer_model": {"aliasFor":"fixer_model"},
    "writer_effort": {"aliasFor":"fixer_effort"},
    "implement_profile": {"aliasFor":"impl_profile"},
    "reviewer_profile": {"type":"profile"},
    "writer_profile": {"aliasFor":"fixer_profile"},
    "autocompact": {"type":"claudeWindow"},
    "abbr": {"pattern":"^[A-Za-z0-9]{1,8}$"},
    "mcp": {"pattern":"^(none|inherit|(?!.*(?:^|/)\\.\\.(?:/|$)).*\\.json)$"},
    "slots": {"type":"string"},
    "cost_alert": {"type":"cost"},
    "impl": {"enum":["codex","claude"]},
    "impl_profile": {"type":"profile"},
    "fixer": {"enum":["codex","claude"]},
    "fixer_profile": {"type":"profile"},
    "fixer_model": {"pattern":"\\S"},
    "fixer_effort": {"pattern":"\\S"},
    "impl_model": {"pattern":"^(?!.*://)[A-Za-z0-9][A-Za-z0-9._:/\\[\\]-]{0,127}$"},
    "impl_effort": {"pattern":"^[a-z][a-z0-9-]{0,31}$"}
  },
  "dev-clean": {
    "min_age_hours": {"type":"number","min":0},
    "tmp_names": {"type":"string"},
    "docker": {"type":"boolean"},
    "docker_protect": {"type":"string"},
    "container_age_days": {"type":"number","min":0},
    "server_ports": {"type":"string"},
    "server_age_hours": {"type":"number","min":0}
  },
  "dev-explain": {
    "type": {"pattern":"^(?:[Oo][Dd]|[Ss][Dd]|[Aa][Ll][Ll])$"},
    "lang": {"type":"string"},
    "branch_helper": {"type":"boolean"}
  },
  "dev-interview": {
    "ask-lang": {"aliasFor":"ask_lang"},
    "note-lang": {"aliasFor":"note_lang"},
    "ask_lang": {"type":"string"},
    "note_lang": {"type":"string"}
  },
  "dev-merge": {"rebuildable":{"type":"string"}, "scratch":{"type":"string"}},
  "dev-export": {"out":{"type":"string"}, "labels":{"type":"string"}},
  "dev-eval": {"accounts":{"type":"accounts"}},
  "dev-review-pr": {
    "usage_cap": {"type":"integer","min":1,"max":100},
    "codex_usage_cap": {"type":"integer","min":1,"max":100},
    "model_auto_compact_token_limit": {"type":"integer"},
    "run_dir_helper": {"type":"boolean"},
    "reviewer": {"enum":["codex","claude"]},
    "reviewer_profile": {"type":"profile"},
    "reviewer_model": {"pattern":"^(?!.*://)[A-Za-z0-9][A-Za-z0-9._:/\\[\\]-]{0,127}$"},
    "reviewer_effort": {"pattern":"^[a-z][a-z0-9-]{0,31}$"},
    "fixer": {"enum":["codex","claude"]},
    "fixer_profile": {"type":"profile"},
    "fixer_model": {"pattern":"^(?!.*://)[A-Za-z0-9][A-Za-z0-9._:/\\[\\]-]{0,127}$"},
    "fixer_effort": {"pattern":"^[a-z][a-z0-9-]{0,31}$"},
    "rounds": {"type":"integer","min":1}
  },
  "dev-analyse-rp": {"mode":{"enum":["ft-sty","free"]}, "root":{"pattern":"\\S"}},
  "dev-compact": {"wrap":{"pattern":"^(?:[Ss][Oo][Ff][Tt]|[Kk][Ee][Ee][Pp])$"}, "threshold":{"type":"integer","min":1}},
  "dev-reply": {"since":{"pattern":"^[1-9][0-9]{0,3}[dh]$"}},
  "dev-track": {},
  "dev-refine-story": {},
  "dev-refine-issue": {}
}


def accounts_valid(value):
    if not isinstance(value, list) or not value:
        return False
    aliases, dirs = set(), set()
    for i, item in enumerate(value, start=1):
        entry = {"dir": item} if isinstance(item, str) else item
        if not isinstance(entry, dict) or entry.keys() - {"dir", "alias"}:
            return False
        alias, directory = entry.get("alias", f"A{i}"), entry.get("dir")
        if not all(isinstance(s, str) and s for s in (alias, directory)) or alias in aliases or directory in dirs:
            return False
        aliases.add(alias)
        dirs.add(directory)
    return True


def valid_setting(rule, value):
    if "enum" in rule:
        return value in rule["enum"]
    if "pattern" in rule:
        return isinstance(value, str) and re.search(rule["pattern"], value) is not None
    kind = rule["type"]
    if kind == "claudeWindow":
        if value == "auto":
            return True
        if isinstance(value, str):
            if not re.fullmatch(r"-?[0-9]+|[0-9]+k", value):
                return False
            try:
                if value.endswith("k"):
                    return 100000 <= int(value[:-1]) * 1000 <= 2**53 - 1
                value = int(value)
            except ValueError:
                return False
        return valid_setting({"type": "integer"}, value)
    if kind == "profile":
        names = value if isinstance(value, list) else [value]
        return bool(names) and all(isinstance(v, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,64}", v) for v in names) and len(set(names)) == len(names)
    if kind == "aliases":
        return isinstance(value, list) and bool(value) and all(isinstance(v, str) and v for v in value) and len(set(value)) == len(value)
    if kind == "accounts":
        return accounts_valid(value)
    if kind == "boolean":
        return isinstance(value, bool)
    if kind == "string":
        return isinstance(value, str)
    if kind == "cost" and value == "off":
        return True
    if type(value) not in (float, int) or abs(value) > sys.float_info.max or not math.isfinite(value):
        return False
    if kind == "cost":
        return value > 1
    if kind == "integer" and (value != int(value) or abs(value) > 2**53 - 1):
        return False
    return ("min" not in rule or value >= rule["min"]) and ("max" not in rule or value <= rule["max"])


def expand_home(path, env):
    if path == "~" or path.startswith("~/"):
        home = env.get("HOME") or os.path.expanduser("~")
        return home if path == "~" else os.path.join(home, path[2:].lstrip("/"))
    return path


def strip_comments(text):
    """Treat comments as whitespace and leave JSON string escapes to the decoder."""
    parts = []
    quoted = False
    start = i = 0
    while i < len(text):
        if quoted and text[i] == "\\":
            i += 2
            continue
        if text[i] == '"':
            quoted = not quoted
        if quoted or text[i:i + 2] not in ("//", "/*"):
            i += 1
            continue
        parts.append(text[start:i])
        if text[i + 1] == "/":
            # The text stream translates CR and CRLF to LF.
            end = text.find("\n", i + 2)
            i = len(text) if end < 0 else end
        else:
            end = text.find("*/", i + 2)
            if end < 0:
                raise ValueError("unterminated block comment")
            i = end + 2
        start = i
    parts.append(text[start:])
    return " ".join(parts)


def read_settings_document(path, env):
    if not path:
        return {}
    path = os.path.abspath(expand_home(os.fspath(path), env))
    try:
        with open(path, encoding="utf-8") as f:
            settings = json.loads(strip_comments(f.read()), parse_constant=reject_constant)
    except (ValueError, UnicodeError) as exc:
        raise ValueError(f"{path}: invalid JSON ({exc})") from exc
    except OSError as exc:
        if isinstance(exc, FileNotFoundError) and not env.get("DEV_SKILLS_CONFIG"):
            return {}
        raise ValueError(f"{path}: cannot read settings ({exc.strerror})") from exc
    if not isinstance(settings, dict):
        raise ValueError(f"{path}: expected a JSON object")

    def check_account_directories(location, items):
        base = os.path.dirname(path)
        for item in items:
            if not isinstance(item, str):
                continue
            alias = item in declared
            if not alias and ("/" in item or item.startswith("~") or os.path.isdir(os.path.join(base, item))):
                continue
            entry = json.dumps(item, ensure_ascii=False)
            hint = f'Use {{ "alias": {entry}, "dir": "<config dir>" }} to name an account'
            if alias:
                if location == "dev-batch.accounts":
                    hint += ", or select this alias in a role's accounts list"
                raise ValueError(f"{path}: {location}: {entry} is a declared account alias. {hint}")
            raise ValueError(f"{path}: {location}: no directory named {entry} in {base}. {hint}")

    def check_fields(location, fields, rules):
        if not isinstance(fields, dict):
            raise ValueError(f"{path}: {location} must be an object")
        for key, value in fields.items():
            rule = rules.get(key)
            if rule is None:
                raise ValueError(f"{path}: unknown setting {location}.{key}")
            if "aliasFor" in rule:
                new = rule["aliasFor"]
                if new in fields:
                    raise ValueError(f"{path}: {location}: specify only one of {key} and {new}")
                print(f"{path}: {location}.{key} is deprecated for one release. Use {new}.", file=sys.stderr)
                rule = rules[new]
            if rule.get("type") == "accounts" and isinstance(value, list):
                check_account_directories(f"{location}.{key}", value)
            if not valid_setting(rule, value):
                raise ValueError(f"{path}: {location}.{key}: expected {rule.get('type') or rule.get('enum') or rule['pattern']}")

    if "accounts" in settings and not accounts_valid(settings["accounts"]):
        raise ValueError(f"{path}: accounts: expected distinct account aliases and directories")
    declared = {a.get("alias", f"A{i}") if isinstance(a, dict) else f"A{i}"
                for i, a in enumerate(settings.get("accounts", []), 1)}
    for skill, section in settings.items():
        if skill not in SETTINGS_SCHEMA:
            raise ValueError(f"{path}: unknown section {skill}")
        if skill == "model_auto_compact_token_limit":
            if not valid_setting(SETTINGS_SCHEMA[skill], section):
                raise ValueError(f"{path}: {skill}: expected integer")
            continue
        if skill == "accounts":
            continue
        if skill == "roles":
            if not isinstance(section, dict):
                raise ValueError(f"{path}: roles must be an object")
            for name, role in section.items():
                if name not in SETTINGS_SCHEMA["roles"]["names"]:
                    raise ValueError(f"{path}: unknown role {name}")
                check_fields(f"roles.{name}", role, SETTINGS_SCHEMA["roles"]["fields"])
                if role.get("profile") and (role.get("agent") == "claude" or "accounts" in role):
                    raise ValueError(f"{path}: roles.{name}.profile requires Codex")
                if "accounts" in role and role.get("agent") == "codex":
                    raise ValueError(f"{path}: roles.{name}.accounts requires Claude")
                if set(role.get("accounts", [])) - declared:
                    raise ValueError(f"{path}: roles.{name}.accounts references an undeclared alias")
        else:
            check_fields(skill, section, SETTINGS_SCHEMA[skill])
    clean = settings.get("dev-clean", {})
    for key, parser in (("tmp_names", expressions), ("server_ports", port_list)):
        if key in clean:
            try:
                parser(clean[key])
            except argparse.ArgumentTypeError as exc:
                raise ValueError(f"{path}: dev-clean.{key}: {exc}") from exc

    # Normalize the whole document to match the Node reader, even though cleanup uses only dev-clean.
    def from_file(value):
        return os.path.abspath(os.path.join(os.path.dirname(path), expand_home(value, env)))

    for location, section in (("accounts", settings), ("dev-batch.accounts", settings.get("dev-batch", {})),
                              ("dev-eval.accounts", settings.get("dev-eval", {}))):
        if "accounts" in section:
            section["accounts"] = [from_file(a) if isinstance(a, str) else {**a, "dir": from_file(a["dir"])}
                                   for a in section["accounts"]]
            if not accounts_valid(section["accounts"]):
                raise ValueError(f"{path}: {location}: expected distinct account directories")
    out = settings.get("dev-export", {}).get("out")
    if out:
        target = from_file(out)
        settings["dev-export"]["out"] = os.path.join(target, "") if out.endswith("/") else target
    root = settings.get("dev-analyse-rp", {}).get("root")
    if root:
        settings["dev-analyse-rp"]["root"] = from_file(root)
    return settings


def read_settings(path, env=None):
    return read_settings_document(path, os.environ if env is None else env).get("dev-clean", {})


def reject_constant(token):
    raise ValueError(f"invalid JSON constant {token}")


def parse_args(argv=None, env=None):
    """Resolve flags, environment, file and defaults before examining cleanup candidates."""
    env = os.environ if env is None else env

    def setting(name, default):
        return env.get(f"DEV_CLEAN_{name}", str(file.get(name.lower(), default)))

    ap = argparse.ArgumentParser(
        prog="dev-clean", description=__doc__.splitlines()[0],
        epilog="Each option's default comes from the environment variable in brackets when it is set.")
    try:
        config_home = env.get("XDG_CONFIG_HOME") or "~/.config"
        file = read_settings(env.get("DEV_SKILLS_CONFIG", os.path.join(config_home, "gitmunk", "dev-skills.json")), env)
    except ValueError as exc:
        ap.error(str(exc))
    ap.add_argument("--dry-run", action="store_true", help="list what would go and why the rest stays; change nothing")
    ap.add_argument("--min-age-hours", type=amount, default=setting("MIN_AGE_HOURS", "72"),
                    help="idle time before a /tmp entry or worktree is stale (DEV_CLEAN_MIN_AGE_HOURS, default 72)")
    ap.add_argument("--tmp-names", type=expressions, default=setting("TMP_NAMES", ""),
                    help="more /tmp names: whitespace-separated full-match regular expressions (DEV_CLEAN_TMP_NAMES)")
    ap.add_argument("--docker", type=switch, nargs="?", const=True, default=setting("DOCKER", "off"),
                    help="sweep old exited containers and unused anonymous volumes (DEV_CLEAN_DOCKER, default off)")
    ap.add_argument("--docker-protect", default=setting("DOCKER_PROTECT", ""),
                    type=lambda v: {s.strip() for s in v.split(",") if s.strip()},
                    help="comma-separated container names, Compose or Supabase projects never removed "
                         "(DEV_CLEAN_DOCKER_PROTECT, default none)")
    ap.add_argument("--container-age-days", type=amount, default=setting("CONTAINER_AGE_DAYS", "14"),
                    help="time since a container exited before it goes (DEV_CLEAN_CONTAINER_AGE_DAYS, default 14)")
    ap.add_argument("--server-ports", type=port_list, default=setting("SERVER_PORTS", ""),
                    help="comma-separated ports whose orphaned listeners get SIGTERM (DEV_CLEAN_SERVER_PORTS, "
                         "default none)")
    ap.add_argument("--server-age-hours", type=amount, default=setting("SERVER_AGE_HOURS", "3"),
                    help="age before an orphaned server is stopped (DEV_CLEAN_SERVER_AGE_HOURS, default 3)")
    ap.add_argument("--root", default="/tmp", help=argparse.SUPPRESS)
    ap.add_argument("--proc", default="/proc", help=argparse.SUPPRESS)
    return ap.parse_args(argv)


def main(argv=None, env=None, now=None):
    global PROC, MARK
    args = parse_args(argv, env)
    PROC, MARK = args.proc, ""
    if not process_view_ok():
        again = shlex.join([sys.executable, os.path.abspath(__file__)] + (sys.argv[1:] if argv is None else argv))
        print(f"dev-clean: {UNAVAILABLE}: {PROC}/1 is not init, so processes outside this sandbox are hidden "
              f"and a real run here removes nothing; run it outside the sandbox: {again}")
        if not args.dry_run:
            return 3
        MARK = f" [{UNAVAILABLE}]"
    now, uid = time.time() if now is None else now, os.getuid()
    cutoff = now - args.min_age_hours * 3600
    failed = sweep_tmp(args.root, uid, cutoff, args.dry_run, args.tmp_names)
    failed += sweep_worktrees(os.path.expanduser("~"), cutoff, args.dry_run)
    if args.docker:
        failed += sweep_docker(now, args.container_age_days * 86400, args.dry_run, args.docker_protect)
    for pid, cmd in orphaned_servers(uid, args.server_ports, args.server_age_hours * 3600, now):
        if not args.dry_run:
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                continue
        print(f"dev-clean: {'would stop' if args.dry_run else 'stopped'} orphaned server {pid}: {cmd}{MARK}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
