"""herdr-task: every module compiles, the add-on switch it reads, and (on CI only, where HOME is
a throwaway) its commands start. On a person's machine herdr-task never runs with another HOME."""
import json
import contextlib
import io
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.path.join(ROOT, "mods", "tasks", "bin")
CI = os.environ.get("CI") == "true"


class HerdrTask(unittest.TestCase):
    def test_compiles(self):
        files = [os.path.join(BIN, "herdr-task")] + [os.path.join(BIN, "herdr_task", f) for f in sorted(os.listdir(os.path.join(BIN, "herdr_task"))) if f.endswith(".py")]
        files += [os.path.join(ROOT, "mods", "artifacts", "bin", "herdr-artifact"), os.path.join(ROOT, "bin", "herdr-secret"),
                  os.path.join(ROOT, "bin", "sync-shared"), os.path.join(ROOT, "bin", "shepherdr")]
        for f in files:
            with open(f, "rb") as fh:
                compile(fh.read(), f, "exec")

    def test_addon_off(self):
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            json.dump({"everywhere": {"off": ["browser"]}}, f)
        code = ("import sys; sys.dont_write_bytecode = True; sys.path.insert(0, sys.argv[1]);"
                "from herdr_task.base import addon_off; print(addon_off('browser'), addon_off('voice'))")
        env = {**os.environ, "HERDR_TASK_SETTINGS": f.name}
        out = subprocess.run([sys.executable, "-c", code, BIN], capture_output=True, text=True, env=env)
        os.unlink(f.name)
        self.assertEqual(out.stdout.split(), ["True", "False"], out.stderr)

    def test_codex_worker_permissions(self):
        code = ("import sys, json; sys.dont_write_bytecode = True; sys.path.insert(0, sys.argv[1]);"
                "from herdr_task.settings import argv_for;"
                "print(json.dumps([argv_for({'agent': 'codex'}), argv_for({'agent': 'codex', 'perm': 'auto'}),"
                " argv_for({'agent': 'codex', 'perm': 'read-only'})]))")
        out = subprocess.run([sys.executable, "-c", code, BIN], capture_output=True, text=True)
        bare, auto, ro = json.loads(out.stdout)
        self.assertIn("--dangerously-bypass-approvals-and-sandbox", bare)
        self.assertEqual(auto[-4:], ["-s", "workspace-write", "-a", "on-request"])
        self.assertEqual(ro[-4:], ["-s", "read-only", "-a", "on-request"])

    @unittest.skipUnless(CI, "runs only on CI: herdr-task never runs with a changed HOME on a person's machine")
    def test_commands_start(self):
        home = tempfile.mkdtemp()
        env = {**os.environ, "HOME": home, "HERDR_TASK_STORE": os.path.join(home, "tasks")}
        for args in (["--help"], ["--version"], ["list", "--help"], ["machines", "sync", "--help"]):
            p = subprocess.run([sys.executable, os.path.join(BIN, "herdr-task"), *args], capture_output=True, text=True, env=env)
            self.assertEqual(p.returncode, 0, f"herdr-task {' '.join(args)}: {p.stderr}")


class RestartCommands(unittest.TestCase):
    def setUp(self):
        sys.path.insert(0, BIN)
        from herdr_task import base, cli, restart, store
        self.cli, self.restart = cli, restart
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        patch = mock.patch.object(restart, "RESTART_DIR", Path(tmp.name) / "restart")
        patch.start()
        self.addCleanup(patch.stop)
        for obj, name, value in ((store, "STORE", str(Path(tmp.name) / "tasks")),
                                 (store, "LEGACY", str(Path(tmp.name) / "legacy")),
                                 (base, "run", mock.Mock(side_effect=AssertionError("external command"))),
                                 (base, "hc_json", mock.Mock(side_effect=AssertionError("terminal access")))):
            patch = mock.patch.object(obj, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        for target in ("subprocess.Popen", "urllib.request.urlopen"):
            patch = mock.patch(target, side_effect=AssertionError("external effect"))
            patch.start()
            self.addCleanup(patch.stop)

    def command(self, *args):
        out = io.StringIO()
        with mock.patch.object(sys, "argv", ["herdr-task", "restart", *args]), contextlib.redirect_stdout(out):
            self.assertEqual(self.cli.main(), 0)
        return json.loads(out.getvalue())

    def test_status_json_without_run(self):
        self.assertEqual(self.command("status", "--json"), {})

    def test_status_json_preserves_run_and_adds_counts(self):
        run = self.restart.new_run(1000)
        run["agents"] = {"t1": {"status": "stopped"}, "t2": {"status": "running", "runs": ["build"]}}
        self.restart.save_run(run)
        self.assertEqual(self.command("status", "--json"), {**run, "stopped": 1, "total": 2, "ready": False})
        run["agents"]["t2"]["status"] = "stopped"
        self.restart.save_run(run)
        self.assertEqual(self.command("status", "--json"), {**run, "stopped": 2, "total": 2, "ready": True})
        self.assertEqual(self.restart.active_run(), run, "status must only read the saved run")

    def test_start_stopped_and_cancel(self):
        from herdr_task import base
        with mock.patch.object(base, "hc_json", return_value={"terminals": []}):
            run = self.command("start", "--json")
        self.assertEqual(run["phase"], "winding-down")
        run["agents"] = {"t1": {"status": "asked", "blocked": True}}
        self.restart.save_run(run)
        self.assertEqual(self.command("stopped", "t1", "--json"), {})
        self.assertIn("stopped_ms", self.restart.active_run()["agents"]["t1"])
        self.assertEqual(self.command("cancel", "--json"), {})
        self.assertEqual(self.command("status", "--json"), {})

    def test_start_passes_only_and_dry_reboot(self):
        with mock.patch.object(self.restart, "start", return_value={"phase": "winding-down", "agents": {}}) as began:
            self.command("start", "--only", "t1, t2", "--dry-reboot", "--json")
        began.assert_called_once_with(mock.ANY, only=["t1", "t2"], dry_reboot=True, power_off=False)
        with mock.patch.object(self.restart, "start", return_value={"phase": "winding-down", "agents": {}}) as began:
            self.command("start", "--json")
        began.assert_called_once_with(mock.ANY, only=None, dry_reboot=False, power_off=False)
        with mock.patch.object(self.restart, "start", return_value={"phase": "winding-down", "agents": {}}) as began:
            self.command("start", "--shutdown", "--json")
        began.assert_called_once_with(mock.ANY, only=None, dry_reboot=False, power_off=True)

    def test_shutdown_is_refused_outside_start(self):
        with mock.patch.object(sys, "argv", ["herdr-task", "restart", "cancel", "--shutdown"]), \
             contextlib.redirect_stderr(io.StringIO()) as err, self.assertRaises(SystemExit):
            self.cli.main()
        self.assertIn("--shutdown go with restart start", err.getvalue())

    def test_only_and_dry_reboot_are_refused_outside_start(self):
        with mock.patch.object(sys, "argv", ["herdr-task", "restart", "cancel", "--dry-reboot"]), \
             contextlib.redirect_stderr(io.StringIO()) as err, self.assertRaises(SystemExit):
            self.cli.main()
        self.assertIn("go with restart start", err.getvalue())

    def test_force_and_retry_only_request_mocked_reboot(self):
        from herdr_task import base
        run = self.restart.new_run(1000)
        with mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0)) as requested:
            self.assertEqual(self.command("force", "--json"), {})
            requested.assert_called_once_with(["systemctl", "reboot"])
            run = self.restart.active_run()
            self.assertTrue(run["forced"])
            self.assertEqual(run["phase"], "rebooting")
            run["reboot_failed"] = True
            self.restart.save_run(run)
            requested.reset_mock()
            self.assertEqual(self.command("retry", "--json"), {})
            requested.assert_called_once_with(["systemctl", "reboot"])
            self.assertNotIn("reboot_failed", self.restart.active_run())

    def test_daemon_enters_its_wait_loop(self):
        with mock.patch.object(self.restart.time, "sleep", side_effect=KeyboardInterrupt) as wait:
            with self.assertRaises(KeyboardInterrupt):
                self.command("daemon")
        wait.assert_called_once_with(5)

    def test_remote_restart_is_refused_before_contacting_machine(self):
        with mock.patch.object(sys, "argv", ["herdr-task", "--on", "other", "restart", "start"]), \
             contextlib.redirect_stderr(io.StringIO()) as err:
            self.assertEqual(self.cli.main(), 1)
        self.assertIn("this machine only", err.getvalue())

    def test_address_is_required_only_for_stopped(self):
        for args in (("stopped",), ("status", "t1")):
            with self.subTest(args=args), contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit) as error:
                    self.command(*args)
                self.assertEqual(error.exception.code, 2)


class RemoteInstall(unittest.TestCase):
    """remote() never writes herdr-task over a machine's own Shepherdr install."""

    def setUp(self):
        sys.path.insert(0, BIN)
        from herdr_task import cli
        self.cli = cli
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = tmp.name
        self.calls = []
        self.own = "plain\n"
        self.probe_code = 0
        self.run_code = 0
        patches = [mock.patch.object(cli, "STORE", self.store), mock.patch.object(cli, "sync_held", return_value=None),
                   mock.patch.object(cli, "install_secret"), mock.patch.object(cli, "guard"),
                   mock.patch.object(cli, "bundle", return_value=b"zipapp"),
                   mock.patch.object(cli, "run", side_effect=self.fake_run),
                   mock.patch.object(cli.subprocess, "run", side_effect=self.fake_subprocess)]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def done(self, out="", code=0):
        return subprocess.CompletedProcess([], code, out, "")

    def fake_run(self, args, **kw):
        self.calls.append(list(args))
        if "echo own" in args[-1]:
            return self.done(self.own, self.probe_code)
        return self.done("ok", self.run_code if args[-2:-1] != ["chmod"] and "herdr-task" in args else 0)

    def fake_subprocess(self, args, **kw):
        self.calls.append(list(args))
        return subprocess.CompletedProcess(args, 0, b"", b"")

    def go(self):
        with contextlib.redirect_stderr(io.StringIO()) as err, contextlib.redirect_stdout(io.StringIO()):
            code = self.cli.remote("xbmx", ["list"])
        return code, err.getvalue()

    def writes(self):
        return [c for c in self.calls if c[:3] == ["hc", "file", "write"]]

    def test_own_install_is_not_written_and_still_runs(self):
        self.own = "own\n"
        code, err = self.go()
        self.assertEqual(code, 0)
        self.assertEqual(self.writes(), [])
        self.assertIn("xbmx runs its own Shepherdr install; update it there", err)
        self.assertTrue(any("exec" in c and c[-2:] == ["herdr-task", "list"] for c in self.calls))

    def test_own_install_warns_once_per_change(self):
        self.own = "own\n"
        self.go()
        _, err = self.go()
        self.assertEqual(err, "")

    def test_unclear_probe_writes_nothing_but_runs(self):
        self.probe_code = 1
        code, _ = self.go()
        self.assertEqual(code, 0)
        self.assertEqual(self.writes(), [])

    def test_missing_command_retry_warns_once(self):
        self.own = "own\n"
        self.run_code = 127
        _, err = self.go()
        self.assertEqual(err.count("own Shepherdr"), 1)
        self.assertEqual(self.writes(), [])

    def test_plain_remote_gets_the_zipapp(self):
        code, err = self.go()
        self.assertEqual(code, 0)
        self.assertEqual(len(self.writes()), 1)
        self.assertNotIn("own Shepherdr", err)

    def test_plain_remote_mark_skips_the_next_write(self):
        self.go()
        self.calls.clear()
        self.go()
        self.assertEqual(self.writes(), [])
        with open(os.path.join(self.store, ".remote", "xbmx")) as f:
            self.assertEqual(f.read(), __import__("hashlib").sha1(b"zipapp").hexdigest())


class Autopilot(unittest.TestCase):
    """Autopilot's Everywhere and each space's own (herdr_task/autopilot.py), in a throwaway store and
    heartbeat folder: herdr-app and hc are never run (the window's spaces are given)."""

    def setUp(self):
        import contextlib
        import io
        from unittest import mock
        sys.path.insert(0, BIN)
        import herdr_task.autopilot as ap
        self.ap, self.io, self.redirect = ap, io, contextlib.redirect_stdout
        self.tmp = tempfile.mkdtemp()
        self.folder = os.path.join(self.tmp, "tt-repo")
        os.makedirs(self.folder)
        store = os.path.join(self.tmp, "tasks")

        def never(*a, **k):
            raise AssertionError("ran a program")
        for name, value in (("STORE", store), ("STATE", os.path.join(store, ".autopilot.json")),
                            ("HEARTBEATS", os.path.join(self.tmp, "beats")), ("run", never), ("hc_json", never),
                            ("space_info", lambda s: ("~", self.folder) if s == "sp1" else (None, None))):
            p = mock.patch.object(ap, name, value)
            p.start()
            self.addCleanup(p.stop)

    def cmd(self, sub, **kw):
        import argparse
        args = argparse.Namespace(autopilot=sub, json=True, space=None, everywhere=False, every=None, on=None)
        for k, v in kw.items():
            setattr(args, k, v)
        out = self.io.StringIO()
        with self.redirect(out):
            self.ap.cmd_autopilot(args)
        return json.loads(out.getvalue())

    def test_the_rule_is_cores(self):
        """The cases core/autopilot.test.js checks pilotFor() on."""
        with open(os.path.join(ROOT, "core", "autopilot.cases.json")) as f:
            cases = json.load(f)["cases"]
        for c in cases:
            eff = self.ap.resolve(c["file"], c["file"]["spaces"].get(c["space"]))
            got = {"on": eff["on"], "every": (eff["every"] or {}).get("text"), "events": eff["events"]}
            self.assertEqual(got, c["expect"], c["name"])

    def test_the_empty_heartbeat_rule_is_cores(self):
        """The cases core/autopilot.test.js checks isBlankBeat() on: missing, blank, starter-only and written."""
        with open(os.path.join(ROOT, "core", "autopilot.cases.json")) as f:
            cases = json.load(f)["blank"]["cases"]
        for c in cases:
            text = None if c["text"] is None else c["text"].replace("$STARTER", self.ap.STARTER)
            self.assertEqual(self.ap.heartbeat_blank(text), c["blank"], c["name"])

    def test_show_reports_whether_the_heartbeat_is_empty(self):
        """A window on another machine reads this, so it needs no file read there."""
        self.assertTrue(self.cmd("show", space="sp1")["heartbeat_blank"])  # no file yet
        self.cmd("on", space="sp1")  # makes the starter
        self.assertTrue(self.cmd("show", space="sp1")["heartbeat_blank"])
        self.cmd("heartbeat", text="Direction: ship it.")
        self.assertFalse(self.cmd("show", space="sp1")["heartbeat_blank"])
        self.cmd("heartbeat", text="  \n")
        self.assertTrue(self.cmd("show", space="sp1")["heartbeat_blank"])

    def test_heartbeat_text_is_written_and_read(self):
        v = self.cmd("heartbeat", text="-- keep going\n", read=True)
        self.assertEqual(v["text"], "-- keep going\n")
        with open(v["heartbeat"]) as f:
            self.assertEqual(f.read(), "-- keep going\n")
        self.assertNotIn("text", self.cmd("heartbeat"))

    def test_a_spaces_old_settings_go(self):
        """Version 1's per-space schedule and events (and a switch on Everywhere) go on the next
        read; a space keeps its on/off and how its wakes went."""
        os.makedirs(self.ap.STORE)
        with open(self.ap.STATE, "w") as f:
            json.dump({"version": 1, "everywhere": {"on": True}, "spaces": {
                "on1": {"on": True, "every": self.ap.parse_every("every 30 minutes"), "events": ["ready"], "next_run": 5},
                "off1": {"on": False, "every": self.ap.parse_every("weekdays 9:00"), "events": []}}}, f)
        with self.ap.state():
            pass
        with open(self.ap.STATE) as f:
            d = json.load(f)
        self.assertEqual(d["version"], 3)
        self.assertNotIn("on", d["everywhere"])
        self.assertEqual(d["spaces"]["on1"]["on"], True)
        for a in d["spaces"].values():
            self.assertFalse({"every", "events"} & set(a))
        on1 = next(v for v in self.cmd("list")["spaces"] if v["space"] == "on1")
        self.assertEqual((on1["on"], on1["every"], on1["events"]), (True, "every 60 minutes", []))

    def test_one_setting_for_every_space(self):
        e = self.cmd("set", everywhere=True, every="every 30 minutes", on="ready")
        self.assertEqual((e["everywhere"], e["every"], e["events"]), (True, "every 30 minutes", ["ready"]))
        v = self.cmd("show", space="sp1")
        self.assertEqual((v["on"], v["every"], v["events"]), (False, "every 30 minutes", ["ready"]))
        # switched on in its header: Everywhere's schedule, a next wake
        v = self.cmd("on", space="sp1")
        self.assertEqual((v["on"], v["every"], v["heartbeat"]), (True, "every 30 minutes", self.ap.heartbeat_path()))
        self.assertTrue(v["next_run"])
        self.assertTrue(os.path.exists(self.ap.heartbeat_path()))
        # Everywhere's schedule changes reach it
        v0 = v["next_run"]
        self.cmd("set", everywhere=True, every="weekdays 9:00")
        v = self.cmd("show", space="sp1")
        self.assertEqual(v["every"], "weekdays 9:00")
        self.assertNotEqual(v["next_run"], v0)
        # a space can't set its own; Everywhere can't switch spaces on or off
        with self.assertRaises(self.ap.Fail) as no:
            self.cmd("set", space="sp1", every="every 30 minutes")
        self.assertIn("--everywhere", str(no.exception))
        for sub in ("on", "off", "run-now"):
            with self.assertRaises(self.ap.Fail):
                self.cmd(sub, everywhere=True)
        v = self.cmd("off", space="sp1")
        self.assertEqual((v["on"], v["next_run"]), (False, None))
        self.assertEqual([x["space"] for x in self.cmd("list")["spaces"]], ["sp1"])

    def test_one_heartbeat(self):
        path = self.cmd("heartbeat")["heartbeat"]
        self.assertEqual(path, self.ap.heartbeat_path())
        with open(path) as f:
            self.assertEqual(f.read(), self.ap.STARTER)
        with open(path, "w") as f:
            f.write("Ship the docs.\n")
        self.assertIn("Ship the docs.", self.ap.message("sp1", {}, ["run now"]))

    def test_complete_turns_it_off(self):
        import argparse
        self.cmd("on", space="sp1")
        out = self.io.StringIO()
        with self.redirect(out):
            self.ap.cmd_complete(argparse.Namespace(space="sp1", evidence="All docs merged.", json=True))
        v = json.loads(out.getvalue())
        self.assertEqual((v["on"], v["completed"]["text"]), (False, "All docs merged."))

    def wake(self, a, idle, clock, limit=3):
        """One wake in a space's record: delivered, answered with progress (marked idle or not), turn ended.
        Returns settle()'s alert (None unless it turned Autopilot off)."""
        from unittest import mock
        a["inflight"] = {"at": clock, "reason": "schedule", "to": "assistant", "turn": 1}
        a["last_wake"] = {"at": clock, "reason": "schedule", "outcome": "Delivered"}
        a["wakes"] = (a.get("wakes") or []) + [a["last_wake"]]
        a["progress"] = {"text": "nothing to do" if idle else "started HAT-4", "at": clock + 1, **({"idle": True} if idle else {})}
        sent = []
        ended = {"state": "live", "turn": 2, "status": "idle"}
        with mock.patch.object(self.ap, "hc_json", return_value=ended), \
                mock.patch.object(self.ap, "agent_running", return_value=True), \
                mock.patch.object(self.ap, "run", side_effect=lambda argv: sent.append(argv) or mock.Mock(returncode=0)):
            alert = self.ap.settle(a, limit, "sp1")
        return alert, sent

    def test_three_empty_wakes_turn_it_off_once(self):
        a = {"on": True, "name": "tt-repo"}
        for i in (1, 2):
            alert, sent = self.wake(a, True, i * 10_000)
            self.assertEqual((alert, sent, a["idle_wakes"], a["on"]), (None, [], i, True))
        alert, sent = self.wake(a, True, 30_000)
        self.assertEqual((a["on"], a["idle_wakes"], len(sent)), (False, 3, 1))
        self.assertEqual(alert["title"], "Autopilot stopped in tt-repo")
        self.assertEqual(alert["body"], "Autopilot woke tt-repo 3 times in a row and found nothing to do, so it "
                         "turned itself off to save usage. Switch it back on in the space's header when there is work.")
        self.assertIn("turned itself off", a["wakes"][-1]["outcome"])
        self.assertIn("Nothing to do on 3 wakes", a["stopped"]["text"])

    def test_real_work_resets_the_empty_count(self):
        a = {"on": True, "name": "tt-repo"}
        self.wake(a, True, 10_000)
        self.wake(a, True, 20_000)
        self.wake(a, False, 30_000)
        self.assertEqual(a["idle_wakes"], 0)
        for i in (4, 5):
            self.assertIsNone(self.wake(a, True, i * 10_000)[0])
        self.assertTrue(a["on"])
        self.assertIsNotNone(self.wake(a, True, 60_000)[0])
        self.assertFalse(a["on"])

    def test_a_wake_with_no_progress_is_not_empty(self):
        a = {"on": True, "idle_wakes": 2, "progress": {"text": "old", "at": 1, "idle": True}}
        a["inflight"] = {"at": 5_000, "reason": "schedule", "to": "assistant", "turn": 1}
        with self.mock_hc():
            self.assertIsNone(self.ap.settle(a, 3, "sp1"))
        self.assertEqual((a["idle_wakes"], a["on"]), (0, True))

    def mock_hc(self):
        from unittest import mock
        stack = __import__("contextlib").ExitStack()
        stack.enter_context(mock.patch.object(self.ap, "hc_json", return_value={"state": "live", "turn": 2, "status": "idle"}))
        stack.enter_context(mock.patch.object(self.ap, "agent_running", return_value=True))
        return stack

    def test_turning_it_back_on_starts_a_fresh_count(self):
        self.cmd("on", space="sp1")
        with self.ap.state() as d:
            a = d["spaces"]["sp1"]
            for i in (1, 2, 3):
                self.wake(a, True, i * 10_000)
            self.assertFalse(a["on"])
            self.ap.sync(d)
        v = self.cmd("show", space="sp1")
        self.assertEqual((v["on"], v["idle_wakes"]), (False, 3))
        v = self.cmd("on", space="sp1")
        self.assertEqual((v["on"], v["idle_wakes"], v["stopped"]), (True, None, None))

    def test_turning_it_on_right_after_it_stopped_itself_is_fresh(self):
        self.cmd("on", space="sp1")
        with self.ap.state() as d:
            a = d["spaces"]["sp1"]
            for i in (1, 2, 3):
                self.wake(a, True, i * 10_000)
        v = self.cmd("on", space="sp1")
        self.assertEqual((v["on"], v["idle_wakes"], v["stopped"]), (True, None, None))

    def test_idle_limit_is_a_setting(self):
        self.cmd("on", space="sp1")
        self.cmd("set", everywhere=True, idle_limit=2)
        with self.ap.state(write=False) as d:
            self.assertEqual(self.ap.idle_limit(d), 2)
        with self.ap.state() as d:
            a = d["spaces"]["sp1"]
            self.wake(a, True, 10_000, 2)
            self.assertIsNotNone(self.wake(a, True, 20_000, 2)[0])
        with self.ap.state(write=False) as d:
            self.ap.everywhere_default()
            d["everywhere"].pop("idle_limit")
            self.assertEqual(self.ap.idle_limit(d), 3)

    def test_progress_idle_is_saved_marked(self):
        import argparse
        self.cmd("on", space="sp1")
        out = self.io.StringIO()
        with self.redirect(out):
            self.ap.cmd_progress(argparse.Namespace(space="sp1", text="nothing to do", idle=True, json=True))
        self.assertTrue(json.loads(out.getvalue())["progress"]["idle"])
        with self.redirect(out):
            self.ap.cmd_progress(argparse.Namespace(space="sp1", text="started HAT-4", idle=False, json=True))
        with self.ap.state(write=False) as d:
            self.assertNotIn("idle", d["spaces"]["sp1"]["progress"])

    def test_list_names_a_space_as_the_screens_do(self):
        self.cmd("on", space="sp1")
        args = __import__("argparse").Namespace(autopilot="list", json=False)
        out = self.io.StringIO()
        with self.redirect(out):
            self.ap.cmd_autopilot(args)
        lines = out.getvalue().splitlines()
        self.assertTrue(lines[0].startswith("Every space: Every hour"), lines)
        self.assertTrue(lines[1].startswith("tt-repo: Autopilot on"), lines)


class TaskStatusCases(unittest.TestCase):
    """status_aside() passes the cases core/tasks.test.js checks place() on."""

    def test_cases(self):
        sys.path.insert(0, BIN)
        import herdr_task.agents as agents
        with open(os.path.join(ROOT, "core", "task-status.cases.json")) as f:
            data = json.load(f)
        for c in data["cases"]:
            live = [{"address": a["address"], "status": {"state": a["status"]}, "turn": a.get("turn", 0),
                     "labels": {"herdr.role": a["role"]}, "status_ms": a.get("status_ms")} for a in c["live"]]
            with mock.patch.object(agents, "now", lambda: data["now"]):
                status, needs, why, aside = agents.status_aside(c["task"], live)
            self.assertEqual({"section": status, "needs": needs, "aside": aside}, c["expect"], c["name"])

    def test_task_status_keeps_its_three_part_shape(self):
        sys.path.insert(0, BIN)
        import herdr_task.agents as agents
        t = {"id": 1, "state": "running", "started": 0}
        self.assertEqual(agents.task_status(t, [])[0], "needs")  # never stamped: no Coordinator, the safe side
        self.assertEqual(agents.task_status({**t, "assistant": True}, [])[0], "working")
        self.assertEqual(len(agents.task_status(t, [])), 3)
        self.assertEqual(agents.BG_HIDE_MS, 20 * 60_000)
        self.assertEqual(agents.BG_BUSY_MS, 150_000)

    def test_flagged_question_words(self):
        sys.path.insert(0, BIN)
        import herdr_task.agents as agents
        live = [{"address": "t1", "status": {"state": "idle"}, "turn": 3}]
        t = {"id": 1, "state": "running", "started": 0, "question": {"text": "Ship to prod?", "at": 1, "turns": {"t1": 3}}}
        self.assertEqual(agents.task_status(t, live)[1:], ("question", "Ship to prod?"))
        t["question"]["text"] = ""
        self.assertEqual(agents.task_status(t, live)[2], "Question for you")
        self.assertTrue(agents.question_answered(t, [{"address": "t1", "status": {"state": "working"}, "turn": 3}]))
        self.assertFalse(agents.question_answered(t, live))


class FlaggedQuestionView(unittest.TestCase):
    def test_view_keeps_the_flagged_words_over_progress(self):
        sys.path.insert(0, BIN)
        import herdr_task.agents as agents
        import herdr_task.output as output
        task = {"id": 1, "state": "running", "started": 1, "progress": {"text": "Building tests"},
                "question": {"text": "Ship to prod?", "turns": {"t1": 3}}}
        live = [{"address": "t1", "agent": "claude", "status": {"state": "blocked"}}]
        store = mock.Mock()
        store.loc, store.prefix, store.write = {"folder": "/x"}, "T", False
        with mock.patch.object(agents, "turn_began", return_value=0), \
                mock.patch.object(output, "waiting_for", return_value=[]), mock.patch.object(output, "waiting_ext", return_value=None), \
                mock.patch.object(output, "agent_running", return_value=True):
            self.assertEqual(output.view(store, task, live)["why"], "Ship to prod?")


class BackToWork(unittest.TestCase):
    """A Ready task that goes back to work is Working again (busy_again(), back_to_work()), and
    Accept retries a merge that failed once. In memory: hc, git and gh are never run."""

    def setUp(self):
        from unittest import mock
        sys.path.insert(0, BIN)
        import herdr_task.agents as agents
        import herdr_task.commands as commands
        import herdr_task.news as news
        import herdr_task.tick as tick
        self.agents, self.commands, self.news, self.tick, self.mock = agents, commands, news, tick, mock
        with open(os.path.join(ROOT, "core", "back-to-work.cases.json")) as f:
            self.cases = json.load(f)

        def never(*a, **k):
            raise AssertionError("ran a program")
        self.live = []  # the task's agents now (hc records)
        self.store = Store([])
        for mod, name, value in ((commands, "run", never), (commands, "git", never), (commands, "gh", never),
                                 (commands, "open_store", lambda args, write=True: self.store),
                                 (commands, "view", lambda s, t, live=None: dict(t)), (commands, "say", lambda *a: None),
                                 (commands, "live_agents", lambda key: self.live), (commands, "detail", lambda k: k),
                                 (commands, "refresh_sessions", lambda *a: None),
                                 (tick, "live_agents", lambda key: self.live), (tick, "detail", lambda k: k)):
            p = mock.patch.object(mod, name, value)
            p.start()
            self.addCleanup(p.stop)

    def agent(self, a):
        """A case's agent as hc gives it."""
        return {"address": a["address"], "status": {"state": a["status"]}, "turn": a["turn"], "labels": {"herdr.role": a["role"]}}

    def ready(self, **more):
        t = {"id": 7, "title": "Web client", "state": "ready", "ready_at": 1, "ready_turns": {"t1": 5}, "agents": [], **more}
        self.store.data["tasks"] = [t]
        return t

    def args(self, **kw):
        import argparse
        return argparse.Namespace(id="SHEP-7", json=True, folder=None, **kw)

    def test_the_rule_is_cores(self):
        """The cases core/tasks.test.js checks busyAgain() on."""
        with self.mock.patch.object(self.agents, "now", lambda: self.cases["now"]):
            for c in self.cases["cases"]:
                self.assertEqual(self.agents.busy_again(c["task"], [self.agent(a) for a in c["live"]]), c["expect"], c["name"])

    def test_its_status_is_working_again(self):
        t = self.ready()
        self.assertEqual(self.agents.task_status(t, [self.agent({"address": "t1", "status": "working", "turn": 5, "role": "worker"})]),
                         ("working", None, "Working again"))
        self.assertEqual(self.agents.task_status(t, [self.agent({"address": "t1", "status": "working", "turn": 4, "role": "worker"})])[0], "ready")

    def test_ready_keeps_each_agents_next_turn(self):
        turns = self.agents.ready_turns([{"address": "t1", "status": {"state": "working"}, "turn": 4},
                                         {"address": "t2", "status": "idle", "turn": 2}])
        self.assertEqual(turns, {"t1": 5, "t2": 2})

    def test_fix_takes_it_back_to_work(self):
        t = self.ready(mode="worktree", worktree="/w", branch="b", merge_requested=5)
        self.store.loc["folder"] = "/main"
        with self.mock.patch.object(self.commands, "tell", lambda s, t, msg, args: ("t1", False)):
            self.commands.cmd_fix(self.args(reason="Checks failing: test."))
        self.assertEqual(t["state"], "running")
        self.assertEqual(t["back"]["why"], "asked to fix: Checks failing: test.")
        self.assertEqual(t["progress"]["text"], "Fixing: Checks failing: test.")
        self.assertNotIn("ready_turns", t)
        self.assertNotIn("merge_requested", t)

    def test_resume_takes_it_back_to_work(self):
        t = self.ready(space="sp1")
        with self.mock.patch.object(self.commands, "start_again", lambda *a, **k: ({"address": "t2"}, True)):
            self.commands.cmd_resume(self.args(space=None, agent=None, argv=None, parent=None))
        self.assertEqual((t["state"], t["back"]["why"], t["progress"]["text"]), ("running", "resumed", "Working again"))

    def test_accept_refuses_a_task_back_at_work(self):
        t = self.ready()
        self.live = [self.agent({"address": "t1", "status": "working", "turn": 5, "role": "worker"})]
        with self.assertRaises(self.commands.Fail) as no:
            self.commands.cmd_accept(self.args())
        self.assertIn("is working again", str(no.exception))
        self.assertEqual(t["state"], "running")
        self.assertNotIn("accepted_at", t)

    def test_the_tick_takes_it_back_and_the_news_says_so(self):
        t = self.ready(space="sp1")
        report = {}
        self.tick.back_pass(self.store, t, report)
        self.assertEqual(t["state"], "ready")  # nothing at work
        self.live = [self.agent({"address": "t1", "status": "working", "turn": 5, "role": "worker"})]
        self.tick.back_pass(self.store, t, report)
        self.assertEqual((t["state"], report["working_again"]), ("running", ["SHEP-7"]))
        self.assertEqual(self.news.news_line(self.store, t, {}, "working-again"),
                         '<herdr-news task="SHEP-7" event="working-again">SHEP-7 is working again: its agent is at work again (Web client)</herdr-news>')

    # A merge that failed once (t75: "GraphQL: Something went wrong") never blocks the next Accept, and a pull
    # request merged meanwhile (by hand) makes the task done.
    def merging(self, views, merges):
        """Accept with GitHub giving these pull request views and merge results in turn."""
        views, merges = list(views), list(merges)
        done = []
        patches = [(self.commands, "pr_view", lambda t: views.pop(0)),
                   (self.commands, "gh", lambda *a, **k: merges.pop(0)),
                   (self.commands, "watch_main", lambda *a: None), (self.commands, "update_main", lambda *a: None),
                   (self.commands, "finish", lambda s, t, even_if_busy=False: (t.update(state="done"), done.append(t["id"])))]
        for mod, name, value in patches:
            p = self.mock.patch.object(mod, name, value)
            p.start()
            self.addCleanup(p.stop)
        return done

    def pr_task(self):
        return self.ready(mode="worktree", worktree="/w", branch="b", pr={"number": 593, "repo": "o/r", "checked": 5})

    def test_accept_tries_a_failed_merge_again(self):
        t = self.pr_task()
        fine = {"state": "OPEN", "mergeable": "MERGEABLE", "statusCheckRollup": [], "headRefOid": "abc"}
        self.merging([fine, fine, fine], [(False, "", "GraphQL: Something went wrong"), (True, "", "")])
        with self.assertRaises(SystemExit):
            self.commands.cmd_accept(self.args())
        self.assertEqual((t["state"], t["attention"]), ("ready", "GitHub didn't merge it: GraphQL: Something went wrong"))
        self.assertEqual(t["pr"]["checked"], 0)  # the next tick reads it at once
        self.commands.cmd_accept(self.args())
        self.assertEqual((t["state"], t.get("merged")), ("done", True))

    def test_accept_finds_it_merged_by_hand(self):
        t = self.pr_task()
        t["attention"] = "GitHub didn't merge it: GraphQL: Something went wrong"
        self.merging([{"state": "MERGED", "mergeCommit": {"oid": "f00"}}], [])
        self.commands.cmd_accept(self.args())
        self.assertEqual((t["state"], t.get("merged")), ("done", True))
        self.assertNotIn("attention", t)

    def test_a_merge_that_errs_but_went_through_is_done(self):
        t = self.pr_task()
        fine = {"state": "OPEN", "mergeable": "MERGEABLE", "statusCheckRollup": [], "headRefOid": "abc"}
        self.merging([fine, {"state": "MERGED", "mergeCommit": {"oid": "f00"}}], [(False, "", "GraphQL: Something went wrong")])
        self.commands.cmd_accept(self.args())
        self.assertEqual((t["state"], t.get("merged")), ("done", True))

    # A pull request its agent opened itself (SHEP-13: "a pull request for branch ... already exists"):
    # ready and Accept adopt it, never fail on it.
    def github_has(self, prs):
        """GitHub with these open pull requests for the branch; opening another fails as gh does."""
        import herdr_task.github as github
        calls = []

        def fake(*a, **k):
            calls.append(a[:2])
            if a[:2] == ("pr", "list"):
                return True, json.dumps(prs), ""
            if a[:2] == ("pr", "create"):
                return False, "", "a pull request for branch \"b\" into branch \"main\" already exists"
            return True, "", ""
        for mod, name, value in ((github, "gh", fake), (github, "git", lambda *a: (True, "abc", ""))):
            p = self.mock.patch.object(mod, name, value)
            p.start()
            self.addCleanup(p.stop)
        return github, calls

    def test_ready_adopts_the_open_pull_request(self):
        github, calls = self.github_has([{"number": 599, "url": "https://github.com/o/r/pull/599", "isCrossRepository": False, "baseRefName": "main", "headRefOid": "abc"}])
        t = self.ready(mode="worktree", worktree="/w", branch="b")
        self.assertEqual(github.pr_open(self.store, t, "o/r", "Done.")["number"], 599)
        self.assertEqual(t["pr"], {"number": 599, "url": "https://github.com/o/r/pull/599", "repo": "o/r"})
        self.assertNotIn(("pr", "create"), calls)
        self.assertIn(("pr", "comment"), calls)  # the summary still reaches it

    def test_ready_never_adopts_a_forks_or_another_ones(self):
        mine = {"number": 599, "url": "https://github.com/o/r/pull/599", "isCrossRepository": False, "baseRefName": "main", "headRefOid": "abc"}
        for other in ({"isCrossRepository": True}, {"baseRefName": "dev"}, {"headRefOid": "f00"}):
            github, calls = self.github_has([{**mine, **other}])
            t = self.ready(mode="worktree", worktree="/w", branch="b")
            with self.assertRaises(self.commands.Fail):
                github.pr_open(self.store, t, "o/r")
            self.assertNotIn("pr", t, other)

    def test_ready_opens_one_when_there_is_none(self):
        github, calls = self.github_has([])
        t = self.ready(mode="worktree", worktree="/w", branch="b")
        with self.assertRaises(self.commands.Fail):
            github.pr_open(self.store, t, "o/r")
        self.assertIn(("pr", "create"), calls)

    def test_accept_adopts_the_open_pull_request(self):
        self.github_has([{"number": 599, "url": "https://github.com/o/r/pull/599", "isCrossRepository": False, "baseRefName": "main", "headRefOid": "abc"}])
        t = self.ready(mode="worktree", worktree="/w", branch="b",
                       attention="Couldn't open a pull request: a pull request for branch \"b\" already exists")
        self.merging([{"state": "MERGED", "mergeCommit": {"oid": "f00"}}], [])
        with self.mock.patch.object(self.commands, "github", lambda s: "o/r"):
            self.commands.cmd_accept(self.args())
        self.assertEqual((t["state"], t["pr"]["number"]), ("done", 599))
        self.assertNotIn("attention", t)

    def test_the_tick_clears_a_failed_merge(self):
        t = self.pr_task()
        t["attention"], t["pr"]["checked"] = "GitHub didn't merge it: GraphQL: Something went wrong", 0
        fine = {"state": "OPEN", "mergeable": "MERGEABLE", "statusCheckRollup": [], "headRefOid": "abc"}
        with self.mock.patch.object(self.tick, "pr_view", lambda t: fine), self.mock.patch.object(self.tick, "pr_news", lambda *a: None):
            self.tick.facts(self.store, t, {"attention": [], "done": []})
        self.assertNotIn("attention", t)  # Ready, its Accept back


class MergedOnlyWithOwnWork(unittest.TestCase):
    """SHEP-23: a task counts as merged only when work of its own landed (its pull request merged, or
    commits made on its branch now in the base), never when its branch just caught up with main, and
    never while its agent is mid-turn. A throwaway git repo; hc and gh are never run."""

    def setUp(self):
        from unittest import mock
        import shutil
        sys.path.insert(0, BIN)
        import herdr_task.commands as commands
        import herdr_task.tick as tick
        self.commands, self.tick = commands, tick
        self.root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.root, True)
        self.main, wt = os.path.join(self.root, "repo"), os.path.join(self.root, "wt")
        self.git(self.root, "init", "-q", "-b", "main", self.main)
        for k, v in (("user.name", "T"), ("user.email", "t@example.com"), ("commit.gpgsign", "false")):
            self.git(self.main, "config", k, v)
        self.commit(self.main, "base")
        self.git(self.main, "worktree", "add", "-q", "-b", "task/1", wt, "HEAD")
        self.live = []  # the task's agents now (hc records)
        self.store = Store([{"id": 1, "title": "Reactions", "state": "running", "mode": "worktree", "worktree": wt,
                             "branch": "task/1", "base": "main", "start": self.git(wt, "rev-parse", "HEAD"), "agents": []}])
        self.store.loc["folder"] = self.main
        self.task = self.store.data["tasks"][0]
        done = lambda s, t, even_if_busy=False: t.update(state="done")
        for mod, name, value in ((tick, "live_agents", lambda key: self.live), (tick, "finish", done),
                                 (tick, "watch_main", lambda *a: None), (commands, "finish", done),
                                 (commands, "open_store", lambda args, write=True: self.store),
                                 (commands, "view", lambda s, t, live=None: dict(t)), (commands, "say", lambda *a: None),
                                 (commands, "live_agents", lambda key: self.live), (commands, "detail", lambda k: k)):
            p = mock.patch.object(mod, name, value)
            p.start()
            self.addCleanup(p.stop)

    def git(self, cwd, *args):
        return subprocess.run(["git", "-C", cwd, *args], capture_output=True, text=True, check=True).stdout.strip()

    def commit(self, cwd, words):
        self.git(cwd, "commit", "-q", "--allow-empty", "-m", words)
        return self.git(cwd, "rev-parse", "HEAD")

    def tick_once(self):
        self.tick.facts(self.store, self.task, {"attention": [], "done": []})
        return self.task["state"], bool(self.task.get("merged"))

    def working(self):
        self.live = [{"address": "t1", "status": {"state": "working"}}]

    def test_a_fresh_branch_is_not_merged(self):
        self.assertEqual(self.tick_once(), ("running", False))

    def test_a_branch_caught_up_with_main_is_not_merged(self):
        self.commit(self.main, "another task merged")
        self.git(self.task["worktree"], "merge", "-q", "--ff-only", "main")  # SHEP-17's agent
        self.assertEqual(self.tick_once(), ("running", False))
        self.assertNotIn("own", self.task)
        # Accepted so: done, nothing to merge, never "merged".
        self.task["state"] = "ready"
        import argparse
        self.commands.cmd_accept(argparse.Namespace(id="SHEP-1", json=True, folder=None))
        self.assertEqual(self.task["state"], "done")
        self.assertFalse(self.task.get("merged"))

    def test_a_branch_caught_up_with_origin_main_is_not_merged(self):
        self.git(self.main, "update-ref", "refs/remotes/origin/main", self.commit(self.main, "on GitHub"))
        self.git(self.main, "reset", "-q", "--hard", "HEAD~1")  # local main behind its remote
        self.git(self.task["worktree"], "merge", "-q", "--ff-only", "origin/main")
        self.assertEqual(self.tick_once(), ("running", False))
        self.git(self.main, "merge", "-q", "--ff-only", "origin/main")  # main pulled
        self.assertEqual(self.tick_once(), ("running", False))

    def test_its_commits_merged_by_hand_make_it_done(self):
        own = self.commit(self.task["worktree"], "reactions on the left")
        self.assertEqual(self.tick_once(), ("running", False))
        self.assertEqual(self.task["own"], own)
        self.git(self.main, "merge", "-q", "--ff-only", "task/1")
        self.working()
        self.assertEqual(self.tick_once(), ("running", False))  # never under a working agent
        self.live = []
        self.assertEqual(self.tick_once(), ("done", True))

    def test_its_merged_pull_request_makes_it_done(self):
        self.commit(self.task["worktree"], "reactions on the left")
        self.task.update(state="ready", pr={"number": 610, "repo": "o/r", "checked": 0})
        with self.mock_pr({"state": "MERGED", "mergeCommit": {"oid": "f00"}}):
            self.working()
            self.assertEqual(self.tick_once(), ("ready", False))
            self.live, self.task["pr"]["checked"] = [], 0
            self.assertEqual(self.tick_once(), ("done", True))

    def mock_pr(self, v):
        from unittest import mock
        return mock.patch.object(self.tick, "pr_view", lambda t: v)


class TimeLeft(unittest.TestCase):
    """Every status gives the time left, a rough guess beats none (SHEP-13): the minutes show from
    the first one, one without --left asks for it, and every brief and template says so. In memory."""

    def setUp(self):
        from unittest import mock
        sys.path.insert(0, BIN)
        import herdr_task.commands as commands
        self.commands, self.said = commands, []
        self.store = Store([{"id": 7, "title": "Web client", "state": "running", "agents": []}])
        for name, value in (("open_store", lambda args, write=True: self.store), ("view", lambda s, t, live=None: {}),
                            ("live_agents", lambda key: []), ("say", lambda args, data, text: self.said.append(text))):
            p = mock.patch.object(commands, name, value)
            p.start()
            self.addCleanup(p.stop)

    def status(self, left=None, done=None):
        import argparse
        self.commands.cmd_status(argparse.Namespace(id="SHEP-7", json=False, folder=None, text="Starting", done=done, left=left))
        return self.said[-1]

    def test_the_first_status_shows_its_minutes(self):
        from herdr_task.output import report_of
        self.status("20m", 0)
        self.assertEqual(report_of(self.store.find(7), "working")["left"], 20)

    def test_a_status_without_left_asks_for_it(self):
        self.assertIn("Add --left", self.status())
        self.assertNotIn("Add --left", self.status("20m"))

    def test_every_brief_and_template_says_always(self):
        from herdr_task import templates
        launch = open(os.path.join(BIN, "herdr_task", "launch.py")).read()
        for words in (templates.WORKER_MD, open(os.path.join(ROOT, "templates", "worker.md")).read(), launch):
            self.assertNotIn("real estimate", words)
            self.assertIn("rough guess beats none", words)
        self.assertIn(templates.WORKER_MD_BEFORE_LEFT, templates.OLD_WORKERS)  # an unedited old one gets today's


class RestartPause(unittest.TestCase):
    """Restart guards in a throwaway run/news store; external programs can never run."""

    def setUp(self):
        # The Coordinator's hc record: live, an agent running in it (not a bare shell).
        self.assistant_k = {"address": "assistant", "state": "live", "foreground": {"name": "claude"}}
        from pathlib import Path
        from unittest import mock
        sys.path.insert(0, BIN)
        from herdr_task import agents, autopilot, base, launch, news, restart, tick
        self.agents, self.ap, self.base = agents, autopilot, base
        self.launch, self.news, self.restart, self.tick, self.mock = launch, news, restart, tick, mock
        self.tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.clock = 1_800_000_000_000
        self.live = []
        self.store = Store([])
        self.store.loc["folder"] = self.tmp
        self.store.max_running = lambda: 10

        def never(*a, **k):
            raise AssertionError("ran an external program")

        for mod, name, value in (
            (restart, "RESTART_DIR", Path(self.tmp) / "restart"),
            (subprocess, "run", never), (restart, "phone", never),
            (launch, "run", never), (launch, "hc_json", never),
            (autopilot, "hc_json", never), (autopilot, "typing", lambda *a: False),
            (autopilot, "coordinator_in", lambda *a: "assistant"),
            (tick, "machine_hold", lambda: None), (tick, "running_count", lambda s: 0),
            (tick, "refresh_ext", lambda *a, **k: None),
            (news, "NEWS", os.path.join(self.tmp, ".news.json")),
            (news, "store_files", lambda folder=None: ["fake-list"]),
            (news, "read_list", lambda path: {"folder": self.tmp, **self.store.data}),
            (news, "locate", lambda folder: self.store.loc),
            (news, "Store", lambda *a, **k: self.store),
            (news, "live_agents", lambda key: self.live), (news, "detail", lambda k: k),
            (news, "now", lambda: self.clock), (news, "news_read", lambda *a: None),
            (news, "held_pass", lambda *a: None), (news, "coordinator_in", lambda *a: "assistant"),
            (news, "hc_json", lambda *a: self.assistant_k if a[:1] == ("get",) else None),
        ):
            self.enterContext(mock.patch.object(mod, name, value))
        self.sent = self.enterContext(mock.patch.object(news, "news_send", return_value=True))
        self.wakes = self.enterContext(mock.patch.object(autopilot, "news_send", return_value=True))

    def task(self, **more):
        t = {"id": 7, "title": "Work", "state": "running", "started": 1,
             "agents": [], "space": "sp1", **more}
        self.store.data["tasks"] = [t]
        return t

    def active(self, phase="winding-down"):
        self.restart.save_run({"id": "r1", "phase": phase})

    def test_launch_refused_during_restart(self):
        task = self.task()
        for phase in ("winding-down", "rebooting", "resuming"):
            with self.subTest(phase=phase):
                self.active(phase)
                with self.assertRaises(self.base.Fail) as no:
                    self.launch.launch(self.store, task, ["codex"], "sp1")
                self.assertEqual(str(no.exception), "The box is restarting. Try again after it is back.")
                self.assertEqual(task["agents"], [])

    def test_scheduler_starts_nothing_during_restart(self):
        task = self.task(state="queued", queue={"space": "sp1", "argv": ["codex"]})
        with self.mock.patch.object(self.tick, "begin", return_value={"address": "t1"}) as begin:
            for phase in ("winding-down", "rebooting", "resuming"):
                self.active(phase)
                self.tick.tick_store(self.store, {"started": []})
            begin.assert_not_called()
            self.assertNotIn("attention", task)
            self.active("done")
            self.tick.tick_store(self.store, {"started": []})
            begin.assert_called_once()

    def test_autopilot_quiet_during_restart(self):
        a = {"pending": {"at": self.clock, "reasons": ["schedule"]}}
        idle = {"state": "live", "agent": "codex", "status": "idle"}
        with self.mock.patch.object(self.ap, "hc_json", return_value=idle), \
                self.mock.patch.object(self.ap, "message", return_value="Wake up"):
            for phase in ("winding-down", "rebooting", "resuming"):
                self.active(phase)
                self.assertIsNone(self.ap.deliver("sp1", a))
                self.assertIn("pending", a)
            self.wakes.assert_not_called()
            self.active("cancelled")
            self.assertEqual(self.ap.deliver("sp1", a), "delivered")
            self.wakes.assert_called_once()

    def test_automation_stays_due_during_restart(self):
        from herdr_task import automations
        a = {"id": 1, "title": "Scheduled work", "every": {"kind": "interval", "minutes": 60},
             "next_run": 1, "space": "sp1"}
        self.store.data["automations"] = [a]
        with self.mock.patch.object(automations, "settings_for", return_value={"automations": {}}), \
                self.mock.patch.object(automations, "next_run", return_value=100), \
                self.mock.patch.object(automations, "fire", return_value={"id": 8}) as fire:
            for phase in ("winding-down", "rebooting", "resuming"):
                self.active(phase)
                self.assertIsNone(automations.automations_pass(self.store, {}, {"fired": []}))
                self.assertEqual(a["next_run"], 1)
                self.assertFalse(self.store.dirty)
            fire.assert_not_called()
            self.active("done")
            automations.automations_pass(self.store, {}, {"fired": []})
            fire.assert_called_once()
            self.assertEqual(a["next_run"], 100)

    def test_paused_task_status(self):
        for state in ("running", "ready", "queued", "done"):
            for live in ([], [{"address": "t1", "status": "blocked"}]):
                with self.subTest(state=state, live=live):
                    task = self.task(state=state, restart_paused="r1", attention="Checks failing")
                    self.assertEqual(self.agents.task_status(task, live),
                                     ("queued", None, "Paused for a box restart"))
        self.assertEqual(self.agents.PAUSED, "Paused for a box restart")

    def test_paused_task_line_keeps_the_reason(self):
        from herdr_task.output import line, view
        task = self.task(restart_paused="r1")
        self.assertIn("Paused for a box restart", line(view(self.store, task, live=[])))

    def pass_news(self):
        self.clock += 10_000
        self.news.news_pass({})
        with open(self.news.NEWS) as f:
            return json.load(f)

    def test_no_news_for_paused_task_or_on_resume(self):
        task = self.task(state="ready")
        self.pass_news()  # initialize the list
        task["state"] = "running"
        state = self.pass_news()  # agent stopped: a line queued, not settled
        self.assertTrue(state["outbox"])
        task["restart_paused"] = "r1"
        for state_name in ("running", "ready", "done"):
            task["state"] = state_name
            state = self.pass_news()
            self.assertEqual(state["outbox"], [])
            self.sent.assert_not_called()
        task.pop("restart_paused")
        task["state"] = "running"
        self.pass_news()  # first resumed pass is only a baseline
        self.pass_news()
        self.sent.assert_not_called()
        task["state"] = "ready"  # later real changes are news again
        self.pass_news()
        self.pass_news()
        self.sent.assert_called_once()
        self.assertIn('event="ready"', self.sent.call_args.args[1])


class BoardNews(unittest.TestCase):
    """News for the Coordinator: asides are told to it, never shown as Needs you, each reason once."""

    setUp0 = RestartPause.setUp
    task = RestartPause.task
    pass_news = RestartPause.pass_news

    def setUp(self):
        self.setUp0()
        self.enterContext(self.mock.patch.object(self.agents, "now", lambda: self.clock))
        self.assistant = "assistant"
        self.enterContext(self.mock.patch.object(self.news, "coordinator_in", lambda *a: self.assistant))
        self.working = [{"address": "t1", "agent": "claude", "status": "working"}]
        self.idle = [{"address": "t1", "agent": "claude", "status": "idle"}]

    def lines(self):
        return [x for c in self.sent.call_args_list for x in c.args[1].split("\n")]

    def settle(self, n=2):
        for _ in range(n):
            self.pass_news()

    def test_idle_tells_assistant_not_person(self):
        task = self.task()
        self.live = self.working
        self.pass_news()
        self.live = self.idle
        self.settle()
        lines = self.lines()
        self.assertEqual(len(lines), 1)
        self.assertIn('event="idle"', lines[0])
        self.assertIn("went idle", lines[0])
        from herdr_task.output import view
        v = view(self.store, task, live=self.live)
        self.assertEqual((v["status"], v["aside"]), ("working", "idle"))

    def test_failed_event_kept_for_stopped(self):
        self.task()
        self.live = self.working
        self.pass_news()
        self.live = []
        self.settle()
        lines = self.lines()
        self.assertEqual(len(lines), 1)
        self.assertIn('event="failed"', lines[0])

    def test_attention_event(self):
        task = self.task()
        self.live = self.working
        self.pass_news()
        task["attention"] = "Checks failing"
        self.settle()
        lines = self.lines()
        self.assertEqual(len(lines), 1)
        self.assertIn('event="attention"', lines[0])
        self.assertIn("needs a look: Checks failing", lines[0])

    def test_bg_grace_silences_idle(self):
        task = self.task()
        self.live = self.working
        self.pass_news()
        self.live = self.idle
        task["bg_busy"] = self.clock - 5 * 60000
        self.pass_news()  # 5 min old when it flips; settled passes follow
        self.sent.assert_not_called()
        task["bg_busy"] = self.clock - 11 * 60000
        self.settle()
        lines = self.lines()
        self.assertEqual(len(lines), 1)
        self.assertIn('event="idle"', lines[0])

    def test_told_once(self):
        task = self.task()
        self.live = self.working
        self.pass_news()
        self.live = self.idle
        self.settle(5)
        self.assertEqual(len(self.lines()), 1)
        self.live = self.working
        self.settle()
        self.live = self.idle
        self.settle(3)
        self.assertEqual(len(self.lines()), 1)  # same reason after flipping back: still told once
        task["state"] = "ready"
        self.live = []
        self.settle()
        task["state"] = "running"
        self.live = self.idle
        self.settle(3)
        self.assertEqual(len([x for x in self.lines() if 'event="idle"' in x]), 2)

    def test_hold_tells_nothing_and_unhold_has_no_backlog(self):
        task = self.task()
        self.live = self.working
        self.pass_news()
        task["on_hold"] = self.clock
        self.live = self.idle
        self.settle(4)
        self.live = []
        self.settle(3)
        self.assertEqual(self.lines(), [])  # held: nothing told, however the agent stops
        self.live = self.idle
        self.settle(2)
        del task["on_hold"]
        self.settle(3)
        self.assertEqual(self.lines(), [])  # unheld while stopped: the old stop is not dumped
        self.live = self.working
        self.settle()
        self.live = self.idle
        self.settle(3)
        lines = self.lines()
        self.assertEqual(len(lines), 1)  # it worked again and stopped again: that is told
        self.assertIn('event="idle"', lines[0])

    def test_no_assistant_stamps_and_falls_back(self):
        task = self.task()
        self.live = self.working
        self.pass_news()
        self.assistant = None
        self.live = self.idle
        self.pass_news()
        self.assertNotIn("assistant", task)
        from herdr_task.output import view
        self.assertEqual(view(self.store, task, live=self.live)["status"], "needs")
        self.assistant = "assistant"
        self.pass_news()
        self.assertIs(task.get("assistant"), True)

    def test_news_is_never_typed_into_a_pane_without_a_running_agent(self):
        self.task()
        self.live = self.working
        self.pass_news()
        self.assistant_k = {"address": "assistant", "state": "live", "foreground": {"name": "bash"}}  # the agent quit
        self.live = self.idle
        self.settle(4)
        self.sent.assert_not_called()
        told = self.news_state()["seen"][self.store.slug]["7"].get("told") or []
        self.assertEqual(told, [])  # not marked told: it is still to be said
        self.assistant_k = {"address": "assistant", "state": "live", "foreground": {"name": "claude"}}
        self.settle(2)
        self.assertEqual(len(self.lines()), 1)

    def news_state(self):
        with open(self.news.NEWS) as f:
            return json.load(f)

    def test_idle_past_the_hide_window_names_the_running_command(self):
        task = self.task(assistant=True)
        self.live = self.working
        self.pass_news()
        self.live = [{"address": "t1", "agent": "claude", "status": "idle", "status_ms": self.clock - 25 * 60000}]
        task["bg_busy"], task["bg_cmd"] = self.clock - 30000, "sleep 3600"
        self.settle()
        idle = [x for x in self.lines() if 'event="idle"' in x]
        self.assertEqual(len(idle), 1)
        self.assertIn("still running: sleep 3600", idle[0])

    def test_background_run_hides_idle_agent_only_for_twenty_minutes(self):
        task = self.task(assistant=True, bg_busy=self.clock - 30000)
        for ended, hidden in ((5, True), (21, False)):
            live = [{"address": "t1", "status": {"state": "idle"}, "status_ms": self.clock - ended * 60000}]
            status = self.agents.task_status(task, live)
            self.assertEqual(status[0], "working")
            self.assertEqual(self.agents.status_aside(task, live)[3], None if hidden else "idle")

    def test_upgrade_first_pass_tells_nothing(self):
        self.task()
        self.live = self.idle
        with open(self.news.NEWS, "w") as f:
            json.dump({"seen": {self.store.slug: {"_init": True, "7": {"status": "working"}}}, "outbox": [], "quiet": {}}, f)
        state = self.pass_news()
        self.sent.assert_not_called()
        self.assertEqual(state["v"], 2)
        self.settle()
        self.sent.assert_not_called()  # told for that reason already

    def test_flicker_before_delivery_is_not_told(self):
        task = self.task()
        self.live = self.working
        self.pass_news()
        task["attention"] = "A"
        self.pass_news()  # queued, not settled
        del task["attention"]
        self.pass_news()  # dropped unsent
        self.sent.assert_not_called()
        task["attention"] = "A"
        self.settle(3)
        self.assertEqual(len(self.lines()), 1)

    def test_told_remembers_every_reason(self):
        task = self.task()
        self.live = self.working
        self.pass_news()
        for why in ("A", "B", "A"):
            task["attention"] = why
            self.settle(3)
        self.assertEqual(len(self.lines()), 2)

    def test_upgrade_drops_old_outbox(self):
        self.task(state="ready")
        self.live = []
        old = {"key": f"{self.store.slug}#7", "space": "sp1", "folder": "f", "event": "ready", "status": "ready",
               "stall": None, "text": "OLD", "at": self.clock - 60000}
        with open(self.news.NEWS, "w") as f:
            json.dump({"seen": {self.store.slug: {"_init": True, "7": {"status": "ready"}}}, "outbox": [old], "quiet": {}}, f)
        self.settle(3)
        self.sent.assert_not_called()

    def test_automation_events(self):
        from herdr_task import automations
        task = self.task(assistant=True)
        seen = {}
        with self.mock.patch.object(automations, "live_agents", lambda key: self.live), \
             self.mock.patch.object(automations, "now", lambda: self.clock):
            self.live = self.working
            automations.events_in(self.store, seen)
            self.live = []  # stopped
            names = [e for e, _ in automations.events_in(self.store, seen)]
            self.assertIn("failed", names)
            self.assertNotIn("needs-you", names)
            self.live = self.working
            automations.events_in(self.store, seen)
            task.pop("assistant")
            self.live = []
            names = [e for e, _ in automations.events_in(self.store, seen)]
            self.assertIn("needs-you", names)
            self.live = self.working
            task["assistant"] = True
            automations.events_in(self.store, seen)
            self.live = self.idle
            names = [e for e, _ in automations.events_in(self.store, seen)]
            self.assertEqual(names.count("idle"), 1)
            self.assertNotIn("needs-you", names)

    def test_held_task_makes_no_automation_events(self):
        from herdr_task import automations
        from herdr_task.output import view
        task = self.task(assistant=True)
        seen = {}
        with self.mock.patch.object(automations, "live_agents", lambda key: self.live), \
             self.mock.patch.object(automations, "now", lambda: self.clock):
            self.live = self.working
            automations.events_in(self.store, seen)
            task["on_hold"] = self.clock
            self.live = []
            self.assertEqual(automations.events_in(self.store, seen), [])
            self.live = self.idle
            self.assertEqual(automations.events_in(self.store, seen), [])
            self.assertEqual(view(self.store, task, live=self.live)["status"], "hold")
            del task["on_hold"]
            self.assertEqual(automations.events_in(self.store, seen), [])  # what was true at release is the baseline

    def test_automation_attention_is_not_failed(self):
        from herdr_task import automations
        task = self.task(assistant=True)
        seen = {}
        with self.mock.patch.object(automations, "live_agents", lambda key: self.live), \
             self.mock.patch.object(automations, "now", lambda: self.clock):
            self.live = self.working
            automations.events_in(self.store, seen)
            task["attention"] = "Checks failing"
            names = [e for e, _ in automations.events_in(self.store, seen)]
        self.assertEqual(names, ["attention"])

    def test_automation_failed_for_queued_start_failure(self):
        from herdr_task import automations
        task = self.task(state="queued")
        seen = {}
        with self.mock.patch.object(automations, "live_agents", lambda key: []), \
             self.mock.patch.object(automations, "now", lambda: self.clock):
            automations.events_in(self.store, seen)
            task["attention"] = "Couldn't start: no space"
            names = [e for e, _ in automations.events_in(self.store, seen)]
        self.assertEqual(names, ["failed"])

    def test_question_is_needs_you_event(self):
        task = self.task()
        self.live = self.working
        self.pass_news()
        task["question"] = {"text": "Ship to prod?", "at": self.clock, "turns": {"t1": 9}}
        self.settle()
        lines = self.lines()
        self.assertEqual(len(lines), 1)
        self.assertIn('event="needs-you"', lines[0])


class BackgroundRuns(unittest.TestCase):
    """run_busy() reads a hand-built process table: {pid: (ppid, name, cwd)}. Pid 100 is the agent."""

    def setUp(self):
        sys.path.insert(0, BIN)
        import herdr_task.tick as tick
        self.tick = tick

    def busy(self, table, root="/w/task"):
        base = {100: (50, "claude", "/w/task"), 50: (1, "tmux", "/"), 1: (0, "systemd", "/")}
        return self.tick.run_busy({100}, root, {**base, **table})

    def test_shell_under_agent_busy(self):
        self.assertTrue(self.busy({101: (100, "bash", "/w/task"), 102: (101, "true", "/w/task")}))

    def test_busy_names_the_shell_the_run_sits_under(self):
        self.assertEqual(self.busy({101: (100, "bash", "/w/task"), 102: (101, "sleep", "/w/task")}), 101)

    def test_program_under_agent_shell_busy(self):
        self.assertTrue(self.busy({101: (100, "bash", "/w/task"), 102: (101, "pytest", "/w/task")}, root=None))

    def test_agent_helper_not_busy(self):
        self.assertFalse(self.busy({103: (100, "node", "/w/task")}))

    def test_detached_in_worktree_busy(self):
        self.assertTrue(self.busy({104: (1, "pytest", "/w/task/sub")}))

    def test_detached_outside_worktree_not_busy(self):
        self.assertFalse(self.busy({104: (1, "pytest", "/elsewhere")}))

    def test_person_shell_in_folder_not_busy(self):
        table = {200: (50, "bash", "/w/task"), 201: (200, "vite", "/w/task"), 202: (200, "bash", "/w/task")}
        self.assertFalse(self.busy(table, root=None))
        self.assertFalse(self.busy(table))

    def test_no_worktree_uses_descendants_only(self):
        self.assertTrue(self.busy({101: (100, "bash", "/x")}, root=None))
        self.assertFalse(self.busy({104: (1, "pytest", "/w/task")}, root=None))

    def test_systemd_utility_is_not_a_manager(self):
        table = {200: (50, "bash", "/w/task"), 201: (200, "systemd-inhibit", "/w/task"), 202: (201, "node", "/w/task")}
        self.assertFalse(self.busy(table))

    def test_bg_pass_ignores_leftover_shell_terminal(self):
        from unittest import mock
        s = mock.Mock(dirty=False)
        s.key.return_value = "k"
        t = {"id": 1, "worktree": "/w/task"}
        table = {100: (50, "claude", "/w/task"), 200: (50, "bash", "/w/task"), 201: (200, "bash", "/w/task"),
                 202: (201, "vite", "/w/task")}
        fg = {"w": {"pid": 100, "name": "claude"}, "r": {"pid": 200, "name": "bash"}}
        with mock.patch.object(self.tick, "live_agents", lambda key: [{"address": "w"}, {"address": "r"}]), \
             mock.patch.object(self.tick, "detail", lambda k: {"address": k["address"], "foreground": fg[k["address"]]}):
            self.tick.bg_pass(s, t, table)
        self.assertNotIn("bg_busy", t)

    def passes(self, tables, cmds=None, t=None):
        """Run bg_pass once per table (agent is pid 100, worktree /w/task); returns the task dict."""
        from unittest import mock
        s = mock.Mock(dirty=False)
        s.key.return_value = "k"
        t = {"id": 1, "worktree": "/w/task"} if t is None else t
        cmds = cmds or {}
        clock = iter(range(5000, 90000, 1000))
        with mock.patch.object(self.tick, "live_agents", lambda key: [{"address": "t1"}]), \
             mock.patch.object(self.tick, "detail", lambda k: {"foreground": {"pid": 100, "name": "claude"}}), \
             mock.patch.object(self.tick, "command_of", lambda pid: cmds.get(pid, "")), \
             mock.patch.object(self.tick, "now", lambda: next(clock)):
            for table in tables:
                self.tick.bg_pass(s, t, {100: (50, "claude", "/w/task"), **table})
        return t

    def test_bg_pass_stamps_when_seen_on_two_passes(self):
        table = {101: (100, "bash", "/w/task")}
        t = self.passes([table, table], {101: "bash -c sleep 600"})
        self.assertEqual(t["bg_busy"], 5000)
        self.assertEqual(t["bg_cmd"], "bash -c sleep 600")

    def test_bg_pass_first_sighting_does_not_stamp(self):
        t = self.passes([{101: (100, "bash", "/w/task")}])
        self.assertNotIn("bg_busy", t)

    def test_status_line_shell_seen_once_never_stamps(self):
        status = {101: (100, "sh", "/w/task"), 102: (101, "bash", "/w/task")}
        t = self.passes([status, {}, {}])
        self.assertNotIn("bg_busy", t)
        self.assertNotIn("bg_seen", t)

    def test_pid_reused_after_a_gap_does_not_match(self):
        table = {101: (100, "bash", "/w/task")}
        t = self.passes([table, {}, table])
        self.assertNotIn("bg_busy", t)

    def test_short_helper_does_not_hide_a_long_run(self):
        helper = {101: (100, "sh", "/w/task")}
        long_run = {105: (100, "bash", "/w/task"), 106: (105, "sleep", "/w/task")}
        t = self.passes([{**helper, **long_run}, long_run], {105: "bash -c x", 106: "sleep 1500"})
        self.assertEqual(t["bg_busy"], 5000)

    def test_claude_wrapper_shell_names_its_child_command(self):
        wrapper = "/bin/bash -c source /srv/x/.claude/shell-snapshots/snapshot-bash-1.sh && eval 'sleep 1500'"
        table = {105: (100, "bash", "/w/task"), 106: (105, "sleep", "/w/task")}
        t = self.passes([table, table], {105: wrapper, 106: "sleep 1500"})
        self.assertEqual(t["bg_cmd"], "sleep 1500")

    def test_shell_without_a_program_child_names_itself(self):
        table = {105: (100, "bash", "/w/task"), 106: (105, "bash", "/w/task")}
        t = self.passes([table, table], {105: "bash -c wait", 106: "bash -c inner"})
        self.assertEqual(t["bg_cmd"], "bash -c wait")


class AskCommand(unittest.TestCase):
    """herdr-task ask flags a question only the person can answer. In memory: hc, git and gh never run."""

    def setUp(self):
        from unittest import mock
        sys.path.insert(0, BIN)
        import herdr_task.agents as agents
        import herdr_task.commands as commands
        import herdr_task.tick as tick
        self.commands, self.tick, self.mock = commands, tick, mock
        self.live = [{"address": "t1", "status": {"state": "working"}, "turn": 4}]
        self.store = Store([])
        self.said = []

        def never(*a, **k):
            raise AssertionError("ran a program")
        for mod, name, value in ((commands, "run", never), (commands, "git", never), (commands, "gh", never),
                                 (commands, "open_store", lambda args, write=True: self.store),
                                 (commands, "view", lambda s, t, live=None: dict(t)),
                                 (commands, "say", lambda args, v, text: self.said.append(v)),
                                 (commands, "now", lambda: 1000),
                                 (commands, "live_agents", lambda key: self.live), (commands, "detail", lambda k: k),
                                 (tick, "live_agents", lambda key: self.live), (tick, "detail", lambda k: k)):
            p = mock.patch.object(mod, name, value)
            p.start()
            self.addCleanup(p.stop)

    def task(self, state="running", **more):
        t = {"id": 7, "title": "Web client", "state": state, "agents": [], **more}
        self.store.data["tasks"] = [t]
        return t

    def args(self, text=None, clear=False):
        import argparse
        return argparse.Namespace(id="SHEP-7", json=True, folder=None, text=text, clear=clear)

    def test_ask_sets_question(self):
        t = self.task()
        self.commands.cmd_ask(self.args("Ship to prod?"))
        self.assertEqual(t["question"], {"text": "Ship to prod?", "at": 1000, "turns": {"t1": 5}})
        self.assertTrue(self.store.dirty)
        self.assertEqual(self.said[-1]["question"], "Ship to prod?")
        self.assertEqual((self.said[-1]["ok"], self.said[-1]["task"]), (True, "SHEP-7"))

    def test_ask_refused_unless_running_or_ready(self):
        t = self.task(state="queued")
        with self.assertRaises(self.commands.Fail):
            self.commands.cmd_ask(self.args("Ship to prod?"))
        self.assertNotIn("question", t)

    def test_ask_needs_text(self):
        t = self.task()
        with self.assertRaises(self.commands.Fail):
            self.commands.cmd_ask(self.args("  "))
        self.assertNotIn("question", t)

    def test_tick_clears_a_question_whose_reply_turn_already_ended(self):
        t = self.task(question={"text": "Ship?", "at": 1, "turns": {"t1": 5}})
        self.live = [{"address": "t1", "status": {"state": "idle"}, "turn": 5}]
        self.tick.ask_pass(self.store, t)  # the asking turn's own end
        self.assertIn("question", t)
        self.live = [{"address": "t1", "status": {"state": "idle"}, "turn": 6}]
        self.tick.ask_pass(self.store, t)  # a reply turn started and ended between two ticks
        self.assertNotIn("question", t)

    def test_ask_clear_removes(self):
        t = self.task(question={"text": "Ship?", "at": 1, "turns": {"t1": 5}})
        self.commands.cmd_ask(self.args(clear=True))
        self.assertNotIn("question", t)
        self.assertIsNone(self.said[-1]["question"])
        self.assertEqual((self.said[-1]["ok"], self.said[-1]["task"]), (True, "SHEP-7"))

    def test_ready_clears_question(self):
        import argparse
        t = self.task(question={"text": "Ship?", "at": 1, "turns": {"t1": 5}})
        args = argparse.Namespace(id="SHEP-7", json=True, folder=None, summary="Done", details=None, proof=None, agents_md=None)
        c = self.commands
        with self.mock.patch.object(c, "review_refusal", lambda *a: None), self.mock.patch.object(c, "find_proof", lambda *a: None), \
                self.mock.patch.object(c, "task_settings", lambda *a: []), self.mock.patch.object(c, "finalize", lambda s, t: "ok"), \
                self.mock.patch.object(c, "refresh_sessions", lambda *a: None):
            c.cmd_ready(args)
        self.assertNotIn("question", t)

    def test_tick_drops_answered_question(self):
        t = self.task(question={"text": "Ship?", "at": 1, "turns": {"t1": 5}})
        self.live = [{"address": "t1", "status": {"state": "working"}, "turn": 4}]
        self.tick.tick_store(self.store, {"done": [], "started": []})
        self.assertIn("question", t)  # same turn: still asked
        self.live = [{"address": "t1", "status": {"state": "working"}, "turn": 5}]
        self.tick.tick_store(self.store, {"done": [], "started": []})
        self.assertNotIn("question", t)


class TodoOrder(unittest.TestCase):
    """The To do order: move_todo and listed (herdr_task/queues.py), and the order command in a throwaway store."""

    def pure(self, code):
        out = subprocess.run([sys.executable, "-c", "import sys, json; sys.dont_write_bytecode = True; sys.path.insert(0, sys.argv[1]);"
                              "from herdr_task.queues import listed, move_todo\n" + code, BIN], capture_output=True, text=True)
        self.assertEqual(out.returncode, 0, out.stderr)
        return json.loads(out.stdout)

    def test_unordered_keep_list_order_and_sit_after_ordered(self):
        got = self.pure("ts = [{'id': i, 'state': 'todo'} for i in (1, 2, 3, 4)]; ts[2]['order'] = 1;"
                        "print(json.dumps([t['id'] for t in listed(ts)]))")
        self.assertEqual(got, [3, 1, 2, 4])

    def test_other_states_keep_their_slots(self):
        got = self.pure("ts = [{'id': 1, 'state': 'todo'}, {'id': 2, 'state': 'running'}, {'id': 3, 'state': 'todo', 'order': 1},"
                        "{'id': 4, 'state': 'done'}, {'id': 5, 'state': 'todo', 'archived': 1, 'order': 1}];"
                        "print(json.dumps([t['id'] for t in listed(ts)]))")
        self.assertEqual(got, [3, 2, 1, 4, 5])

    def moved(self, **how):
        return self.pure("ts = [{'id': i, 'state': 'todo'} for i in (1, 2, 3, 4)]\n"
                         "class S:\n    data = {'tasks': ts}; dirty = False\n    def ref(self, t): return 'X-%d' % t['id']\n"
                         "    def find(self, r): return next(t for t in ts if t['id'] == int(r))\n"
                         f"at = move_todo(S(), ts[3], **{how!r})\n"
                         "print(json.dumps([at, [t['id'] for t in listed(ts)], [t['order'] for t in ts]]))")

    def test_moves(self):
        self.assertEqual(self.moved(first=True)[:2], [1, [4, 1, 2, 3]])
        self.assertEqual(self.moved(position=2)[:2], [2, [1, 4, 2, 3]])
        self.assertEqual(self.moved(position=99)[:2], [4, [1, 2, 3, 4]])
        self.assertEqual(self.moved(before="2")[:2], [2, [1, 4, 2, 3]])
        self.assertEqual(self.moved(after="1")[:2], [2, [1, 4, 2, 3]])
        self.assertEqual(sorted(self.moved(first=True)[2]), [1, 2, 3, 4])

    def test_command_in_a_throwaway_store(self):
        root = tempfile.mkdtemp()
        os.mkdir(os.path.join(root, "f"))
        env = {**os.environ, "HERDR_TASK_STORE": os.path.join(root, "store")}
        folder = os.path.join(root, "f")

        def herdr(*args, ok=True):
            p = subprocess.run([sys.executable, os.path.join(BIN, "herdr-task"), *args, "--folder", folder], capture_output=True, text=True, env=env)
            self.assertEqual(p.returncode == 0, ok, p.stderr + p.stdout)
            return p.stdout

        def ids():
            return [t["id"] for t in json.loads(herdr("list", "--json"))["tasks"]]

        for n in "abc":
            herdr("add", n, "--here")
        self.assertEqual(ids(), [1, 2, 3])
        herdr("order", "3", "1")
        self.assertEqual(ids(), [3, 1, 2])
        herdr("order", "3", "--last")
        herdr("order", "1", "--after", "2")
        self.assertEqual(ids(), [2, 1, 3])
        herdr("add", "d", "--here", "--order", "1")
        self.assertEqual(ids(), [4, 2, 1, 3])
        herdr("edit", "3", "--order", "2")
        self.assertEqual(ids(), [4, 3, 2, 1])
        tasks = json.loads(herdr("list", "--json"))["tasks"]
        self.assertEqual([t["order"] for t in tasks], [1, 2, 3, 4])
        herdr("order", "3", "--clear")
        self.assertEqual(ids(), [4, 2, 1, 3])
        herdr("order", "1", "--first", "--last", ok=False)
        herdr("order", "1", ok=False)
        herdr("order", "1", "--before", "1", ok=False)
        herdr("done", "2")
        herdr("order", "2", "1", ok=False)


class HoldCommands(unittest.TestCase):
    """hold / unhold, and what a held task refuses."""

    def setUp(self):
        from unittest import mock
        sys.path.insert(0, BIN)
        import herdr_task.commands as commands
        import herdr_task.agents as agents
        self.commands, self.agents = commands, agents
        self.store = Store([{"id": 7, "title": "Work", "state": "running", "started": 1, "agents": [], "retry": {"n": 1}}])
        self.ran = []
        for mod, name, value in ((commands, "open_store", lambda args, write=True: self.store),
                                 (commands, "view", lambda s, t, live=None: dict(t)),
                                 (commands, "say", lambda args, v, text: None),
                                 (commands, "now", lambda: 1000),
                                 (commands, "live_agents", lambda key: []),
                                 (commands, "run", lambda *a, **k: self.ran.append(a))):
            p = mock.patch.object(mod, name, value)
            p.start()
            self.addCleanup(p.stop)

    def args(self, **more):
        import argparse
        return argparse.Namespace(id="SHEP-7", json=True, folder=None, **more)

    def test_hold_then_unhold(self):
        t = self.store.data["tasks"][0]
        self.commands.cmd_hold(self.args())
        self.assertEqual(t["on_hold"], 1000)
        self.assertNotIn("retry", t)
        self.assertEqual(self.agents.status_aside(t, [])[0], "hold")
        self.commands.cmd_hold(self.args(), False)
        self.assertNotIn("on_hold", t)

    def test_held_task_will_not_start_or_resume(self):
        t = self.store.data["tasks"][0]
        t["on_hold"] = 1
        with self.assertRaises(self.commands.Fail) as e:
            self.commands.cmd_resume(self.args(space=None, agent=None, argv=None, parent=None))
        self.assertIn("on hold", str(e.exception))
        t["state"] = "todo"
        with self.assertRaises(self.commands.Fail) as e:
            self.commands.cmd_start(self.args(space=None, agent=None, argv=None, parent=None, prompt=None, here=False))
        self.assertIn("on hold", str(e.exception))

    def test_launch_refused_while_held(self):
        import herdr_task.launch as launch
        t = self.store.data["tasks"][0]
        t["on_hold"] = 1
        with self.assertRaises(launch.Fail) as e:
            launch.launch(self.store, t, ["claude"], "sp1")
        self.assertIn("on hold", str(e.exception))

    def test_done_task_cannot_be_held(self):
        self.store.data["tasks"][0]["state"] = "done"
        with self.assertRaises(self.commands.Fail):
            self.commands.cmd_hold(self.args())

    def test_note_on_every_state(self):
        from unittest import mock
        t = self.store.data["tasks"][0]
        with mock.patch.object(self.commands, "caller_labels", lambda: {}):
            for state in ("todo", "queued", "running", "ready", "done"):
                t["state"] = state
                self.commands.cmd_note(self.args(text="  On hold  until\nthe fix lands ", by=None))
        self.assertEqual([n["text"] for n in t["notes"]], ["On hold until the fix lands"] * 5)
        self.assertEqual(t["notes"][0], {"at": 1000, "by": "person", "text": "On hold until the fix lands"})
        t["on_hold"] = 1
        self.commands.cmd_note(self.args(text="while held", by=None))
        self.assertEqual(t["notes"][-1]["text"], "while held")

    def test_note_author_follows_the_caller(self):
        from unittest import mock
        t = self.store.data["tasks"][0]
        with mock.patch.object(self.commands, "caller_labels", lambda: {"herdr.coordinator.space": "sp"}):
            self.commands.cmd_note(self.args(text="a", by=None))
        with mock.patch.object(self.commands, "caller_labels", lambda: {"herdr.task.space": "sp"}):
            self.commands.cmd_note(self.args(text="b", by=None))
        self.commands.cmd_note(self.args(text="c", by="Ben"))
        with mock.patch.object(self.commands, "caller_labels", lambda: {"herdr.role": "coordinator", "herdr.space": "sp"}):
            self.commands.cmd_note(self.args(text="d", by=None))
        with mock.patch.object(self.commands, "caller_labels", lambda: {"herdr.role": "reviewer", "herdr.task.space": "sp"}):
            self.commands.cmd_note(self.args(text="e", by=None))
        self.assertEqual([n["by"] for n in t["notes"]], ["coordinator", "task agent", "Ben", "coordinator", "reviewer"])

    def test_empty_note_refused(self):
        with self.assertRaises(self.commands.Fail):
            self.commands.cmd_note(self.args(text="  ", by=None))

    def test_hold_why_saves_a_note_and_the_marker(self):
        from unittest import mock
        t = self.store.data["tasks"][0]
        with mock.patch.object(self.commands, "caller_labels", lambda: {}):
            self.commands.cmd_hold(self.args(why="waiting on the terrain fix"))
            self.assertEqual(t["hold_why"], "waiting on the terrain fix")
            self.assertEqual(t["notes"][-1]["text"], "On hold: waiting on the terrain fix")
            self.commands.cmd_hold(self.args(why="waiting on the terrain fix"))  # a repeat adds nothing
            self.assertEqual(len(t["notes"]), 1)
            self.commands.cmd_hold(self.args(), False)
        self.assertNotIn("hold_why", t)
        self.assertEqual(len(t["notes"]), 1)  # the note stays as history

    def test_hold_without_why_adds_no_note(self):
        t = self.store.data["tasks"][0]
        self.commands.cmd_hold(self.args())
        self.assertNotIn("notes", t)

    def test_comment_on_a_working_task_points_to_note(self):
        with self.assertRaises(self.commands.Fail) as e:
            self.commands.cmd_comment(self.args(text="hello"))
        self.assertIn("herdr-task note SHEP-7", str(e.exception))

    def test_comment_and_reject_are_kept_as_notes(self):
        from unittest import mock
        t = self.store.data["tasks"][0]
        t["state"] = "ready"
        with mock.patch.object(self.commands, "caller_labels", lambda: {}), \
                mock.patch.object(self.commands, "tell_coordinator", lambda s, t, text: ("coord", "sent")), \
                mock.patch.object(self.commands, "back_to_work", lambda *a, **k: None):
            self.commands.cmd_comment(self.args(text="  Looks\ngood  "))
            self.commands.cmd_reject(self.args(reason="Fix the\nspacing"))
        self.assertEqual([(n["by"], n["text"]) for n in t["notes"]],
                         [("person", "Comment: Looks good"), ("person", "Rejected: Fix the spacing")])

    def test_a_comment_nobody_receives_is_not_kept(self):
        from unittest import mock
        t = self.store.data["tasks"][0]
        t["state"] = "ready"
        with mock.patch.object(self.commands, "tell_coordinator", lambda s, t, text: (None, None)):
            with self.assertRaises(self.commands.Fail):
                self.commands.cmd_comment(self.args(text="hello"))
        self.assertNotIn("notes", t)

    def test_a_reject_with_no_reason_keeps_no_note(self):
        from unittest import mock
        t = self.store.data["tasks"][0]
        t["state"] = "ready"
        with mock.patch.object(self.commands, "tell_coordinator", lambda s, t, text: ("coord", "sent")), \
                mock.patch.object(self.commands, "back_to_work", lambda *a, **k: None):
            self.commands.cmd_reject(self.args(reason=None))
        self.assertNotIn("notes", t)


class Store:
    """Enough of herdr_task.store.Store for the commands, in memory."""
    def __init__(self, tasks):
        self.data, self.loc, self.dirty, self.write = {"tasks": tasks}, {"folder": "/f", "kind": "repo", "name": "f"}, False, True
        self.prefix, self.slug = "SHEP", "f"

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def find(self, ref):
        return next(t for t in self.data["tasks"] if t["id"] == int(str(ref).split("-")[-1]))

    def ref(self, t):
        return f"SHEP-{t['id']}"

    def key(self, t):
        return f"f#{t['id']}"


class OldRecords(unittest.TestCase):
    """Upgrades: old saved records neither replay events nor lose triggers."""

    def setUp(self):
        sys.path.insert(0, BIN)

    def test_old_automation_record_is_only_a_baseline(self):
        import herdr_task.automations as automations
        from unittest import mock
        s = Store([{"id": 3, "title": "T", "state": "running", "started": 0, "assistant": True}])
        old = {"state": "running", "status": "working", "needs": None, "needs_you": False}  # before failed/aside
        seen = {"_init": True, "3": old}
        with mock.patch.object(automations, "live_agents", lambda key: []), mock.patch.object(automations, "now", lambda: 10 ** 12):
            names = [e for e, _ in automations.events_in(s, seen)]  # stopped: would be failed
        self.assertNotIn("failed", names)
        self.assertIn("failed", seen["3"])
        with mock.patch.object(automations, "live_agents", lambda key: []), mock.patch.object(automations, "now", lambda: 10 ** 12):
            self.assertEqual([e for e, _ in automations.events_in(s, seen)], [])

    def test_saved_event_choices_widen_once(self):
        import herdr_task.automations as automations
        self.assertEqual(automations.widen_events(["needs-you"]), ["needs-you", "idle"])
        self.assertEqual(automations.widen_events(["failed", "ready"]), ["failed", "attention", "ready"])
        self.assertEqual(automations.widen_events(["failed", "attention"]), ["failed", "attention"])
        self.assertEqual(automations.widen_events(None), [])
        import herdr_task.store as store
        d = {"automations": [{"on": ["needs-you", "failed"]}, {"on": ["ready"]}], "tasks": []}
        st = store.Store.__new__(store.Store)
        st.data, st.dirty, st.path = d, False, __file__
        st.widen_automations()
        self.assertEqual(d["automations"][0]["on"], ["needs-you", "idle", "failed", "attention"])
        self.assertEqual(d["automations"][1]["on"], ["ready"])
        self.assertEqual(d["events_v"], 2)
        d["automations"][0]["on"].remove("idle")  # chosen away afterwards: stays away
        st.widen_automations()
        self.assertNotIn("idle", d["automations"][0]["on"])

    def test_autopilot_everywhere_events_widen_with_the_version(self):
        import herdr_task.autopilot as autopilot
        d = {"version": 2, "everywhere": {"every": None, "events": ["needs-you"]}, "spaces": {}}
        autopilot.migrate(d)
        self.assertEqual((d["version"], d["everywhere"]["events"]), (3, ["needs-you", "idle"]))
        d["everywhere"]["events"] = ["needs-you"]
        autopilot.migrate(d)
        self.assertEqual(d["everywhere"]["events"], ["needs-you"])


class GeminiStartMessage(unittest.TestCase):
    def setUp(self):
        import herdr_task.launch as launch
        self.launch = launch

    def test_agy_brief_follows_dash_i(self):
        cmd = self.launch.with_message(["agy", "--model", "m", "--effort", "high"], "do it")
        self.assertEqual(cmd[-2:], ["-i", "do it"])
        self.assertEqual(cmd.count("-i"), 1)

    def test_saved_command_with_dash_i_is_not_doubled(self):
        cmd = self.launch.with_message(["agy", "--model", "m", "-i"], "do it")
        self.assertEqual(cmd, ["agy", "--model", "m", "-i", "do it"])

    def test_other_agents_keep_bare_brief(self):
        self.assertEqual(self.launch.with_message(["claude", "--model", "m"], "do it"),
                         ["claude", "--model", "m", "do it"])

    def test_agy_has_no_resume_so_it_restarts_with_dash_i(self):
        self.assertIsNone(self.launch.resume_argv(["agy"], "sess"))


class OpenCodeStart(unittest.TestCase):
    """OpenCode reads a bare word as its folder and its full-screen client refuses --model."""

    def setUp(self):
        sys.path.insert(0, BIN)
        import herdr_task.launch as launch
        import herdr_task.settings as settings
        self.launch, self.settings = launch, settings

    def started(self, pick, message):
        argv = self.settings.argv_for(pick)
        return argv, self.launch.runnable(self.launch.with_message(list(argv), message))

    def test_fresh_start_without_model_sends_brief_as_prompt(self):
        argv, cmd = self.started({"agent": "opencode"}, "Your task, X-1:\nDo it")
        self.assertEqual(argv, ["opencode"])
        self.assertEqual(cmd, ["opencode", "--prompt", "Your task, X-1:\nDo it"])

    def test_fresh_start_with_model_runs_private_server_with_that_model(self):
        argv, cmd = self.started({"agent": "opencode", "model": "opencode/hy4-flash-free"}, "do it")
        self.assertEqual(argv, ["opencode", "--model", "opencode/hy4-flash-free"])
        self.assertEqual(self.settings.argv_model(argv), ("opencode/hy4-flash-free", None))
        self.assertEqual(cmd, ["env", 'OPENCODE_CONFIG_CONTENT={"model": "opencode/hy4-flash-free"}',
                               "opencode", "--standalone", "--prompt", "do it"])
        self.assertNotIn("--model", cmd)

    def test_bare_model_is_an_opencode_go_model(self):
        self.assertEqual(self.settings.argv_for({"agent": "opencode", "model": "glm-5.3"}),
                         ["opencode", "--model", "opencode-go/glm-5.3"])

    def test_picker_choice_reaches_the_argv(self):
        picked = {"agent": "opencode", "model": "opencode/hy4-flash-free", "effort": None,
                  "picker_model": "Hy4 flash", "picker_plan": "Free deals", "picker_reason": ""}
        with mock.patch.object(self.settings.picker, "pick_for_task", return_value=picked), \
             mock.patch.object(self.settings, "settings_for", return_value={"worker": {}}):
            argv = self.settings.worker_argv({}, {"agents": []})
        self.assertEqual(argv, ["opencode", "--model", "opencode/hy4-flash-free"])

    def test_resume_starts_fresh_with_handoff_as_prompt(self):
        self.assertIsNone(self.launch.resume_argv(["opencode", "--model", "opencode-go/glm-5.3"], "ses_1"))
        cmd = self.launch.runnable(self.launch.with_message(["opencode", "--model", "opencode-go/glm-5.3"], "pick up"))
        self.assertEqual(cmd[cmd.index("opencode"):], ["opencode", "--standalone", "--prompt", "pick up"])

    def test_model_given_with_equals_also_moves_to_config(self):
        cmd = self.launch.runnable(["opencode", "--model=opencode-go/glm-5.3", "--prompt", "x"])
        self.assertEqual(cmd, ["env", 'OPENCODE_CONFIG_CONTENT={"model": "opencode-go/glm-5.3"}',
                               "opencode", "--standalone", "--prompt", "x"])

    def test_other_agents_run_as_given(self):
        for argv in (["claude", "--model", "m", "x"], ["codex", "--no-daemon", "-m", "m", "x"]):
            self.assertEqual(self.launch.runnable(list(argv)), argv)

    def test_launch_runs_the_runnable_form(self):
        s = Store([])
        t = {"id": 1, "title": "T", "agents": []}
        argv = ["opencode", "--model", "opencode-go/glm-5.3"]
        ran = {}

        def run(cmd, **kw):
            ran["cmd"] = cmd
            return subprocess.CompletedProcess(cmd, 0, stdout='{"address": "t9"}', stderr="")
        with mock.patch.object(self.launch, "run", run), \
             mock.patch("herdr_task.restart.active_run", return_value=None), \
             mock.patch.object(self.launch, "coordinator_tab", return_value=None), \
             mock.patch.object(self.launch, "folder_for", return_value="/f"), \
             mock.patch.object(self.launch, "track"), \
             mock.patch.object(self.launch, "low_on", return_value=False), \
             mock.patch.object(self.launch, "in_shell", lambda cmd, low=False: cmd):
            a = self.launch.launch(s, t, argv, "sp1", "the brief")
        self.assertEqual(a["agent"], "opencode")
        self.assertEqual(a["argv"], argv)
        cmd = ran["cmd"]
        self.assertIn("herdr.agent=opencode", cmd)
        tail = cmd[cmd.index("opencode", cmd.index("--")):]
        self.assertEqual(tail[:4], ["opencode", "--standalone", "--prompt", "the brief"])
        self.assertIn('OPENCODE_CONFIG_CONTENT={"model": "opencode-go/glm-5.3"}', cmd)


@unittest.skipUnless(os.path.exists("/proc/self/oom_score_adj") and os.path.exists("/bin/bash"), "Linux with bash")
class LowPriorityOomScore(unittest.TestCase):
    """GENE-216: a low-priority worker's agent (and its children) gets OOM score 500; the pane's
    shell that stays after the agent exits keeps the score it started with."""

    def setUp(self):
        sys.path.insert(0, BIN)
        import herdr_task.launch as launch
        self.launch = launch
        # A start score apart from 500, so a raised shell shows even when the tests run inside a worker.
        self.pin = ["sh", "-c", 'echo 400 > /proc/self/oom_score_adj && exec "$@"', "pin"]
        if subprocess.run([*self.pin, "cat", "/proc/self/oom_score_adj"], capture_output=True, text=True).stdout.strip() != "400":
            self.skipTest("cannot set OOM score 400 here")
        self.base = "400"
        self.home = tempfile.mkdtemp()
        self.addCleanup(__import__("shutil").rmtree, self.home, True)
        with open(os.path.join(self.home, ".bashrc"), "w") as f:
            f.write("PS1=\nagentfn() { sh -c 'echo agent $(cat /proc/self/oom_score_adj)'; }\n")

    def scores(self, agent, low):
        """{"agent", "child", "shell": score} from a launch built the real way, scope left out."""
        with mock.patch("herdr_task.settings.machine_option", lambda k, d=None: low if k == "low_priority" else d), \
             mock.patch.object(self.launch, "scope_argv", return_value=None), \
             mock.patch.dict(os.environ, {"SHELL": "/bin/bash", "HOME": self.home}):
            argv = self.launch.low_priority(["env", "X=1", *self.launch.in_shell(agent, self.launch.low_on())], "t")
            out = subprocess.run([*self.pin, *argv], input="echo shell $(cat /proc/$$/oom_score_adj)\nexit\n", capture_output=True,
                                 text=True, timeout=30, env={**os.environ, "SHELL": "/bin/bash", "HOME": self.home}).stdout
        return dict(line.split() for line in out.splitlines() if line.split()[:1] in (["agent"], ["child"], ["shell"]))

    def test_program_agent_and_child_raised_shell_kept(self):
        agent = ["sh", "-c", "echo agent $(cat /proc/self/oom_score_adj); sh -c 'echo child $(cat /proc/self/oom_score_adj)'"]
        self.assertEqual(self.scores(agent, True), {"agent": "500", "child": "500", "shell": self.base})

    def test_function_agent_raised_shell_kept(self):
        self.assertEqual(self.scores(["agentfn"], True), {"agent": "500", "shell": self.base})

    def test_low_priority_off_raises_nothing(self):
        self.assertEqual(self.scores(["agentfn"], False), {"agent": self.base, "shell": self.base})


class LowPriorityWithoutProc(unittest.TestCase):
    def test_mac_launch_is_unchanged(self):
        """Without /proc (a Mac) there is no OOM score to raise, so low leaves the shell command as is."""
        sys.path.insert(0, BIN)
        import herdr_task.launch as launch
        real = os.path.exists
        with mock.patch.dict(os.environ, {"SHELL": "/bin/zsh"}), \
             mock.patch("os.path.exists", lambda p: False if p == "/proc/self/oom_score_adj" else real(p)):
            self.assertEqual(launch.in_shell(["claude"], True), launch.in_shell(["claude"], False))


class AssistantPane(unittest.TestCase):
    """coordinator_in() counts a Coordinator only while its agent runs in the pane."""

    def test_a_bare_shell_is_not_an_assistant(self):
        sys.path.insert(0, BIN)
        import herdr_task.launch as launch
        from unittest import mock
        records = {"a1": {"address": "a1", "state": "live", "template": "assistant", "labels": {"herdr.space": "sp1"},
                          "foreground": {"name": "bash"}}}

        def hc(*args):
            if args[0] == "ls":
                return {"terminals": [{"address": "a1", "state": "live", "template": "assistant"}]}
            return records[args[1]]
        with mock.patch.object(launch, "hc_json", hc), mock.patch.object(launch, "ASSISTANT_TEMPLATES", ("assistant",)):
            self.assertIsNone(launch.coordinator_in("sp1"))
            records["a1"]["foreground"] = {"name": "claude"}
            self.assertEqual(launch.coordinator_in("sp1"), "a1")


class CrossSpaceIsolation(unittest.TestCase):
    """Acting on a task from another space (even with an identical prefix/key like DUPT-1)
    touches only that space's task and never one in the current space."""

    def test_acting_on_other_space_with_same_key_leaves_current_space_untouched(self):
        sys.path.insert(0, BIN)
        from herdr_task import base, cli, store

        with tempfile.TemporaryDirectory() as tmp:
            space_a = os.path.join(tmp, "alpha", "duptest")
            space_b = os.path.join(tmp, "beta", "duptest")
            os.makedirs(space_a)
            os.makedirs(space_b)
            prev_cwd = os.getcwd()

            def run_cli(*args):
                out = io.StringIO()
                with mock.patch.object(sys, "argv", ["herdr-task", *args, "--json"]), contextlib.redirect_stdout(out):
                    self.assertEqual(cli.main(), 0)
                return json.loads(out.getvalue())

            with mock.patch.object(store, "STORE", os.path.join(tmp, "tasks")), \
                 mock.patch.object(store, "LEGACY", os.path.join(tmp, "legacy")), \
                 mock.patch.object(base, "hc_json", return_value={"terminals": []}):
                # Create tasks in two separate spaces and force an identical prefix (DUPT-1 in both)
                # to prove acting on Space B's task never touches Space A's task with the same key.
                a1 = run_cli("add", "--here", "--folder", space_a, "Alpha task")
                b1 = run_cli("add", "--here", "--folder", space_b, "Beta task")
                for f in Path(tmp, "tasks").glob("*.json"):
                    d = json.loads(f.read_text())
                    d["prefix"] = "DUPT"
                    f.write_text(json.dumps(d))
                self.assertEqual(run_cli("show", "DUPT-1", "--folder", space_a)["title"], "Alpha task")
                self.assertEqual(run_cli("show", "DUPT-1", "--folder", space_b)["title"], "Beta task")

                # Act on Space B's DUPT-1 (mark done) while cwd is Space A (simulating current space = A).
                try:
                    os.chdir(space_a)
                    run_cli("done", "DUPT-1", "--folder", space_b)
                finally:
                    os.chdir(prev_cwd)

                # Space B's DUPT-1 is now done; Space A's DUPT-1 is still untouched (todo).
                a_after = run_cli("show", "DUPT-1", "--folder", space_a)
                b_after = run_cli("show", "DUPT-1", "--folder", space_b)
                self.assertEqual(a_after["state"], "todo")
                self.assertEqual(a_after["title"], "Alpha task")
                self.assertEqual(b_after["state"], "done")
                self.assertEqual(b_after["title"], "Beta task")


class TypedInput(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if BIN not in sys.path:
            sys.path.insert(0, BIN)

    def test_antigravity_echoed_message_above_empty_bare_prompt(self):
        from herdr_task.news import typed_input
        # Antigravity echoes prior messages with "> <hc ...>" in scrollback, then renders an empty
        # input box with a bare ">" (no trailing space) between horizontal rules.
        screen = "\n".join([
            "────────────────────────────────────────────────────────────",
            '> <hc from="coord">Coordinator: please merge your branch now.</hc>',
            "  Working on it now.",
            "All checks passed and deployed.",
            "────────────────────────────────────────────────────────────",
            ">",
            "────────────────────────────────────────────────────────────",
        ])
        self.assertEqual(typed_input(screen), "")

    def test_antigravity_typed_text_and_dim_placeholder(self):
        from herdr_task.news import typed_input
        # Dim placeholder after bare prompt is ignored
        placeholder = "\n".join([
            '> <hc from="coord">Earlier message</hc>',
            "────────────────────────────────────────────────────────────",
            "> \x1b[2mAsk anything\x1b[0m",
            "────────────────────────────────────────────────────────────",
        ])
        self.assertEqual(typed_input(placeholder), "")

        # Real typed text in the bottom box is detected (including multi-line up to the closing rule)
        draft = "\n".join([
            '> <hc from="coord">Earlier message</hc>',
            "────────────────────────────────────────────────────────────",
            "> Hold on a second",
            "  checking one more thing",
            "────────────────────────────────────────────────────────────",
        ])
        self.assertEqual(typed_input(draft), "Hold on a second\n  checking one more thing")

    def test_bare_claude_and_codex_prompts_and_non_prompt_angle_bracket(self):
        from herdr_task.news import typed_input
        # Bare ❯ / › empty prompts also clear prior scrollback matches
        self.assertEqual(typed_input("> old echoed text\n────────────\n❯\n────────────"), "")
        self.assertEqual(typed_input("> old echoed text\n────────────\n›\n────────────"), "")
        # Non-prompt lines starting with ">word" do not count as an empty prompt
        draft_with_gt = "\n".join([
            "────────────",
            "> checking a diff",
            ">foo",
            "────────────",
        ])
        self.assertEqual(typed_input(draft_with_gt), "checking a diff\n>foo")


class NoSendNow(unittest.TestCase):
    """Delivery never presses Ctrl+Enter: it cancels a tool call that is issued but not yet running (GENE-71)."""

    def test_no_delivery_code_presses_ctrl_enter(self):
        pressed = []
        for top in ("mods", "bin", "core", "service", "web"):
            for dirpath, dirs, files in os.walk(os.path.join(ROOT, top)):
                dirs[:] = [d for d in dirs if d not in ("node_modules", "generated", "__pycache__")]
                for f in files:
                    if f.endswith((".test.js", ".md")) or f.startswith("test_"):
                        continue
                    try:
                        text = Path(dirpath, f).read_text()
                    except (OSError, UnicodeDecodeError):
                        continue
                    for n, line in enumerate(text.splitlines(), 1):
                        if "ctrl+enter" in line and ('"keys"' in line or "'keys'" in line):
                            pressed.append(f"{os.path.relpath(os.path.join(dirpath, f), ROOT)}:{n}")
        self.assertEqual(pressed, [])

    def test_news_send_only_sends(self):
        sys.path.insert(0, BIN)
        from herdr_task import news
        calls = []
        screen = "  Queued - ctrl+enter to send now"

        def fake_run(args, **kw):
            calls.append(args[:2] + args[2:3])
            return mock.Mock(returncode=0, stdout=screen, stderr="")

        def get_terminal(*args):
            self.assertEqual(args, ("get", "t1"))
            return {"labels": {}, "status": {"state": "working"}}

        with mock.patch.object(news, "typing", lambda *a, **k: None), \
             mock.patch.object(news, "guard", lambda *a, **k: None), \
             mock.patch.object(news.subprocess, "run", fake_run), \
             mock.patch.object(news, "run", fake_run), \
             mock.patch.object(news, "hc_json", get_terminal):
            self.assertTrue(news.news_send("t1", "GENE-69 is working again"))
        self.assertEqual([c[1] for c in calls], ["send"])
        self.assertNotIn("keys", [c[1] for c in calls])

    def test_deafened_news_is_saved_on_the_coordinators_machine(self):
        from herdr_task import news
        with mock.patch.object(news, "hc_json", return_value={"labels": {"herdr.deafened": "1"}}), \
             mock.patch.object(news, "typing") as typing, \
             mock.patch.object(news.subprocess, "run", return_value=mock.Mock(returncode=0, stdout='{"deafened":true}')) as run:
            self.assertTrue(news.news_send("remote/t1", "<herdr-news/>"))
        self.assertEqual(run.call_args.args[0], ["hc", "exec", "--on", "remote", "--", "sh", "-c",
                         'exec "$HOME/.local/bin/herdr-deafen" "$@"', "deafen", "hold", "t1", "<herdr-news/>"])
        typing.assert_not_called()


if __name__ == "__main__":
    unittest.main()


class ProofTldr(unittest.TestCase):
    """The TL;DR an Accept card shows is the one its proof artifact opens with."""

    def setUp(self):
        sys.path.insert(0, BIN)
        from herdr_task import proof
        self.proof = proof

    def test_callout_form(self):
        r = {"recipe": 1, "blocks": [{"type": "heading", "text": "T", "level": 1},
                                     {"type": "callout", "tone": "info", "title": "TL;DR", "md": "**Done:** x.\n\n**Next:** y."},
                                     {"type": "text", "md": "below"}]}
        self.assertEqual(self.proof.tldr_of(r), "**Done:** x.\n\n**Next:** y.")

    def test_heading_form_stops_at_next_heading(self):
        r = {"blocks": [{"type": "heading", "text": "TL;DR", "level": 2}, {"type": "text", "md": "One."}, {"type": "text", "md": "Two."},
                        {"type": "stats", "items": []}, {"type": "text", "md": "later"}]}
        self.assertEqual(self.proof.tldr_of(r), "One.\n\nTwo.")

    def test_heading_form_with_list_and_callout(self):
        r = {"blocks": [{"type": "heading", "text": "TL;DR"}, {"type": "text", "md": "Intro."},
                        {"type": "list", "items": ["a", "b"]}, {"type": "callout", "title": "Next", "md": "Do it."},
                        {"type": "heading", "text": "More"}, {"type": "text", "md": "no"}]}
        self.assertEqual(self.proof.tldr_of(r), "Intro.\n\n- a\n- b\n\nDo it.")
        r = {"blocks": [{"type": "heading", "text": "TL;DR"}, {"type": "list", "ordered": True, "items": ["a", "b"]}]}
        self.assertEqual(self.proof.tldr_of(r), "1. a\n2. b")

    def test_none_without_tldr(self):
        for r in ({"blocks": [{"type": "text", "md": "hi"}]}, {"blocks": [{"type": "callout", "title": "Partly done", "md": "x"}]},
                  {"blocks": [{"type": "callout", "title": "TL;DR", "md": " "}]}, {}, None, {"blocks": "x"}):
            self.assertIsNone(self.proof.tldr_of(r))

    def test_read_from_the_kept_version(self):
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(os.path.join(d, "files", "p-1", "v2"))
            with open(os.path.join(d, "files", "p-1", "v2", "recipe.json"), "w") as f:
                json.dump({"blocks": [{"type": "callout", "title": "TL;DR", "md": "Newest."}]}, f)
            s = mock.Mock(loc={"folder": "/x"})
            with mock.patch.object(self.proof, "ARTIFACTS", d), \
                    mock.patch.object(self.proof, "artifacts_of", lambda f: [{"id": "p-1", "version": 2}, {"id": "q", "version": 1}]):
                self.assertEqual(self.proof.proof_tldr(s, {"id": "p-1"}), "Newest.")
                self.assertIsNone(self.proof.proof_tldr(s, {"id": "q"}))
                self.assertIsNone(self.proof.proof_tldr(s, None))


class AcceptEvidence(unittest.TestCase):
    """The Accept card's evidence: it never holds the task list's lock, and Git or GitHub being slow shows up as
    "slow" for the card to say, not as a read that hangs."""

    def setUp(self):
        sys.path.insert(0, BIN)
        from herdr_task import base, proof, store
        self.base, self.proof, self.store = base, proof, store
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = tmp.name
        patch = mock.patch.object(store, "STORE", os.path.join(self.tmp, "tasks"))
        patch.start()
        self.addCleanup(patch.stop)

    def repo(self):
        repo = os.path.join(self.tmp, "repo")
        os.makedirs(repo)
        env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@x", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@x"}
        for args in (["init", "-q", "-b", "main"], ["commit", "-q", "--allow-empty", "-m", "base"], ["checkout", "-q", "-b", "task/x"]):
            subprocess.run(["git", "-C", repo, *args], check=True, env=env)
        Path(repo, "a.txt").write_text("one\ntwo\n")
        subprocess.run(["git", "-C", repo, "add", "a.txt"], check=True, env=env)
        subprocess.run(["git", "-C", repo, "commit", "-q", "-m", "add a"], check=True, env=env)
        subprocess.run(["git", "-C", repo, "checkout", "-q", "main"], check=True, env=env)
        return repo

    def shown(self, repo):
        s = mock.Mock(loc={"folder": repo, "kind": "repo"})
        s.ref = lambda t: "X-1"
        t = {"id": 1, "mode": "worktree", "branch": "task/x", "base": "main", "summary": "Done.", "proof": {"id": "p", "title": "P"}}
        return s, t

    def test_reads_commits_and_files_without_a_lock(self):
        s, t = self.shown(self.repo())
        with mock.patch.object(self.proof, "proof_tldr", return_value=None):
            e = self.proof.evidence(s, t)
        self.assertEqual(e["slow"], [])
        self.assertEqual(e["commits"]["count"], 1)
        self.assertEqual((e["diff"]["files"], e["diff"]["added"]), (1, 2))

    def test_slow_git_is_said_not_waited_for(self):
        s, t = self.shown(self.repo())
        stuck = (False, "", "git took longer than 3 s and was stopped")
        with mock.patch.object(self.proof, "proof_tldr", return_value=None), mock.patch.object(self.proof, "git", return_value=stuck) as g:
            e = self.proof.evidence(s, t, budget=3)
        self.assertEqual(e["slow"], ["changes"])
        self.assertEqual(e["commits"], {"count": 0, "list": []})
        # Every Git call got a timeout, no more than the budget.
        self.assertTrue(g.call_args_list and all(0 < c.kwargs["timeout"] <= 3 for c in g.call_args_list))

    def test_a_command_over_its_time_is_stopped(self):
        r = self.base.run(["sleep", "5"], timeout=0.2)
        self.assertEqual(r.returncode, self.base.TIMED_OUT)
        self.assertTrue(self.base.timed_out(r.stderr))
        self.assertFalse(self.base.timed_out("fatal: bad revision"))

    def test_unanswered_github_is_slow_but_a_missing_gh_is_not(self):
        s, t = self.shown(self.repo())
        t["pr"] = {"number": 4, "repo": "o/r"}

        def stopped(task, timeout=None, outcome=None):
            outcome["timed_out"] = True

        with mock.patch.object(self.proof, "proof_tldr", return_value=None):
            with mock.patch.object(self.proof, "pr_view", side_effect=stopped):
                e = self.proof.evidence(s, t)
            self.assertEqual((e["checks"]["state"], e["slow"]), ("unknown", ["checks"]))
            with mock.patch.object(self.proof, "pr_view", return_value=None):
                e = self.proof.evidence(s, t)
            self.assertEqual((e["checks"]["state"], e["slow"]), ("unknown", []))

    def test_snapshot_reads_while_another_command_holds_the_lock(self):
        loc = {"folder": self.tmp, "kind": "folder", "name": "tmp", "common": None}
        with self.store.Store(loc) as held:
            held.data["tasks"].append({"id": 1, "title": "T", "state": "ready"})
            held.dirty = True
        with self.store.Store(loc) as held:
            # held now has the exclusive lock; a locked reader would wait forever here.
            with self.store.Store(loc, write=False, lock=False) as s:
                self.assertEqual(s.find("1")["title"], "T")
                self.assertFalse(s.write)
                self.assertIsNone(s.lock)
            self.assertTrue(held.write)

    def test_snapshot_never_asks_about_agents_or_writes(self):
        from herdr_task import commands
        loc = {"folder": self.tmp, "kind": "folder", "name": "tmp", "common": None}
        with self.store.Store(loc) as s:
            s.data["tasks"].append({"id": 1, "title": "T", "state": "ready", "summary": "S."})
            s.dirty = True
        path = self.store.store_path(self.tmp)[1]
        before = Path(path).read_bytes()
        boom = mock.Mock(side_effect=AssertionError("asked hc"))
        args = __import__("argparse").Namespace(id="1", folder=self.tmp, evidence=False, snapshot=True, json=True)
        out = io.StringIO()
        with mock.patch.object(commands, "live_agents", boom), mock.patch.object(commands, "detail", boom), \
                mock.patch.object(commands, "refresh_sessions", boom), mock.patch.object(self.base, "hc_json", boom), \
                contextlib.redirect_stdout(out):
            commands.cmd_show(args)
        self.assertEqual(json.loads(out.getvalue())["state"], "ready")
        self.assertEqual(Path(path).read_bytes(), before)
