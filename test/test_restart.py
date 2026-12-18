"""Restart state and snapshots, using throwaway stores and no external programs."""
import concurrent.futures
import io
import json
import os
import shlex
import sqlite3
import shutil
import subprocess
import sys
import tempfile
import unittest
import urllib.request
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "mods/tasks/bin"))
from herdr_task import base, ghnews, news, restart, store, tick  # noqa: E402


class Restart(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.home = self.tmp / "home"
        self.home.mkdir()
        self.resume_polls = {}
        self.read_boot_ms = restart.boot_ms
        self.run_command = base.run

        def never(*a, **k):
            raise AssertionError("ran an external program or sent a message")

        for obj, name, value in (
            (restart, "RESTART_DIR", self.tmp / "restart"),
            (restart, "HOME_DIR", self.home),
            (restart, "boot_ms", mock.Mock(return_value=0)),
            (store, "STORE", str(self.tmp / "tasks")),
            (store, "LEGACY", str(self.tmp / "legacy")),
            (base, "run", never), (base, "hc_json", never),
            (news, "typing", mock.Mock(return_value=None)),
            (subprocess, "Popen", never), (urllib.request, "urlopen", never),
        ):
            patch = mock.patch.object(obj, name, value)
            patch.start()
            self.addCleanup(patch.stop)

    def put(self, rel, data, mtime=None):
        path = self.home / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(data)
        if mtime is not None:
            os.utime(path, (mtime, mtime))
        return path

    def wind_down_run(self):
        run = restart.new_run(1000)
        rec = restart.record_for({"address": "t1", "agent": "codex", "where": "Project / Worker"},
                                 {"foreground": {"pid": 10}, "created_ms": 1000})
        rec["asked_ms"] = 1000
        run["agents"]["t1"] = rec
        restart.save_run(run)
        return run, rec

    def screen_hc(self, *args):
        if args[0] == "ls":
            return {"terminals": [{"address": "t1", "agent": "codex", "status": {"state": "idle"}}]}
        if args[0] == "read":
            return {"text": "Working"}
        if args[0] == "get":
            return {"foreground": {"pid": 10}, "created_ms": 1000, "status": {"state": "idle"}}
        self.fail(f"unexpected hc call: {args}")

    def test_ready_reboots_once(self):
        run, rec = self.wind_down_run()
        Path(rec["note"]).write_text("Continue from here.")
        restart.mark_stopped("t1")

        def reboot(caller_run):
            saved = restart.active_run()
            self.assertEqual(saved["phase"], "rebooting")
            self.assertEqual(saved["reboot_ms"], 2000)

        with mock.patch.object(base, "hc_json", side_effect=self.screen_hc), \
             mock.patch.object(restart, "busy_runs", return_value=[]), \
             mock.patch.object(restart, "boot_ms", return_value=0, create=True), \
             mock.patch.object(restart, "reboot", side_effect=reboot, create=True) as requested:
            self.assertEqual(restart.step(run, 2000)["phase"], "rebooting")
            restart.step(restart.active_run(), 7000)
            restart.step(run, 12000)
        requested.assert_called_once_with(restart.active_run())

    def test_after_boot_moves_to_resuming(self):
        run, _ = self.wind_down_run()
        run.update(phase="rebooting", reboot_ms=2000)
        restart.save_run(run)
        with mock.patch.object(restart, "boot_ms", return_value=3000, create=True), \
             mock.patch.object(restart, "resume_pass", create=True) as resumed:
            self.assertEqual(restart.step(restart.active_run(), 4000)["phase"], "resuming")
            self.assertEqual(restart.active_run()["phase"], "resuming")
            resumed.assert_called_once_with(restart.active_run())
            restart.step(restart.active_run(), 9000)
            self.assertEqual(resumed.call_count, 2)

    def test_refused_reboot_flags_and_pings_once(self):
        run, _ = self.wind_down_run()
        run.update(phase="rebooting", reboot_ms=2000)
        restart.save_run(run)
        with mock.patch.object(restart, "boot_ms", return_value=1000, create=True), \
             mock.patch.object(restart, "phone") as phone:
            restart.step(run, 121999)
            self.assertFalse(restart.active_run().get("reboot_failed"))
            phone.assert_not_called()
            restart.step(run, 122000)
            self.assertTrue(restart.active_run()["reboot_failed"])
            restart.step(restart.active_run(), 127000)
            phone.assert_called_once_with("The box did not restart. Open Herdr to try again or cancel.")

    def test_boot_during_wind_down_recovers_stopped_and_interrupted_agents(self):
        run, rec = self.wind_down_run()
        rec.update(status="stopped", argv=["codex"], session=None)
        Path(rec["note"]).write_text("Continue from here.")
        run["agents"]["t2"] = dict(rec, address="t2", status="asked",
                                   runs=["pytest -q", "bun build"])
        restart.save_run(run)
        with mock.patch.object(restart, "boot_ms", return_value=3000), \
             mock.patch.object(base, "hc_json", side_effect=self.screen_hc), \
             mock.patch.object(restart, "busy_runs", return_value=[]) as busy, \
             mock.patch.object(restart, "resume_pass") as resumed, \
             mock.patch.object(restart, "reboot") as reboot:
            result = restart.step(restart.active_run(), 4000)
        self.assertEqual(result["phase"], "resuming")
        self.assertTrue(result["forced"])
        self.assertEqual(restart.active_run(), result)
        busy.assert_not_called()
        reboot.assert_not_called()
        resumed.assert_called_once_with(result)

        with mock.patch.object(base, "hc_json", side_effect=self.idle_hc), \
             mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0)) as sent, \
             mock.patch.object(restart, "phone"):
            result = restart.step(restart.active_run(), 9000)
        messages = {call.args[0][2]: call.args[0][3] for call in sent.call_args_list
                    if call.args[0][3].startswith("You were stopped")}
        normal = (f"You were stopped for a box restart. Carry on from your note at {rec['note']}.\n"
                  "If you were waiting on Ben, keep waiting and ask again.")
        self.assertEqual(messages, {"t1": normal, "t2": normal + "\nThe restart was forced while you "
                                   "were still running pytest -q, bun build. "
                                   "Check that work before trusting it finished."})
        self.assertEqual(result["phase"], "done")

    def test_dry_boot_during_wind_down_recovers_without_polling_old_pids(self):
        run, _ = self.wind_down_run()
        run.update(dry_reboot=True, dry_boot_ms=2500)
        restart.save_run(run)
        with mock.patch.object(base, "hc_json", side_effect=self.screen_hc), \
             mock.patch.object(restart, "busy_runs", return_value=[]) as busy, \
             mock.patch.object(restart, "resume_pass") as resumed, \
             mock.patch.object(restart, "reboot") as reboot:
            result = restart.step(restart.active_run(), 4000)
        self.assertEqual(result["phase"], "resuming")
        self.assertTrue(result["forced"])
        busy.assert_not_called()
        reboot.assert_not_called()
        resumed.assert_called_once_with(result)

    def test_restart_mid_wind_down_keeps_waiting(self):
        run, _ = self.wind_down_run()
        with mock.patch.object(base, "hc_json", side_effect=self.screen_hc), \
             mock.patch.object(restart, "busy_runs", return_value=["pytest -q"]), \
             mock.patch.object(restart, "boot_ms", return_value=1000), \
             mock.patch.object(restart, "reboot", create=True) as requested:
            result = restart.step(restart.active_run(), 2000)
        self.assertEqual(result["id"], run["id"])
        self.assertEqual(result["phase"], "winding-down")
        self.assertFalse(result["forced"])
        self.assertEqual(result["agents"]["t1"]["runs"], ["pytest -q"])
        self.assertEqual(restart.active_run(), result)
        requested.assert_not_called()

    def test_cancel_messages_and_unpauses(self):
        run, rec = self.wind_down_run()
        run["agents"]["t2"] = dict(rec, address="t2", blocked=True)
        restart.save_run(run)
        loc = {"folder": str(self.tmp / "project"), "kind": "folder", "name": "project", "common": None}
        with store.Store(loc) as tasks:
            tasks.data["prefix"] = "TEST"
            tasks.data["tasks"] = [{"id": 1, "restart_paused": run["id"]},
                                   {"id": 2, "restart_paused": "another-run"}, {"id": 3}]
            tasks.dirty = True
        with mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0, "", "")) as sent:
            restart.cancel()
        sent.assert_called_once()
        self.assertEqual(sent.call_args.args[0], ["hc", "send", "t1",
                                     "The box restart was cancelled. Carry on where you left off. "
                                     f"Your note is at {rec['note']} if you had started stopping."])
        with store.Store(loc, write=False) as tasks:
            self.assertNotIn("restart_paused", tasks.data["tasks"][0])
            self.assertEqual(tasks.data["tasks"][1]["restart_paused"], "another-run")
            self.assertNotIn("restart_paused", tasks.data["tasks"][2])
        saved = json.loads((restart.RESTART_DIR / run["id"] / "run.json").read_text())
        self.assertEqual(saved["phase"], "cancelled")
        self.assertIsNone(restart.active_run())

    def test_force_reboots_without_waiting(self):
        run, rec = self.wind_down_run()
        rec.update(status="running", runs=["pytest -q"])
        restart.save_run(run)

        def reboot(caller_run):
            saved = restart.active_run()
            self.assertTrue(saved["forced"])
            self.assertEqual(saved["phase"], "rebooting")
            self.assertEqual(saved["reboot_ms"], 5000)
            self.assertEqual(saved["agents"]["t1"]["runs"], ["pytest -q"])

        with mock.patch.object(base, "now", return_value=5000), \
             mock.patch.object(restart, "reboot", side_effect=reboot, create=True) as requested:
            restart.force()
        requested.assert_called_once_with(restart.active_run())

    def test_retry_restarts_the_failure_timeout(self):
        run, _ = self.wind_down_run()
        run.update(phase="rebooting", reboot_ms=2000, reboot_failed=True)
        restart.save_run(run)

        def reboot(caller_run):
            saved = restart.active_run()
            self.assertFalse(saved.get("reboot_failed"))
            self.assertEqual(saved["reboot_ms"], 200000)

        with mock.patch.object(base, "now", return_value=200000), \
             mock.patch.object(restart, "reboot", side_effect=reboot) as requested:
            restart.retry()
        requested.assert_called_once_with(restart.active_run())
        with mock.patch.object(restart, "boot_ms", return_value=1000), \
             mock.patch.object(restart, "phone") as phone:
            restart.step(run, 319999)
            phone.assert_not_called()
            restart.step(run, 320000)
            phone.assert_called_once_with("The box did not restart. Open Herdr to try again or cancel.")

    def test_stale_daemon_pass_cannot_undo_cancel(self):
        run, _ = self.wind_down_run()
        with mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0, "", "")):
            restart.cancel()
        with mock.patch.object(restart, "reboot") as requested, \
             mock.patch.object(restart, "phone") as phone:
            self.assertEqual(restart.step(run, 3601000)["phase"], "cancelled")
        self.assertIsNone(restart.active_run())
        requested.assert_not_called()
        phone.assert_not_called()

    def test_cancel_refuses_rebooting_and_resuming(self):
        run, _ = self.wind_down_run()
        for phase, failed, boot in (("rebooting", False, 1000), ("resuming", False, 3000),
                                    ("rebooting", True, 3000)):
            with self.subTest(phase=phase, failed=failed, boot=boot):
                run.update(phase=phase, reboot_ms=2000, reboot_failed=failed)
                restart.save_run(run)
                with mock.patch.object(restart, "boot_ms", return_value=boot), \
                     self.assertRaisesRegex(base.Fail, "cannot be cancelled"):
                    restart.cancel()
                self.assertEqual(restart.active_run(), run)

    def test_cancel_is_allowed_after_a_failed_reboot(self):
        run, _ = self.wind_down_run()
        run.update(phase="rebooting", reboot_ms=2000, reboot_failed=True)
        restart.save_run(run)
        with mock.patch.object(restart, "boot_ms", return_value=1000), \
             mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0, "", "")) as sent:
            restart.cancel()
        sent.assert_called_once()
        self.assertIsNone(restart.active_run())

    def test_late_boot_clears_reboot_failure(self):
        run, _ = self.wind_down_run()
        run.update(phase="rebooting", reboot_ms=2000, reboot_failed=True)
        restart.save_run(run)
        with mock.patch.object(restart, "boot_ms", return_value=3000), \
             mock.patch.object(restart, "resume_pass"):
            result = restart.step(run, 4000)
        self.assertEqual(result["phase"], "resuming")
        self.assertFalse(restart.active_run().get("reboot_failed"))

    def test_reboot_failure_phone_does_not_hold_run_lock(self):
        run, _ = self.wind_down_run()
        run.update(phase="rebooting", reboot_ms=2000)
        restart.save_run(run)

        def phone(_):
            with (restart.RESTART_DIR / ".lock").open("a") as lock:
                restart.fcntl.flock(lock, restart.fcntl.LOCK_EX | restart.fcntl.LOCK_NB)

        with mock.patch.object(restart, "boot_ms", return_value=1000), \
             mock.patch.object(restart, "phone", side_effect=phone):
            restart.step(run, 122000)

    def test_stale_daemon_pass_cannot_repeat_force(self):
        run, _ = self.wind_down_run()
        with mock.patch.object(base, "now", return_value=2000), \
             mock.patch.object(restart, "boot_ms", return_value=1000), \
             mock.patch.object(restart, "reboot") as requested:
            restart.force()
            self.assertTrue(restart.step(run, 7000)["forced"])
        requested.assert_called_once_with(run)

    def test_cancel_continues_when_one_agent_is_unreachable(self):
        run, rec = self.wind_down_run()
        run["agents"]["t2"] = dict(rec, address="t2")
        restart.save_run(run)
        with mock.patch.object(base, "run", side_effect=[OSError("unavailable"),
                               subprocess.CompletedProcess([], 1, "", "dialog")]) as sent, \
             self.assertLogs(restart.__name__, level="WARNING"):
            restart.cancel()
        self.assertEqual([call.args[0][2] for call in sent.call_args_list], ["t1", "t2"])
        self.assertTrue(all("--force" not in call.args[0] for call in sent.call_args_list))
        self.assertIsNone(restart.active_run())

    def test_daemon_delivers_holdout_message_once(self):
        run, _ = self.wind_down_run()
        with mock.patch.object(base, "hc_json", side_effect=self.screen_hc), \
             mock.patch.object(restart, "busy_runs", return_value=["pytest -q"]), \
             mock.patch.object(restart, "phone") as phone:
            restart.step(run, 3601000)
            restart.step(restart.active_run(), 3606000)
        phone.assert_called_once_with("The box is still waiting to restart after an hour. "
                                      "Still holding it up: Project / Worker.")

    def test_boot_ms_reads_uptime(self):
        with mock.patch.object(Path, "read_text", return_value="12.50 45.67\n") as read, \
             mock.patch.object(restart.time, "time", return_value=1000):
            self.assertEqual(self.read_boot_ms(), 987500)
        read.assert_called_once_with()

    def test_reboot_uses_systemctl_and_survives_refusal(self):
        run, _ = self.wind_down_run()
        with mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 1, "", "refused")) as requested, \
             self.assertLogs(restart.__name__, level="WARNING"):
            restart.reboot(run)
        requested.assert_called_once_with(["systemctl", "reboot"])
        with mock.patch.object(base, "run", side_effect=OSError("not installed")), \
             self.assertLogs(restart.__name__, level="WARNING"):
            restart.reboot(run)

    def test_daemon_types_as_nobody(self):
        with mock.patch.dict(restart.os.environ, {"HC_TERMINAL_ID": "t71", "HC_SCOPE": "s"}), \
             mock.patch.object(restart.time, "sleep", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                restart.daemon()
            self.assertNotIn("HC_TERMINAL_ID", restart.os.environ)
            self.assertNotIn("HC_SCOPE", restart.os.environ)

    def test_daemon_idles_and_steps_every_five_seconds(self):
        with mock.patch.object(restart.time, "sleep", side_effect=[None, KeyboardInterrupt]) as sleep:
            with self.assertRaises(KeyboardInterrupt):
                restart.daemon()
        self.assertEqual(sleep.call_args_list, [mock.call(5), mock.call(5)])
        run, _ = self.wind_down_run()
        with mock.patch.object(base, "hc_json", side_effect=self.screen_hc), \
             mock.patch.object(restart, "busy_runs", return_value=["pytest -q"]), \
             mock.patch.object(base, "now", return_value=2000), \
             mock.patch.object(restart.time, "sleep", side_effect=KeyboardInterrupt) as sleep:
            with self.assertRaises(KeyboardInterrupt):
                restart.daemon()
        sleep.assert_called_once_with(5)
        self.assertEqual(restart.active_run()["agents"]["t1"]["runs"], ["pytest -q"])
        self.assertEqual(restart.active_run()["id"], run["id"])

    def test_daemon_keeps_waiting_after_unreadable_agent_list(self):
        self.wind_down_run()
        with mock.patch.object(base, "hc_json", return_value=None), \
             mock.patch.object(restart.time, "sleep", side_effect=KeyboardInterrupt) as sleep, \
             self.assertLogs(restart.__name__, level="WARNING"):
            with self.assertRaises(KeyboardInterrupt):
                restart.daemon()
        self.assertEqual(restart.active_run()["phase"], "winding-down")
        sleep.assert_called_once_with(5)

    def test_commands_require_an_active_run_and_valid_phase(self):
        for command in (restart.cancel, restart.force, restart.retry):
            with self.assertRaisesRegex(base.Fail, "No restart is running"):
                command()
        run, _ = self.wind_down_run()
        with self.assertRaisesRegex(base.Fail, "has not failed"):
            restart.retry()
        run.update(phase="resuming")
        restart.save_run(run)
        with self.assertRaisesRegex(base.Fail, "No restart is winding down"):
            restart.force()

    def resume_run(self, count=1):
        run, original = self.wind_down_run()
        run["phase"] = "resuming"
        for index in range(1, count + 1):
            address = f"t{index}"
            run["agents"][address] = dict(original, address=address, status="stopped",
                                          argv=["codex", "--no-daemon"], session=None,
                                          where=f"Project / Worker {index}")
        restart.save_run(run)
        return run

    def idle_hc(self, *args):
        self.assertEqual(args[0], "get")
        if len(args) > 1:
            count = self.resume_polls.get(args[1], 0)
            self.resume_polls[args[1]] = count + 1
            if count == 0:
                return {"foreground": {"name": "bash"}, "status": {"state": "idle"}}
        return {"agent": "codex", "status": {"state": "idle", "app": "codex"},
                "foreground": {"name": "codex", "pid": 20}}

    def test_resume_argv_per_cli(self):
        cases = [
            ("claude-code", ["claude", "--model", "sonnet"],
             ["claude", "--model", "sonnet", "--resume", "s1"]),
            ("claude-code", ["claude", "--resume", "old", "--model", "sonnet"],
             ["claude", "--model", "sonnet", "--resume", "s1"]),
            ("claude-code", ["claude", "--continue", "--session-id=old"],
             ["claude", "--resume", "s1"]),
            ("codex", ["codex", "-m", "gpt", "--no-daemon"],
             ["codex", "resume", "-m", "gpt", "--no-daemon", "s1"]),
            ("codex", ["codex", "resume", "-m", "gpt", "old"],
             ["codex", "resume", "-m", "gpt", "s1"]),
            ("muse", ["muse", "--model", "m1"], ["muse", "resume", "--model", "m1", "s1"]),
            ("muse", ["muse", "resume", "old"], ["muse", "resume", "s1"]),
            ("codex", ["codex", "--no-daemon", "Do the task X"],
             ["codex", "resume", "--no-daemon", "s1"]),
            ("claude-code", ["claude", "--model", "sonnet", "Do the task X"],
             ["claude", "--model", "sonnet", "--resume", "s1"]),
            ("muse", ["muse", "Do the task X"], ["muse", "resume", "s1"]),
            ("claude-code", ["claude", "--max-turns", "5"],
             ["claude", "--max-turns", "5", "--resume", "s1"]),
            ("claude-code", ["claude", "--model", "opus", "-n", "card-432", "You are a builder"],
             ["claude", "--model", "opus", "-n", "card-432", "--resume", "s1"]),
            ("claude-code", ["claude", "-w", "feat-x", "-d", "Fix the bug"],
             ["claude", "-w", "feat-x", "-d", "--resume", "s1"]),
            ("claude-code", ["claude", "--debug", "api", "--worktree", "--model", "m1"],
             ["claude", "--debug", "api", "--worktree", "--model", "m1", "--resume", "s1"]),
            ("opencode", ["opencode", "--agent", "build"],
             ["opencode", "--agent", "build", "--session", "s1"]),
            ("opencode", ["opencode", "--model", "m1", "--session", "old"],
             ["opencode", "--model", "m1", "--session", "s1"]),
        ]
        for agent, argv, expected in cases:
            with self.subTest(agent=agent, argv=argv):
                rec = {"agent": agent, "argv": argv, "session": "s1"}
                self.assertEqual(restart.resume_argv(rec), expected)
                self.assertEqual(rec["argv"], argv)

    def test_missing_session_starts_fresh_with_note(self):
        run = self.resume_run()
        rec = run["agents"]["t1"]
        rec.update(agent="claude-code", argv=["claude", "--model", "m1", "-n", "card-1", "Do the task X"])
        self.assertEqual(restart.resume_argv(rec), ["claude", "--model", "m1", "-n", "card-1"])

        def idle(*args):
            return dict(self.idle_hc(*args), agent="claude-code")

        with mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0)) as sent, \
             mock.patch.object(base, "hc_json", side_effect=idle):
            self.assertTrue(restart.resume_one(rec))
        self.assertEqual(shlex.split(sent.call_args_list[0].args[0][3]), ["claude", "--model", "m1", "-n", "card-1"])
        self.assertEqual(sent.call_args_list[0].args[0][:3], ["hc", "send", "t1"])
        self.assertEqual(sent.call_args_list[1].args[0], ["hc", "send", "t1",
                         f"You were stopped for a box restart. Carry on from your note at {rec['note']}.\n"
                         "If you were waiting on Ben, keep waiting and ask again."])
        self.assertEqual(rec["status"], "back")

    def test_resume_holds_message_while_ben_is_typing(self):
        run = self.resume_run()
        rec = run["agents"]["t1"]
        rec.update(status="launching", launch_sent=True)
        restart.save_run(run)
        with mock.patch.object(news, "typing", return_value="input"), \
             mock.patch.object(base, "hc_json", return_value=self.idle_hc("get")), \
             mock.patch.object(base, "run") as sent, \
             mock.patch.object(restart, "phone") as phone, \
             mock.patch.object(restart, "unpause_tasks") as unpaused:
            restart.resume_pass(run)
        sent.assert_not_called()
        phone.assert_not_called()
        unpaused.assert_not_called()
        self.assertEqual(run["phase"], "resuming")
        self.assertNotIn(rec["status"], ("back", "failed"))
        with mock.patch.object(base, "hc_json", return_value=self.idle_hc("get")), \
             mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0)) as sent, \
             mock.patch.object(restart, "phone"):
            restart.resume_pass(run)
        sent.assert_called_once_with(["hc", "send", "t1", restart.RESUME.format(note=rec["note"])])
        self.assertEqual(run["phase"], "done")
        self.assertEqual(rec["status"], "back")

    def test_resume_hold_expires_and_unpauses_tasks(self):
        for launched in (False, True):
            with self.subTest(launched=launched), \
                 mock.patch.object(restart, "RESTART_DIR", self.tmp / f"restart-{launched}"):
                run = self.resume_run(2)
                for rec in run["agents"].values():
                    rec.update(launch_sent=launched)
                run["agents"]["t2"]["where"] = None
                loc = {"folder": str(self.tmp / "project"), "kind": "folder", "name": "project", "common": None}
                with store.Store(loc) as tasks:
                    tasks.data.update(prefix="TEST", tasks=[{"id": 1, "restart_paused": run["id"]}])
                    tasks.dirty = True
                with mock.patch.object(news, "typing", return_value="› 1. Update now"), \
                     mock.patch.object(base, "hc_json", return_value=self.idle_hc("get")), \
                     mock.patch.object(base, "now", return_value=10000) as now, \
                     mock.patch.object(base, "run") as sent, \
                     mock.patch.object(restart, "phone") as phone:
                    restart.resume_pass(run)
                    self.assertEqual(run["agents"]["t1"].get("held_ms"), 10000)
                    now.return_value = 609999
                    restart.resume_pass(run)
                    self.assertEqual(run["phase"], "resuming")
                    now.return_value = 610000
                    restart.resume_pass(run)
                    self.assertEqual(run["phase"], "done")
                    self.assertTrue(all(r["status"] == "held" for r in run["agents"].values()))
                    sent.assert_not_called()
                    self.assertIn("Waiting on you: Project / Worker 1, t2.", phone.call_args.args[0])
                with store.Store(loc, write=False) as tasks:
                    self.assertNotIn("restart_paused", tasks.data["tasks"][0])

    def test_resume_hold_clears_before_deadline(self):
        run = self.resume_run()
        rec = run["agents"]["t1"]
        rec["launch_sent"] = True
        with mock.patch.object(base, "hc_json", return_value={"agent": "codex", "status": "idle"}), \
             mock.patch.object(base, "now", return_value=10000) as now, \
             mock.patch.object(news, "typing", return_value="draft") as typing, \
             mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0)) as sent, \
             mock.patch.object(restart, "phone"):
            restart.resume_pass(run)
            self.assertEqual(rec.get("held_ms"), 10000)
            now.return_value = 609999
            typing.return_value = None
            restart.resume_pass(run)
        self.assertEqual(rec["status"], "back")
        self.assertNotIn("held_ms", rec)
        self.assertEqual(run["phase"], "done")
        sent.assert_called_once()

    def test_blocked_state_counts_stopped_only_for_blocked_record(self):
        run, rec = self.wind_down_run()
        rec["blocked"] = True
        Path(rec["note"]).write_text("Waiting on Ben")
        for state, stopped in (("blocked", 1), ("working", 0)):
            def hc(*args):
                data = self.screen_hc(*args)
                if args[0] == "get":
                    data["status"] = {"state": state}
                return data
            with mock.patch.object(base, "hc_json", side_effect=hc), \
                 mock.patch.object(restart, "busy_runs", return_value=[]):
                self.assertEqual(restart.poll(run, 2000)["stopped"], stopped)

    def test_working_resets_stale_running_and_silent_labels(self):
        run, rec = self.wind_down_run()
        for status in ("running", "silent"):
            for stopped_ms, expected in ((None, "asked"), (1000, "writing")):
                with self.subTest(status=status, stopped_ms=stopped_ms):
                    rec.update(status=status, stopped_ms=stopped_ms, since_ms=1000)
                    restart.save_run(run)
                    def hc(*args):
                        data = self.screen_hc(*args)
                        if args[0] == "get":
                            data["status"] = "working"
                        return data
                    with mock.patch.object(base, "hc_json", side_effect=hc), \
                         mock.patch.object(restart, "busy_runs", return_value=[]):
                        restart.poll(run, 2000)
                    self.assertEqual(rec["status"], expected)
                    self.assertNotIn("since_ms", rec)

    def test_rechecks_states_immediately_before_automatic_reboot(self):
        run, rec = self.wind_down_run()
        Path(rec["note"]).write_text("Stopped")
        rec["stopped_ms"] = 1000
        restart.save_run(run)
        listing = 0
        def hc(*args):
            nonlocal listing
            if args[0] == "ls":
                listing += 1
                return {"terminals": [{"address": "t1", "agent": "codex", "status": "working"}]}
            return self.screen_hc(*args)
        with mock.patch.object(base, "hc_json", side_effect=hc), \
             mock.patch.object(restart, "busy_runs", return_value=[]), \
             mock.patch.object(restart, "reboot") as reboot:
            self.assertEqual(restart.step(run, 2000)["phase"], "winding-down")
        self.assertEqual(listing, 2)
        reboot.assert_not_called()
        self.assertEqual(restart.active_run()["phase"], "winding-down")

    def test_only_without_dry_reboot_writes_no_run(self):
        with self.assertRaisesRegex(base.Fail, "--only is for a check and needs --dry-reboot, so the real box is never rebooted"):
            restart.start(1000, only=["t1"])
        self.assertFalse(restart.RESTART_DIR.exists())

    def test_start_and_cancel_send_without_callers_identity(self):
        with mock.patch.dict(os.environ, HC_TERMINAL_ID="t99", HC_SCOPE="scope"), \
             mock.patch.object(base, "hc_json", side_effect=self.screen_hc), \
             mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0)) as sent:
            restart.start(1000)
            restart.cancel()
            self.assertEqual(len(sent.call_args_list), 2)
            for call in sent.call_args_list:
                self.assertEqual(call.args[0][:3], ["hc", "send", "t1"])
                env = call.kwargs.get("env", os.environ)
                self.assertTrue("HC_TERMINAL_ID" not in env, "send inherited terminal identity")
                self.assertTrue("HC_SCOPE" not in env, "send inherited scope")
                self.assertEqual(env["HOME"], os.environ["HOME"])
            self.assertEqual(os.environ["HC_TERMINAL_ID"], "t99")
            self.assertEqual(os.environ["HC_SCOPE"], "scope")

    def test_sender_environment_reaches_hc_subprocess(self):
        env = {"HOME": os.environ["HOME"]}
        with mock.patch.object(base, "guard") as guarded, \
             mock.patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 0)) as executed:
            self.run_command(["hc", "send", "t1", "wind down"], env=env)
        guarded.assert_called_once_with(["hc", "send", "t1", "wind down"])
        self.assertIs(executed.call_args.kwargs["env"], env)

    def test_dry_reboot_uses_callers_run_without_rereading(self):
        run, _ = self.wind_down_run()
        run["dry_reboot"] = True
        with mock.patch.object(restart, "active_run", side_effect=AssertionError("must not reread run")), \
             mock.patch.object(restart, "_dry_reboot") as dry, \
             mock.patch.object(base, "run") as real:
            restart.reboot(run)
        dry.assert_called_once_with(run)
        real.assert_not_called()

    def test_fresh_start_keeps_flag_values_without_old_subcommands(self):
        cases = [
            ("codex", ["codex", "resume", "old", "-c", 'name="a b; $(touch bad)"', "Do the task X"],
             ["codex", "-c", 'name="a b; $(touch bad)"']),
            ("muse", ["muse", "resume", "old", "--model", "m1", "Do the task X"],
             ["muse", "--model", "m1"]),
            ("opencode", ["opencode", "--session", "old", "--model=m1", "Do the task X"],
             ["opencode", "--model=m1"]),
            ("opencode", ["opencode", "--standalone", "--prompt", "Your task, X-1:\n- do it"],
             ["opencode", "--standalone"]),
            ("opencode", ["opencode", "--prompt=Your task", "--agent", "build"],
             ["opencode", "--agent", "build"]),
        ]
        for agent, argv, expected in cases:
            with self.subTest(agent=agent):
                rec = {"agent": agent, "argv": argv, "session": None}
                self.assertEqual(restart.resume_argv(rec), expected)
                self.assertEqual(rec["argv"], argv)

    def test_held_drafts_do_not_starve_other_resumes(self):
        run = self.resume_run(4)
        for rec in run["agents"].values():
            rec.update(status="launching", launch_sent=True)
        restart.save_run(run)
        with mock.patch.object(news, "typing", side_effect=lambda address: "input" if address != "t4" else None), \
             mock.patch.object(base, "hc_json", return_value=self.idle_hc("get")), \
             mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0)) as sent, \
             mock.patch.object(restart, "phone") as phone:
            restart.resume_pass(run)
        sent.assert_called_once_with(["hc", "send", "t4", restart.RESUME.format(note=run["agents"]["t4"]["note"])])
        self.assertEqual(run["agents"]["t4"]["status"], "back")
        self.assertTrue(all(run["agents"][f"t{i}"]["status"] not in ("back", "failed") for i in range(1, 4)))
        self.assertEqual(run["phase"], "resuming")
        phone.assert_not_called()
        with mock.patch.object(base, "hc_json", return_value=self.idle_hc("get")), \
             mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0)) as sent, \
             mock.patch.object(restart, "phone"):
            restart.resume_pass(run)
        self.assertEqual(sent.call_count, 3)
        self.assertEqual(run["phase"], "done")

    def test_resume_defers_launch_when_typing_is_reported(self):
        run = self.resume_run()
        with mock.patch.object(news, "typing", return_value="input"), \
             mock.patch.object(base, "hc_json", side_effect=self.idle_hc), \
             mock.patch.object(base, "run") as sent, \
             mock.patch.object(restart, "phone") as phone:
            restart.resume_pass(run)
        sent.assert_not_called()
        phone.assert_not_called()
        rec = run["agents"]["t1"]
        self.assertNotIn(rec["status"], ("back", "failed"))
        self.assertFalse(rec.get("launch_sent"))

    def test_new_launches_with_held_notes_still_use_batch_slots(self):
        run = self.resume_run(4)
        def typing(address):
            return "input" if self.resume_polls.get(address, 0) > 1 else None

        with mock.patch.object(news, "typing", side_effect=typing), \
             mock.patch.object(base, "hc_json", side_effect=self.idle_hc), \
             mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0)) as sent, \
             mock.patch.object(restart, "phone") as phone:
            restart.resume_pass(run)
        self.assertEqual([call.args[0] for call in sent.call_args_list],
                         [["hc", "send", f"t{i}", "codex --no-daemon"] for i in range(1, 4)])
        self.assertTrue(all(run["agents"][f"t{i}"]["launch_sent"] for i in range(1, 4)))
        self.assertFalse(run["agents"]["t4"].get("launch_sent"))
        self.assertEqual(run["phase"], "resuming")
        phone.assert_not_called()

    def test_ask_does_not_type_over_bens_input(self):
        run, rec = self.wind_down_run()
        with mock.patch.object(news, "typing", return_value="input"), \
             mock.patch.object(base, "hc_json", return_value={"text": "My half-written draft"}), \
             mock.patch.object(base, "run") as sent:
            restart.ask(run, rec)
        sent.assert_not_called()
        self.assertEqual(rec["status"], "stopped")
        self.assertTrue(rec["blocked"])
        self.assertIn("My half-written draft", Path(rec["note"]).read_text())
        self.assertTrue(restart.active_run()["agents"]["t1"]["blocked"])

    def test_cancel_does_not_type_over_bens_input(self):
        self.wind_down_run()
        with mock.patch.object(news, "typing", return_value="input"), \
             mock.patch.object(base, "run") as sent:
            restart.cancel()
        sent.assert_not_called()
        self.assertIsNone(restart.active_run())
        saved = json.loads(next(restart.RESTART_DIR.glob("*/run.json")).read_text())
        self.assertEqual(saved["phase"], "cancelled")

    def test_three_at_a_time(self):
        run = self.resume_run(7)
        with mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0)) as sent, \
             mock.patch.object(base, "hc_json", side_effect=self.idle_hc), \
             mock.patch.object(restart, "phone") as phone:
            for expected in (3, 6, 7):
                restart.resume_pass(run)
                saved = json.loads((restart.RESTART_DIR / run["id"] / "run.json").read_text())
                self.assertEqual(sum(rec["status"] == "back" for rec in saved["agents"].values()), expected)
                self.assertEqual(len(sent.call_args_list), expected * 2)
                if expected < 7:
                    self.assertEqual(saved["phase"], "resuming")
                    phone.assert_not_called()
                run = saved  # A daemon restart must skip agents already back.
            self.assertEqual(run["phase"], "done")
            phone.assert_called_once()

    def test_forced_line_only_for_interrupted(self):
        run = self.resume_run(3)
        run["forced"] = True
        run["agents"]["t1"].update(status="running", runs=["pytest -q", "bun build"])
        run["agents"]["t2"].update(status="stopped", runs=["old test"])
        run["agents"]["t3"].update(status="silent", runs=[])
        with mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0)) as sent, \
             mock.patch.object(base, "hc_json", side_effect=self.idle_hc), \
             mock.patch.object(restart, "phone"):
            restart.resume_pass(run)
        messages = [call.args[0][3] for call in sent.call_args_list[1::2]]
        self.assertEqual(messages[0],
                         f"You were stopped for a box restart. Carry on from your note at {run['agents']['t1']['note']}.\n"
                         "If you were waiting on Ben, keep waiting and ask again.\n"
                         "The restart was forced while you were still running pytest -q, bun build. "
                         "Check that work before trusting it finished.")
        self.assertNotIn("The restart was forced", messages[1])
        self.assertIn("The restart was forced", messages[2])
        for call in sent.call_args_list:
            self.assertNotIn("--force", call.args[0])
        self.assertEqual(run["phase"], "done")

    def test_done_sends_phone_and_unpauses(self):
        run = self.resume_run()
        loc = {"folder": str(self.tmp / "project"), "kind": "folder", "name": "project", "common": None}
        with store.Store(loc) as tasks:
            tasks.data["prefix"] = "TEST"
            tasks.data["tasks"] = [{"id": 1, "restart_paused": run["id"]},
                                   {"id": 2, "restart_paused": "other-run"}]
            tasks.dirty = True
        with mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0)), \
             mock.patch.object(base, "hc_json", side_effect=self.idle_hc), \
             mock.patch.object(base, "now", return_value=9000), \
             mock.patch.object(restart.time, "strftime", return_value="13:45"), \
             mock.patch.object(restart, "phone") as phone:
            restart.resume_pass(run)
            restart.resume_pass(run)
        phone.assert_called_once_with("Box back up at 13:45. 1 of 1 agents working again.")
        with store.Store(loc, write=False) as tasks:
            self.assertNotIn("restart_paused", tasks.data["tasks"][0])
            self.assertEqual(tasks.data["tasks"][1]["restart_paused"], "other-run")
        saved = json.loads((restart.RESTART_DIR / run["id"] / "run.json").read_text())
        self.assertEqual(saved["phase"], "done")
        self.assertEqual(saved["done_ms"], 9000)

    def test_failed_agent_listed_in_phone_text(self):
        run = self.resume_run(3)
        run["agents"]["t3"]["where"] = None

        def send(args):
            return subprocess.CompletedProcess(args, int(args[2] in ("t2", "t3")))

        with mock.patch.object(base, "run", side_effect=send), \
             mock.patch.object(base, "hc_json", side_effect=self.idle_hc), \
             mock.patch.object(restart.time, "strftime", return_value="13:45"), \
             mock.patch.object(restart, "phone") as phone:
            restart.resume_pass(run)
        self.assertEqual(run["agents"]["t2"]["status"], "failed")
        phone.assert_called_once_with("Box back up at 13:45. 1 of 3 agents working again. "
                                     "Not back: Project / Worker 2, t3.")

    def test_resume_waits_for_agent_not_plain_shell(self):
        run = self.resume_run()
        rec = run["agents"]["t1"]
        responses = [{"agent": None, "status": {"state": "idle"}, "foreground": {"name": "bash"}},
                     {"agent": "codex", "status": {"state": "working"}}, self.idle_hc("get")]
        with mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0)) as sent, \
             mock.patch.object(base, "hc_json", side_effect=responses), \
             mock.patch.object(restart.time, "sleep") as sleep:
            self.assertTrue(restart.resume_one(rec))
        self.assertEqual(sleep.call_args_list, [mock.call(2)])
        self.assertEqual(sent.call_count, 2)

    def test_resume_checks_shell_before_launch(self):
        for foreground in ("codex", "vim"):
            with self.subTest(foreground=foreground):
                rec = {"address": "t1", "agent": "codex", "argv": ["codex"], "session": None,
                       "status": "stopped", "note": "/notes/t1.md"}
                data = {"foreground": {"name": foreground}, "status": {"state": "blocked"}}
                with mock.patch.object(base, "hc_json", return_value=data), \
                     mock.patch.object(restart.time, "sleep"), \
                     mock.patch.object(restart.time, "monotonic", side_effect=[0, 0, 120]), \
                     mock.patch.object(base, "run") as sent:
                    self.assertFalse(restart.resume_one(rec))
                sent.assert_not_called()

    def test_service_restart_during_launch_does_not_resend_command(self):
        run = self.resume_run()
        rec = run["agents"]["t1"]
        with mock.patch.object(base, "hc_json", side_effect=self.idle_hc), \
             mock.patch.object(base, "run", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                restart.resume_pass(run)
        # The process may have died just after the send reached the terminal.
        saved = restart.active_run()
        self.assertNotIn(saved["agents"]["t1"]["status"], ("back", "failed"))
        saved["forced"] = True
        with mock.patch.object(base, "hc_json", return_value=self.idle_hc("get")), \
             mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0)) as sent, \
             mock.patch.object(restart, "phone"):
            restart.resume_pass(saved)
        sent.assert_called_once_with(["hc", "send", "t1", restart.RESUME.format(note=rec["note"])])
        self.assertEqual(saved["agents"]["t1"]["status"], "back")

    def test_resume_waits_for_restored_shell(self):
        run = self.resume_run()
        responses = [None, {"foreground": {}}, {"foreground": {"name": "bash"}}, self.idle_hc("get")]
        with mock.patch.object(base, "hc_json", side_effect=responses), \
             mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0)) as sent, \
             mock.patch.object(restart.time, "sleep") as sleep:
            self.assertTrue(restart.resume_one(run["agents"]["t1"]))
        self.assertEqual(sleep.call_args_list, [mock.call(2), mock.call(2)])
        self.assertEqual(sent.call_count, 2)

    def test_missing_shell_times_out_without_sending(self):
        run = self.resume_run()
        with mock.patch.object(base, "hc_json", return_value=None), \
             mock.patch.object(base, "run") as sent, \
             mock.patch.object(restart.time, "sleep") as sleep, \
             mock.patch.object(restart.time, "monotonic", side_effect=[0, 0, 120]):
            self.assertFalse(restart.resume_one(run["agents"]["t1"]))
        sent.assert_not_called()
        sleep.assert_called_once_with(2)
        self.assertEqual(run["agents"]["t1"]["status"], "failed")

    def test_recovered_agent_times_out_without_resending_launch(self):
        run = self.resume_run()
        rec = run["agents"]["t1"]
        rec.update(status="launching", launch_sent=True)
        restart.save_run(run)
        with mock.patch.object(base, "hc_json", return_value={"agent": "codex", "status": "working"}), \
             mock.patch.object(base, "run") as sent, \
             mock.patch.object(restart.time, "sleep") as sleep, \
             mock.patch.object(restart.time, "monotonic", side_effect=[0, 0, 120]):
            self.assertFalse(restart.resume_one(rec))
        sent.assert_not_called()
        sleep.assert_called_once_with(2)
        self.assertEqual(rec["status"], "failed")

    def test_checkpoint_failure_prevents_launch(self):
        run = self.resume_run()
        rec = run["agents"]["t1"]
        (restart.RESTART_DIR / run["id"] / "run.json").unlink()
        with mock.patch.object(base, "hc_json", side_effect=self.idle_hc), \
             mock.patch.object(base, "run") as sent:
            self.assertFalse(restart.resume_one(rec))
        sent.assert_not_called()
        self.assertEqual(rec["status"], "failed")

    def test_resume_timeout_or_refused_note_is_failed(self):
        run = self.resume_run()
        for mode in ("timeout", "note-refused", "get-error", "send-error", "empty-argv"):
            with self.subTest(mode=mode):
                rec = {"address": "t1", "agent": "codex", "argv": ["codex"], "session": None,
                       "status": "stopped", "note": "/notes/t1.md"}
                if mode == "empty-argv":
                    rec["argv"] = []
                run["agents"]["t1"] = rec
                restart.save_run(run)
                responses = [{"foreground": {"name": "bash"}}]
                if mode == "note-refused":
                    responses.append(self.idle_hc("get"))
                else:
                    responses.append(None)
                with mock.patch.object(base, "run", side_effect=[subprocess.CompletedProcess([], 0),
                                       subprocess.CompletedProcess([], 1)] if mode != "send-error" else
                                       OSError("unavailable")) as sent, \
                     mock.patch.object(base, "hc_json", side_effect=OSError("unavailable") if mode == "get-error"
                                       else responses), \
                     mock.patch.object(restart.time, "sleep"), \
                     mock.patch.object(restart.time, "monotonic", side_effect=[0, 0, 0, 0, 120]):
                    self.assertFalse(restart.resume_one(rec))
                self.assertEqual(rec["status"], "failed")
                if mode == "timeout":
                    self.assertEqual(sent.call_count, 1)

    def test_refused_send_saves_screen_and_counts_stopped(self):
        run, rec = self.wind_down_run()
        with mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 1, "", "blocked")) as sent, \
             mock.patch.object(base, "hc_json", return_value={"text": "Allow this command? [y/n]"}):
            restart.ask(run, rec)
        self.assertEqual(rec["status"], "stopped")
        self.assertTrue(rec["blocked"])
        self.assertIn("Waiting on Ben when the restart began", Path(rec["note"]).read_text())
        self.assertIn("Allow this command?", Path(rec["note"]).read_text())
        self.assertNotIn("--force", sent.call_args.args[0])
        with mock.patch.object(base, "hc_json", side_effect=self.screen_hc), \
             mock.patch.object(restart, "busy_runs", return_value=[]):
            self.assertEqual(restart.poll(run, 2000), {"stopped": 1, "total": 1, "ready": True})
        self.assertTrue(restart.active_run()["agents"]["t1"]["blocked"])

    def test_stopped_signal_waits_for_idle_and_rechecks_woken_agent(self):
        run, rec = self.wind_down_run()
        Path(rec["note"]).write_text("Resume this work.")
        restart.mark_stopped("t1")
        status = {"state": "working"}

        def hc(*args):
            data = self.screen_hc(*args)
            if args[0] == "get":
                data["status"] = status
            return data

        with mock.patch.object(base, "hc_json", side_effect=hc), \
             mock.patch.object(restart, "busy_runs", return_value=[]):
            for status in ({"state": "working"}, {"state": "blocked"}, None, {}):
                with self.subTest(status=status):
                    self.assertFalse(restart.poll(run, 2000)["ready"])
                    self.assertEqual(rec["status"], "writing")
            for status in ({"state": "idle"}, "done"):
                with self.subTest(status=status):
                    self.assertTrue(restart.poll(run, 3000)["ready"])
                    self.assertEqual(rec["status"], "stopped")
                    status = {"state": "working"}
                    self.assertFalse(restart.poll(run, 4000)["ready"])
                    self.assertNotEqual(rec["status"], "stopped")

    def test_pr_news_pauses_during_restart_and_delivers_afterward(self):
        run, _ = self.wind_down_run()
        for end_phase in ("done", "cancelled"):
            with self.subTest(end_phase=end_phase):
                task = {"id": 1, "state": "ready", "ready_at": 1000,
                        "pr": {"news": {"since": 1000, "at": 1000, "text": "A check failed."}}}
                tasks = mock.Mock()
                tasks.ref.return_value = "TEST-1"
                with mock.patch.object(ghnews, "now", return_value=2000), \
                     mock.patch.object(ghnews, "resting", return_value={"address": "t1"}), \
                     mock.patch.object(ghnews, "news_send", return_value=True) as sent:
                    for phase in ("winding-down", "rebooting", "resuming"):
                        run["phase"] = phase
                        restart.save_run(run)
                        ghnews.pr_deliver(tasks, task, {})
                        sent.assert_not_called()
                    run["phase"] = end_phase
                    restart.save_run(run)
                    ghnews.pr_deliver(tasks, task, {})
                    sent.assert_called_once_with("t1", "A check failed.")
                    self.assertNotIn("news", task["pr"])

    def test_provider_nudge_pauses_during_restart_and_sends_afterward(self):
        run, _ = self.wind_down_run()
        for end_phase in ("done", "cancelled"):
            with self.subTest(end_phase=end_phase):
                agent = {"address": "t1", "status": {"state": "idle"}}
                row = {"cut": "cut-1", "due": 1000, "reason": "Provider busy"}
                with mock.patch.object(tick, "now", return_value=2000), \
                     mock.patch.object(tick, "provider_cut", return_value={"id": "cut-1"}), \
                     mock.patch.object(tick, "typing", return_value=None), \
                     mock.patch.object(tick, "run", return_value=subprocess.CompletedProcess([], 0)) as sent:
                    for phase in ("winding-down", "rebooting", "resuming"):
                        run["phase"] = phase
                        restart.save_run(run)
                        row = tick.retry_one(row, agent, "agent.jsonl", {"retries": []})
                        sent.assert_not_called()
                    run["phase"] = end_phase
                    restart.save_run(run)
                    row = tick.retry_one(row, agent, "agent.jsonl", {"retries": []})
                    self.assertEqual(sent.call_args.args[0][:3], ["hc", "send", "t1"])
                    self.assertEqual(row["nudged"], 2000)
                    self.assertNotIn("due", row)

    def test_held_messages_stay_held_during_restart_and_send_afterward(self):
        run, _ = self.wind_down_run()
        for end_phase in ("done", "cancelled"):
            with self.subTest(end_phase=end_phase):
                held_file = self.tmp / "held.json"
                with mock.patch.object(news, "HELD", str(held_file)), \
                     mock.patch.object(news, "STORE", str(self.tmp)), \
                     mock.patch.object(news, "now", return_value=2000), \
                     mock.patch.object(news, "hc_json", return_value={"state": "live"}), \
                     mock.patch.object(news, "news_send", return_value=True) as news_sent, \
                     mock.patch.object(news, "run", return_value=subprocess.CompletedProcess([], 0)) as sent:
                    news.hold("t1", "A held message.")
                    news.hold("t1", "Held news.", how="news")
                    original = held_file.read_text()
                    for phase in ("winding-down", "rebooting", "resuming"):
                        run["phase"] = phase
                        restart.save_run(run)
                        news.held_pass({})
                        sent.assert_not_called()
                        news_sent.assert_not_called()
                        self.assertEqual(held_file.read_text(), original)
                    run["phase"] = end_phase
                    restart.save_run(run)
                    news.held_pass({})
                    sent.assert_called_once_with(["hc", "send", "t1", "A held message."])
                    news_sent.assert_called_once_with("t1", "Held news.", check=False)
                    self.assertEqual(json.loads(held_file.read_text()), {})

    def test_stopped_needs_note_and_no_runs(self):
        run, rec = self.wind_down_run()
        with mock.patch.object(restart.time, "time", return_value=2):
            restart.mark_stopped("t1")
        run = restart.active_run()
        rec = run["agents"]["t1"]
        self.assertEqual(rec["stopped_ms"], 2000)
        self.assertEqual(rec["status"], "asked")
        with mock.patch.object(base, "hc_json", side_effect=self.screen_hc), \
             mock.patch.object(restart, "busy_runs", return_value=[]) as busy:
            self.assertFalse(restart.poll(run, 3000)["ready"])
            self.assertEqual(rec["status"], "writing")
            Path(rec["note"]).write_text("Next: finish the change.")
            busy.return_value = ["pytest -q"]
            self.assertFalse(restart.poll(run, 4000)["ready"])
            self.assertEqual(rec["status"], "running")
            self.assertEqual(rec["runs"], ["pytest -q"])
            self.assertEqual(rec["since_ms"], 4000)
            busy.return_value = []
            self.assertTrue(restart.poll(run, 5000)["ready"])
            self.assertEqual(rec["status"], "stopped")

    def test_new_agent_after_snapshot_is_asked(self):
        run, _ = self.wind_down_run()
        def hc(*args):
            if args[0] == "ls":
                return {"terminals": [{"address": "t1", "agent": "codex"}, {"address": "t9", "agent": "claude-code"},
                                      {"address": "t3", "agent": "bash"}]}
            return self.screen_hc(*args)
        with mock.patch.object(base, "hc_json", side_effect=hc), \
             mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0, "", "")) as sent, \
             mock.patch.object(restart, "busy_runs", return_value=[]):
            self.assertEqual(restart.poll(run, 2000)["total"], 2)
            restart.poll(run, 3000)
        self.assertEqual(sent.call_count, 1)
        self.assertEqual(sent.call_args.args[0][:3], ["hc", "send", "t9"])
        self.assertIn("herdr-task restart stopped t9", sent.call_args.args[0][3])
        self.assertIn("t9", restart.active_run()["agents"])

    def test_silent_after_ten_minutes(self):
        run, rec = self.wind_down_run()
        with mock.patch.object(base, "hc_json", side_effect=self.screen_hc), \
             mock.patch.object(restart, "busy_runs", return_value=[]):
            restart.poll(run, 1000)
            restart.poll(run, 600999)
            self.assertEqual(rec["status"], "asked")
            self.assertFalse(restart.poll(run, 601000)["ready"])
            self.assertEqual(rec["status"], "silent")
            with mock.patch.object(base, "hc_json", side_effect=lambda *a: {"text": "New output"} if a[0] == "read" else self.screen_hc(*a)):
                restart.poll(run, 602000)
            self.assertEqual(rec["status"], "asked")

    def test_holdout_ping_once_after_an_hour(self):
        run, rec = self.wind_down_run()
        rec["status"] = "running"
        self.assertIsNone(restart.holdout_ping(run, 1000 + 59 * 60000))
        text = restart.holdout_ping(run, 1000 + 61 * 60000)
        self.assertIn("Project / Worker", text)
        self.assertNotIn("(t1)", text)
        self.assertIsNone(restart.holdout_ping(restart.active_run(), 1000 + 62 * 60000))

    def test_start_pauses_only_tasks_with_agents_in_the_run(self):
        loc = {"folder": str(self.tmp / "project"), "kind": "folder", "name": "project", "common": None}
        with store.Store(loc) as tasks:
            tasks.data["prefix"] = "TEST"
            tasks.data["tasks"] = [{"id": 1, "agents": [{"address": "t1"}]},
                                   {"id": 2, "agents": [{"address": "t8"}]}]
            tasks.dirty = True
        with mock.patch.object(base, "hc_json", side_effect=self.screen_hc), \
             mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0, "", "")) as sent:
            run = restart.start(1000)
        with store.Store(loc, write=False) as tasks:
            self.assertEqual(tasks.data["tasks"][0]["restart_paused"], run["id"])
            self.assertNotIn("restart_paused", tasks.data["tasks"][1])
        message = sent.call_args.args[0][3]
        self.assertEqual(message, "The box is about to restart. Please stop safely:\n"
                         "1. Let anything already running finish (tests, background shells, builds). Start nothing new.\n"
                         "2. Commit work in progress on your branch if your project allows it.\n"
                         f"3. Write a resume note to {run['agents']['t1']['note']}: what you were doing, what is done, what is next, and what you were waiting on.\n"
                         "4. Then run: herdr-task restart stopped t1")
        self.assertEqual(restart.active_run(), run)

    def test_poll_keeps_a_stop_signal_written_after_it_loaded(self):
        run, rec = self.wind_down_run()
        Path(rec["note"]).write_text("Resume this work.")
        restart.mark_stopped("t1")
        with mock.patch.object(base, "hc_json", side_effect=self.screen_hc), \
             mock.patch.object(restart, "busy_runs", return_value=[]):
            self.assertTrue(restart.poll(run, 2000)["ready"])
        self.assertIn("stopped_ms", restart.active_run()["agents"]["t1"])

    def test_holdout_ping_keeps_a_new_stop_signal(self):
        run, _ = self.wind_down_run()
        restart.mark_stopped("t1")
        restart.holdout_ping(run, 3601000)
        self.assertIn("stopped_ms", restart.active_run()["agents"]["t1"])

    def test_poll_retries_an_ask_interrupted_by_service_failure(self):
        with mock.patch.object(base, "hc_json", side_effect=self.screen_hc), \
             mock.patch.object(base, "run", side_effect=OSError("hc unavailable")):
            run = restart.start(1000)
            self.assertNotEqual(run["agents"]["t1"]["status"], "stopped")
        run = restart.active_run()
        with mock.patch.object(base, "hc_json", side_effect=self.screen_hc), \
             mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0, "", "")) as sent, \
             mock.patch.object(restart, "busy_runs", return_value=[]):
            restart.poll(run, 2000)
        self.assertEqual(sent.call_args.args[0][:3], ["hc", "send", "t1"])

    def test_late_new_agent_gets_ten_minutes_to_answer(self):
        run = restart.new_run(1000)
        with mock.patch.object(base, "hc_json", side_effect=self.screen_hc), \
             mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0, "", "")), \
             mock.patch.object(restart, "busy_runs", return_value=[]):
            restart.poll(run, 1000000)
        self.assertEqual(run["agents"]["t1"]["status"], "asked")

    def test_screen_background_shells_prevent_stopped(self):
        run, rec = self.wind_down_run()
        Path(rec["note"]).write_text("Resume this work.")
        restart.mark_stopped("t1")
        with mock.patch.object(base, "hc_json", side_effect=lambda *a: {"text": "1 shell still running"} if a[0] == "read" else self.screen_hc(*a)), \
             mock.patch.object(restart, "busy_runs", return_value=[]):
            self.assertFalse(restart.poll(run, 2000)["ready"])
        self.assertEqual(rec["status"], "running")

    def test_unreadable_agent_does_not_freeze_other_agents(self):
        run, rec = self.wind_down_run()
        Path(rec["note"]).write_text("Resume first agent.")
        rec.update(stopped_ms=1500, status="stopped")
        second = restart.record_for({"address": "t2", "agent": "codex"},
                                    {"foreground": {"pid": 20}, "created_ms": 1000})
        second.update(asked_ms=1000, stopped_ms=1500)
        Path(second["note"]).write_text("Resume second agent.")
        run["agents"]["t2"] = second
        restart.save_run(run)
        def hc(*args):
            if args[0] == "ls":
                return {"terminals": [{"address": "t1", "agent": "codex"}, {"address": "t2", "agent": "codex"}]}
            if args[0] == "read" and args[1] == "t1":
                return None
            return self.screen_hc(*args)
        with mock.patch.object(base, "hc_json", side_effect=hc), \
             mock.patch.object(restart, "busy_runs", return_value=[]):
            self.assertEqual(restart.poll(run, 2000), {"stopped": 1, "total": 2, "ready": False})
        self.assertNotEqual(rec["status"], "stopped")
        self.assertEqual(second["status"], "stopped")
        self.assertEqual(restart.active_run()["agents"]["t2"]["status"], "stopped")

    def test_unreadable_new_agent_is_counted_and_snapshot_is_retried(self):
        run, rec = self.wind_down_run()
        rec["stopped_ms"] = 1500
        Path(rec["note"]).write_text("Resume first agent.")
        restart.save_run(run)
        unavailable = True
        def hc(*args):
            if args[0] == "ls":
                return {"terminals": [{"address": "t1", "agent": "codex"}, {"address": "t9", "agent": "codex"}]}
            if args[0] == "get" and args[1] == "t9" and unavailable:
                return None
            return self.screen_hc(*args)
        with mock.patch.object(base, "hc_json", side_effect=hc), \
             mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0, "", "")) as sent, \
             mock.patch.object(restart, "busy_runs", return_value=[]):
            self.assertEqual(restart.poll(run, 2000), {"stopped": 1, "total": 2, "ready": False})
            sent.assert_not_called()
            unavailable = False
            self.assertFalse(restart.poll(run, 3000)["ready"])
        self.assertEqual(sent.call_args.args[0][:3], ["hc", "send", "t9"])
        self.assertNotIn("snapshot_pending", run["agents"]["t9"])

    def test_blocked_agent_still_protects_background_work(self):
        run, rec = self.wind_down_run()
        rec.update(blocked=True, status="stopped")
        Path(rec["note"]).write_text("Waiting on Ben.")
        with mock.patch.object(base, "hc_json", side_effect=self.screen_hc), \
             mock.patch.object(restart, "busy_runs", return_value=["pytest -q"]):
            self.assertFalse(restart.poll(run, 2000)["ready"])
        self.assertEqual(rec["status"], "running")

    def test_failed_screen_or_agent_list_never_counts_ready(self):
        run, rec = self.wind_down_run()
        for result in (None, {"unexpected": "output"}):
            with self.subTest(result=result), mock.patch.object(base, "hc_json", return_value=result):
                with self.assertRaises(base.Fail):
                    restart.poll(run, 2000)
        with mock.patch.object(base, "hc_json", side_effect=lambda *a: None if a[0] == "read" else self.screen_hc(*a)):
            self.assertFalse(restart.poll(run, 2000)["ready"])
        self.assertNotEqual(rec["status"], "stopped")

    def test_mark_stopped_rejects_unknown_agent_and_no_run(self):
        with self.assertRaises(base.Fail):
            restart.mark_stopped("t1")
        self.wind_down_run()
        with self.assertRaises(base.Fail):
            restart.mark_stopped("t9")

    def test_holdout_ping_skips_ready_run(self):
        run, rec = self.wind_down_run()
        rec["status"] = "stopped"
        self.assertIsNone(restart.holdout_ping(run, 3601000))

    def test_phone_uses_telegram_configuration(self):
        self.put(".claude/channels/telegram/.env", 'TELEGRAM_BOT_TOKEN="test-token"\n')
        self.put(".claude/channels/telegram/access.json", '{"allowFrom":["test-chat"]}')
        with mock.patch.object(urllib.request, "urlopen", return_value=io.BytesIO(b'{"ok":true}')) as send:
            restart.phone("Still waiting")
        request = send.call_args.args[0]
        self.assertEqual(request.full_url, "https://api.telegram.org/bottest-token/sendMessage")
        self.assertEqual(urllib.parse.parse_qs(request.data.decode()), {"chat_id": ["test-chat"], "text": ["Still waiting"]})
        self.assertLessEqual(send.call_args.kwargs["timeout"], 10)

    def test_phone_logs_errors_without_exposing_token(self):
        with self.assertLogs(restart.__name__, level="WARNING"):
            restart.phone("Still waiting")
        self.put(".claude/channels/telegram/.env", 'TELEGRAM_BOT_TOKEN=test-token\n')
        self.put(".claude/channels/telegram/access.json", '{"allowFrom":["test-chat"]}')
        for error in (OSError("https://api.telegram.org/bottest-token/sendMessage"), ValueError("bad response")):
            with self.subTest(error=type(error).__name__), \
                 mock.patch.object(urllib.request, "urlopen", side_effect=error), \
                 self.assertLogs(restart.__name__, level="WARNING") as logs:
                restart.phone("Still waiting")
            self.assertNotIn("test-token", " ".join(logs.output))

    def test_agent_terms_keeps_only_agents(self):
        ls = [{"address": "t1", "agent": "claude-code"}, {"address": "t2", "agent": "bash"},
              {"address": "t3", "agent": "python3", "name": "herdr-automations"}, {"address": "t4", "agent": "codex"}]
        self.assertEqual([t["address"] for t in restart.agent_terms(ls)], ["t1", "t4"])

    def test_agent_terms_excludes_other_machines(self):
        ls = [{"address": "t1", "agent": "codex"}, {"address": "vm-a/t3", "agent": "codex"}]
        self.assertEqual([t["address"] for t in restart.agent_terms(ls)], ["t1"])

    def test_helper_started_with_cli_is_ignored(self):
        procs = [{"pid": 10, "ppid": 1, "start_s": 1000, "argv": ["claude"]},
                 {"pid": 11, "ppid": 10, "start_s": 1005, "argv": ["node", "mcp-server"]},
                 {"pid": 12, "ppid": 10, "start_s": 2000, "argv": ["bash", "-c", "pytest -q"]},
                 {"pid": 13, "ppid": 12, "start_s": 2001, "argv": ["python3", "-m", "pytest", "-q"]}]
        self.assertEqual(restart.busy_runs(10, 1000, procs), ["bash -c pytest -q"])

    def test_no_descendants_is_idle(self):
        self.assertEqual(restart.busy_runs(10, 1000, [{"pid": 10, "ppid": 1, "start_s": 1000, "argv": ["codex"]}]), [])

    def test_busy_runs_reads_ps(self):
        output = """    PID    PPID STAT                  STARTED COMMAND
     10       1 Sl   Fri Nov  6 10:00:00 2026 claude
     11      10 Sl   Fri Nov  6 10:00:05 2026 node mcp-server
     12      10 S    Fri Nov  6 10:03:00 2026 bash -c 'pytest -q'
     13      12 S    Fri Nov  6 10:03:01 2026 python3 -m pytest -q
     15      10 Z    Fri Nov  6 10:04:00 2026 [sh] <defunct>
     99       1 S    Fri Nov  6 10:03:00 2026 unrelated
invalid row
     14      10 S    invalid start time goes here ignored
"""
        started_s = restart.time.mktime(restart.time.strptime("2026-11-06 10:00:00", "%Y-%m-%d %H:%M:%S"))
        with mock.patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 0, output)) as ps:
            self.assertEqual(restart.busy_runs(10, started_s), ["bash -c 'pytest -q'"])
        self.assertEqual(ps.call_args.args[0], ["ps", "-eo", "pid,ppid,stat,lstart,args"])
        self.assertEqual(ps.call_args.kwargs["env"]["LC_ALL"], "C")
        self.assertTrue(ps.call_args.kwargs["check"])
        self.assertLessEqual(ps.call_args.kwargs["timeout"], 10)

    def test_busy_runs_ps_failure_does_not_report_idle(self):
        for error in (OSError("ps missing"), subprocess.TimeoutExpired("ps", 10),
                      subprocess.CalledProcessError(1, "ps")):
            with self.subTest(error=error), mock.patch.object(subprocess, "run", side_effect=error):
                with self.assertRaises(base.Fail):
                    restart.busy_runs(10, 1000)

    def test_busy_runs_strict_threshold_and_separate_branches(self):
        procs = [{"pid": 13, "ppid": 11, "start_s": 1121, "argv": ["pytest", "-q"]},
                 {"pid": 12, "ppid": 10, "start_s": 1120.5, "argv": ["bash", "-c", "unity-proof.sh"]},
                 {"pid": 11, "ppid": 10, "start_s": 1120, "argv": ["node", "mcp-server"]},
                 {"pid": 14, "ppid": 12, "start_s": 1200, "argv": ["unity-proof.sh"]},
                 {"pid": 99, "ppid": 1, "start_s": 1300, "argv": ["unrelated"]}]
        # An ignored helper may still have a later busy child; the CLI row need not be present.
        self.assertEqual(restart.busy_runs(10, 1000, procs), ["bash -c unity-proof.sh", "pytest -q"])

    def test_busy_runs_times_helpers_from_the_cli_not_its_terminal(self):
        # The terminal is days older than the CLI, whose MCP servers started with it.
        procs = [{"pid": 10, "ppid": 1, "start_s": 500_000, "argv": ["claude"]},
                 {"pid": 11, "ppid": 10, "start_s": 500_002, "argv": ["node", "mcp-server.js"]},
                 {"pid": 12, "ppid": 10, "start_s": 500_300, "argv": ["sleep", "90"]}]
        self.assertEqual(restart.busy_runs(10, 1000, procs), ["sleep 90"])

    def test_busy_runs_skips_zombies(self):
        procs = [{"pid": 12, "ppid": 10, "stat": "Z", "start_s": 1500, "argv": ["[sh]", "<defunct>"]}]
        self.assertEqual(restart.busy_runs(10, 1000, procs), [])

    def test_busy_runs_empty_snapshot_is_idle(self):
        self.assertEqual(restart.busy_runs(10, 1000, []), [])

    def test_second_start_sends_no_more_warnings_and_leaves_the_first_run_alone(self):
        ok = subprocess.CompletedProcess([], 0, "", "")
        for power_off in (False, True):
            with self.subTest(power_off=power_off):
                for old in restart.RESTART_DIR.glob("2*"):
                    shutil.rmtree(old)
                with mock.patch.object(base, "hc_json", side_effect=self.screen_hc), \
                     mock.patch.object(base, "run", return_value=ok) as sent:
                    first = restart.start(1000, power_off=power_off)
                    warnings = sent.call_count
                    self.assertGreater(warnings, 0)
                    with self.assertRaises(base.Fail) as refused:
                        restart.start(2000, power_off=power_off)
                self.assertEqual(str(refused.exception), "A restart is already running")
                self.assertEqual(sent.call_count, warnings, "the second start messaged no agent")
                self.assertEqual(restart.active_run()["id"], first["id"])

    def test_second_start_refused(self):
        restart.new_run(1000)
        with self.assertRaises(base.Fail) as e:
            restart.new_run(2000)
        self.assertEqual(str(e.exception), "A restart is already running")

    def test_simultaneous_starts_have_one_winner(self):
        def start():
            try:
                return restart.new_run(1000)["phase"]
            except base.Fail as error:
                return str(error)
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: start(), range(2)))
        self.assertCountEqual(results, ["winding-down", "A restart is already running"])
        self.assertEqual(len(list(restart.RESTART_DIR.glob("*/run.json"))), 1)

    def test_claude_session_from_pid_file(self):
        self.put(".claude/sessions/42.json", json.dumps({"sessionId": "abc"}))
        self.assertEqual(restart.session_of("claude-code", 42, "/x", 0), "abc")

    def test_guarded_coordinator_restart_finds_child_session_and_keeps_guard(self):
        restart.new_run(1)
        self.put(".claude/sessions/43.json", '{"sessionId":"child-session"}')
        term = {"address": "t1", "agent": "claude-code"}
        get = {"cwd": "/project", "foreground": {"pid": 42, "argv":
               ["python3", "/app/mods/chat/deafen.py", "run", "--", "claude", "--model", "sonnet"]},
               "labels": {"herdr.role": "coordinator", "herdr.chat.slot": "slot"}}
        from herdr_task import sessions
        with mock.patch.object(sessions, "kids", return_value=["43"]):
            rec = restart.record_for(term, get)
        self.assertEqual(rec["session"], "child-session")
        self.assertEqual(restart.resume_argv(rec), [str(self.home / ".local/bin/herdr-deafen"), "run", "--",
                         "claude", "--model", "sonnet", "--resume", "child-session"])
        rec.update(agent="codex", session="codex-session", argv=["herdr-deafen", "run", "--", "codex", "--no-daemon"])
        self.assertEqual(restart.resume_argv(rec), [str(self.home / ".local/bin/herdr-deafen"), "run", "--",
                         "codex", "resume", "--no-daemon", "codex-session"])

    def test_missing_session_is_none(self):
        self.assertIsNone(restart.session_of("codex", 42, "/nowhere", 0))


    def test_all_agents_but_not_automations(self):
        self.assertEqual(restart.agent_terms([
            {"address": "t5", "agent": "muse"}, {"address": "t6", "agent": "opencode"},
            {"address": "t7", "agent": "codex", "name": "herdr-automations"},
            {"address": "t8"},
        ]), [{"address": "t5", "agent": "muse"}, {"address": "t6", "agent": "opencode"}])

    def test_new_run_writes_exact_initial_state(self):
        with mock.patch.object(restart.time, "strftime", return_value="20261106-120000"):
            run = restart.new_run(1000)
        self.assertEqual(run, {"id": "20261106-120000", "phase": "winding-down", "started_ms": 1000,
                               "forced": False, "agents": {}})
        self.assertEqual(json.loads((restart.RESTART_DIR / run["id"] / "run.json").read_text()), run)
        self.assertTrue((restart.RESTART_DIR / run["id"] / "notes").is_dir())
        self.assertEqual(restart.active_run(), run)

    def test_active_run_is_newest_unfinished_run(self):
        self.assertIsNone(restart.active_run())
        for run_id, phase in (("20261106-120000", "resuming"), ("20261106-120001", "winding-down"),
                              ("20261106-120002", "done"), ("20261106-120003", "cancelled")):
            restart.save_run({"id": run_id, "phase": phase})
        self.assertEqual(restart.active_run(), {"id": "20261106-120001", "phase": "winding-down"})

    def test_finished_runs_allow_another_start(self):
        for index, phase in enumerate(("done", "cancelled")):
            with self.subTest(phase=phase):
                restart.save_run({"id": f"20261106-11000{index}", "phase": phase})
        with mock.patch.object(restart.time, "strftime", return_value="20261106-120000"):
            self.assertEqual(restart.new_run(2000)["phase"], "winding-down")

    def test_start_does_not_overwrite_same_second_history(self):
        with mock.patch.object(restart.time, "strftime", return_value="20261106-120000"):
            run = restart.new_run(1)
            run["phase"] = "cancelled"
            restart.save_run(run)
            with self.assertRaises(base.Fail):
                restart.new_run(2)
        self.assertEqual(json.loads((restart.RESTART_DIR / run["id"] / "run.json").read_text()), run)

    def test_failed_atomic_save_keeps_previous_state(self):
        run = restart.new_run(1000)
        path = restart.RESTART_DIR / run["id"] / "run.json"
        before = path.read_text()
        run["phase"] = "rebooting"
        with mock.patch.object(restart.os, "replace", side_effect=OSError("disk error")):
            with self.assertRaises(OSError):
                restart.save_run(run)
        self.assertEqual(path.read_text(), before)
        self.assertEqual(sorted(p.name for p in path.parent.iterdir()), ["notes", "run.json"])
        restart.save_run(run)
        self.assertEqual(restart.active_run()["phase"], "rebooting")

    def test_record_for_keeps_agent_details_and_note_path(self):
        run = restart.new_run(1)
        self.put(".claude/sessions/7.json", '{"sessionId":"sid"}')
        term = {"address": "t9", "agent": "claude-code", "where": "Project / Task"}
        get = {"cwd": "/w", "created_ms": 5, "foreground": {"argv": ["claude", "--model", "sonnet"], "pid": 7},
               "labels": {"herdr.task": "task-3", "herdr.space": "space-1"}}
        rec = restart.record_for(term, get)
        self.assertEqual(rec, {
            "address": "t9", "where": "Project / Task", "agent": "claude-code", "cwd": "/w", "pid": 7,
            "started_ms": 5, "argv": ["claude", "--model", "sonnet"],
            "labels": {"herdr.task": "task-3", "herdr.space": "space-1"}, "task": "task-3",
            "session": "sid", "status": "asked", "note": str(restart.RESTART_DIR / run["id"] / "notes/t9.md"),
        })
        self.assertFalse(Path(rec["note"]).exists())
        get["labels"]["herdr.task"] = "changed"
        self.assertEqual(rec["labels"]["herdr.task"], "task-3")

    def test_opencode_model_from_its_environment_survives_restart(self):
        restart.new_run(1)
        cfg = '{"model": "opencode-go/glm-5.3"}'
        term = {"address": "t7", "agent": "opencode"}
        get = {"cwd": "/w", "created_ms": 5, "foreground": {"argv": ["opencode", "--standalone", "--prompt", "brief"], "pid": 7}}
        env = b"HOME=/h\0OPENCODE_CONFIG_CONTENT=" + cfg.encode() + b"\0"
        with mock.patch.object(restart, "session_of", return_value="ses_1"), \
             mock.patch("builtins.open", mock.mock_open(read_data=env)):
            rec = restart.record_for(term, get)
        self.assertEqual(rec["opencode_config"], cfg)
        self.assertEqual(restart.resume_argv(rec), ["env", "OPENCODE_CONFIG_CONTENT=" + cfg, "opencode",
                                                    "--standalone", "--session", "ses_1"])

    def test_opencode_restart_keeps_only_the_model(self):
        env = b'OPENCODE_CONFIG_CONTENT={"model": "p/m", "provider": {"x": {"options": {"apiKey": "k"}}}}\0'
        with mock.patch("builtins.open", mock.mock_open(read_data=env)):
            self.assertEqual(restart.opencode_config(7), '{"model": "p/m"}')
        for bad in (b"OPENCODE_CONFIG_CONTENT=not json\0", b'OPENCODE_CONFIG_CONTENT={"theme": "x"}\0', b"HOME=/h\0"):
            with mock.patch("builtins.open", mock.mock_open(read_data=bad)):
                self.assertIsNone(restart.opencode_config(7))

    def test_opencode_without_inline_config_resumes_plain(self):
        self.assertIsNone(restart.opencode_config(-1))
        rec = {"agent": "opencode", "argv": ["opencode", "--prompt", "brief"], "session": "ses_1"}
        self.assertEqual(restart.resume_argv(rec), ["opencode", "--session", "ses_1"])

    def test_record_for_without_foreground_or_task(self):
        restart.new_run(1)
        rec = restart.record_for({"address": "t8", "agent": "codex", "cwd": "/w"},
                                 {"labels": {"where": "Project"}})
        self.assertEqual((rec["cwd"], rec["where"], rec["argv"], rec["pid"], rec["started_ms"],
                          rec["session"], rec["task"]), ("/w", "Project", [], None, 0, None, None))

    def test_missing_or_malformed_sessions_are_none(self):
        for data in ("invalid JSON", "[]", "{}", '{"sessionId":null}'):
            self.put(".claude/sessions/42.json", data)
            self.assertIsNone(restart.session_of("claude-code", 42, "/w", 0))
        for agent in ("claude-code", "muse", "opencode", "unknown"):
            self.assertIsNone(restart.session_of(agent, 99, "/nowhere", 0))

    def test_codex_newest_matching_session_after_start(self):
        prefix = ".codex/sessions/2026/11/06/rollout-2026-11-06T12-00-00-"
        for index, cwd, mtime in ((1, "/w", 90), (2, "/w", 101), (3, "/w", 110), (4, "/other", 120)):
            self.put(f"{prefix}00000000-0000-0000-0000-00000000000{index}.jsonl",
                     json.dumps({"type": "session_meta", "payload": {"cwd": cwd}}) + "\n", mtime)
        self.put(f"{prefix}broken.jsonl", "not JSON", 130)
        self.assertEqual(restart.session_of("codex", 42, "/w", 100000), "00000000-0000-0000-0000-000000000003")
        self.assertIsNone(restart.session_of("codex", 42, "/w", 111000))

    def test_muse_newest_matching_session_after_start(self):
        prefix = ".local/share/muse/sessions/2026/11/06/"
        self.put(prefix + "session-old/session.jsonl", '{"record":{"cwd":"/w"}}', 90)
        self.put(prefix + "session-a/session.jsonl", '{"record":{"cwd":"/w"}}', 101)
        self.put(prefix + "session-b/session.jsonl", json.dumps({"content": json.dumps({"cwd": "/w"})}), 110)
        self.put(prefix + "session-c/session.jsonl", '{"record":{"cwd":"/elsewhere"}}', 120)
        self.assertEqual(restart.session_of("muse", 42, "/w", 100000), "session-b")
        self.assertIsNone(restart.session_of("muse", 42, "/w", 111000))

    def test_muse_session_start_workspace_root_without_cwd(self):
        path = ".local/share/muse/sessions/2026/11/06/muse-session/session.jsonl"
        for facts in ({}, {"route_facts": {"cwd": "/w", "pid": 42}}):
            with self.subTest(route_facts=facts):
                self.put(path, json.dumps({
                    "schema_version": 1, "record_type": "session_start",
                    "payload": {"record": {"workspace_root": "/w", **facts}},
                }), 110)
                self.assertEqual(restart.session_of("muse", 42, "/w", 100000), "muse-session")

    def test_invalid_log_filenames_do_not_make_session_ids(self):
        self.put(".codex/sessions/2026/11/06/not-a-session.jsonl",
                 '{"payload":{"cwd":"/w"}}', 110)
        self.put(".local/share/muse/sessions/2026/11/06/not-a-session.jsonl",
                 '{"payload":{"record":{"workspace_root":"/w"}}}', 110)
        for agent in ("codex", "muse"):
            self.assertIsNone(restart.session_of(agent, 42, "/w", 100000))

    def test_incomplete_snapshot_does_not_guess_an_old_session(self):
        restart.new_run(1)
        self.put(".claude/sessions/None.json", '{"sessionId":"wrong-session"}')
        self.put(".codex/sessions/2026/11/06/rollout-00000000-0000-0000-0000-000000000001.jsonl",
                 '{"payload":{"cwd":"/w"}}', 110)
        self.put(".local/share/muse/sessions/2026/11/06/old-session/session.jsonl",
                 '{"record":{"cwd":"/w"}}', 110)
        for agent in ("claude-code", "codex", "muse", "opencode"):
            with self.subTest(agent=agent):
                rec = restart.record_for({"address": "t1", "agent": agent}, {"cwd": "/w"})
                self.assertIsNone(rec["session"])
        for agent in ("codex", "muse"):
            rec = restart.record_for({"address": "t1", "agent": agent},
                                     {"cwd": "/w", "foreground": {"pid": 42}})
            self.assertIsNone(rec["session"])

    def test_opencode_session_by_cwd_and_update_time(self):
        path = self.home / ".local/share/opencode/opencode.db"
        path.parent.mkdir(parents=True)
        with sqlite3.connect(path) as db:
            db.execute("CREATE TABLE session (id TEXT, directory TEXT, time_updated INTEGER)")
            db.executemany("INSERT INTO session VALUES (?, ?, ?)", [
                ("ses_old", "/w", 90000), ("ses_a", "/w", 101000), ("ses_b", "/w", 110000),
                ("ses_c", "/other", 120000),
            ])
        before = path.read_bytes()
        self.assertEqual(restart.session_of("opencode", 42, "/w", 100000), "ses_b")
        self.assertIsNone(restart.session_of("opencode", 42, "/w", 111000))
        self.assertEqual(path.read_bytes(), before)

    def test_only_limits_discovery_asking_and_pausing(self):
        loc = {"folder": str(self.tmp / "project"), "kind": "folder", "name": "project", "common": None}
        with store.Store(loc) as tasks:
            tasks.data["prefix"] = "TEST"
            tasks.data["tasks"] = [{"id": 1, "agents": [{"address": "t1"}]},
                                   {"id": 2, "agents": [{"address": "t2"}]}]
            tasks.dirty = True
        def hc(*args):
            if args[0] == "ls":
                return {"terminals": [{"address": "t1", "agent": "codex"}, {"address": "t2", "agent": "claude-code"}]}
            return self.screen_hc(*args)
        with mock.patch.object(base, "hc_json", side_effect=hc), \
             mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0, "", "")) as sent:
            run = restart.start(1000, only=["t1"], dry_reboot=True)
        self.assertEqual(set(run["agents"]), {"t1"})
        self.assertEqual(run["only"], ["t1"])
        self.assertEqual([call.args[0][:3] for call in sent.call_args_list], [["hc", "send", "t1"]])
        with store.Store(loc, write=False) as tasks:
            self.assertEqual(tasks.data["tasks"][0]["restart_paused"], run["id"])
            self.assertNotIn("restart_paused", tasks.data["tasks"][1])
        with mock.patch.object(base, "hc_json", side_effect=hc), \
             mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0, "", "")) as sent, \
             mock.patch.object(restart, "busy_runs", return_value=[]):
            self.assertEqual(restart.poll(run, 2000)["total"], 1)
        sent.assert_not_called()

    def test_only_matching_no_agent_fails_without_a_run(self):
        with mock.patch.object(base, "hc_json", side_effect=self.screen_hc), \
             self.assertRaisesRegex(base.Fail, "t7"):
            restart.start(1000, only=["t7"], dry_reboot=True)
        self.assertIsNone(restart.active_run())

    def test_failed_start_leaves_no_run_to_reboot_on(self):
        for number, listing in enumerate((None, [{"address": "t1", "agent": "codex"}])):
            with self.subTest(listing=listing), \
                 mock.patch.object(restart.time, "strftime", return_value=f"run-{number}"), \
                 mock.patch.object(base, "hc_json", return_value=listing), \
                 self.assertRaisesRegex(base.Fail, "Could not read the agents"):
                restart.start(1000)
            self.assertIsNone(restart.active_run())
        phases = [json.loads(path.read_text())["phase"] for path in restart.RESTART_DIR.glob("*/run.json")]
        self.assertTrue(phases)
        self.assertEqual(set(phases), {"cancelled"})

    def test_only_is_saved_with_the_first_write(self):
        saved = []
        real = restart.save_run
        with mock.patch.object(restart, "save_run", side_effect=lambda run: (saved.append(dict(run)), real(run))), \
             mock.patch.object(base, "hc_json", side_effect=lambda *a: {"terminals": []} if a[0] == "ls" else None), \
             self.assertRaises(base.Fail):
            restart.start(1000, only=["t1"], dry_reboot=True)
        self.assertEqual((saved[0]["only"], saved[0]["dry_reboot"]), (["t1"], True))

    def test_dry_reboot_needs_only(self):
        with self.assertRaisesRegex(base.Fail, "--only"):
            restart.start(1000, dry_reboot=True)
        self.assertFalse(restart.RESTART_DIR.exists() and any(restart.RESTART_DIR.glob("*/run.json")))

    def test_dry_reboot_quits_agents_instead_of_rebooting(self):
        run, rec = self.wind_down_run()
        run["agents"]["t2"] = dict(rec, address="t2", agent="claude-code")
        run.update(only=["t1", "t2"], dry_reboot=True, phase="rebooting", reboot_ms=2000)
        restart.save_run(run)
        with mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0, "", "")) as sent, \
             mock.patch.object(base, "hc_json", return_value={"foreground": {"name": "bash"}}), \
             mock.patch.object(base, "now", return_value=2500):
            restart.reboot(run)
        self.assertEqual(sent.call_args_list,
                         [mock.call(["hc", "keys", "t1", "/", "q", "u", "i", "t", "enter"]),
                          mock.call(["hc", "keys", "t2", "/", "e", "x", "i", "t", "enter"])])
        self.assertEqual(restart.active_run()["dry_boot_ms"], 2500)

    def test_dry_reboot_waits_for_a_shell_before_counting_the_boot(self):
        run, _ = self.wind_down_run()
        run.update(only=["t1"], dry_reboot=True, phase="rebooting", reboot_ms=2000)
        restart.save_run(run)
        clock = iter([0, 1, 100])
        with mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0, "", "")), \
             mock.patch.object(base, "hc_json", return_value={"foreground": {"name": "codex"}}), \
             mock.patch.object(restart.time, "monotonic", side_effect=lambda: next(clock)), \
             mock.patch.object(restart.time, "sleep"), \
             self.assertLogs(restart.__name__, level="WARNING"):
            restart.reboot(run)
        self.assertNotIn("dry_boot_ms", restart.active_run())

    def test_failed_dry_reboot_is_not_booted(self):
        run, _ = self.wind_down_run()
        run.update(only=["t1"], dry_reboot=True, phase="rebooting", reboot_ms=2000)
        restart.save_run(run)
        with mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 1, "", "")), \
             self.assertLogs(restart.__name__, level="WARNING"):
            restart.reboot(run)
        self.assertNotIn("dry_boot_ms", restart.active_run())

    def test_step_treats_a_dry_boot_as_the_box_coming_back(self):
        run, _ = self.wind_down_run()
        run.update(only=["t1"], dry_reboot=True, phase="rebooting", reboot_ms=2000, dry_boot_ms=2500)
        restart.save_run(run)
        with mock.patch.object(restart, "boot_ms", return_value=0), \
             mock.patch.object(restart, "resume_pass") as resumed:
            self.assertEqual(restart.step(restart.active_run(), 4000)["phase"], "resuming")
        resumed.assert_called_once()

    # ---- shut down: the same wind-down, ending in a power-off ----

    def test_shutdown_run_warns_agents_with_the_shutdown_words(self):
        def hc(*args):
            if args[0] == "ls":
                return {"terminals": [{"address": "t1", "agent": "codex"}]}
            return self.screen_hc(*args)
        with mock.patch.object(base, "hc_json", side_effect=hc), \
             mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0, "", "")) as sent:
            run = restart.start(1000, only=["t1"], dry_reboot=True, power_off=True)
        self.assertTrue(run["power_off"])
        message = sent.call_args_list[0].args[0][3]
        self.assertIn("about to shut down and stay off", message)
        self.assertIn("herdr-task restart stopped t1", message)
        self.assertNotIn("about to restart", message)

    def test_restart_run_keeps_the_restart_words_and_no_flag(self):
        def hc(*args):
            if args[0] == "ls":
                return {"terminals": [{"address": "t1", "agent": "codex"}]}
            return self.screen_hc(*args)
        with mock.patch.object(base, "hc_json", side_effect=hc), \
             mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0, "", "")) as sent:
            run = restart.start(1000, only=["t1"], dry_reboot=True)
        self.assertNotIn("power_off", run)
        self.assertIn("about to restart", sent.call_args_list[0].args[0][3])

    def test_reboot_sends_poweroff_only_for_a_shutdown_run(self):
        run = restart.new_run(1000)
        for flag, expected in ((True, ["systemctl", "poweroff"]), (False, ["systemctl", "reboot"])):
            run["power_off"] = flag
            with mock.patch.object(base, "run", return_value=subprocess.CompletedProcess([], 0, "", "")) as sent:
                restart.reboot(run)
            sent.assert_called_once_with(expected)
            self.assertEqual(restart.active_run()["power_cmd"], expected)

    def test_dry_shutdown_records_the_poweroff_it_would_send_and_sends_nothing(self):
        run = restart.new_run(1000, power_off=True, dry_reboot=True, only=["t1"])
        with mock.patch.object(restart, "_dry_reboot") as dry:
            restart.reboot(run)
        dry.assert_called_once_with(run)
        self.assertEqual(restart.active_run()["power_cmd"], ["systemctl", "poweroff"])

    def test_failed_shutdown_pings_in_shutdown_words(self):
        run, _ = self.wind_down_run()
        run.update(phase="rebooting", reboot_ms=2000, power_off=True)
        restart.save_run(run)
        with mock.patch.object(restart, "boot_ms", return_value=1000, create=True), \
             mock.patch.object(restart, "phone") as phone:
            restart.step(run, 122000)
            restart.step(restart.active_run(), 127000)
            phone.assert_called_once_with("The box did not shut down. Open Herdr to try again or cancel.")

    def test_shutdown_cancel_and_resume_say_shut_down(self):
        self.assertIn("box shut down was cancelled", restart.CANCEL_OFF)
        self.assertIn("stopped for a box shut down", restart.RESUME_OFF)


class RestartCounts(unittest.TestCase):
    def test_window_counts_exclude_other_machines(self):
        script = r'''
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const source = readFileSync("lib/coordinator.js", "utf8")
  .replace(/^import .*;$/gm, "").replace(/^export /gm, "");
const exec = async (cmd, args) => {
  assert.equal(cmd, "hc");
  assert.deepEqual(args, ["ls", "--json"]);
  return { stdout: JSON.stringify({ terminals: [
    { address: "t1", agent: "codex", where: "Local / Worker" },
    { address: "vm-a/t3", agent: "codex", where: "Remote / Worker" },
  ] }) };
};
const counts = await new Function("exec", source + "\nreturn restartCounts();")(exec);
console.log(JSON.stringify(counts));
'''
        result = subprocess.run(["node", "--input-type=module", "-e", script], cwd=ROOT,
                                capture_output=True, text=True, check=True, timeout=10)
        self.assertEqual(json.loads(result.stdout), {"agents": 1, "spaces": 1})


if __name__ == "__main__":
    unittest.main()
