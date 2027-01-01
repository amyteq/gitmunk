"""Tests for dev-clean (#89). Everything runs on fixtures: a fixture root in place of /tmp, a fixture /proc
(process table, mount table, /proc/1), temporary repositories and recording stubs for gh, docker and
systemctl. Nothing touches this machine's /tmp, worktrees, Docker, processes or systemd units."""
import configparser
import getpass
import io
import json
import os
import re
import signal
import stat
import subprocess
import sys
import tempfile
import time
import types
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest import mock

SCRIPTS = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts")
sys.path.insert(0, SCRIPTS)
import dev_clean  # noqa: E402

# utime() sets ctime to now and ctime cannot be backdated, so the sweep runs with the default 72-hour
# threshold at a clock 73 hours ahead (LATER): fixtures made now are idle, and "fresh" ones get an mtime
# beyond the cutoff (FUTURE).
LATER = time.time() + 73 * 3600
CUTOFF = LATER - 72 * 3600
OLD = time.time() - 3 * 86400
FUTURE = time.time() + 4 * 86400
UID = os.getuid()
USER = getpass.getuser()


def write(path, data):
    with open(path, "wb" if isinstance(data, bytes) else "w") as f:
        f.write(data)


def make(root, name, old=True, file_inside=True):
    path = os.path.join(root, name)
    os.mkdir(path)
    if file_inside:
        write(os.path.join(path, "f"), "x")
    if old:
        for p in (os.path.join(path, "f"), path) if file_inside else (path,):
            os.utime(p, (OLD, OLD))
    return path


def fake_proc(base, init=b"/sbin/init\0splash\0", mounts=("/",)):
    """A fixture /proc: /proc/1/cmdline (None: no /proc/1) and the mount table."""
    proc = os.path.join(base, "proc")  # its name qualifies for nothing, so it is never a candidate
    os.makedirs(os.path.join(proc, "self"))
    if init is not None:
        os.mkdir(os.path.join(proc, "1"))
        write(os.path.join(proc, "1", "cmdline"), init)
    set_mounts(proc, mounts)
    return proc


def set_mounts(proc, mounts):
    write(os.path.join(proc, "self", "mountinfo"),
          "".join(f"{20 + i} 1 0:{i} / {m} rw - tmpfs tmpfs rw\n" for i, m in enumerate(mounts)))


def add_process(proc, pid, cwd="/", root="/", files=()):
    d = os.path.join(proc, str(pid))
    os.makedirs(os.path.join(d, "fd"))
    os.symlink(cwd, os.path.join(d, "cwd"))
    os.symlink(root, os.path.join(d, "root"))
    for fd, target in enumerate(files, 3):
        os.symlink(target, os.path.join(d, "fd", str(fd)))


class Fixture(unittest.TestCase):
    """A fixture root and /proc. main() runs with no DEV_CLEAN_* variables unless a test passes some, its
    worktree sweep is a mock, and docker calls and signals go to recording stubs."""

    def setUp(self):
        self.root = tempfile.mkdtemp()
        self.addCleanup(subprocess.run, ["rm", "-rf", self.root])
        self.proc = fake_proc(self.root)
        self.enterContext(mock.patch.object(dev_clean, "PROC", self.proc))
        self.enterContext(mock.patch.object(dev_clean, "MARK", ""))
        self.sweep_worktrees = self.enterContext(mock.patch.object(dev_clean, "sweep_worktrees", return_value=0))
        self.kill = self.enterContext(mock.patch.object(dev_clean.os, "kill"))
        self.commands, self.docker = [], lambda cmd: subprocess.CompletedProcess(cmd, 127, "", "docker: not found")
        real_run = dev_clean.run

        def run(*cmd):
            self.commands.append(cmd)
            return self.docker(cmd) if cmd[0] == "docker" else real_run(*cmd)
        self.enterContext(mock.patch.object(dev_clean, "run", run))

    def main(self, *args, env=None, now=LATER):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            try:
                code = dev_clean.main(["--root", self.root, "--proc", self.proc, *args], env or {}, now)
            except SystemExit as exc:
                code = exc.code
        self.out, self.err = out.getvalue(), err.getvalue()
        return code

    def found(self, uid=UID, names=()):
        return [p for p, _, _, reason in dev_clean.candidates(self.root, uid, CUTOFF, names) if reason is None]


class SettingsTest(Fixture):
    """AC-1: built-in names, DEV_CLEAN_TMP_NAMES and the parsed defaults."""

    def test_missing_explicit_settings_stops_before_examining_candidates(self):
        selected = os.path.join(self.root, "missing.json")
        with mock.patch.object(dev_clean, "candidates", wraps=dev_clean.candidates) as candidates:
            self.assertEqual(self.main("--dry-run", env={"DEV_SKILLS_CONFIG": selected}), 2)
            self.assertIn(selected, self.err)
            candidates.assert_not_called()

    def test_shared_paths_use_the_selected_file_and_supplied_home(self):
        cfg = os.path.join(self.root, "cfg")
        os.mkdir(cfg)
        path = os.path.join(cfg, "dev-skills.json")
        env = {"HOME": self.root, "DEV_SKILLS_CONFIG": "~/cfg/dev-skills.json"}
        write(path, json.dumps({
            "dev-clean": {"min_age_hours": 11},
            "accounts": ["~", {"dir": "~/other"}, "~name", "$HOME", os.path.join(self.root, "abs")],
            "dev-eval": {"accounts": ["rel/dir"]}, "dev-batch": {"accounts": [{"dir": "rel/dir"}]},
            "dev-export": {"out": "new/"}, "dev-analyse-rp": {"root": "~/packets"},
        }))
        self.assertEqual(dev_clean.parse_args([], env).min_age_hours, 11)
        settings = dev_clean.read_settings_document(path, env)
        self.assertEqual(settings["accounts"], [
            self.root, {"dir": os.path.join(self.root, "other")}, os.path.join(cfg, "~name"),
            os.path.join(cfg, "$HOME"), os.path.join(self.root, "abs")])
        self.assertEqual(settings["dev-eval"]["accounts"], [os.path.join(cfg, "rel/dir")])
        self.assertEqual(settings["dev-batch"]["accounts"], [{"dir": os.path.join(cfg, "rel/dir")}])
        self.assertEqual(settings["dev-export"]["out"], os.path.join(cfg, "new/"))
        self.assertEqual(settings["dev-analyse-rp"]["root"], os.path.join(self.root, "packets"))
        with mock.patch("os.path.expanduser", return_value=self.root):
            self.assertEqual(dev_clean.parse_args([], {"DEV_SKILLS_CONFIG": "~/cfg/dev-skills.json"}).min_age_hours, 11)

        write(path, json.dumps({"dev-export": {"out": "~/archive.zip"}, "dev-analyse-rp": {"root": "rel/packets"}}))
        settings = dev_clean.read_settings_document(path, env)
        self.assertEqual(settings["dev-export"]["out"], os.path.join(self.root, "archive.zip"))
        self.assertEqual(settings["dev-analyse-rp"]["root"], os.path.join(cfg, "rel/packets"))

    def test_settings_comments_leave_json_strings_and_token_boundaries_intact(self):
        path = os.path.join(self.root, "settings.json")
        clean = {"docker_protect": 'https://example.invalid/"//keep/*text*/', "min_age_hours": 11}
        write(path, '// header\n{"dev-clean": /* multi\nline */' + json.dumps(clean) + '} // end')
        self.assertEqual(dev_clean.read_settings(path), clean)
        for text in ('{} /*', '{"dev-clean":{},/**/}', '{"dev-clean":{"min_age_hours":1/**/2}}'):
            write(path, text)
            with self.assertRaisesRegex(ValueError, "invalid JSON"):
                dev_clean.read_settings(path)

    def test_builtin_names_match_exactly(self):  # AC-1 (a)
        for name in ("playwright-artifacts-AbC123", "playwright_chromiumdev_profile-AbC123",
                     ".org.chromium.Chromium.mXRBJq", f"playwright-transform-cache-{UID}", f"pytest-of-{USER}"):
            self.assertTrue(dev_clean.BUILTIN.fullmatch(name), name)
        for name in ("playwright-artifacts-AbC12", "playwright-artifacts-AbC1234",  # 5 and 7 random characters
                     "playwright_chromiumdev_profile-AbC12", ".org.chromium.Chromium.mXRBJqQ",
                     "puppeteer_dev_chrome_profile-vu0dNI", "playwright-report-AbC123", "app-test-AbC123",
                     "playwright-artifacts-AbC_12", "playwright-artifacts-AbC123\n",
                     f"playwright-transform-cache-{UID + 1}", f"playwright-transform-cache-{UID}0",
                     f"pytest-of-{USER}x", f"pytest-of-x{USER}", "pytest-of-", f"pytest-{USER}",
                     "dev-merge.Ab12Cd", f"claude-{UID}", f"cc-daemon-{UID}", ".tmp9HUeFz"):
            self.assertFalse(dev_clean.BUILTIN.fullmatch(name), repr(name))

    def test_tmp_names_qualify_like_builtin_names(self):  # AC-1 (b)
        path = make(self.root, "app-test-AbC123")
        self.assertEqual(self.main(), 0)
        self.assertTrue(os.path.exists(path) and path not in self.out, "no expression: not a candidate")
        env = {"DEV_CLEAN_TMP_NAMES": r"other-[0-9]+  app-test-[A-Za-z0-9]{6}"}
        self.assertEqual(self.main("--dry-run", env=env), 0)
        self.assertIn(f"would remove {path}", self.out)
        self.assertEqual(self.main(env=env), 0)
        self.assertFalse(os.path.exists(path))
        make(self.root, "app-test-AbC123x")  # full match only
        self.assertEqual(self.main(env=env), 0)
        self.assertTrue(os.path.exists(os.path.join(self.root, "app-test-AbC123x")))

    def test_invalid_expression_stops_before_anything_is_listed(self):  # AC-1 (b)
        path = make(self.root, "playwright-artifacts-INVAL1")
        for args, env in (((), {"DEV_CLEAN_TMP_NAMES": "app-( ok"}), (("--tmp-names", "[a-"), {})):
            self.assertEqual(self.main(*args, env=env), 2)
            self.assertEqual(self.out, "")
            self.assertIn("invalid regular expression", self.err)
        self.assertTrue(os.path.exists(path))
        self.sweep_worktrees.assert_not_called()

    def test_defaults_and_overrides(self):  # AC-1 (c)
        args = dev_clean.parse_args([], {})
        self.assertEqual((args.min_age_hours, args.docker, args.docker_protect, args.server_ports, args.tmp_names,
                          args.container_age_days, args.server_age_hours, args.dry_run),
                         (72, False, set(), set(), [], 14, 3, False))
        env = {"DEV_CLEAN_MIN_AGE_HOURS": "24", "DEV_CLEAN_DOCKER": " On ", "DEV_CLEAN_DOCKER_PROTECT": "a, b,,",
               "DEV_CLEAN_SERVER_PORTS": "43210, 43211", "DEV_CLEAN_CONTAINER_AGE_DAYS": "30",
               "DEV_CLEAN_SERVER_AGE_HOURS": "6", "DEV_CLEAN_TMP_NAMES": "x-[0-9]+"}
        args = dev_clean.parse_args([], env)
        self.assertEqual((args.min_age_hours, args.docker, args.docker_protect, args.server_ports,
                          args.container_age_days, args.server_age_hours, [r.pattern for r in args.tmp_names]),
                         (24, True, {"a", "b"}, {43210, 43211}, 30, 6, ["x-[0-9]+"]))
        args = dev_clean.parse_args(["--min-age-hours", "100", "--docker", "off", "--docker-protect", "c",
                                     "--server-ports", "43212", "--container-age-days", "1",
                                     "--server-age-hours", "1", "--tmp-names", "y"], env)
        self.assertEqual((args.min_age_hours, args.docker, args.docker_protect, args.server_ports,
                          args.container_age_days, args.server_age_hours, [r.pattern for r in args.tmp_names]),
                         (100, False, {"c"}, {43212}, 1, 1, ["y"]), "a flag wins over its variable")
        self.assertTrue(dev_clean.parse_args(["--docker"], {}).docker)

    def test_invalid_settings_exit_2(self):  # AC-1 (b), (c)
        for env in ({"DEV_CLEAN_MIN_AGE_HOURS": "-1"}, {"DEV_CLEAN_MIN_AGE_HOURS": "inf"},
                    {"DEV_CLEAN_DOCKER": "maybe"}, {"DEV_CLEAN_SERVER_PORTS": "99999"},
                    {"DEV_CLEAN_SERVER_PORTS": "http"}, {"DEV_CLEAN_CONTAINER_AGE_DAYS": "x"}):
            self.assertEqual(self.main(env=env), 2, env)
            self.assertEqual(self.out, "", env)
        self.sweep_worktrees.assert_not_called()


class TmpTest(Fixture):
    """AC-2: /tmp entries."""

    def test_stale_idle_owned_entries_are_listed_then_removed(self):  # AC-2 (a)
        stale = make(self.root, f"pytest-of-{USER}")
        os.makedirs(os.path.join(stale, "pytest-1", "test_x0"))
        nested = os.path.join(stale, "pytest-1", "test_x0", "out.txt")
        write(nested, "x" * 5000)
        for p in (nested, os.path.join(stale, "pytest-1", "test_x0"), os.path.join(stale, "pytest-1"), stale):
            os.utime(p, (OLD, OLD))
        regular = os.path.join(self.root, "playwright-artifacts-FILE01")
        write(regular, "trace")
        self.assertEqual(sorted(self.found()), sorted([stale, regular]))
        self.assertEqual(self.main("--dry-run"), 0)
        self.assertIn(f"would remove {stale} (", self.out)
        self.assertIn(f"would remove {regular} (", self.out)
        self.assertTrue(os.path.exists(nested) and os.path.exists(regular), "dry run must not delete")
        self.assertEqual(self.main(), 0)
        self.assertFalse(os.path.lexists(stale) or os.path.lexists(regular))
        self.assertIn(f"removed {stale}", self.out)
        self.assertEqual([n for n in os.listdir(self.root) if n.startswith(dev_clean.QUARANTINE)], [])

    def test_a_recent_change_inside_keeps_the_entry(self):  # AC-2 (b)
        fresh = make(self.root, "playwright-artifacts-BBBBBB")
        os.utime(os.path.join(fresh, "f"), (FUTURE, FUTURE))
        nested = make(self.root, "playwright-artifacts-NESTED")
        os.makedirs(os.path.join(nested, "a", "b"))
        write(os.path.join(nested, "a", "b", "f"), "")
        os.utime(os.path.join(nested, "a", "b", "f"), (FUTURE, FUTURE))
        self.assertEqual(self.main(), 0)
        for path in (fresh, nested):
            self.assertTrue(os.path.exists(path))
            self.assertIn(f"kept {path}: changed within the idle threshold", self.out)

    def test_recent_ctime_keeps_dir_despite_old_mtime(self):  # AC-2 (b): ctime counts as a change
        path = make(self.root, "playwright-artifacts-CTIME1")  # mtime OLD, ctime now
        self.assertEqual(self.main(now=time.time()), 0)
        self.assertTrue(os.path.exists(path))

    def test_other_names_are_neither_listed_nor_touched(self):  # AC-2 (c)
        others = [make(self.root, n) for n in ("dev-merge.Ab12Cd", f"claude-{UID}", "app-test-AbC123",
                                                 "playwright-artifacts-AbC12", f"pytest-of-{USER}x")]
        for args in (("--dry-run",), ()):
            self.assertEqual(self.main(*args), 0)
            for path in others:
                self.assertTrue(os.path.exists(os.path.join(path, "f")), path)
                self.assertNotIn(path, self.out)

    def test_another_owner_or_a_symlink_keeps_the_entry(self):  # AC-2 (d)
        path = make(self.root, "playwright-artifacts-OWNER1")
        reasons = {p: r for p, _, _, r in dev_clean.candidates(self.root, UID + 1, CUTOFF)}
        self.assertEqual(reasons, {path: "owned by another user"})
        target = make(self.root, "keep-me")
        link = os.path.join(self.root, "playwright-artifacts-SYMLNK")
        os.symlink(target, link)
        fifo = os.path.join(self.root, "playwright-artifacts-FIFO01")
        os.mkfifo(fifo)
        self.assertEqual(self.main(), 0)
        for kept in (target, os.path.join(target, "f"), link, fifo):
            self.assertTrue(os.path.lexists(kept), kept)
        self.assertIn(f"kept {link}: not a directory or regular file", self.out)

    def test_socket_inside_keeps_dir(self):  # AC-2 (e)
        path = make(self.root, ".org.chromium.Chromium.SOCKT1")
        os.mknod(os.path.join(path, "SingletonSocket"), stat.S_IFSOCK | 0o600)  # same inode type bind() creates
        os.utime(path, (OLD, OLD))
        self.assertEqual(self.found(), [])
        self.main()
        self.assertTrue(os.path.exists(os.path.join(path, "SingletonSocket")))
        self.assertIn(f"kept {path}: holds a socket", self.out)

    def test_bind_mount_inside_keeps_dir(self):  # AC-2 (e)
        path = make(self.root, "playwright-artifacts-MOUNT1")
        sub = os.path.join(path, "data")
        os.mkdir(sub)
        os.utime(path, (OLD, OLD))
        set_mounts(self.proc, ("/", sub))
        self.main()
        self.assertTrue(os.path.exists(sub))
        self.assertIn(f"kept {path}: holds a mount point", self.out)

    def test_other_filesystem_inside_keeps_dir(self):  # AC-2 (e): a mount the mount table does not show
        path = make(self.root, "playwright-artifacts-MOUNT3")
        sub = os.path.join(path, "data")
        os.mkdir(sub)
        real = os.lstat

        def lstat(p):
            st = real(p)
            if p != sub:
                return st
            return types.SimpleNamespace(st_mode=st.st_mode, st_dev=st.st_dev + 1, st_blocks=st.st_blocks,
                                         st_mtime=st.st_mtime, st_ctime=st.st_ctime)
        with mock.patch.object(dev_clean.os, "lstat", lstat):
            self.main()
        self.assertTrue(os.path.isdir(sub))
        self.assertIn(f"kept {path}: holds a mount point", self.out)

    def test_bind_mount_made_during_proc_walk_keeps_dir(self):  # AC-2 (e), (g): mountinfo re-read at final check
        path = make(self.root, "playwright-artifacts-MOUNT2")
        q = os.path.join(self.root, dev_clean.QUARANTINE + os.path.basename(path))
        os.mkdir(os.path.join(path, "data"))
        tables = iter([{"/"}])  # 1: candidate selection; later: mounted during the /proc walk
        with mock.patch.object(dev_clean, "mount_points", lambda: next(tables, {"/", os.path.join(q, "data")})):
            self.main()
        self.assertTrue(os.path.exists(os.path.join(path, "data")))

    def test_mountinfo_paths_are_unescaped(self):
        info = os.path.join(self.root, "mountinfo")
        write(info, r"36 35 0:30 /src /tmp/run\040name/data\134x\011y rw - tmpfs tmpfs rw" "\n")
        mounts = dev_clean.mount_points(info)
        self.assertEqual(mounts, {"/tmp/run name/data\\x\ty"})
        self.assertTrue(dev_clean.in_use("/tmp/run name", mounts))

    @unittest.skipIf(os.geteuid() == 0, "root can read everything")
    def test_unreadable_descendant_keeps_whole_dir(self):  # AC-2 (e)
        path = make(self.root, "playwright-artifacts-NOREAD")
        locked = os.path.join(path, "locked")
        os.mkdir(locked)
        os.chmod(locked, 0)
        self.addCleanup(os.chmod, locked, 0o700)
        self.assertEqual(self.found(), [])
        self.main()
        self.assertTrue(os.path.exists(os.path.join(path, "f")), "readable siblings must survive")
        self.assertIn(f"kept {path}: not fully readable", self.out)

    @unittest.skipIf(os.geteuid() == 0, "root can read everything")
    def test_unreadable_regular_file_keeps_entry(self):  # AC-2 (e)
        nested = make(self.root, "playwright-artifacts-NOREA2")
        top = os.path.join(self.root, "playwright-artifacts-NOREA3")
        write(top, "")
        for f in (os.path.join(nested, "f"), top):
            os.chmod(f, 0)
            os.utime(f, (OLD, OLD))
        os.utime(nested, (OLD, OLD))
        self.assertEqual(self.found(), [])
        self.main()
        self.assertTrue(os.path.exists(os.path.join(nested, "f")) and os.path.exists(top))

    def test_entry_used_by_a_process_is_kept(self):  # AC-2 (f)
        by_cwd = make(self.root, "playwright-artifacts-CWD001")
        by_root = make(self.root, "playwright-artifacts-ROOT01")
        by_file = make(self.root, "playwright-artifacts-FILE02")
        add_process(self.proc, 4242, cwd=by_cwd)
        add_process(self.proc, 4243, root=by_root)
        add_process(self.proc, 4244, files=("/dev/null", os.path.join(by_file, "f")))
        self.assertEqual(self.main(), 0)
        for path in (by_cwd, by_root, by_file):
            self.assertTrue(os.path.exists(os.path.join(path, "f")), path)
            self.assertIn(f"kept {path}: in use", self.out)

    def test_uninspectable_process_does_not_block_the_run(self):  # rule d sees only inspectable processes
        path = make(self.root, "playwright-artifacts-DENY01")
        add_process(self.proc, 4242, cwd=path)
        orig = os.readlink

        def denied(p):
            if p.endswith("/4242/cwd"):
                raise PermissionError(13, "denied", p)
            return orig(p)

        with mock.patch.object(dev_clean.os, "readlink", denied):
            self.main()
        self.assertFalse(os.path.exists(path))

    def test_process_use_after_scan_keeps_dir(self):  # AC-2 (g)
        path = make(self.root, "playwright-artifacts-LATE01")
        used = set()
        real_scan = dev_clean.scan

        def scan_then_open(p, cutoff, own=None):
            result = real_scan(p, cutoff, own)
            used.add(os.path.join(p, "f"))  # someone opens a file right after the scan
            return result

        with mock.patch.object(dev_clean, "scan", scan_then_open), \
                mock.patch.object(dev_clean, "paths_in_use", lambda: set(used)):
            self.main()
        self.assertTrue(os.path.exists(path))

    def test_use_that_starts_before_the_rename_restores_the_dir(self):  # AC-2 (g): quarantine recheck
        path = make(self.root, "playwright-artifacts-QUAR01")
        q = os.path.join(self.root, dev_clean.QUARANTINE + "playwright-artifacts-QUAR01")
        # Unused at the first check; after the rename /proc shows a file open under the new name.
        with mock.patch.object(dev_clean, "paths_in_use", side_effect=[set(), {os.path.join(q, "f")}]):
            self.assertEqual(self.main(), 0)
        self.assertTrue(os.path.exists(os.path.join(path, "f")), "renamed back and kept")
        self.assertFalse(os.path.lexists(q))
        self.assertIn(f"kept {path}: changed or in use during the sweep", self.out)

    def test_leftover_quarantine_is_removed(self):
        q = make(self.root, dev_clean.QUARANTINE + "playwright-artifacts-LEFT01")  # from an interrupted run
        self.main()
        self.assertFalse(os.path.exists(q))

    def run_with_proc_walk(self, meanwhile, during=0):
        calls = []

        def walk():
            if len(calls) == during:
                meanwhile()  # only during the given /proc walk (0: candidate check, 1: final recheck)
            calls.append(1)
            return set()
        with mock.patch.object(dev_clean, "paths_in_use", walk):
            self.main()
        return len(calls)

    def test_change_during_proc_walk_keeps_dir(self):  # AC-2 (g)
        for during in (0, 1):
            path = make(self.root, f"playwright-artifacts-CHNG0{during}")
            q = os.path.join(self.root, dev_clean.QUARANTINE + os.path.basename(path))
            # written and closed while /proc is walked; in the final walk it is already quarantined
            self.assertEqual(self.run_with_proc_walk(
                lambda: os.utime(os.path.join(q if during else path, "f"), (FUTURE, FUTURE)), during), 2)
            self.assertTrue(os.path.exists(os.path.join(path, "f")), during)

    def test_change_to_the_root_only_during_proc_walk_keeps_dir(self):  # AC-2 (g): root stamps after our rename
        for during in (0, 1):
            for change in ("unlink", "chmod"):
                name = f"playwright-artifacts-{change[:4]}0{during}"
                path = make(self.root, name)
                q = os.path.join(self.root, dev_clean.QUARANTINE + name)
                write(os.path.join(path, "g"), "")
                os.utime(os.path.join(path, "g"), (OLD, OLD))
                os.utime(path, (OLD, OLD))

                def meanwhile():  # touches only the entry itself: in the final walk it is quarantined
                    d = q if during else path
                    os.unlink(os.path.join(d, "g")) if change == "unlink" else os.chmod(d, 0o700)
                self.run_with_proc_walk(meanwhile, during)
                self.assertTrue(os.path.exists(os.path.join(path, "f")), (during, change))
                subprocess.run(["rm", "-rf", path], check=True)  # still a candidate: keep the walk count exact

    def test_quarantine_never_replaces_an_existing_entry(self):  # AC-2 (g)
        name = "playwright-artifacts-FILE03"
        path, q = os.path.join(self.root, name), os.path.join(self.root, dev_clean.QUARANTINE + name)
        for p, text in ((path, "old"), (q, "live")):
            write(p, text)
        os.utime(q, (FUTURE, FUTURE))  # an interrupted run's quarantine that is in use again
        self.main()
        with open(q) as f:
            self.assertEqual(f.read(), "live", "forward rename must not overwrite it")
        os.unlink(q)

        def recreate():  # the producer writes a new file by name while the quarantine is rechecked
            write(path, "new")
            os.utime(path, (FUTURE, FUTURE))
            os.utime(q, (FUTURE, FUTURE))  # and the old one was changed too, so the recheck fails
        self.run_with_proc_walk(recreate, during=1)
        with open(path) as f:
            self.assertEqual(f.read(), "new", "rollback must not overwrite it")
        self.assertTrue(os.path.exists(q), "kept quarantined for the next run")
        self.assertIn(f"kept {q}: {path} was recreated during the sweep", self.out, "the old entry's location")

    def test_replacement_during_proc_walk_keeps_dir(self):  # AC-2 (g)
        path = make(self.root, "playwright-artifacts-REPL01")

        def replace():
            os.rename(path, os.path.join(self.root, "moved"))
            make(self.root, "playwright-artifacts-REPL01")  # same name, a different idle directory
        self.run_with_proc_walk(replace)
        self.assertTrue(os.path.exists(path))


class GateTest(Fixture):
    """AC-4: a real run acts only where /proc/1 is init."""

    def test_init_or_systemd_proceeds(self):  # AC-4 (a)
        for init in (b"/sbin/init\0", b"/usr/lib/systemd/systemd\0--switched-root\0", b"systemd\0"):
            write(os.path.join(self.proc, "1", "cmdline"), init)
            path = make(self.root, "playwright-artifacts-GATE01")
            self.sweep_worktrees.reset_mock()
            self.assertEqual(self.main(), 0, init)
            self.assertFalse(os.path.exists(path), init)
            self.assertNotIn(dev_clean.UNAVAILABLE, self.out)
            self.assertFalse(self.sweep_worktrees.call_args.args[2], "real worktree sweep")

    def test_anything_else_removes_nothing(self):  # AC-4 (b)
        for init in (b"bash\0-c\0x\0", b"/usr/bin/bwrap\0", b"", None):
            if init is None:
                subprocess.run(["rm", "-rf", os.path.join(self.proc, "1")], check=True)
            else:
                write(os.path.join(self.proc, "1", "cmdline"), init)
            path = make(self.root, "playwright-artifacts-GATE02")
            self.sweep_worktrees.reset_mock()
            code = self.main("--docker", "--server-ports", "43210", env={"DEV_CLEAN_DOCKER": "on"})
            self.assertEqual(code, 3, init)
            self.assertTrue(os.path.exists(path), init)
            self.assertIn(f"{dev_clean.UNAVAILABLE}:", self.out)
            self.assertIn("run it outside the sandbox: ", self.out)
            self.assertIn(f"dev_clean.py --root {self.root}", self.out)
            self.sweep_worktrees.assert_not_called()
            self.assertEqual(self.commands, [], "no docker call")
            self.kill.assert_not_called()
            self.assertEqual(self.main("--dry-run"), 0, init)
            self.assertIn(f"would remove {path} (", self.out)
            self.assertIn(f"[{dev_clean.UNAVAILABLE}]", self.out.split(f"would remove {path}")[1].splitlines()[0])
            self.assertTrue(self.sweep_worktrees.call_args.args[2], "the dry run still plans worktrees")
            subprocess.run(["rm", "-rf", path], check=True)


class MainTest(Fixture):
    """AC-5 (a), (c): Docker and the server stop act only when configured."""

    def test_defaults_run_no_docker_and_send_no_signal(self):  # AC-5 (a)
        os.mkdir(os.path.join(self.root, "srv"))
        proc = OrphanedServerTest.build(os.path.join(self.root, "srv"))
        OrphanedServerTest.server(proc, 101, 43210)
        self.assertEqual(dev_clean.parse_args([], {}).server_ports, set())
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertEqual(dev_clean.main(["--root", self.root, "--proc", proc], {}, time.time()), 0)
        self.assertEqual([c for c in self.commands if c[0] == "docker"], [])
        self.kill.assert_not_called()
        with redirect_stdout(out):
            self.assertEqual(dev_clean.main(["--root", self.root, "--proc", proc],
                                            {"DEV_CLEAN_SERVER_PORTS": "43210"}, time.time()), 0)
        self.kill.assert_called_once_with(101, signal.SIGTERM)

    def test_docker_missing_or_failing_skips_only_docker(self):  # AC-5 (c)
        for docker in (lambda cmd: subprocess.CompletedProcess(cmd, 127, "", "docker: not found"),
                       lambda cmd: subprocess.CompletedProcess(cmd, 1, "", "Cannot connect to the Docker daemon")):
            self.docker = docker
            path = make(self.root, "playwright-artifacts-DOCK01")
            self.sweep_worktrees.reset_mock()
            self.assertEqual(self.main(env={"DEV_CLEAN_DOCKER": "on"}), 0)
            self.assertIn("docker unavailable; containers and volumes skipped", self.out)
            self.assertFalse(os.path.exists(path), "the /tmp part still runs")
            self.sweep_worktrees.assert_called_once()
            self.assertNotIn("rm", [c[1] for c in self.commands if c[0] == "docker"])

    def test_docker_settings_reach_the_sweep(self):  # AC-5 (b)
        with mock.patch.object(dev_clean, "sweep_docker", return_value=0) as sweep:
            self.main(env={"DEV_CLEAN_DOCKER": "1", "DEV_CLEAN_DOCKER_PROTECT": "billing,notes-sb",
                           "DEV_CLEAN_CONTAINER_AGE_DAYS": "14"})
        self.assertEqual(sweep.call_args.args, (LATER, 14 * 86400, False, {"billing", "notes-sb"}))

    def test_failures_are_reported(self):
        with mock.patch.object(dev_clean, "sweep_docker", return_value=1):
            self.assertEqual(self.main("--docker"), 1)


def git(*args, cwd):
    subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", *args], cwd=cwd, check=True,
                   capture_output=True)


class WorktreeTest(unittest.TestCase):
    """AC-3: real git worktrees in temporary repositories; only the GitHub PR lookup is a stub. Every test
    also checks that no command it recorded deletes a branch, prunes worktrees or forces (AC-3 (j))."""

    def setUp(self):
        self.base = tempfile.mkdtemp()
        self.addCleanup(subprocess.run, ["rm", "-rf", self.base])
        self.home = os.path.join(self.base, "home")
        self.repo = self.init(os.path.join(self.home, "proj"))  # one level below home
        self.repo2 = self.init(os.path.join(self.home, "group", "proj2"))  # two levels below home
        self.scratch = os.path.join(self.base, "scratch")
        os.makedirs(self.scratch)
        self.enterContext(mock.patch.object(dev_clean, "PROC", fake_proc(self.base)))
        self.enterContext(mock.patch.object(dev_clean, "MARK", ""))
        self.commands = []
        real_run = dev_clean.run

        def record(*cmd):
            self.commands.append(cmd)
            return real_run(*cmd)
        self.enterContext(mock.patch.object(dev_clean, "run", record))
        self.merged = "1"
        real_out = dev_clean.out
        self.enterContext(mock.patch.object(
            dev_clean, "out", lambda *cmd: self.merged if cmd[0] == "gh" else real_out(*cmd)))
        self.enterContext(mock.patch.object(dev_clean, "paths_in_use", return_value=set()))
        self.addCleanup(self.assert_no_forbidden_command)

    def assert_no_forbidden_command(self):  # AC-3 (j)
        for cmd in self.commands:
            self.assertNotIn("--force", cmd)
            self.assertNotIn("-f", cmd)
            self.assertFalse(cmd[0] == "git" and "branch" in cmd, cmd)
            self.assertFalse(cmd[0] == "git" and "prune" in cmd, cmd)

    @staticmethod
    def init(repo):
        os.makedirs(repo)
        git("init", "-q", "-b", "main", cwd=repo)
        write(os.path.join(repo, "a"), "")
        git("add", "a", cwd=repo)
        git("commit", "-qm", "init", cwd=repo)
        git("remote", "add", "origin", "https://github.com/example-org/example-repo.git", cwd=repo)
        return repo

    def add(self, path, repo=None):
        git("worktree", "add", "-q", "--detach", path, cwd=repo or self.repo)
        return path

    def sweep(self, dry_run=False, cutoff=CUTOFF):
        out = io.StringIO()
        with redirect_stdout(out), redirect_stderr(io.StringIO()):
            code = dev_clean.sweep_worktrees(self.home, cutoff, dry_run, roots=(self.scratch,))
        self.out = out.getvalue()
        return code

    def listed(self, repo=None):
        r = subprocess.run(["git", "worktree", "list", "--porcelain"], cwd=repo or self.repo, capture_output=True,
                           text=True)
        return [line.split(" ", 1)[1] for line in r.stdout.splitlines() if line.startswith("worktree ")][1:]

    def test_merged_clean_worktrees_and_their_run_dir_are_removed(self):  # AC-3 (a), (i)
        run_dir = os.path.join(self.scratch, "dev-review-pr7")
        wt = self.add(os.path.join(run_dir, "review-wt"))
        write(os.path.join(run_dir, "prompt.md"), "")
        claude_wt = self.add(os.path.join(self.repo, ".claude", "worktrees", "pr7-review-2"))
        deep_wt = self.add(os.path.join(self.repo2, ".claude", "worktrees", "issue-2"), self.repo2)
        self.assertEqual(sorted(dev_clean.agent_worktrees(self.home, (self.scratch,))),
                         sorted([wt, claude_wt, deep_wt]))
        self.assertEqual(self.sweep(dry_run=True), 0)
        for path in (wt, claude_wt, deep_wt):
            self.assertTrue(os.path.exists(path), "dry run must not remove")
            self.assertIn(f"would remove merged worktree {path}", self.out)
        self.assertIn(f"would remove scratch dir {run_dir}", self.out)
        self.assertEqual(self.sweep(), 0)
        self.assertFalse(os.path.exists(run_dir), "scratch run dir goes with its worktree")
        self.assertFalse(os.path.exists(claude_wt) or os.path.exists(deep_wt))
        self.assertTrue(os.path.isdir(os.path.join(self.repo, ".claude", "worktrees")), "never the worktrees dir")
        self.assertEqual(self.listed() + self.listed(self.repo2), [], "git metadata is cleaned up too")
        removes = [c for c in self.commands if c[3:5] == ("worktree", "remove")]
        self.assertEqual(sorted(removes), sorted([("git", "-C", self.repo, "worktree", "remove", claude_wt),
                                                  ("git", "-C", self.repo2, "worktree", "remove", deep_wt),
                                                  ("git", "-C", self.repo, "worktree", "remove", wt)]))

    def copy_worktree(self, wt, dest=None):
        dest = dest or os.path.join(self.scratch, "run1", "copy")
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        subprocess.run(["cp", "-a", wt, dest], check=True)
        return dest

    def assert_kept_worktree(self, path, reason, count=1):
        self.assertIn(f"kept worktree {path}: {reason}", self.out)
        self.assertIn(f"{count} {reason}", self.out.splitlines()[-1])
        self.assertNotIn(f"would remove merged worktree {path}", self.out)
        self.assertTrue(os.path.isdir(path))

    def test_copy_of_locked_worktree_skips_pr_lookup(self):  # Issue #313 AC-2 (1)
        wt = self.add(os.path.join(self.repo, ".claude", "worktrees", "pr7-review"))
        git("worktree", "lock", wt, cwd=self.repo)
        copy = self.copy_worktree(wt)
        with mock.patch.object(dev_clean, "out", wraps=dev_clean.out) as out:
            for dry_run in (True, False):
                self.assertEqual(self.sweep(dry_run), 0, self.out)
                self.assert_kept_worktree(copy, "registered at another path")
                self.assert_kept_worktree(wt, "locked or not clean")
            self.assertFalse(any(call.args[0] == "gh" for call in out.call_args_list))

    def test_copy_survives_removal_of_original_and_next_sweep(self):  # Issue #313 AC-2 (2)
        wt = self.add(os.path.join(self.repo, ".claude", "worktrees", "pr7-review"))
        copy = self.copy_worktree(wt)
        self.assertEqual(self.sweep(dry_run=True), 0, self.out)
        self.assertIn(f"would remove merged worktree {wt}", self.out)
        self.assert_kept_worktree(copy, "registered at another path")
        self.assertEqual(self.sweep(), 0, self.out)
        self.assertFalse(os.path.exists(wt))
        self.assert_kept_worktree(copy, "registered at another path")
        self.assertEqual(self.sweep(), 0, self.out)
        self.assert_kept_worktree(copy, "git metadata unreadable")

    def test_copy_keeps_shared_scratch_dir(self):  # Issue #313 AC-2 (3)
        run_dir = os.path.join(self.scratch, "run1")
        wt = self.add(os.path.join(run_dir, "wt"))
        copy = self.copy_worktree(wt)
        self.assertEqual(self.sweep(), 0, self.out)
        self.assertFalse(os.path.exists(wt))
        self.assert_kept_worktree(copy, "registered at another path")
        self.assertTrue(os.path.isdir(run_dir))

    def test_moved_worktree_stays_until_repaired(self):  # Issue #313 AC-2 (4)
        wt = self.add(os.path.join(self.scratch, "run1", "wt"))
        moved = os.path.join(self.scratch, "run1", "moved")
        os.rename(wt, moved)
        self.assertEqual(self.sweep(), 0, self.out)
        self.assert_kept_worktree(moved, "registered at another path")
        git("worktree", "repair", moved, cwd=self.repo)
        self.assertEqual(self.sweep(), 0, self.out)
        self.assertIn(f"removed merged worktree {moved}", self.out)
        self.assertFalse(os.path.exists(moved))

    def test_copy_registration_checked_before_idle_time(self):  # Issue #313 AC-2 (5)
        wt = self.add(os.path.join(self.repo, ".claude", "worktrees", "pr7-review"))
        copy = self.copy_worktree(wt)
        self.assertEqual(self.sweep(cutoff=OLD), 0, self.out)
        self.assert_kept_worktree(copy, "registered at another path")
        self.assert_kept_worktree(wt, "active recently")

    def test_copies_require_the_full_registered_path(self):  # Issue #313 AC-2 F001
        parent = os.path.join(self.repo, ".claude", "worktrees")
        wt = self.add(os.path.join(parent, "pr7-review-2"))
        mirror = os.path.join(self.home, "mirror")
        subprocess.run(["cp", "-a", self.repo, mirror], check=True)
        same_name = os.path.join(mirror, ".claude", "worktrees", "pr7-review-2")
        prefix = self.copy_worktree(wt, os.path.join(parent, "pr7-review"))
        suffix = self.copy_worktree(wt, wt + "-copy")
        linked = os.path.join(self.scratch, "linked")
        subprocess.run(["cp", "-al", wt, linked], check=True)
        self.assertEqual(self.sweep(), 0, self.out)
        self.assertFalse(os.path.exists(wt))
        for copy in (same_name, prefix, suffix, linked):
            with self.subTest(copy=copy):
                self.assert_kept_worktree(copy, "registered at another path", count=4)

    def test_relative_registration_keeps_only_copy(self):  # Issue #313 AC-3 (1)
        version = subprocess.check_output(["git", "--version"], text=True).split()[2]
        if tuple(map(int, version.split(".")[:2])) < (2, 48):
            self.skipTest("worktree.useRelativePaths requires Git 2.48 or newer")
        parent = os.path.join(self.repo, ".claude", "worktrees")
        wt = os.path.join(parent, "pr7-review")
        git("-c", "worktree.useRelativePaths=true", "worktree", "add", "-q", "--detach", wt, cwd=self.repo)
        copy = self.copy_worktree(wt, os.path.join(parent, "pr7-copy"))
        self.assertEqual(self.sweep(), 0, self.out)
        self.assertFalse(os.path.exists(wt))
        self.assert_kept_worktree(copy, "registered at another path")

    def test_registration_through_symlink_matches_worktree(self):  # Issue #313 AC-3 (2)
        wt = self.add(os.path.join(self.scratch, "run1", "wt"))
        alias = os.path.join(self.base, "scratch-alias")
        os.symlink(self.scratch, alias)
        gitdir = subprocess.check_output(["git", "rev-parse", "--absolute-git-dir"], cwd=wt, text=True).strip()
        write(os.path.join(gitdir, "gitdir"), os.path.join(alias, "run1", "wt", ".git") + "\n")
        self.assertEqual(self.sweep(dry_run=True), 0, self.out)
        self.assertIn(f"would remove merged worktree {wt}", self.out)
        self.assertEqual(self.sweep(), 0, self.out)
        self.assertFalse(os.path.exists(wt))

    def test_registered_worktree_removal_failure_counts(self):  # Issue #313 AC-3 (3)
        wt = self.add(os.path.join(self.scratch, "run1", "wt"))
        real_run = dev_clean.run

        def run(*cmd):
            if cmd[3:6] == ("worktree", "remove", wt):
                git("worktree", "lock", wt, cwd=self.repo)  # after the sweep's final check
                result = real_run(*cmd)
                self.assertEqual(result.returncode, 128)
                return result
            return real_run(*cmd)

        with mock.patch.object(dev_clean, "run", run):
            self.assertEqual(self.sweep(), 1, self.out)
        self.assertIn("1 failed", self.out.splitlines()[-1])
        self.assertTrue(os.path.isdir(wt))

    def test_submodule_without_gitdir_is_kept(self):  # Issue #313 AC-3 (4)
        clone = self.init(os.path.join(self.scratch, "run1", "clone"))
        git("-c", "protocol.file.allow=always", "submodule", "add", "-q", self.repo, "sub", cwd=clone)
        sub = os.path.join(clone, "sub")
        git("remote", "set-url", "origin", "https://github.com/example-org/example-repo.git", cwd=sub)
        self.assertEqual(self.sweep(), 0, self.out)
        self.assert_kept_worktree(sub, "git metadata unreadable")

    def test_relative_registration_in_scratch_root(self):  # Issue #313 AC-3 F001
        version = subprocess.check_output(["git", "--version"], text=True).split()[2]
        if tuple(map(int, version.split(".")[:2])) < (2, 48):
            self.skipTest("worktree.useRelativePaths requires Git 2.48 or newer")
        wt = os.path.join(self.scratch, "wt")
        git("-c", "worktree.useRelativePaths=true", "worktree", "add", "-q", "--detach", wt, cwd=self.repo)
        self.assertEqual(self.sweep(), 0, self.out)
        self.assertIn(f"removed merged worktree {wt}", self.out)
        self.assertFalse(os.path.exists(wt))

    def test_unreadable_registrations_do_not_stop_sweep(self):  # Issue #313 AC-3 F001
        parent = os.path.join(self.repo, ".claude", "worktrees")
        entries = {
            "empty": b"", "blank": b"\r\n", "directory": None,
            "nul": b"bad\0dir/.git\n",
            "tail": os.fsencode(os.path.join(parent, "tail", ".git")) + b"\0\n",
            "bytes": os.fsencode(os.path.join(parent, "bytes", ".git")) + b"\xff\n",
            "wrong": os.fsencode(os.path.join(parent, "wrong", "other")) + b"\n",
        }
        for name, data in entries.items():
            wt = self.add(os.path.join(parent, name))
            gitdir = subprocess.check_output(["git", "rev-parse", "--absolute-git-dir"], cwd=wt, text=True).strip()
            entry = os.path.join(gitdir, "gitdir")
            if data is None:
                os.unlink(entry)
                os.mkdir(entry)
            else:
                write(entry, data)
        other = self.add(os.path.join(self.scratch, "other"), self.repo2)
        self.assertEqual(self.sweep(), 0, self.out)
        for name in entries:
            with self.subTest(name=name):
                self.assert_kept_worktree(os.path.join(parent, name), "git metadata unreadable", count=len(entries))
        self.assertIn(f"removed merged worktree {other}", self.out)
        self.assertFalse(os.path.exists(other))

    def test_registered_worktree_with_symlinked_git_file(self):  # Issue #313 AC-3 F002
        wt = self.add(os.path.join(self.scratch, "run1", "wt"))
        gitfile = os.path.join(wt, ".git")
        target = os.path.join(self.base, "gitfile")
        os.rename(gitfile, target)
        os.symlink(target, gitfile)
        self.assertEqual(self.sweep(), 0, self.out)
        self.assertIn(f"removed merged worktree {wt}", self.out)
        self.assertFalse(os.path.exists(wt))

    def test_registered_worktree_under_non_utf8_directory(self):  # Issue #313 AC-3 F002
        wt = self.add(os.path.join(self.scratch, os.fsdecode(b"run-\xff"), "wt"))
        self.assertEqual(self.sweep(), 0, self.out)
        self.assertIn(f"removed merged worktree {wt}", self.out)
        self.assertFalse(os.path.exists(wt))

    def test_worktrees_reached_through_an_ancestor_symlink_are_skipped(self):  # AC-3 (h)
        claude_wt = self.add(os.path.join(self.repo, ".claude", "worktrees", "issue-1"))
        scratch_wt = self.add(os.path.join(self.scratch, "run1", "wt"))
        os.symlink(self.repo, os.path.join(self.home, "alias"))  # repo alias matched by the home globs
        scratch_alias = os.path.join(self.base, "scratch-alias")
        os.symlink(self.scratch, scratch_alias)
        self.assertEqual(sorted(dev_clean.agent_worktrees(self.home, (self.scratch, scratch_alias))),
                         sorted([claude_wt, scratch_wt]))

    def test_untracked_modified_or_locked_worktrees_are_kept_and_previewed_as_kept(self):  # AC-3 (b), (c)
        untracked = self.add(os.path.join(self.repo, ".claude", "worktrees", "pr7-writer"))
        write(os.path.join(untracked, "notes.md"), "")
        modified = self.add(os.path.join(self.scratch, "run2", "wt"))
        write(os.path.join(modified, "a"), "work in progress")
        locked = self.add(os.path.join(self.scratch, "run3", "wt"))
        git("worktree", "lock", locked, cwd=self.repo)
        self.assertEqual(self.sweep(dry_run=True), 0)
        self.assertIn("would remove 0 merged worktrees; kept 3 (3 locked or not clean)", self.out)
        self.assertIn(f"kept worktree {locked}: locked or not clean", self.out)
        self.assertNotIn("scratch dir", self.out)
        self.assertEqual(self.sweep(), 0)
        self.assertTrue(os.path.exists(os.path.join(untracked, "notes.md")))
        self.assertTrue(os.path.exists(os.path.join(modified, "a")))
        self.assertEqual(len(self.listed()), 3)

    def test_git_settings_that_hide_changes_keep_the_worktree(self):  # AC-3 (b)
        git("config", "status.showUntrackedFiles", "no", cwd=self.repo)
        untracked = self.add(os.path.join(self.scratch, "run1", "wt"))
        write(os.path.join(untracked, "draft.md"), "")
        assumed = self.add(os.path.join(self.scratch, "run2", "wt"))
        write(os.path.join(assumed, "a"), "work in progress")
        git("update-index", "--assume-unchanged", "a", cwd=assumed)
        skipped = self.add(os.path.join(self.scratch, "run3", "wt"))
        write(os.path.join(skipped, "a"), "local setting")
        git("update-index", "--skip-worktree", "a", cwd=skipped)
        late = self.add(os.path.join(self.scratch, "run4", "wt"))
        cased = self.add(os.path.join(self.scratch, "run5", "wt"))
        write(os.path.join(cased, "A"), "draft beside the tracked a")
        git("config", "core.ignoreCase", "true", cwd=self.repo)  # as copied from a case-insensitive disk
        real_out = dev_clean.out

        def gh(*cmd):  # a draft appears during the PR lookup, so only the final check can see it
            if cmd[0] != "gh":
                return real_out(*cmd)
            write(os.path.join(late, "draft.md"), "")
            return "1"
        with mock.patch.object(dev_clean, "out", gh):
            self.assertEqual(self.sweep(), 0)
        self.assertIn("removed 0 merged worktrees; kept 5 (4 locked or not clean, 1 active during the sweep)", self.out)
        for path in ("run1/wt/draft.md", "run2/wt/a", "run3/wt/a", "run4/wt/draft.md", "run5/wt/A"):
            self.assertTrue(os.path.exists(os.path.join(self.scratch, path)), path)

    def test_a_gh_host_for_another_server_does_not_answer_for_a_github_origin(self):  # AC-3 (d)
        wt = self.add(os.path.join(self.scratch, "run", "wt"))
        real_out = dev_clean.out

        def gh(*cmd):  # the commit is in a merged PR only on the server GH_HOST names
            if cmd[0] != "gh":
                return real_out(*cmd)
            host = cmd[cmd.index("--hostname") + 1] if "--hostname" in cmd else os.environ["GH_HOST"]
            return "1" if host == "ghe.example.com" else "0"
        with mock.patch.dict(os.environ, {"GH_HOST": "ghe.example.com"}), mock.patch.object(dev_clean, "out", gh):
            self.assertEqual(self.sweep(), 0)
        self.assertTrue(os.path.exists(wt))
        self.assertIn(f"kept worktree {wt}: not in a merged PR", self.out)

    def test_unmerged_unknown_or_non_github_worktrees_are_kept_with_the_reason(self):  # AC-3 (d)
        wt = self.add(os.path.join(self.repo, ".claude", "worktrees", "pr7-review"))
        for merged, reason in (("0", "not in a merged PR"), ("", "not in a merged PR"), (None, "PR lookup failed")):
            self.merged = merged
            self.assertEqual(self.sweep(), 0)
            self.assertTrue(os.path.exists(wt), f"PR lookup {merged!r}")
            self.assertIn(f"kept worktree {wt}: {reason}", self.out)
        self.merged = "1"
        for origin in ("https://git.example.com/example-org/example-repo.git",
                       "/srv/mirror/github.com/example-org/example-repo.git",  # a local mirror, ghq-style path
                       "file:///srv/mirror/github.com/example-org/example-repo.git",
                       "https://git.example.com/github.com/example-org/example-repo.git",
                       "https://notgithub.com/example-org/example-repo.git",
                       "https://github.com.example.net/example-org/example-repo.git",
                       "example.net:github.com/example-org/example-repo.git",
                       "https://example.net?@github.com/example-org/example-repo.git",  # host example.net
                       "https://example.net#@github.com/example-org/example-repo.git",
                       "https://example.net\\@github.com/example-org/example-repo.git",
                       "ssh://example.net%2F@github.com/example-org/example-repo.git",  # git decodes %2F: host example.net
                       "https://example.net%2f@github.com/example-org/example-repo.git",
                       "ssh://%5Bexample.net%5D@github.com/example-org/example-repo.git",
                       "ssh://[example.net]@github.com/example-org/example-repo.git",
                       "git://[example.net]@github.com/example-org/example-repo.git",
                       "[example.net]@github.com:example-org/example-repo.git",
                       "https://usér@github.com/example-org/example-repo.git",
                       "git://git@github.com/example-org/example-repo.git",  # native git: host git@github.com
                       "git://git@github.com:9418/example-org/example-repo.git",
                       "ssh://github.com:65536/example-org/example-repo.git",  # git: host github.com:65536
                       "git://github.com:65536/example-org/example-repo.git",
                       "ssh://git@github.com:00022/example-org/example-repo.git"):
            git("remote", "set-url", "origin", origin, cwd=self.repo)
            self.assertEqual(self.sweep(), 0)
            self.assertTrue(os.path.exists(wt), origin)
            self.assertIn(f"kept worktree {wt}: origin not on GitHub", self.out)
        for origin in ("https://github.com/example-org/example-repo", "https://token@github.com/example-org/example-repo.git",
                       "ssh://git@github.com/example-org/example-repo.git", "ssh://git@github.com:22/example-org/example-repo",
                       "git@github.com:example-org/example-repo.git", "github.com:example-org/example-repo/",
                       "git://github.com/example-org/example-repo.git", "git://github.com:9418/example-org/example-repo"):
            self.assertEqual(dev_clean.GITHUB.fullmatch(origin)[1], "example-org/example-repo", origin)

    def test_recent_activity_or_use_keeps_the_worktree(self):  # AC-3 (a), (e)
        wt = self.add(os.path.join(self.repo, ".claude", "worktrees", "pr7-check"))
        self.sweep(cutoff=time.time() - 3600)
        self.assertTrue(os.path.exists(wt), "active within the idle window")
        gitdir = subprocess.run(["git", "rev-parse", "--absolute-git-dir"], cwd=wt, capture_output=True,
                                text=True, check=True).stdout.strip()
        for path in (wt, f"{gitdir}/HEAD", f"{gitdir}/index", f"{gitdir}/logs/HEAD"):
            os.utime(path, (FUTURE, FUTURE))
            self.sweep()
            self.assertTrue(os.path.exists(wt), path)
            self.assertIn(f"kept worktree {wt}: active recently", self.out)
            os.utime(path, (OLD, OLD))
        with mock.patch.object(dev_clean, "paths_in_use", return_value={os.path.join(wt, "a")}):
            self.sweep()
        self.assertTrue(os.path.exists(wt), "in use")
        self.assertIn(f"kept worktree {wt}: in use", self.out)
        self.sweep()
        self.assertFalse(os.path.exists(wt), "control: idle and unused")

    def test_worktree_holding_a_nested_checkout_stays(self):  # AC-3 (f)
        with open(os.path.join(self.repo, ".git", "info", "exclude"), "a") as f:
            f.write(".claude/worktrees/\n")  # the outer tree stays clean
        outer = self.add(os.path.join(self.scratch, "pr12", "wt"))
        nested = self.add(os.path.join(outer, ".claude", "worktrees", "follow-up"))
        self.sweep(dry_run=True)
        self.assertIn("kept 1 (1 holds another checkout)", self.out)
        self.sweep()
        self.assertTrue(os.path.exists(os.path.join(nested, "a")), "unverified nested checkout kept")
        git("worktree", "remove", "--force", nested, cwd=self.repo)  # test fixture only
        real_out = dev_clean.out

        def gh(*cmd):  # the nested checkout appears during the PR lookup
            if cmd[0] == "gh" and not os.path.exists(nested):
                self.add(nested)
            return "1" if cmd[0] == "gh" else real_out(*cmd)
        with mock.patch.object(dev_clean, "out", gh):
            self.sweep()
        self.assertTrue(os.path.exists(os.path.join(nested, "a")), "re-checked before removal")
        self.assertTrue(os.path.exists(outer))

    @unittest.skipIf(os.geteuid() == 0, "root can read everything")
    def test_unreadable_dir_inside_keeps_the_worktree(self):  # AC-3 (f)
        with open(os.path.join(self.repo, ".git", "info", "exclude"), "a") as f:
            f.write("cache/\n")
        wt = self.add(os.path.join(self.scratch, "run", "wt"))
        locked = os.path.join(wt, "cache")
        os.mkdir(locked)
        os.chmod(locked, 0)
        self.addCleanup(os.chmod, locked, 0o700)
        self.sweep()
        self.assertTrue(os.path.isdir(locked))
        self.assertIn(f"kept worktree {wt}: holds an unreadable dir", self.out)

    def test_ignored_files_go_with_the_worktree_and_are_listed(self):  # AC-3 (g), OD-3 A
        with open(os.path.join(self.repo, ".git", "info", "exclude"), "a") as f:
            f.write("dist/\n.local/\n.env\n.claude/settings.local.json\n")
        wt = self.add(os.path.join(self.repo, ".claude", "worktrees", "issue-3"))
        os.makedirs(os.path.join(wt, "dist", "assets"))
        write(os.path.join(wt, "dist", "assets", "app.js"), "x" * 20000)
        os.makedirs(os.path.join(wt, ".local"))
        write(os.path.join(wt, ".local", "notes.md"), "scratch")
        write(os.path.join(wt, ".env"), "TOKEN=example")
        os.makedirs(os.path.join(wt, ".claude"))
        write(os.path.join(wt, ".claude", "settings.local.json"), "{}")
        self.assertEqual(self.sweep(dry_run=True), 0)
        line = next(x for x in self.out.splitlines() if x.startswith(f"dev-clean: would remove merged worktree {wt}"))
        for name in ("dist/", ".local/", ".env", ".claude/"):
            self.assertRegex(line, re.escape(name) + r" \(\d+ (B|KiB|MiB)\)")
        self.assertRegex(line, r"dist/ \(2\d KiB\)")
        self.assertNotIn(".claude/settings.local.json", line, "only top-level paths, each counted once")
        self.assertTrue(os.path.exists(os.path.join(wt, ".env")))
        self.assertEqual(self.sweep(), 0)
        self.assertFalse(os.path.exists(wt))
        self.assertEqual(self.listed(), [])

    def test_lock_or_edit_during_the_gh_lookups_is_previewed_as_kept(self):  # AC-3 (b), (c)
        locked = self.add(os.path.join(self.scratch, "run1", "wt"))
        edited = self.add(os.path.join(self.scratch, "run2", "wt"))
        lookups = []
        real_out = dev_clean.out

        def gh(*cmd):
            if cmd[0] != "gh":
                return real_out(*cmd)
            lookups.append(cmd)
            if len(lookups) == 2:  # after both initial checks: another session locks one tree, edits the other
                git("worktree", "lock", locked, cwd=self.repo)
                write(os.path.join(edited, "a"), "work in progress")
            return "1"
        with mock.patch.object(dev_clean, "out", gh):
            self.assertEqual(self.sweep(dry_run=True), 0)
        self.assertEqual(len(lookups), 2)
        self.assertIn("would remove 0 merged worktrees; kept 2 (2 active during the sweep)", self.out)
        self.assertNotIn("scratch dir", self.out)

    def test_use_or_change_during_the_gh_lookups_keeps_the_worktree(self):  # AC-3 (e)
        real_out = dev_clean.out
        for change in ("use", "touch"):
            wts = [self.add(os.path.join(self.scratch, f"{change}{i}", "wt")) for i in (1, 2)]
            used, lookups = set(), []

            def gh(*cmd):
                if cmd[0] != "gh":
                    return real_out(*cmd)
                lookups.append(cmd)
                if len(lookups) == 2:  # the other worktree resumes during the second lookup
                    for wt in wts:
                        used.add(os.path.join(wt, "a")) if change == "use" else os.utime(wt, (FUTURE, FUTURE))
                return "1"
            with mock.patch.object(dev_clean, "out", gh), \
                    mock.patch.object(dev_clean, "paths_in_use", lambda: set(used)):
                self.sweep()
            self.assertEqual(len(lookups), 2)
            for wt in wts:
                self.assertTrue(os.path.exists(os.path.join(wt, "a")), (change, wt))
                self.assertTrue(os.path.isdir(os.path.dirname(wt)), (change, wt))
                git("worktree", "remove", "--force", wt, cwd=self.repo)  # test fixture only: next pass starts empty

    def test_use_or_change_during_the_final_git_status_keeps_the_worktree(self):  # AC-3 (e), (f)
        real_out = dev_clean.out
        for change in ("use", "touch", "checkout"):
            wt = self.add(os.path.join(self.scratch, change, "wt"))
            used, lookups, finals = set(), [], []

            def fake(*cmd):
                if cmd[0] == "gh":
                    lookups.append(cmd)
                    return "1"
                r = real_out(*cmd)
                if lookups and "status" in cmd:  # the final status, after the lookup
                    finals.append(r)  # the agent resumes while it runs; it still returns clean
                    if change == "use":
                        used.add(os.path.join(wt, "a"))
                    elif change == "touch":
                        os.utime(wt, (FUTURE, FUTURE))
                    else:
                        os.makedirs(os.path.join(wt, "clone"))
                        git("init", "-q", cwd=os.path.join(wt, "clone"))
                return r
            with mock.patch.object(dev_clean, "out", fake), \
                    mock.patch.object(dev_clean, "paths_in_use", lambda: set(used)):
                self.sweep()
            self.assertEqual(finals, [""], change)
            self.assertTrue(os.path.exists(os.path.join(wt, "a")), change)
            self.assertTrue(os.path.isdir(os.path.dirname(wt)), change)
            git("worktree", "remove", "--force", wt, cwd=self.repo)  # test fixture only: next pass starts empty

    def test_change_during_earlier_removals_keeps_the_scratch_dir(self):  # AC-3 (i)
        real_run = dev_clean.run
        for change in ("file", "use", "checkout", "unlink", "chmod", "lock", "unwatched", "failed"):
            run_dir = os.path.join(self.scratch, change)
            self.add(os.path.join(run_dir, "wt"))
            for note in ("keep.md", "gone.md"):
                write(os.path.join(run_dir, note), "")
            used = set()

            def run(*cmd):
                r = real_run(*cmd)
                if cmd[3:5] == ("worktree", "remove"):  # written while the worktrees are removed
                    if change == "file":
                        write(os.path.join(run_dir, "new.md"), "")
                        os.utime(os.path.join(run_dir, "new.md"), (FUTURE, FUTURE))
                    elif change == "use":
                        used.add(os.path.join(run_dir, "notes"))
                    elif change == "unlink":  # touches only the run dir's own stamps, like our removal
                        os.unlink(os.path.join(run_dir, "gone.md"))
                    elif change == "chmod":
                        os.chmod(run_dir, 0o700)
                    elif change == "lock":  # created and gone again: names and notes as they were
                        write(os.path.join(run_dir, "lock"), "")
                        os.unlink(os.path.join(run_dir, "lock"))
                    elif change == "unwatched":  # no change, but nothing shows git's removal was the only one
                        pass
                    elif change == "failed":  # git deleted the worktree, then failed on its admin dir
                        r = subprocess.CompletedProcess(cmd, 255, "", "error: Permission denied")
                    else:
                        os.makedirs(os.path.join(run_dir, "clone"))
                        git("init", "-q", cwd=os.path.join(run_dir, "clone"))
                return r
            watch = (lambda d: None) if change == "unwatched" else dev_clean.watch
            with mock.patch.object(dev_clean, "run", run), mock.patch.object(dev_clean, "watch", watch), \
                    mock.patch.object(dev_clean, "paths_in_use", lambda: set(used)):
                self.sweep()
            self.assertTrue(os.path.exists(os.path.join(run_dir, "keep.md")), change)
            self.assertFalse(os.path.exists(os.path.join(run_dir, "wt")), change)

    def test_change_during_the_final_proc_walk_keeps_it(self):  # AC-3 (e), (i)
        wt = self.add(os.path.join(self.repo, ".claude", "worktrees", "issue-2"))
        run_dir = os.path.join(self.scratch, "run")
        run_wt = self.add(os.path.join(run_dir, "wt"))
        walks = []

        def walk():  # walks: 1-2 initial worktree checks, 3 scratch candidate, 4-5 final worktrees, 6 final scratch
            walks.append(1)
            if len(walks) == 4:  # sorted: the .claude worktree comes first; its agent resumes (git stamps)
                os.utime(wt, (FUTURE, FUTURE))
            if len(walks) == 6:  # the run's agent writes and closes a note
                write(os.path.join(run_dir, "notes.md"), "")
                os.utime(os.path.join(run_dir, "notes.md"), (FUTURE, FUTURE))
            return set()
        with mock.patch.object(dev_clean, "paths_in_use", walk):
            self.sweep()
        self.assertEqual(len(walks), 6)
        self.assertTrue(os.path.exists(os.path.join(wt, "a")), "recently active worktree kept")
        self.assertFalse(os.path.exists(run_wt))
        self.assertTrue(os.path.exists(os.path.join(run_dir, "notes.md")), "fresh scratch note kept")

    def test_change_to_the_run_dir_only_keeps_it(self):  # AC-3 (i): root stamps after our removals
        for during in (3, 4):  # walks: 1 worktree, 2 scratch candidate, 3 final worktree, 4 final scratch
            run_dir = os.path.join(self.scratch, f"run{during}")
            run_wt = self.add(os.path.join(run_dir, "wt"))
            for note in ("keep.md", "gone.md"):
                write(os.path.join(run_dir, note), "")
            walks = []

            def walk():
                walks.append(1)
                if len(walks) == during:  # the run's agent deletes a scratch note
                    os.unlink(os.path.join(run_dir, "gone.md"))
                return set()
            with mock.patch.object(dev_clean, "paths_in_use", walk):
                self.sweep()
            self.assertGreaterEqual(len(walks), during)  # a change in walk 3 drops the dir before walk 4
            self.assertFalse(os.path.exists(run_wt))
            self.assertTrue(os.path.exists(os.path.join(run_dir, "keep.md")), during)

    def test_change_during_the_candidate_walk_keeps_a_shared_run_dir(self):  # AC-3 (i): two worktrees, one dir
        for dry_run in (True, False):
            run_dir = os.path.join(self.scratch, f"shared{dry_run}")
            wts = [self.add(os.path.join(run_dir, f"wt{i}")) for i in (1, 2)]
            for note in ("keep.md", "gone.md"):
                write(os.path.join(run_dir, note), "")
            walks = []

            def walk():  # walks: 1-2 initial worktree checks, 3 scratch candidate
                walks.append(1)
                if len(walks) == 3:  # the run's agent deletes a scratch note
                    os.unlink(os.path.join(run_dir, "gone.md"))
                return set()
            with mock.patch.object(dev_clean, "paths_in_use", walk):
                self.sweep(dry_run)
            self.assertNotIn("scratch dir", self.out, dry_run)
            self.assertTrue(os.path.exists(os.path.join(run_dir, "keep.md")), dry_run)
            self.assertEqual([os.path.exists(wt) for wt in wts], [dry_run] * 2)
            for wt in wts:  # test fixture only: next pass starts empty
                if os.path.exists(wt):
                    git("worktree", "remove", "--force", wt, cwd=self.repo)

    def test_mount_made_before_the_final_scratch_check_keeps_it(self):  # AC-3 (i)
        run_dir = os.path.join(self.scratch, "run")
        run_wt = self.add(os.path.join(run_dir, "wt"))
        os.mkdir(os.path.join(run_dir, "data"))
        tables = iter([set()])  # 1: scratch candidate check; later: mounted during the /proc walks
        with mock.patch.object(dev_clean, "mount_points", lambda: next(tables, {os.path.join(run_dir, "data")})):
            self.sweep()
        self.assertFalse(os.path.exists(run_wt))
        self.assertTrue(os.path.isdir(os.path.join(run_dir, "data")), "scratch dir with a new mount kept")

    def test_run_dir_with_a_kept_worktree_or_a_recent_file_stays(self):  # AC-3 (i)
        run_dir = os.path.join(self.scratch, "pr9")
        removable = self.add(os.path.join(run_dir, "merged"))
        dirty = self.add(os.path.join(run_dir, "dirty"))
        write(os.path.join(dirty, "x"), "")
        self.sweep()
        self.assertFalse(os.path.exists(removable))
        self.assertTrue(os.path.exists(os.path.join(dirty, "x")))
        recent_dir = os.path.join(self.scratch, "pr10")
        wt = self.add(os.path.join(recent_dir, "wt"))
        write(os.path.join(recent_dir, "log.txt"), "")
        os.utime(os.path.join(recent_dir, "log.txt"), (FUTURE, FUTURE))
        self.sweep()
        self.assertFalse(os.path.exists(wt))
        self.assertTrue(os.path.exists(os.path.join(recent_dir, "log.txt")))

    def test_run_dir_holding_another_checkout_stays(self):  # AC-3 (i)
        run_dir = os.path.join(self.scratch, "pr10")
        wt = self.add(os.path.join(run_dir, "wt"))
        clone = os.path.join(run_dir, "deep", "deeper", "clone")  # beyond the 3-level search
        os.makedirs(clone)
        git("init", "-q", cwd=clone)
        uv_marker = os.path.join(self.scratch, "pr11", "uv-cache", ".git")  # uv's empty marker file
        wt2 = self.add(os.path.join(self.scratch, "pr11", "wt"))
        os.makedirs(os.path.dirname(uv_marker))
        write(uv_marker, "")
        self.sweep()
        self.assertFalse(os.path.exists(wt))
        self.assertTrue(os.path.isdir(os.path.join(clone, ".git")), "a clone may hold local work")
        self.assertFalse(os.path.exists(wt2))
        self.assertFalse(os.path.exists(os.path.join(self.scratch, "pr11")), "uv's marker is not a checkout")

    def test_nested_worktree_kept_by_git_or_busy_keeps_every_ancestor(self):  # AC-3 (c), (i)
        real_run = dev_clean.run
        for case in ("locked", "busy"):
            run_dir = os.path.join(self.scratch, case)
            top = self.add(os.path.join(run_dir, "wt"))
            deep = self.add(os.path.join(run_dir, "sub", "wt"))  # sorted first: "sub" < "wt"
            walks = []

            def run(*cmd):
                if cmd[3:6] == ("worktree", "remove", deep) and case == "locked":
                    git("worktree", "lock", deep, cwd=self.repo)  # a concurrent agent locks it
                return real_run(*cmd)

            def walk():  # 1-2 initial, 3-4 scratch candidates, 5 final check of the deeper worktree
                walks.append(1)
                return {os.path.join(deep, "a")} if case == "busy" and len(walks) == 5 else set()
            with mock.patch.object(dev_clean, "run", run), mock.patch.object(dev_clean, "paths_in_use", walk):
                self.sweep()
            self.assertFalse(os.path.exists(top), case)
            self.assertTrue(os.path.exists(os.path.join(deep, "a")), f"{case} deeper worktree survives")
            if case == "locked":
                git("worktree", "unlock", deep, cwd=self.repo)
            git("worktree", "remove", "--force", deep, cwd=self.repo)  # test fixture only


class DockerTest(unittest.TestCase):
    """AC-5 (b), (c): a recording docker stub."""
    NOW = 2_000_000_000  # 2033-05-18
    PROTECT = {"billing", "notes-sb", "keep-me"}

    def setUp(self):
        self.enterContext(mock.patch.object(dev_clean, "MARK", ""))
        self.calls = []
        self.available = True
        self.containers = {  # name|FinishedAt|compose project|supabase project|volume mounts
            "c1": "/old-bind|2026-01-01T00:00:00.1Z|shop||",                          # removed
            "c2": "/billing-db-1|2026-01-01T00:00:00Z|billing||",                     # protected Compose project
            "c3": "/supabase_db_notes|2026-01-01T00:00:00Z|other|notes-sb|supabase_db_notes ",  # protected Supabase
            "c8": "/keep-me|2026-01-01T00:00:00Z|||",                                 # protected name
            "c4": "/recent|2033-05-10T00:00:00Z|||",                                  # exited 8 days ago
            "c5": "/anon-data|2026-01-01T00:00:00Z|||" + "a" * 64 + " ",              # data in an anonymous volume
            "c6": "/running-db|2026-01-01T00:00:00Z|||",  # running again; FinishedAt is from its last exit
        }
        self.running = {"c6"}
        # name: (anonymous, dangling); the fake honours both filters, so dropping one changes the deletions
        self.volumes = {"v1": (True, True), "v2": (True, True), "a" * 64: (True, False), "pgdata": (False, True),
                        "named-used": (False, False)}
        self.volume_ls_fails = False
        self.volume_rm_fails = False
        self.on_rm = lambda: None

    def fake(self, *cmd):
        self.calls.append(cmd)
        if not self.available:
            return subprocess.CompletedProcess(cmd, 127, "", "docker: not found")
        stdout = ""
        if cmd[:3] == ("docker", "volume", "ls"):
            if self.volume_ls_fails and "dangling=true" in cmd:
                return subprocess.CompletedProcess(cmd, 1, "", "daemon error")
            stdout = "".join(f"{v}\n" for v, (anon, dangling) in self.volumes.items()
                             if (anon or "label=com.docker.volume.anonymous" not in cmd)
                             and (dangling or "dangling=true" not in cmd))
        elif cmd[:2] == ("docker", "ps"):
            stdout = "".join(f"{c}\n" for c in self.containers if c not in self.running or "status=exited" not in cmd)
        elif cmd[:2] == ("docker", "inspect"):
            stdout = "".join(f"{cid}|{'running' if cid in self.running else 'exited'}|{self.containers[cid]}\n"
                             for cid in cmd[4:])
        elif cmd[:2] == ("docker", "rm"):
            self.on_rm()
        elif cmd[:3] == ("docker", "volume", "rm"):
            if self.volume_rm_fails:  # docker removes what it can, names those, and exits 1
                return subprocess.CompletedProcess(cmd, 1, f"{cmd[3]}\n", "volume is in use")
            stdout = "".join(f"{v}\n" for v in cmd[3:])
        return subprocess.CompletedProcess(cmd, 0, stdout, "")

    def sweep(self, dry_run=False, protect=PROTECT):
        out = io.StringIO()
        with mock.patch.object(dev_clean, "run", self.fake), redirect_stdout(out), redirect_stderr(io.StringIO()):
            code = dev_clean.sweep_docker(self.NOW, 14 * 86400, dry_run, protect)
        self.out = out.getvalue()
        return code

    def changes(self):
        return [c for c in self.calls if c[1] == "rm" or c[1:3] == ("volume", "rm")]

    def test_only_old_unprotected_containers_whose_data_survives_and_unused_anon_volumes(self):  # AC-5 (b)
        self.assertEqual(self.sweep(), 0)
        self.assertEqual(self.changes(), [("docker", "rm", "c1"), ("docker", "volume", "rm", "v1", "v2")])
        self.calls = []
        self.sweep(protect=set())  # with nothing protected, the three protected containers go too
        self.assertEqual(sorted(c[2] for c in self.changes() if c[1] == "rm"), ["c1", "c2", "c3", "c8"])

    def test_container_changed_during_an_earlier_removal_is_kept(self):  # AC-5 (b): removal window
        def restart_and_exit():
            self.containers["c7"] = "/old-bind-2|2033-05-18T00:00:00Z|shop||"
        for change in (restart_and_exit, lambda: self.running.add("c7")):
            self.setUp()
            self.containers["c7"] = "/old-bind-2|2026-01-01T00:00:00Z|shop||"  # eligible in the batch inspect
            self.on_rm = change
            self.assertEqual(self.sweep(), 0)
            self.assertEqual(self.changes(), [("docker", "rm", "c1"), ("docker", "volume", "rm", "v1", "v2")])
        self.setUp()
        self.containers["c7"] = "/old-bind-2|2026-01-01T00:00:00Z|shop||"
        self.sweep()
        self.assertIn(("docker", "rm", "c7"), self.changes(), "control: an unchanged container is removed")

    def test_dry_run_changes_nothing(self):
        self.assertEqual(self.sweep(dry_run=True), 0)
        self.assertEqual(self.changes(), [])
        self.assertIn("would remove container old-bind", self.out)

    def test_failed_volume_listing_is_reported(self):  # AC-5 (c)
        self.volume_ls_fails = True
        self.assertEqual(self.sweep(), 1)
        self.assertNotIn("anonymous docker volumes", self.out)
        self.assertEqual(self.changes(), [("docker", "rm", "c1")])

    def test_failed_volume_removal_counts_only_removed(self):
        self.volume_rm_fails = True
        self.assertEqual(self.sweep(), 1)
        self.assertIn("removed 1 unused anonymous docker volumes", self.out)
        self.volume_rm_fails = False
        self.sweep()
        self.assertIn("removed 2 unused anonymous docker volumes", self.out)

    def test_docker_unavailable_is_skipped(self):  # AC-5 (c)
        self.available = False
        self.assertEqual(self.sweep(), 0)
        self.assertEqual(self.changes(), [])
        self.assertIn("docker unavailable", self.out)


class OrphanedServerTest(unittest.TestCase):
    """AC-5 (d): a fixture /proc with TCP tables."""
    UPTIME = 100000
    PORTS = {43210, 43211, 43212}

    @classmethod
    def build(cls, base):
        proc = fake_proc(base)
        os.mkdir(os.path.join(proc, "net"))
        write(os.path.join(proc, "uptime"), f"{cls.UPTIME}.00 0.00")
        for pid, comm in (("1", "systemd"), ("50", "node"), ("60", "systemd")):
            os.makedirs(os.path.join(proc, pid), exist_ok=True)
            write(os.path.join(proc, pid, "comm"), comm + "\n")
        for table in ("tcp", "tcp6"):
            write(os.path.join(proc, "net", table), "  sl  local_address rem_address   st ...\n")
        return proc

    @classmethod
    def server(cls, proc, pid, port, state="0A", ppid="1", age=4 * 3600, table="tcp"):
        inode = 9000 + pid
        with open(os.path.join(proc, "net", table), "a") as f:
            f.write(f"   0: 00000000:{port:04X} 00000000:0000 {state} 00000000:00000000 "
                    f"00:00000000 00000000  1000        0 {inode} 1 0 100 0 0 10 0\n")
        os.makedirs(os.path.join(proc, str(pid), "fd"))
        os.symlink(f"socket:[{inode}]", os.path.join(proc, str(pid), "fd", "3"))
        ticks = int((cls.UPTIME - age) * os.sysconf("SC_CLK_TCK"))
        write(os.path.join(proc, str(pid), "stat"), f"{pid} (node) S {ppid} " + "0 " * 17 + f"{ticks} 0 0")
        write(os.path.join(proc, str(pid), "cmdline"), f"node\0server-{pid}\0")

    def setUp(self):
        self.base = tempfile.mkdtemp()
        self.addCleanup(subprocess.run, ["rm", "-rf", self.base])
        self.proc = self.build(self.base)
        self.enterContext(mock.patch.object(dev_clean, "PROC", self.proc))

    def orphans(self, uid=UID, ports=PORTS):
        return sorted(pid for pid, _ in dev_clean.orphaned_servers(uid, ports, 3 * 3600, time.time()))

    def test_only_old_orphaned_listeners_on_configured_ports(self):  # AC-5 (d)
        self.server(self.proc, 101, 43210)
        self.server(self.proc, 102, 43211, ppid="60")  # parent is the user manager
        self.server(self.proc, 103, 43212, table="tcp6")
        self.server(self.proc, 104, 43212, state="01")  # established, not listening
        self.server(self.proc, 105, 3000)  # not a configured port
        self.server(self.proc, 106, 43210, ppid="50")  # parent still alive
        self.server(self.proc, 107, 43210, age=3 * 3600 - 60)  # younger than 3 h
        self.assertEqual(self.orphans(), [101, 102, 103])
        self.assertEqual(self.orphans(uid=UID + 1), [], "other users' servers are never selected")
        self.assertEqual(self.orphans(ports=set()), [], "no configured port: nothing is selected")


INSTALLER = os.path.join(SCRIPTS, "install-timer.sh")
STUB = """#!/bin/sh
# Records each call and whether the unit file was in place at that moment.
if [ -e "$HOME/.config/systemd/user/dev-clean.service" ]; then units=present; else units=absent; fi
printf '%s | %s\\n' "$*" "$units" >> "$SYSTEMCTL_LOG"
[ "$*" != "$SYSTEMCTL_FAIL" ]
"""


class InstallerTest(unittest.TestCase):
    """AC-6: a temporary HOME and a recording systemctl stub first on PATH."""

    def setUp(self):
        self.home = tempfile.mkdtemp()
        self.addCleanup(subprocess.run, ["rm", "-rf", self.home])
        stubs = os.path.join(self.home, "stubs")
        os.mkdir(stubs)
        write(os.path.join(stubs, "systemctl"), STUB)
        os.chmod(os.path.join(stubs, "systemctl"), 0o755)
        self.log = os.path.join(self.home, "systemctl.log")
        self.path = f"{stubs}:{os.environ.get('PATH', '/usr/bin:/bin')}"
        self.bin = os.path.join(self.home, ".local", "bin", "dev-clean")
        self.units = os.path.join(self.home, ".config", "systemd", "user")

    def install(self, *args, fail=""):
        env = dict(os.environ, HOME=self.home, PATH=self.path, SYSTEMCTL_LOG=self.log, SYSTEMCTL_FAIL=fail)
        self.assertEqual(subprocess.run(["sh", "-c", "command -v systemctl"], env=env, capture_output=True,
                                        text=True).stdout.strip(), os.path.join(self.home, "stubs", "systemctl"))
        return subprocess.run(["bash", INSTALLER, *args], env=env, capture_output=True, text=True)

    def calls(self):
        try:
            with open(self.log) as f:
                return f.read().splitlines()
        except FileNotFoundError:
            return []

    def test_dry_run_prints_each_step_and_changes_nothing(self):  # AC-6 (a)
        for args in (("--dry-run",), ("--dry-run", "--uninstall")):
            r = self.install(*args)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual(sorted(os.listdir(self.home)), ["stubs"])
            self.assertEqual(self.calls(), [])
        self.assertEqual(self.install("--dry-run").stdout.splitlines(), [
            f"+ install -Dm644 {SCRIPTS}/../../../scripts/worktree-layout.json {self.home}/.local/share/gitmunk/dev-clean/worktree-layout.json",
            f"+ install -Dm755 {SCRIPTS}/dev_clean.py {self.bin}",
            f"+ install -Dm644 -t {self.units} {SCRIPTS}/dev-clean.service {SCRIPTS}/dev-clean.timer",
            "+ systemctl --user daemon-reload",
            "+ systemctl --user enable --now dev-clean.timer"])
        self.assertIn("+ systemctl --user disable --now dev-clean.timer", self.install("--dry-run", "--uninstall").stdout)

    def test_install_then_uninstall(self):  # AC-6 (b), (c)
        r = self.install()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(stat.S_IMODE(os.stat(self.bin).st_mode), 0o755)
        for name in ("dev-clean.service", "dev-clean.timer"):
            self.assertEqual(stat.S_IMODE(os.stat(os.path.join(self.units, name)).st_mode), 0o644)
        with open(self.bin) as f, open(os.path.join(SCRIPTS, "dev_clean.py")) as g:
            self.assertEqual(f.read(), g.read(), "a copy of the plugin's script")
        self.assertEqual(self.calls(), ["--user daemon-reload | present", "--user enable --now dev-clean.timer | present"])
        r = self.install("--uninstall")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.calls()[2:], ["--user disable --now dev-clean.timer | present",
                                            "--user daemon-reload | absent"])
        self.assertFalse(os.path.exists(self.bin) or os.listdir(self.units))

    def test_installed_cleaner_uses_shared_settings_without_node(self):
        self.assertEqual(self.install().returncode, 0)
        path = os.path.join(self.home, "python-only")
        os.mkdir(path)
        os.symlink(sys.executable, os.path.join(path, "python3"))
        fixture = os.path.join(SCRIPTS, "..", "..", "..", "tests", "settings.json")
        root = os.path.join(self.home, "candidates")
        os.mkdir(root)
        candidate = make(root, "sample-1")
        proc = fake_proc(self.home)
        r = subprocess.run([self.bin, "--dry-run", "--docker", "off", "--root", root, "--proc", proc],
                           env={"HOME": self.home, "PATH": path, "DEV_SKILLS_CONFIG": fixture},
                           capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(f"kept {candidate}: changed within the idle threshold", r.stdout)
        self.assertTrue(os.path.isdir(candidate))

    def test_failing_step_exits_non_zero_and_names_it(self):  # AC-6 (d)
        r = self.install(fail="--user daemon-reload")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("step failed: systemctl --user daemon-reload", r.stderr)
        self.assertEqual(self.calls(), ["--user daemon-reload | present"], "enable is not reached")
        r = self.install("--uninstall", fail="--user disable --now dev-clean.timer")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("step failed: systemctl --user disable --now dev-clean.timer", r.stderr)
        self.assertTrue(os.path.exists(self.bin), "files stay when disabling fails")
        self.assertEqual(self.install("--bogus").returncode, 2)

    def test_unit_files(self):  # AC-6 (e)
        units = {}
        for name in ("dev-clean.service", "dev-clean.timer"):
            parser = configparser.ConfigParser(interpolation=None, strict=False)
            parser.optionxform = str
            parser.read(os.path.join(SCRIPTS, name))
            units[name] = parser
        timer, service = units["dev-clean.timer"]["Timer"], units["dev-clean.service"]["Service"]
        self.assertEqual(timer["OnCalendar"], "daily")
        self.assertTrue(timer["RandomizedDelaySec"])
        self.assertEqual(timer["Persistent"], "true")
        self.assertEqual(units["dev-clean.timer"]["Install"]["WantedBy"], "timers.target")
        self.assertEqual((service["Type"], service["Nice"], service["IOSchedulingClass"], service["ExecStart"]),
                         ("oneshot", "19", "idle", "%h/.local/bin/dev-clean"))
        self.assertTrue(service["EnvironmentFile"].startswith("-"), "optional environment file")


if __name__ == "__main__":
    unittest.main()
