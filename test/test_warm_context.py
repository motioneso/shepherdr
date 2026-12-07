"""Tests for warm-context keep-warm pings (coordinators) and warm handoffs (task agents)."""
import datetime
import json
import os
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "mods", "tasks", "bin"))

from herdr_task import agents, base, commands, launch, settings, store, warm_context as wc


def make_jsonl(path, entries):
    with open(path, "w", encoding="utf-8") as f:
        for e in entries:
            f.write(json.dumps(e) + "\n")


def iso_at(epoch_s):
    return datetime.datetime.fromtimestamp(epoch_s, tz=datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def assistant_line(msg_id, ts_s, cc=1000, cr=100000, inp=2, out=50, ttl="1h", model="claude-opus-5-5"):
    cc_obj = {"ephemeral_1h_input_tokens": cc, "ephemeral_5m_input_tokens": 0} if ttl == "1h" else {
        "ephemeral_1h_input_tokens": 0, "ephemeral_5m_input_tokens": cc,
    }
    return {
        "type": "assistant",
        "timestamp": iso_at(ts_s),
        "message": {
            "id": msg_id,
            "model": model,
            "content": [{"type": "text", "text": "ok"}],
            "usage": {
                "input_tokens": inp,
                "cache_creation_input_tokens": cc,
                "cache_read_input_tokens": cr,
                "output_tokens": out,
                "cache_creation": cc_obj,
            },
        },
    }


def user_line(ts_s, text):
    return {"type": "user", "timestamp": iso_at(ts_s), "message": {"role": "user", "content": text}}


class WarmContextTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store_dir = os.path.join(self.tmp.name, "tasks")
        self.ckpt_dir = os.path.join(self.tmp.name, "checkpoints")
        self.settings_file = os.path.join(self.tmp.name, "shepherdr.json")
        os.makedirs(self.store_dir, exist_ok=True)
        os.makedirs(self.ckpt_dir, exist_ok=True)
        self.patches = [
            mock.patch.object(wc, "STORE", self.store_dir),
            mock.patch.object(wc, "STATE_FILE", os.path.join(self.store_dir, ".warm-context.json")),
            mock.patch.object(wc, "LOG_FILE", os.path.join(self.store_dir, ".warm-context.jsonl")),
            mock.patch.object(wc, "LOCK_FILE", os.path.join(self.store_dir, ".warm-context.lock")),
            mock.patch.object(wc, "SETTINGS", self.settings_file),
            mock.patch.object(settings, "SETTINGS", self.settings_file),
            mock.patch.object(store, "STORE", self.store_dir),
            mock.patch.object(base, "STORE", self.store_dir),
            mock.patch.dict(os.environ, {"HERDR_COMPACT_CHECKPOINTS": self.ckpt_dir}),
        ]
        for p in self.patches:
            p.start()
            self.addCleanup(p.stop)

    def test_quiet_hours_wrap_and_daytime(self):
        dt = lambda h, m: datetime.datetime(2026, 11, 30, h, m)
        self.assertTrue(wc.in_quiet_hours("00:00-07:00", dt(0, 0)))
        self.assertTrue(wc.in_quiet_hours("00:00-07:00", dt(6, 59)))
        self.assertFalse(wc.in_quiet_hours("00:00-07:00", dt(7, 0)))
        self.assertFalse(wc.in_quiet_hours("00:00-07:00", dt(23, 30)))
        self.assertTrue(wc.in_quiet_hours("23:00-07:00", dt(23, 30)))
        self.assertTrue(wc.in_quiet_hours("23:00-07:00", dt(2, 15)))
        self.assertFalse(wc.in_quiet_hours("23:00-07:00", dt(12, 0)))
        self.assertFalse(wc.in_quiet_hours("", dt(3, 0)))
        self.assertFalse(wc.in_quiet_hours(None, dt(3, 0)))

    def test_transcript_stats_dedups_and_tracks_real_activity(self):
        log = os.path.join(self.tmp.name, "sess.jsonl")
        t0 = 1796000000.0
        make_jsonl(log, [
            user_line(t0, "Check the board"),
            assistant_line("m1", t0 + 1, cc=2000, cr=80000, out=100),
            assistant_line("m1", t0 + 2, cc=2000, cr=80000, out=150),  # duplicate streaming chunk
            user_line(t0 + 3300, wc.PING_MSG),
            assistant_line("m2", t0 + 3302, cc=120, cr=82150, out=10),
        ])
        st = wc.transcript_stats(log)
        self.assertIsNotNone(st)
        self.assertEqual(len(st["calls"]), 2)
        self.assertEqual(st["ttl"], "1h")
        self.assertAlmostEqual(st["last_api_ts"], t0 + 3302, places=1)
        self.assertAlmostEqual(st["last_real_api_ts"], t0 + 2, places=1)
        self.assertEqual(st["context_tokens"], 2 + 120 + 82150 + 10)

    def _write_store(self, name, folder, tasks):
        path = os.path.join(self.store_dir, f"{name}.json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump({"folder": folder, "tasks": tasks}, f)
        return path

    def test_coordinator_ping_lifecycle_and_stop_after_max_idle(self):
        log = os.path.join(self.tmp.name, "coord.jsonl")
        self._write_store("sp1", "/tmp/sp1", [{"id": 1, "state": "running", "space": "sp1"}])
        # 2026-11-30 12:00 local (outside 00:00-07:00 quiet hours)
        base_dt = datetime.datetime(2026, 11, 30, 12, 0, 0)
        t0 = base_dt.timestamp()
        make_jsonl(log, [
            user_line(t0, "Status?"),
            assistant_line("m1", t0 + 5, cc=1000, cr=60000, out=80),
        ])
        term = {
            "address": "t9c",
            "state": "live",
            "turn": 10,
            "status": {"app": "claude-code", "state": "done"},
            "foreground": {"name": "claude", "pid": 4242},
            "labels": {"herdr.role": "coordinator", "herdr.space": "sp1", "herdr.chat.read": "10"},
        }
        sent = []
        with mock.patch.object(wc, "hc_json", side_effect=lambda *a: {"terminals": [term]} if a[0] == "ls" else term), \
             mock.patch.object(wc, "detail", return_value=term), \
             mock.patch.object(wc, "session_of", return_value=("sid-coord", log)), \
             mock.patch.object(wc, "typing", return_value=False), \
             mock.patch.object(wc, "held_ask", return_value=None), \
             mock.patch.object(wc, "news_send", side_effect=lambda a, m, **kw: sent.append((a, m)) or True), \
             mock.patch.object(wc, "news_read") as mock_nr, \
             mock.patch("herdr_task.restart.active_run", return_value=False):
            # 1) Too recent (30m idle): no ping
            rep = {}
            wc.warm_context_pass(rep, now_ms=int((t0 + 30 * 60) * 1000))
            self.assertEqual(sent, [])
            self.assertEqual(rep.get("warm_pings"), None)

            # 2) At 56m idle: ping fires!
            rep = {}
            t_ping1 = t0 + 56 * 60
            wc.warm_context_pass(rep, now_ms=int(t_ping1 * 1000))
            self.assertEqual(len(sent), 1)
            self.assertEqual(sent[0][0], "t9c")
            self.assertIn("<herdr-keepwarm>", sent[0][1])
            self.assertEqual(len(rep["warm_pings"]), 1)

            # Append ping reply to transcript and finalize on next tick
            with open(log, "a", encoding="utf-8") as f:
                f.write(json.dumps(user_line(t_ping1 + 1, wc.PING_MSG)) + "\n")
                f.write(json.dumps(assistant_line("m2", t_ping1 + 2, cc=150, cr=61080, out=12)) + "\n")
            rep2 = {}
            wc.warm_context_pass(rep2, now_ms=int((t_ping1 + 20) * 1000))
            self.assertEqual(len(rep2["warm_pings_done"]), 1)
            self.assertEqual(rep2["warm_pings_done"][0]["cache_read"], 61080)
            self.assertTrue(mock_nr.called)
            rows = wc.read_log(10)
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["kind"], "ping")
            self.assertEqual(rows[0]["cache_read_input_tokens"], 61080)

            # 3) After 3h+ of no real activity (even if last ping was 56m ago): stops pinging!
            with open(log, "a", encoding="utf-8") as f:
                f.write(json.dumps(user_line(t0 + 170 * 60, wc.PING_MSG)) + "\n")
                f.write(json.dumps(assistant_line("m3", t0 + 170 * 60 + 2, cc=150, cr=61200, out=12)) + "\n")
            rep3 = {}
            wc.warm_context_pass(rep3, now_ms=int((t0 + 226 * 60) * 1000))
            self.assertEqual(len(sent), 1)  # still only the 1st ping; 3h cutoff stopped it!

            # 4) Off switch disables all pings
            wc.save_warm_settings({"enabled": False})
            with open(log, "a", encoding="utf-8") as f:
                f.write(json.dumps(user_line(t0 + 240 * 60, "Real user message")) + "\n")
                f.write(json.dumps(assistant_line("m4", t0 + 240 * 60 + 2, cc=62000, cr=0, out=100)) + "\n")
            rep4 = {}
            wc.warm_context_pass(rep4, now_ms=int((t0 + 296 * 60) * 1000))
            self.assertEqual(len(sent), 1)

    def test_coordinator_skips_cold_cache_5m_cache_small_context_and_quiet_hours(self):
        log = os.path.join(self.tmp.name, "coord2.jsonl")
        base_dt = datetime.datetime(2026, 11, 30, 12, 0, 0)
        t0 = base_dt.timestamp()
        term = {
            "address": "t9d",
            "state": "live",
            "turn": 5,
            "status": {"app": "claude-code", "state": "done"},
            "foreground": {"name": "claude", "pid": 4243},
            "labels": {"herdr.role": "coordinator", "herdr.space": "sp1"},
        }
        sent = []
        with mock.patch.object(wc, "hc_json", side_effect=lambda *a: {"terminals": [term]} if a[0] == "ls" else term), \
             mock.patch.object(wc, "detail", return_value=term), \
             mock.patch.object(wc, "session_of", return_value=("sid-c2", log)), \
             mock.patch.object(wc, "typing", return_value=False), \
             mock.patch.object(wc, "held_ask", return_value=None), \
             mock.patch.object(wc, "news_send", side_effect=lambda a, m, **kw: sent.append((a, m)) or True), \
             mock.patch("herdr_task.restart.active_run", return_value=False):
            # Already cold (>60m): never ping
            make_jsonl(log, [user_line(t0, "hi"), assistant_line("m1", t0, cc=1000, cr=50000)])
            wc.warm_context_pass({}, now_ms=int((t0 + 62 * 60) * 1000))
            self.assertEqual(sent, [])

            # Small context (<20k): skip
            make_jsonl(log, [user_line(t0, "hi"), assistant_line("m1", t0, cc=1000, cr=5000)])
            wc.warm_context_pass({}, now_ms=int((t0 + 56 * 60) * 1000))
            self.assertEqual(sent, [])

            # 5m TTL session: skip
            make_jsonl(log, [user_line(t0, "hi"), assistant_line("m1", t0, cc=1000, cr=50000, ttl="5m")])
            wc.warm_context_pass({}, now_ms=int((t0 + 56 * 60) * 1000))
            self.assertEqual(sent, [])

            # Quiet hours (02:00 local): skip
            q0 = datetime.datetime(2026, 11, 30, 1, 4, 0).timestamp()
            make_jsonl(log, [user_line(q0, "hi"), assistant_line("m1", q0, cc=1000, cr=50000)])
            wc.warm_context_pass({}, now_ms=int((q0 + 56 * 60) * 1000))
            self.assertEqual(sent, [])

    def test_task_warm_handoff_write_clear_and_fresh_resume(self):
        repo = os.path.join(self.tmp.name, "proj")
        os.makedirs(repo, exist_ok=True)
        loc = store.locate(repo)
        with store.Store(loc) as s:
            slug = s.slug
            s.data["prefix"] = "TMP"
            s.data["tasks"].append({
                "id": 1,
                "title": "Big task",
                "prompt": "Do big work",
                "state": "ready",
                "space": "sp1",
                "mode": "here",
                "ready_at": 1000,
                "ready_turns": {"t9w": 4},
                "agents": [{"address": "t9w", "agent": "claude", "session": "sid-old", "log": ""}],
            })
            s.dirty = True

        log = os.path.join(self.tmp.name, "worker.jsonl")
        t0 = datetime.datetime(2026, 11, 30, 14, 0, 0).timestamp()
        make_jsonl(log, [user_line(t0, "Work"), assistant_line("m1", t0, cc=2000, cr=120000, out=200)])

        term = {
            "address": "t9w",
            "state": "live",
            "turn": 4,
            "status": {"app": "claude-code", "state": "done"},
            "foreground": {"name": "claude", "pid": 5151},
            "labels": {"herdr.task": f"{slug}#1", "herdr.agent": "claude"},
        }
        term_after_clear = dict(term, turn=6, status={"app": "claude-code", "state": "idle"})
        sent = []

        def fake_send(addr, msg, **kw):
            sent.append((addr, msg))
            return True

        with mock.patch.object(wc, "hc_json", side_effect=lambda *a: term_after_clear if (len(sent) >= 2 and a[0] == "get") else ({"terminals": []} if a[0] == "ls" else term)), \
             mock.patch.object(wc, "live_agents", return_value=[term]), \
             mock.patch.object(wc, "detail", return_value=term), \
             mock.patch.object(wc, "proc_table", return_value={}), \
             mock.patch.object(wc, "session_of", side_effect=lambda pid: ("sid-new", None) if len(sent) >= 2 else ("sid-old", log)), \
             mock.patch.object(wc, "typing", return_value=False), \
             mock.patch.object(wc, "held_ask", return_value=None), \
             mock.patch.object(wc, "news_send", side_effect=fake_send), \
             mock.patch("herdr_task.restart.active_run", return_value=False), \
             mock.patch.object(wc.time, "sleep"):
            # 1) Small context (<100k): skipped
            make_jsonl(log, [user_line(t0, "Work"), assistant_line("m1", t0, cc=2000, cr=50000, out=200)])
            rep0 = {}
            wc.warm_context_pass(rep0, now_ms=int((t0 + 52 * 60) * 1000))
            self.assertEqual(sent, [])

            # 2) Large context (>=100k) at 52m idle: sends warm-handoff prompt!
            make_jsonl(log, [user_line(t0, "Work"), assistant_line("m1", t0, cc=2000, cr=120000, out=200)])
            rep1 = {}
            t_ho = t0 + 52 * 60
            wc.warm_context_pass(rep1, now_ms=int(t_ho * 1000))
            self.assertEqual(len(sent), 1)
            self.assertIn("<herdr-warm-handoff", sent[0][1])
            warm_path = os.path.join(self.ckpt_dir, "warm-sid-old.md")
            self.assertIn(warm_path, sent[0][1])

            # While warm_handoff_pending is active, ready task MUST NOT look busy_again!
            with store.Store(loc, write=False) as s:
                task_now = s.data["tasks"][0]
                self.assertIn("warm_handoff_pending", task_now)
                working_k = dict(term, status={"app": "claude-code", "state": "working"})
                with mock.patch.object(agents, "now", return_value=int((t_ho + 10) * 1000)):
                    self.assertFalse(agents.busy_again(task_now, [working_k]))

            # Simulate worker writing warm handoff file + finishing turn
            with open(warm_path, "w", encoding="utf-8") as f:
                f.write("# Warm Handoff\nCompleted feature X on branch feat-x. Next: await review feedback. Key file: src/x.py.\n")
            with open(log, "a", encoding="utf-8") as f:
                f.write(json.dumps(user_line(t_ho + 1, wc.handoff_prompt(warm_path))) + "\n")
                f.write(json.dumps(assistant_line("m2", t_ho + 5, cc=400, cr=122200, out=300)) + "\n")

            rep2 = {}
            wc.warm_context_pass(rep2, now_ms=int((t_ho + 20) * 1000))
            # Sent /clear, armed hc-t9w.warm + hc-t9w.md, logged token cost, bumped ready_turns
            self.assertEqual(sent[1], ("t9w", "/clear"))
            self.assertTrue(os.path.isfile(os.path.join(self.ckpt_dir, "hc-t9w.warm")))
            self.assertTrue(os.path.isfile(os.path.join(self.ckpt_dir, "hc-t9w.md")))
            self.assertEqual(rep2["warm_handoffs_done"][0]["cleared"], True)
            with store.Store(loc, write=False) as s:
                t_after = s.data["tasks"][0]
                self.assertNotIn("warm_handoff_pending", t_after)
                self.assertEqual(t_after["warm_handoff"]["path"], warm_path)
                self.assertEqual(t_after["warm_handoff"]["cleared_session"], "sid-new")
                self.assertEqual(t_after["ready_turns"]["t9w"], 6)

            # Verify session-note.sh restores the warm handoff on SessionStart:clear and consumes .warm!
            env = dict(os.environ, HC_TERMINAL_ID="t9w", HERDR_COMPACT_CHECKPOINTS=self.ckpt_dir)
            r = subprocess.run(["sh", os.path.join(ROOT, "mods", "chat", "session-note.sh")],
                               env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, check=True)
            hook_out = json.loads(r.stdout)
            ctx = hook_out["hookSpecificOutput"]["additionalContext"]
            self.assertIn("Completed feature X on branch feat-x", ctx)
            self.assertIn("<herdr-keepwarm>", ctx)
            self.assertFalse(os.path.exists(os.path.join(self.ckpt_dir, "hc-t9w.warm")))
            self.assertTrue(os.path.exists(os.path.join(self.ckpt_dir, "hc-t9w.used")))

            # Verify fallback: if terminal died before waking and start_again runs, it starts a FRESH session
            # with the warm handoff body instead of --resume sid-old!
            with store.Store(loc) as s:
                t_res = s.data["tasks"][0]
                with mock.patch.object(commands, "launch", return_value={"address": "t9new"}) as mock_launch, \
                     mock.patch.object(commands, "parent_for", return_value=None), \
                     mock.patch.object(commands, "worker_argv", return_value=["claude"]):
                    _, resumed = commands.start_again(s, t_res, "sp1", message="Check PR comment")
                    self.assertFalse(resumed)
                    self.assertIsNone(mock_launch.call_args.kwargs.get("resume"))
                    prompt_text = mock_launch.call_args.args[4]
                    self.assertIn("Completed feature X on branch feat-x", prompt_text)
                    self.assertIn("Check PR comment", prompt_text)

    def test_cli_on_off_set_show_log(self):
        from herdr_task import cli
        import io
        from contextlib import redirect_stdout

        def run_cli(*argv):
            buf = io.StringIO()
            with mock.patch.object(sys, "argv", ["herdr-task", *argv]), redirect_stdout(buf):
                rc = cli.main()
            self.assertEqual(rc, 0)
            return json.loads(buf.getvalue())

        out = run_cli("warm-context", "show", "--json")
        self.assertTrue(out["settings"]["enabled"])
        out = run_cli("warm-context", "off", "--json")
        self.assertFalse(out["enabled"])
        self.assertFalse(wc.warm_settings()["enabled"])
        out = run_cli("warm-context", "on", "--json")
        self.assertTrue(out["enabled"])
        out = run_cli("warm-context", "set", "--quiet", "23:00-06:30", "--max-idle-hours", "4", "--handoff-min-tokens", "90000", "--json")
        self.assertEqual(out["settings"]["quiet_hours"], "23:00-06:30")
        self.assertEqual(out["settings"]["ping_max_idle_hours"], 4.0)
        self.assertEqual(out["settings"]["handoff_min_context_tokens"], 90000)
        wc.append_log({"ts": 1, "iso": "2026-11-30T00:00:00Z", "kind": "ping", "address": "t9x", "est_cost_base_equiv": 1200})
        log_out = run_cli("warm-context", "log", "--json")
        self.assertEqual(len(log_out["entries"]), 1)

        # Invalid interval ranges refused
        buf = io.StringIO()
        with mock.patch.object(sys, "argv", ["herdr-task", "warm-context", "set", "--ping-interval", "60", "--json"]), redirect_stdout(buf):
            rc = cli.main()
        self.assertEqual(rc, 1)
        buf = io.StringIO()
        with mock.patch.object(sys, "argv", ["herdr-task", "warm-context", "set", "--handoff-idle", "59", "--json"]), redirect_stdout(buf):
            rc = cli.main()
        self.assertEqual(rc, 1)

    def test_save_warm_settings_refuses_corrupt_json(self):
        with open(self.settings_file, "w", encoding="utf-8") as f:
            f.write("{broken json")
        with self.assertRaises(base.Fail):
            wc.save_warm_settings({"enabled": False})
        with open(self.settings_file, encoding="utf-8") as f:
            self.assertEqual(f.read(), "{broken json")

    def test_transcript_stats_skips_synthetic_ismeta_and_preserves_5m_ttl(self):
        log = os.path.join(self.tmp.name, "meta.jsonl")
        t0 = 1796000000.0
        make_jsonl(log, [
            user_line(t0, "Real ask"),
            assistant_line("m1", t0 + 1, cc=40000, cr=0, out=50, ttl="5m"),
            user_line(t0 + 200, wc.PING_MSG),
            {"type": "user", "isMeta": True, "timestamp": iso_at(t0 + 201), "message": {"role": "user", "content": "meta hook note"}},
            assistant_line("m2", t0 + 202, cc=0, cr=40050, out=10, ttl="5m"),
            {"type": "assistant", "timestamp": iso_at(t0 + 203), "message": {"id": "m3", "model": "<synthetic>", "usage": {"input_tokens": 0, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0, "output_tokens": 0}}},
        ])
        st = wc.transcript_stats(log)
        self.assertIsNotNone(st)
        self.assertEqual(st["ttl"], "5m")
        self.assertEqual(st["context_tokens"], 2 + 40050 + 10)
        self.assertAlmostEqual(st["last_real_api_ts"], t0 + 1, places=1)
        self.assertTrue(st["last_call"]["internal"])

    def test_handoff_aborts_clear_when_real_wake_arrives_and_preserves_running_waits(self):
        repo = os.path.join(self.tmp.name, "proj2")
        os.makedirs(repo, exist_ok=True)
        loc = store.locate(repo)
        log = os.path.join(self.tmp.name, "w2.jsonl")
        t0 = datetime.datetime(2026, 11, 30, 14, 0, 0).timestamp()
        make_jsonl(log, [
            user_line(t0, "Fix bug"),
            {**assistant_line("m1", t0 + 2, cc=2000, cr=120000, out=100),
             "message": {**assistant_line("m1", t0 + 2, cc=2000, cr=120000, out=100)["message"],
                         "content": [{"type": "text", "text": "Should I run the migration now?"}]}},
        ])
        with store.Store(loc) as s:
            slug = s.slug
            s.data["prefix"] = "PRJ"
            s.data["tasks"].append({
                "id": 1, "title": "Fix bug", "prompt": "Fix it", "state": "running",
                "space": "sp1", "mode": "here", "started": 1000,
                "agents": [{"address": "t8w", "agent": "claude", "session": "sid-run", "log": log}],
            })
            s.dirty = True

        term = {
            "address": "t8w", "state": "live", "turn": 3,
            "status": {"app": "claude-code", "state": "done"},
            "foreground": {"name": "claude", "pid": 6161},
            "labels": {"herdr.task": f"{slug}#1", "herdr.agent": "claude"},
        }
        seen_pending_on_disk = []

        def check_send(addr, msg, **kw):
            # Verify warm_handoff_pending is ALREADY flushed to disk BEFORE news_send runs!
            with store.Store(loc, write=False) as s:
                seen_pending_on_disk.append(bool(s.data["tasks"][0].get("warm_handoff_pending")))
            return True

        with mock.patch.object(wc, "hc_json", side_effect=lambda *a: {"terminals": []} if a[0] == "ls" else dict(term, turn=5)), \
             mock.patch.object(wc, "live_agents", return_value=[term]), \
             mock.patch.object(wc, "detail", return_value=term), \
             mock.patch.object(wc, "proc_table", return_value={}), \
             mock.patch.object(wc, "session_of", return_value=("sid-run", log)), \
             mock.patch.object(wc, "typing", return_value=False), \
             mock.patch.object(wc, "held_ask", return_value=None), \
             mock.patch.object(wc, "news_send", side_effect=check_send), \
             mock.patch("herdr_task.restart.active_run", return_value=False):
            t_ho = t0 + 52 * 60
            wc.warm_context_pass({}, now_ms=int(t_ho * 1000))
            self.assertEqual(seen_pending_on_disk, [True])

            # Real user message arrives concurrently while handoff ran!
            warm_path = os.path.join(self.ckpt_dir, "warm-sid-run.md")
            with open(warm_path, "w", encoding="utf-8") as f:
                f.write("Stale handoff content before user reply " + "x" * 60)
            with open(log, "a", encoding="utf-8") as f:
                f.write(json.dumps(user_line(t_ho + 1, wc.handoff_prompt(warm_path))) + "\n")
                f.write(json.dumps(assistant_line("m2", t_ho + 3, cc=300, cr=122000, out=150)) + "\n")
                f.write(json.dumps(user_line(t_ho + 4, "Yes, run the migration now")) + "\n")
                f.write(json.dumps(assistant_line("m3", t_ho + 8, cc=500, cr=122400, out=200)) + "\n")

            rep2 = {}
            wc.warm_context_pass(rep2, now_ms=int((t_ho + 15) * 1000))
            self.assertTrue(rep2["warm_handoffs_done"][0]["interrupted"])
            self.assertFalse(rep2["warm_handoffs_done"][0]["cleared"])
            self.assertFalse(os.path.exists(warm_path))
            with store.Store(loc, write=False) as s:
                self.assertNotIn("warm_handoff", s.data["tasks"][0])
                self.assertNotIn("warm_handoff_pending", s.data["tasks"][0])

    def test_launch_handoff_respects_use_warm_and_clear_includes_task_footer(self):
        repo = os.path.join(self.tmp.name, "proj3")
        os.makedirs(repo, exist_ok=True)
        loc = store.locate(repo)
        warm_path = os.path.join(self.ckpt_dir, "warm-sid-stale.md")
        with open(warm_path, "w", encoding="utf-8") as f:
            f.write("OLD STALE HANDOFF BODY " + "y" * 60)
        with store.Store(loc) as s:
            s.data["prefix"] = "FT"
            t = {
                "id": 1, "title": "Footer test", "prompt": "Do it", "state": "running",
                "space": "sp1", "mode": "here",
                "warm_handoff": {"path": warm_path, "session": "sid-stale"},
                "agents": [{"address": "t7w", "agent": "claude", "session": "sid-newer", "log": "/tmp/newer.jsonl"}],
            }
            s.data["tasks"].append(t)
            s.dirty = True
            # use_warm=False MUST NOT inject stale handoff
            txt_no_warm = launch.handoff(s, t, t["agents"][0], use_warm=False)
            self.assertNotIn("OLD STALE HANDOFF BODY", txt_no_warm)
            self.assertIn("/tmp/newer.jsonl", txt_no_warm)
            # use_warm=True DOES inject warm handoff
            txt_warm = launch.handoff(s, t, t["agents"][0], use_warm=True)
            self.assertIn("OLD STALE HANDOFF BODY", txt_warm)

        # Task footer includes herdr-task command and Settings block
        footer = wc._task_context_footer(repo, 1, "t7w")
        self.assertIn("FT-1", footer)
        self.assertIn("Settings:", footer)

        # _clear_and_arm_handoff returns False and removes .warm marker when sid doesn't change
        k_same = {"address": "t7w", "state": "live", "turn": 3, "status": {"app": "claude-code", "state": "done"}, "foreground": {"pid": 1}}
        with mock.patch.object(wc, "news_send", return_value=True), \
             mock.patch.object(wc, "hc_json", return_value=k_same), \
             mock.patch.object(wc, "session_of", return_value=("sid-same", "/tmp/x.jsonl")), \
             mock.patch.object(wc.time, "sleep"), \
             mock.patch.object(wc.time, "time", side_effect=[0.0, 1.0, 20.0]):
            ok, _, new_sid, _ = wc._clear_and_arm_handoff("t7w", warm_path, k_same, footer)
            self.assertFalse(ok)
            self.assertIsNone(new_sid)
            self.assertFalse(os.path.exists(os.path.join(self.ckpt_dir, "hc-t7w.warm")))
            with open(os.path.join(self.ckpt_dir, "hc-t7w.md"), encoding="utf-8") as f:
                self.assertIn("Settings:", f.read())

    def test_round2_agent_sync_start_again_stale_and_clear_local_commands(self):
        # 1) After /clear, t["agents"] updates to cleared_sid/cleared_log, and last_words ignores
        #    <local-command-caveat> + <command-name>/clear</command-name> so prev_waits survives.
        clear_log = os.path.join(self.tmp.name, "cleared.jsonl")
        t0 = 1796000000.0
        make_jsonl(clear_log, [
            {"type": "user", "isMeta": True, "timestamp": iso_at(t0),
             "message": {"role": "user", "content": "<local-command-caveat>caveat</local-command-caveat>"}},
            {"type": "user", "timestamp": iso_at(t0 + 1),
             "message": {"role": "user", "content": "<command-name>/clear</command-name>\n<command-message>clear</command-message>"}},
        ])
        task_cleared = {
            "id": 2, "state": "running",
            "warm_handoff": {"path": "/tmp/w.md", "session": "sid-old", "cleared_session": "sid-new", "prev_waits": "Need approval for deploy?"},
            "agents": [
                {"address": "t0", "agent": "claude", "session": "sid-ancient", "log": "/nonexistent.jsonl"},
                {"address": "t1", "agent": "claude", "session": "sid-new", "log": clear_log},
            ],
        }
        self.assertEqual(agents.last_words(task_cleared), "Need approval for deploy?")
        # Even when cleared agent's log is None, _effective_log doesn't fall back to earlier agent
        task_cleared["agents"][-1]["log"] = None
        self.assertEqual(agents.last_words(task_cleared), "Need approval for deploy?")

        # 2) start_again skips warm handoff if old session ran real turns AFTER wh["at"]
        repo = os.path.join(self.tmp.name, "proj4")
        os.makedirs(repo, exist_ok=True)
        loc = store.locate(repo)
        old_log = os.path.join(self.tmp.name, "old-woke.jsonl")
        warm_path = os.path.join(self.ckpt_dir, "warm-sid-old2.md")
        with open(warm_path, "w", encoding="utf-8") as f:
            f.write("Pre-wake handoff " + "z" * 60)
        make_jsonl(old_log, [
            user_line(t0 + 100, "Do more work after failed clear"),
            assistant_line("m9", t0 + 102, cc=500, cr=50000, out=80),
        ])
        with store.Store(loc) as s:
            s.data["prefix"] = "ST"
            t = {
                "id": 1, "title": "Stale check", "prompt": "Work", "state": "running",
                "space": "sp1", "mode": "here",
                "warm_handoff": {"path": warm_path, "session": "sid-old2", "cleared_session": None, "at": int(t0 * 1000)},
                "agents": [{"address": "t6w", "agent": "claude", "session": "sid-old2", "log": old_log}],
            }
            s.data["tasks"].append(t)
            s.dirty = True
            with mock.patch.object(commands, "launch", return_value={"address": "t6new"}) as mock_launch, \
                 mock.patch.object(commands, "parent_for", return_value=None), \
                 mock.patch.object(commands, "worker_argv", return_value=["claude"]):
                _, resumed = commands.start_again(s, t, "sp1")
                self.assertTrue(resumed)
                self.assertIsNotNone(mock_launch.call_args.kwargs.get("resume"))

        # 3) finalize_pending NEVER calls /clear when timed_out while still working/blocked,
        #    or when a real user message is already in JSONL before its assistant reply logs
        log_u = os.path.join(self.tmp.name, "user-arrived.jsonl")
        make_jsonl(log_u, [
            user_line(t0, "Old work"),
            assistant_line("m1", t0 + 1, cc=2000, cr=120000, out=100),
            user_line(t0 + 3000, wc.handoff_prompt(warm_path)),
            assistant_line("m2", t0 + 3005, cc=200, cr=122000, out=100),
            user_line(t0 + 3010, "Actually hold on, fix one more thing"),
        ])
        k_idle = {"address": "t6w", "state": "live", "turn": 2, "status": {"app": "claude-code", "state": "done"}, "foreground": {"name": "claude", "pid": 1}}
        state = {"sessions": {}, "quiet_read": {}, "pending": [{
            "kind": "handoff", "role": "worker", "address": "t6w", "space": "sp1", "task": "ST-1",
            "task_folder": repo, "task_id": 1, "session": "sid-old2", "log": log_u,
            "sent_at": int((t0 + 3000) * 1000), "pre_api_ts": t0 + 1, "pre_turn": 1,
            "context_before": 122100, "handoff_path": warm_path,
        }]}
        with mock.patch.object(wc, "hc_json", return_value=k_idle), \
             mock.patch.object(wc, "_clear_and_arm_handoff") as mock_clear:
            rep = {}
            wc.finalize_pending(state, rep, now_ms=int((t0 + 3015) * 1000))
            mock_clear.assert_not_called()
            self.assertTrue(rep["warm_handoffs_done"][0]["interrupted"])

        # 4) ping_coordinators does NOT purge state["sessions"] when hc_json returns None
        st_keep = {"sessions": {"t1": {"sid": "s1", "last_real_ts": t0}}, "quiet_read": {}, "pending": []}
        with mock.patch.object(wc, "hc_json", return_value=None), \
             mock.patch("herdr_task.restart.active_run", return_value=False):
            wc.ping_coordinators(wc.warm_settings(), st_keep, {}, now_ms=int(datetime.datetime(2026, 11, 30, 12, 0).timestamp() * 1000))
            self.assertIn("t1", st_keep["sessions"])

        # 5) Round 3: stale earlier-turn progress is NOT resurrected after /clear (prev_turn_began)
        task_stale_prog = {
            "id": 3, "state": "running",
            "progress": {"text": "Old stale status from turn 1", "set": int((t0 - 100) * 1000)},
            "warm_handoff": {"path": "/tmp/w.md", "session": "sid-old", "cleared_session": "sid-new",
                             "prev_waits": "Need approval?", "prev_turn_began": int(t0 * 1000)},
            "agents": [{"address": "t1", "agent": "claude", "session": "sid-new", "log": None}],
        }
        self.assertEqual(agents.turn_began(task_stale_prog), int(t0 * 1000))
        self.assertIsNone(agents.own_line(task_stale_prog))
        self.assertEqual(agents.last_words(task_stale_prog), "Need approval?")

        # 6) Round 3: _clear_and_arm_handoff uses expected_old_sid when session_of returns None transiently
        k_same = {"address": "t7w", "state": "live", "turn": 3, "status": {"app": "claude-code", "state": "done"}, "foreground": {"pid": 1}}
        with mock.patch.object(wc, "news_send", return_value=True), \
             mock.patch.object(wc, "hc_json", return_value=k_same), \
             mock.patch.object(wc, "session_of", side_effect=[(None, None), ("sid-old2", "/tmp/x.jsonl")]), \
             mock.patch.object(wc.time, "sleep"), \
             mock.patch.object(wc.time, "time", side_effect=[0.0, 1.0, 20.0]):
            ok, _, new_sid, _ = wc._clear_and_arm_handoff("t7w", warm_path, k_same, expected_old_sid="sid-old2")
            self.assertFalse(ok)
            self.assertIsNone(new_sid)

    def test_ping_only_when_space_has_task_in_progress(self):
        log = os.path.join(self.tmp.name, "coord_gate.jsonl")
        t0 = datetime.datetime(2026, 11, 30, 12, 0, 0).timestamp()
        make_jsonl(log, [user_line(t0, "Hi"), assistant_line("m1", t0 + 5, cc=1000, cr=60000, out=50)])
        term = {
            "address": "t9g", "state": "live", "turn": 5,
            "cwd": "/tmp/sp_idle",
            "status": {"app": "claude-code", "state": "done"},
            "foreground": {"name": "claude", "pid": 4242},
            "labels": {"herdr.role": "coordinator", "herdr.space": "sp_idle"},
        }
        # Only inactive task states: todo, queued, done, on_hold, restart_paused, ready (not merging)
        self._write_store("sp_idle", "/tmp/sp_idle", [
            {"id": 1, "state": "todo", "space": "sp_idle"},
            {"id": 2, "state": "queued", "space": "sp_idle"},
            {"id": 3, "state": "done", "space": "sp_idle"},
            {"id": 4, "state": "running", "on_hold": True, "space": "sp_idle"},
            {"id": 5, "state": "running", "restart_paused": True, "space": "sp_idle"},
            {"id": 6, "state": "ready", "space": "sp_idle"},
            {"id": 7, "state": "running", "space": "other_space"},
        ])
        sent = []
        with mock.patch.object(wc, "hc_json", side_effect=lambda *a: {"terminals": [term]} if a[0] == "ls" else term), \
             mock.patch.object(wc, "detail", return_value=term), \
             mock.patch.object(wc, "session_of", return_value=("sid-g", log)), \
             mock.patch.object(wc, "typing", return_value=False), \
             mock.patch.object(wc, "held_ask", return_value=None), \
             mock.patch.object(wc, "news_send", side_effect=lambda a, m, **kw: sent.append((a, m)) or True), \
             mock.patch("herdr_task.restart.active_run", return_value=False):
            wc.warm_context_pass({}, now_ms=int((t0 + 56 * 60) * 1000))
            self.assertEqual(sent, [])

            # Now add a merging task (ready + merge_requested) -> ping fires!
            self._write_store("sp_idle", "/tmp/sp_idle", [
                {"id": 6, "state": "ready", "merge_requested": True, "space": "sp_idle"},
            ])
            rep = {}
            wc.warm_context_pass(rep, now_ms=int((t0 + 57 * 60) * 1000))
            self.assertEqual(len(sent), 1)
            self.assertEqual(sent[0][0], "t9g")

    def test_sleep_coordinators_cold_idle_sleeps_and_wakes(self):
        log = os.path.join(self.tmp.name, "coord_sleep.jsonl")
        t0 = datetime.datetime(2026, 11, 30, 12, 0, 0).timestamp()
        make_jsonl(log, [user_line(t0, "Hi"), assistant_line("m1", t0 + 5, cc=1000, cr=60000, out=50)])
        term = {
            "address": "t9s", "state": "live", "turn": 5,
            "status": {"app": "claude-code", "state": "done"},
            "foreground": {"name": "claude", "pid": 4242},
            "labels": {"herdr.role": "coordinator", "herdr.space": "sp_sleep", "herdr.deafen.guard": "1", "herdr.asleep": "0"},
        }
        actions = []
        status_resp = {"deafened": False, "asleep": False, "held": 0}
        def fake_ctl(addr, action, text=None, timeout=15):
            actions.append((addr, action))
            if action == "status":
                return dict(status_resp)
            if action == "sleep":
                term["labels"]["herdr.asleep"] = "1"
                return {"deafened": False, "asleep": True, "held": 0}
            if action == "wake":
                term["labels"]["herdr.asleep"] = "0"
                return {"deafened": False, "asleep": False, "held": 0}
            return {}

        with mock.patch.object(wc, "hc_json", side_effect=lambda *a: {"terminals": [term]} if a[0] == "ls" else term), \
             mock.patch.object(wc, "detail", return_value=term), \
             mock.patch.object(wc, "session_of", return_value=("sid-s", log)), \
             mock.patch.object(wc, "deafen_ctl", side_effect=fake_ctl), \
             mock.patch("herdr_task.restart.active_run", return_value=False):
            # 1) Warm + idle (30m < 60m TTL): stays awake
            rep = {}
            wc.sleep_coordinators(wc.warm_settings(), {}, rep, now_ms=int((t0 + 30 * 60) * 1000))
            self.assertEqual(actions, [])

            # 2) Cold (65m >= 60m TTL) + busy (running task): stays awake
            self._write_store("sp_sleep", "/tmp/sp_sleep", [{"id": 1, "state": "running", "space": "sp_sleep"}])
            wc.sleep_coordinators(wc.warm_settings(), {}, {}, now_ms=int((t0 + 65 * 60) * 1000))
            self.assertEqual(actions, [])

            # 3) Cold + idle (task done): goes to sleep!
            self._write_store("sp_sleep", "/tmp/sp_sleep", [{"id": 1, "state": "done", "space": "sp_sleep"}])
            rep = {}
            wc.sleep_coordinators(wc.warm_settings(), {}, rep, now_ms=int((t0 + 65 * 60) * 1000))
            self.assertIn(("t9s", "sleep"), actions)
            self.assertEqual(len(rep["coordinators_slept"]), 1)

            # 4) Task starts while asleep -> wakes!
            actions.clear()
            self._write_store("sp_sleep", "/tmp/sp_sleep", [{"id": 2, "state": "running", "space": "sp_sleep"}])
            rep = {}
            wc.sleep_coordinators(wc.warm_settings(), {}, rep, now_ms=int((t0 + 66 * 60) * 1000))
            self.assertEqual(actions, [("t9s", "wake")])
            self.assertEqual(rep["coordinators_woken"][0]["why"], "busy")

            # 5) Freshly woken (within WAKE_GRACE_SEC): does NOT immediately re-sleep before new API call logs
            actions.clear()
            self._write_store("sp_sleep", "/tmp/sp_sleep", [{"id": 2, "state": "done", "space": "sp_sleep"}])
            status_resp["woke_at"] = t0 + 66 * 60
            wc.sleep_coordinators(wc.warm_settings(), {}, {}, now_ms=int((t0 + 66 * 60 + 20) * 1000))
            self.assertEqual(actions, [("t9s", "status")])

    def test_news_send_holds_asleep_and_autopilot_checks_wake(self):
        from herdr_task import autopilot, news
        asleep_term = {
            "address": "t9a", "state": "live", "turn": 4,
            "status": {"app": "claude-code", "state": "done"},
            "foreground": {"name": "claude", "pid": 1234},
            "labels": {"herdr.role": "coordinator", "herdr.asleep": "1", "herdr.deafen.guard": "1"},
        }
        # news_send holds when asleep without calling hc send
        with mock.patch.object(news, "hc_json", return_value=asleep_term), \
             mock.patch.object(news, "deafen_ctl", return_value={"deafened": False, "asleep": True, "held": 1}) as mock_ctl, \
             mock.patch.object(news.subprocess, "run") as mock_run:
            self.assertTrue(news.news_send("t9a", "<herdr-news>hi</herdr-news>"))
            mock_ctl.assert_called_once()
            mock_run.assert_not_called()

        # autopilot.deliver retries if wake_coordinator fails (does not mark delivered)
        a = {"pending": {"reasons": ["time"], "at": wc.now()}, "wakes": []}
        with mock.patch("herdr_task.restart.active_run", return_value=False), \
             mock.patch.object(autopilot, "coordinator_in", return_value="t9a"), \
             mock.patch.object(autopilot, "hc_json", return_value=asleep_term), \
             mock.patch.object(autopilot, "typing", return_value=False), \
             mock.patch.object(autopilot, "wake_coordinator", return_value=False) as mock_wake, \
             mock.patch.object(autopilot, "news_send") as mock_ns:
            self.assertIsNone(autopilot.deliver("sp_a", a))
            mock_wake.assert_called_once_with("t9a")
            mock_ns.assert_not_called()
            self.assertIn("pending", a)
            self.assertNotIn("inflight", a)


if __name__ == "__main__":
    unittest.main()
