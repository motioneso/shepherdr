"""ben/deploy/shepherdr-deploy: layouts (creates, edits, deletes, active choice) coming back into
the fork, live blocks kept, conflicts, and the server drift guard. Uses throwaway git repos only;
nothing reaches a machine and no card is posted."""
import ast
import base64
import importlib.machinery
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True


def load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, path)
    spec = importlib.util.spec_from_loader(name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


deploy = load("shepherdr_deploy_under_test", os.path.join(ROOT, "ben", "deploy", "shepherdr-deploy"))
ben_install = load("ben_install_under_test", os.path.join(ROOT, "bin", "ben-install"))

PATH = "ben/layouts/shepherdr-here.json"
CHOICE_PATH = "ben/layout.json"


def layout(panel, term=None):
    return json.dumps({"type": "column", "children": [
        {"id": "tasks-thread-term", "type": "block", "content": term},
        {"id": "side", "type": "block", "content": {"mod": panel}}]}, indent=2).encode()


def look(text=None, mtime=0, extra=None, choice=None, choice_mtime=0, choice_bad=False):
    lays = {}
    if text is not None:
        lays["shepherdr-here.json"] = {"text": base64.b64encode(text).decode(), "mtime": mtime}
    if extra:
        for name, (b, mt) in extra.items():
            lays[name] = {"text": base64.b64encode(b).decode(), "mtime": mt}
    out = {"layouts": lays}
    if choice is not None or choice_bad:
        out["layout_choice"] = {"name": choice, "mtime": choice_mtime, "live": False, "bad": choice_bad}
    return out


def sh(*args, cwd):
    return subprocess.run(args, cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


class Layouts(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="shepherdr-deploy-")
        self.repo = os.path.join(self.dir, "repo")
        os.makedirs(os.path.join(self.repo, "ben", "layouts"))
        sh("git", "init", "-q", "-b", "main", cwd=self.repo)
        sh("git", "config", "user.email", "t@example.invalid", cwd=self.repo)
        sh("git", "config", "user.name", "t", cwd=self.repo)
        with open(os.path.join(self.repo, PATH), "wb") as f:
            f.write(layout("tasks", {"agent": "focused"}))
        with open(os.path.join(self.repo, CHOICE_PATH), "w") as f:
            json.dump({"layout": "shepherdr-here"}, f)
        sh("git", "add", ".", cwd=self.repo)
        sh("git", "commit", "-q", "-m", "start", cwd=self.repo)
        self.c = {"repo": self.repo, "branch": "main"}
        self.cards = []
        self.patches = [mock.patch.object(deploy, "CONF", os.path.join(self.dir, "conf")),
                        mock.patch.object(deploy, "card", lambda st, key, title, body: self.cards.append(key)),
                        mock.patch.object(deploy, "say", lambda *a: None)]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()
        shutil.rmtree(self.dir, ignore_errors=True)

    def fork(self, path=PATH):
        return json.loads(sh("git", "show", f"main:{path}", cwd=self.repo))

    def commits(self):
        return int(sh("git", "rev-list", "--count", "main", cwd=self.repo))

    def test_first_look_is_a_starting_point(self):
        st = {}
        made, _ = deploy.layouts_back(self.c, st, {"abl10": look(layout("old"))}, ROOT)
        self.assertEqual(made, [])
        self.assertEqual(self.commits(), 1, "a never-seen layout went into the fork")
        self.assertIsNotNone(st["machines"]["abl10"]["layouts"]["shepherdr-here.json"])

    def test_changed_after_seen_goes_into_the_fork_keeping_fork_live_blocks(self):
        st = {}
        deploy.layouts_back(self.c, st, {"abl10": look(layout("tasks", {"agent": "x"}))}, ROOT)
        made, _ = deploy.layouts_back(self.c, st, {"abl10": look(layout("inbox", {"agent": "other"}))}, ROOT)
        self.assertEqual(made, ["shepherdr-here.json from abl10"])
        tree = self.fork()
        self.assertEqual(tree["children"][1]["content"], {"mod": "inbox"})
        self.assertEqual(tree["children"][0]["content"], {"agent": "focused"}, "a machine's view state went into the fork")
        again, _ = deploy.layouts_back(self.c, st, {"abl10": look(layout("inbox", {"agent": "third"}))}, ROOT)
        self.assertEqual(again, [], "the same layout bounced back a second time")
        self.assertEqual(self.commits(), 2)

    def test_view_state_only_is_no_change(self):
        st = {}
        deploy.layouts_back(self.c, st, {"m": look(layout("tasks"))}, ROOT)
        self.assertEqual(deploy.layouts_back(self.c, st, {"m": look(layout("tasks", {"agent": "y"}))}, ROOT), ([], []))
        self.assertEqual(self.commits(), 1)

    def test_two_machines_newest_wins_other_kept(self):
        st = {}
        deploy.layouts_back(self.c, st, {"a": look(layout("tasks")), "b": look(layout("tasks"))}, ROOT)
        now = time.time()
        made, _ = deploy.layouts_back(self.c, st, {"a": look(layout("older"), now - 60), "b": look(layout("newer"), now)}, ROOT)
        self.assertEqual(made, ["shepherdr-here.json from b"])
        self.assertEqual(self.fork()["children"][1]["content"], {"mod": "newer"})
        self.assertEqual(self.cards, ["conflict:shepherdr-here.json"])
        kept = os.listdir(os.path.join(deploy.CONF, "conflicts"))
        self.assertEqual(len(kept), 1)
        self.assertEqual(os.listdir(os.path.join(deploy.CONF, "conflicts", kept[0])), ["a-shepherdr-here.json"])

    def test_dirty_checkout_refuses_keeps_it_unseen_and_stops_the_install(self):
        st = {}
        deploy.layouts_back(self.c, st, {"m": look(layout("tasks"))}, ROOT)
        with open(os.path.join(self.repo, PATH), "ab") as f:
            f.write(b"\n")
        self.assertEqual(deploy.layouts_back(self.c, st, {"m": look(layout("inbox"))}, ROOT), ([], ["shepherdr-here.json"]))
        self.assertEqual(self.cards, ["layout:shepherdr-here.json"])
        self.assertEqual(self.commits(), 1)
        sh("git", "checkout", "--", PATH, cwd=self.repo)
        made, stuck = deploy.layouts_back(self.c, st, {"m": look(layout("inbox"))}, ROOT)
        self.assertEqual((made, stuck), (["shepherdr-here.json from m"], []), "the change was dropped after a failed commit")

    def sent(self, st, *machines):
        """As install_on records: each machine got the fork's layout as it is now."""
        for m in machines:
            st["machines"][m]["sent"] = {"shepherdr-here.json": deploy.norm(ROOT, layout("tasks"))}

    def agent_commit(self, panel):
        with open(os.path.join(self.repo, PATH), "wb") as f:
            f.write(layout(panel, {"agent": "focused"}))
        sh("git", "commit", "-q", "-am", "agent edit", cwd=self.repo)

    def test_fork_changed_since_sent_and_newer_wins_over_a_machine(self):
        st = {}
        deploy.layouts_back(self.c, st, {"m": look(layout("tasks"))}, ROOT)
        self.sent(st, "m")
        self.agent_commit("agent")
        made, _ = deploy.layouts_back(self.c, st, {"m": look(layout("machine"), time.time() - 3600)}, ROOT)
        self.assertEqual(made, [])
        self.assertEqual(self.fork()["children"][1]["content"], {"mod": "agent"}, "a stale machine copy beat the agent's commit")
        self.assertEqual(self.cards, ["conflict:shepherdr-here.json"])

    def test_machine_newer_than_the_forks_change_wins_and_the_fork_copy_is_kept(self):
        st = {}
        deploy.layouts_back(self.c, st, {"m": look(layout("tasks"))}, ROOT)
        self.sent(st, "m")
        self.agent_commit("agent")
        made, _ = deploy.layouts_back(self.c, st, {"m": look(layout("machine"), time.time() + 60)}, ROOT)
        self.assertEqual(made, ["shepherdr-here.json from m"])
        keep = os.path.join(deploy.CONF, "conflicts")
        self.assertEqual(os.listdir(os.path.join(keep, os.listdir(keep)[0])), ["fork-shepherdr-here.json"])

    def test_a_layout_that_keeps_changing_stops_going_into_the_fork(self):
        st = {}
        deploy.layouts_back(self.c, st, {"m": look(layout("tasks"))}, ROOT)
        for i in range(deploy.LOOP_MAX):
            made, _ = deploy.layouts_back(self.c, st, {"m": look(layout(f"v{i}"))}, ROOT)
            self.assertEqual(len(made), 1)
        made, stuck = deploy.layouts_back(self.c, st, {"m": look(layout("again"))}, ROOT)
        self.assertEqual((made, stuck), ([], []))
        self.assertEqual(self.commits(), 1 + deploy.LOOP_MAX)
        self.assertIn("loop:shepherdr-here.json", self.cards)

    def test_a_half_written_copy_is_skipped_and_holds_the_install(self):
        st = {}
        deploy.layouts_back(self.c, st, {"m": look(layout("tasks"))}, ROOT)
        half = layout("inbox")[:40]
        self.assertEqual(deploy.layouts_back(self.c, st, {"m": look(half, time.time())}, ROOT), ([], ["shepherdr-here.json"]))
        self.assertEqual(self.commits(), 1, "a half-written layout went into the fork")
        self.assertEqual(self.cards, [], "one half-written read is no problem yet")
        deploy.layouts_back(self.c, st, {"m": look(half, time.time())}, ROOT)
        self.assertEqual(self.cards, ["bad:m:shepherdr-here.json"])
        made, stuck = deploy.layouts_back(self.c, st, {"m": look(layout("inbox"))}, ROOT)
        self.assertEqual((made, stuck), (["shepherdr-here.json from m"], []))
        self.assertNotIn("bad:m:shepherdr-here.json", st["cards"])

    def test_a_stuck_conflict_saves_its_copies_once(self):
        st = {}
        deploy.layouts_back(self.c, st, {"a": look(layout("tasks")), "b": look(layout("tasks"))}, ROOT)
        with open(os.path.join(self.repo, PATH), "ab") as f:
            f.write(b"\n")
        now = time.time()
        both = {"a": look(layout("older"), now - 60), "b": look(layout("newer"), now)}
        for _ in range(2):
            self.assertEqual(deploy.layouts_back(self.c, st, both, ROOT), ([], ["shepherdr-here.json"]))
        self.assertFalse(os.path.exists(os.path.join(deploy.CONF, "conflicts")), "a retry saved the copies again")
        self.assertEqual(self.cards, ["layout:shepherdr-here.json"] * 2)

    def test_a_failed_commit_leaves_the_checkout_clean(self):
        st = {}
        deploy.layouts_back(self.c, st, {"m": look(layout("tasks"))}, ROOT)
        hook = os.path.join(self.repo, ".git", "hooks", "pre-commit")
        with open(hook, "w") as f:
            f.write("#!/bin/sh\nexit 1\n")
        os.chmod(hook, 0o755)
        self.assertEqual(deploy.layouts_back(self.c, st, {"m": look(layout("inbox"))}, ROOT), ([], ["shepherdr-here.json"]))
        self.assertEqual(sh("git", "status", "--porcelain", cwd=self.repo), "", "a failed commit left the layout changed")
        os.remove(hook)
        made, _ = deploy.layouts_back(self.c, st, {"m": look(layout("inbox"))}, ROOT)
        self.assertEqual(made, ["shepherdr-here.json from m"])

    def test_commit_without_a_checkout(self):
        bare = os.path.join(self.dir, "bare.git")
        sh("git", "clone", "-q", "--bare", self.repo, bare, cwd=self.dir)
        c = {"repo": bare, "branch": "main"}
        st = {}
        deploy.layouts_back(c, st, {"m": look(layout("tasks"))}, ROOT)
        self.assertEqual(deploy.layouts_back(c, st, {"m": look(layout("inbox"))}, ROOT), (["shepherdr-here.json from m"], []))
        self.assertEqual(json.loads(sh("git", "show", f"main:{PATH}", cwd=bare))["children"][1]["content"], {"mod": "inbox"})
        self.assertEqual(sh("git", "status", "--porcelain", cwd=self.repo), "")

    def test_new_layout_created_on_machine_syncs_and_blanks_live_blocks(self):
        st = {}
        deploy.layouts_back(self.c, st, {"a": look(layout("tasks")), "b": look(layout("tasks"))}, ROOT)
        new_lay = layout("custom", {"terminal": "xbmx-1/t99"})
        made, stuck = deploy.layouts_back(
            self.c, st,
            {"a": look(layout("tasks"), extra={"throwaway.json": (new_lay, time.time())}), "b": look(layout("tasks"))},
            ROOT,
        )
        self.assertEqual((made, stuck), (["throwaway.json from a"], []))
        tree = self.fork("ben/layouts/throwaway.json")
        self.assertEqual(tree["children"][1]["content"], {"mod": "custom"})
        self.assertEqual(tree["children"][0]["content"], {"agent": "focused"}, "machine live block leaked into fork")
        # Machine b is detected as missing throwaway.json by layout_diffs.
        diffs = deploy.layout_diffs(self.repo, deploy.tip(self.c), ROOT, look(layout("tasks"), choice="shepherdr-here"), st["machines"]["b"])
        self.assertIn(".config/herdr-app/layouts/throwaway.json (missing)", diffs)

    def test_new_layout_created_on_both_machines_newest_wins(self):
        st = {}
        deploy.layouts_back(self.c, st, {"a": look(layout("tasks")), "b": look(layout("tasks"))}, ROOT)
        now = time.time()
        made, stuck = deploy.layouts_back(
            self.c, st,
            {"a": look(layout("tasks"), extra={"both.json": (layout("from-a"), now - 30)}),
             "b": look(layout("tasks"), extra={"both.json": (layout("from-b"), now)})},
            ROOT,
        )
        self.assertEqual((made, stuck), (["both.json from b"], []))
        self.assertEqual(self.fork("ben/layouts/both.json")["children"][1]["content"], {"mod": "from-b"})
        self.assertEqual(self.cards, ["conflict:both.json"])

    def test_layout_deleted_on_one_machine_removed_from_fork_and_not_readded_by_offline(self):
        st = {}
        throw = layout("temp")
        deploy.layouts_back(self.c, st, {"a": look(layout("tasks"), extra={"temp.json": (throw, 10)}),
                                         "b": look(layout("tasks"))}, ROOT)
        # Simulate both machines having received temp.json.
        h = deploy.norm(ROOT, throw)
        st["machines"]["a"]["sent"]["temp.json"] = h
        st["machines"]["a"]["layouts"]["temp.json"] = h
        st["machines"]["b"]["sent"] = {"shepherdr-here.json": deploy.norm(ROOT, layout("tasks")), "temp.json": h}
        st["machines"]["b"]["layouts"]["temp.json"] = h
        # Machine a deletes temp.json while b is offline.
        made, stuck = deploy.layouts_back(self.c, st, {"a": look(layout("tasks"))}, ROOT)
        self.assertEqual((made, stuck), (["remove temp.json (deleted on a)"], []))
        self.assertNotIn("temp.json", deploy.fork_layouts(self.repo, deploy.tip(self.c)))
        # Machine b comes back online still holding unchanged temp.json: must NOT re-add it.
        made2, stuck2 = deploy.layouts_back(self.c, st, {"a": look(layout("tasks")),
                                                         "b": look(layout("tasks"), extra={"temp.json": (throw, 10)})}, ROOT)
        self.assertEqual((made2, stuck2), ([], []))
        self.assertNotIn("temp.json", deploy.fork_layouts(self.repo, deploy.tip(self.c)))
        diffs = deploy.layout_diffs(self.repo, deploy.tip(self.c), ROOT,
                                    look(layout("tasks"), extra={"temp.json": (throw, 10)}, choice="shepherdr-here"),
                                    st["machines"]["b"])
        self.assertIn(".config/herdr-app/layouts/temp.json (removed in fork)", diffs)

    def test_edit_beats_delete_online_and_offline(self):
        st = {}
        throw = layout("temp")
        deploy.layouts_back(self.c, st, {"a": look(layout("tasks"), extra={"temp.json": (throw, 10)}),
                                         "b": look(layout("tasks"))}, ROOT)
        h = deploy.norm(ROOT, throw)
        for m in ("a", "b"):
            st["machines"][m].setdefault("sent", {})["temp.json"] = h
            st["machines"][m].setdefault("layouts", {})["temp.json"] = h
        # Online: a deletes temp.json, b edits temp.json -> b's edit wins.
        made, stuck = deploy.layouts_back(self.c, st, {"a": look(layout("tasks")),
                                                       "b": look(layout("tasks"), extra={"temp.json": (layout("edited"), 20)})}, ROOT)
        self.assertEqual((made, stuck), (["temp.json from b"], []))
        self.assertEqual(self.fork("ben/layouts/temp.json")["children"][1]["content"], {"mod": "edited"})
        self.assertEqual(self.cards, ["conflict:temp.json"])
        # Offline: fork removes temp.json (a deleted it), then offline b edits it -> b's edit beats delete.
        self.cards.clear()
        st["layout_commits"].pop("temp.json", None)
        h2 = deploy.norm(ROOT, layout("edited"))
        st["machines"]["a"]["sent"]["temp.json"] = h2
        st["machines"]["a"]["layouts"]["temp.json"] = h2
        st["machines"]["b"]["sent"]["temp.json"] = h2
        st["machines"]["b"]["layouts"]["temp.json"] = h2
        deploy.layouts_back(self.c, st, {"a": look(layout("tasks"))}, ROOT)
        self.assertNotIn("temp.json", deploy.fork_layouts(self.repo, deploy.tip(self.c)))
        made2, stuck2 = deploy.layouts_back(self.c, st, {"b": look(layout("tasks"), extra={"temp.json": (layout("b-edit"), 30)})}, ROOT)
        self.assertEqual((made2, stuck2), (["temp.json from b"], []))
        self.assertEqual(self.fork("ben/layouts/temp.json")["children"][1]["content"], {"mod": "b-edit"})
        self.assertEqual(self.cards, ["conflict:temp.json"])

    def test_missing_live_mod_triggers_layout_sync(self):
        lk = look(layout("tasks"), choice="shepherdr-here")
        lk["layouts"]["shepherdr-here.json"]["missing_live"] = ["art-xbmx-1-stale"]
        diffs = deploy.layout_diffs(self.repo, deploy.tip(self.c), ROOT, lk)
        self.assertEqual(diffs, [".config/herdr-app/layouts/shepherdr-here.json (missing mod: art-xbmx-1-stale)"])

    def test_refuses_to_delete_active_layout_or_core_layout(self):
        # Add layouts/shepherdr.json to repo.
        os.makedirs(os.path.join(self.repo, "layouts"), exist_ok=True)
        with open(os.path.join(self.repo, "layouts", "shepherdr.json"), "wb") as f:
            f.write(layout("core"))
        sh("git", "add", "layouts/shepherdr.json", cwd=self.repo)
        sh("git", "commit", "-q", "-m", "add core layout", cwd=self.repo)
        st = {}
        deploy.layouts_back(self.c, st, {"a": look(layout("tasks"), extra={"shepherdr.json": (layout("core"), 10)}, choice="shepherdr-here")}, ROOT)
        # Machine a deletes both shepherdr-here.json (active!) and shepherdr.json (core!).
        made, stuck = deploy.layouts_back(self.c, st, {"a": look(None, choice="shepherdr-here")}, ROOT)
        self.assertEqual((made, stuck), ([], []))
        fl = deploy.fork_layouts(self.repo, deploy.tip(self.c))
        self.assertIn("shepherdr-here.json", fl)
        self.assertIn("shepherdr.json", fl)
        self.assertIn("delete-active:shepherdr-here.json", self.cards)

    def test_layout_choice_sync_create_switch_delete_and_conflict(self):
        st = {}
        # First look is a starting point (machine a on "main" doesn't overwrite fork's "shepherdr-here").
        made, stuck = deploy.layouts_back(self.c, st, {"a": look(layout("tasks"), choice="main"),
                                                       "b": look(layout("tasks"), choice="shepherdr-here")}, ROOT)
        self.assertEqual((made, stuck), ([], []))
        self.assertEqual(deploy.fork_choice(self.repo, deploy.tip(self.c)), "shepherdr-here")
        # Machine b switches to a brand-new layout "scratch" in the same run (Phase 1 creates -> Phase 2 switches).
        made, stuck = deploy.layouts_back(
            self.c, st,
            {"a": look(layout("tasks"), choice="main"),
             "b": look(layout("tasks"), extra={"scratch.json": (layout("s"), 50)}, choice="scratch", choice_mtime=50)},
            ROOT,
        )
        self.assertEqual(stuck, [])
        self.assertEqual(made, ["scratch.json from b", "active layout scratch from b"])
        self.assertEqual(deploy.fork_choice(self.repo, deploy.tip(self.c)), "scratch")
        # Machine b switches back to "shepherdr-here" AND deletes scratch.json in the same run (Phase 2 -> Phase 3).
        sh_h = deploy.norm(ROOT, layout("s"))
        st["machines"]["b"].setdefault("sent", {})["scratch.json"] = sh_h
        st["machines"]["b"]["sent_choice"] = "scratch"
        made, stuck = deploy.layouts_back(
            self.c, st,
            {"b": look(layout("tasks"), choice="shepherdr-here", choice_mtime=60)},
            ROOT,
        )
        self.assertEqual(stuck, [])
        self.assertEqual(made, ["active layout shepherdr-here from b", "remove scratch.json (deleted on b)"])
        self.assertEqual(deploy.fork_choice(self.repo, deploy.tip(self.c)), "shepherdr-here")
        self.assertNotIn("scratch.json", deploy.fork_layouts(self.repo, deploy.tip(self.c)))
        # Both machines switch active layout before syncing: fork's current choice stays (no shared.json
        # mtime bias), both conflicting choices are saved in conflicts/, and coordinator is alerted.
        st["machines"]["a"]["layout_choice"] = "shepherdr-here"
        st["machines"]["a"]["sent_choice"] = "shepherdr-here"
        st["machines"]["b"]["layout_choice"] = "shepherdr-here"
        st["machines"]["b"]["sent_choice"] = "shepherdr-here"
        now = time.time()
        made, stuck = deploy.layouts_back(
            self.c, st,
            {"a": look(layout("tasks"), choice="main", choice_mtime=now - 20),
             "b": look(layout("tasks"), choice="win98", choice_mtime=now)},
            ROOT,
        )
        self.assertEqual((made, stuck), ([], []))
        self.assertEqual(deploy.fork_choice(self.repo, deploy.tip(self.c)), "shepherdr-here")
        self.assertIn("conflict:layout_choice", self.cards)
        cdirs = os.listdir(os.path.join(deploy.CONF, "conflicts"))
        choice_files = [os.path.join(deploy.CONF, "conflicts", d, "layout-choice.json") for d in cdirs
                        if os.path.isfile(os.path.join(deploy.CONF, "conflicts", d, "layout-choice.json"))]
        self.assertTrue(choice_files)
        with open(choice_files[0], encoding="utf-8") as fh:
            conflict_doc = json.load(fh)
        self.assertEqual(conflict_doc["winner"], {"side": "fork", "layout": "shepherdr-here"})
        self.assertEqual(conflict_doc["lost"], [{"side": "a", "layout": "main"}, {"side": "b", "layout": "win98"}])

    def test_skipped_missing_choice_is_not_recorded_as_seen(self):
        st = {}
        deploy.layouts_back(self.c, st, {"a": look(layout("tasks"), choice="shepherdr-here")}, ROOT)
        made, stuck = deploy.layouts_back(self.c, st, {"a": look(layout("tasks"), choice="ghost")}, ROOT)
        self.assertEqual((made, stuck), ([], []))
        self.assertEqual(st["machines"]["a"]["layout_choice"], "shepherdr-here",
                         "a skipped choice must not overwrite seen")
        self.assertIn("choice-missing:a:ghost", self.cards)

    def test_unreadable_layouts_dir_never_triggers_deletes(self):
        st = {}
        throw = layout("temp")
        deploy.layouts_back(self.c, st, {"a": look(layout("tasks"), extra={"temp.json": (throw, 10)})}, ROOT)
        lk = look(layout("tasks"))
        lk["layouts_ok"] = False
        made, stuck = deploy.layouts_back(self.c, st, {"a": lk}, ROOT)
        self.assertEqual((made, stuck), ([], []))
        self.assertIn("temp.json", deploy.fork_layouts(self.repo, deploy.tip(self.c)))
        self.assertIn("temp.json", st["machines"]["a"]["layouts"])

    def test_corrupt_shared_json_holds_install_and_cards_on_second_run(self):
        st = {}
        deploy.layouts_back(self.c, st, {"m": look(layout("tasks"), choice="shepherdr-here")}, ROOT)
        self.assertEqual(deploy.layouts_back(self.c, st, {"m": look(layout("tasks"), choice_bad=True)}, ROOT),
                         ([], ["layout_choice"]))
        self.assertEqual(self.cards, [])
        deploy.layouts_back(self.c, st, {"m": look(layout("tasks"), choice_bad=True)}, ROOT)
        self.assertEqual(self.cards, ["bad:m:layout_choice"])

    def test_herdr_shipped_and_backups_never_sync(self):
        for bad in ("main.json", "terminals.json", "win98.json", "shepherdr-here.json.bak-1106", ".hidden.json", "../evil.json"):
            self.assertFalse(deploy.is_syncable_layout(bad), bad)
        for good in ("shepherdr.json", "shepherdr-here.json", "ranger-board.json", "gene53-test.json"):
            self.assertTrue(deploy.is_syncable_layout(good), good)


class LiveSwitch(unittest.TestCase):
    def test_ben_install_calls_herdr_app_layout_switch_when_running(self):
        d = tempfile.mkdtemp(prefix="ben-install-live-")
        try:
            app = os.path.join(d, ".config", "herdr-app")
            os.makedirs(os.path.join(app, "layouts"))
            with open(os.path.join(app, "layouts", "shepherdr-here.json"), "w") as f:
                json.dump({"id": "root", "type": "row", "children": []}, f)
            with open(os.path.join(app, "shared.json"), "w") as f:
                json.dump({"layout": "shepherdr", "sidebar.width": 200}, f)
            src_choice = os.path.join(d, "layout.json")
            with open(src_choice, "w") as f:
                json.dump({"layout": "shepherdr-here"}, f)
            calls = []
            def fake_run(argv, **k):
                calls.append(argv)
                if argv[1] == "status":
                    return subprocess.CompletedProcess(argv, 0, stdout=json.dumps({"layout": "shepherdr"}), stderr="")
                return subprocess.CompletedProcess(argv, 0, stdout="", stderr="")
            log = []
            with mock.patch.object(ben_install, "find_herdr_app", lambda: "/usr/bin/herdr-app"), \
                 mock.patch.object(ben_install.subprocess, "run", fake_run):
                got = ben_install.apply_layout_choice(src_choice, app, "20261130-130000", True, True, False, log)
            self.assertEqual(got, "shepherdr-here")
            self.assertEqual(calls[1], ["/usr/bin/herdr-app", "do", "layout.switch", '{"name": "shepherdr-here"}'])
            self.assertTrue(os.path.isfile(os.path.join(app, ".shepherdr-backup", "20261130-130000-ben", "shared.json")))
        finally:
            shutil.rmtree(d, ignore_errors=True)

    def test_ben_install_warns_instead_of_exiting_on_missing_chosen_layout(self):
        d = tempfile.mkdtemp(prefix="ben-install-warn-")
        try:
            app = os.path.join(d, ".config", "herdr-app")
            os.makedirs(os.path.join(app, "layouts"))
            src_choice = os.path.join(d, "layout.json")
            with open(src_choice, "w") as f:
                json.dump({"layout": "missing-layout"}, f)
            log = []
            with mock.patch("sys.stderr"):
                got = ben_install.apply_layout_choice(src_choice, app, "20261130-130000", False, True, False, log)
            self.assertIsNone(got)
            self.assertEqual(len(log), 1)
            self.assertEqual(log[0][0], "warn")
        finally:
            shutil.rmtree(d, ignore_errors=True)

    def test_python_3_9_syntax_on_deploy_and_remote(self):
        for p in (os.path.join(ROOT, "ben", "deploy", "shepherdr-deploy"), os.path.join(ROOT, "bin", "ben-install")):
            with open(p, encoding="utf-8") as fh:
                ast.parse(fh.read(), p, feature_version=(3, 9))
        ast.parse(deploy.REMOTE, "shepherdr-deploy:REMOTE", feature_version=(3, 9))


class Call(unittest.TestCase):
    def test_a_garbled_answer_is_a_fail(self):
        for out in (b"", b"not json\n"):
            done = subprocess.CompletedProcess([], 0, stdout=out, stderr=b"")
            with mock.patch.object(deploy.subprocess, "run", lambda *a, **k: done):
                with self.assertRaises(deploy.Fail):
                    deploy.call(None, {"op": "look", "layouts": []})


class Card(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="shepherdr-deploy-card-")
        self.p = [mock.patch.object(deploy, "CONF", self.dir), mock.patch.object(deploy, "say", lambda *a: None)]
        for p in self.p:
            p.start()

    def tearDown(self):
        for p in self.p:
            p.stop()
        shutil.rmtree(self.dir, ignore_errors=True)

    def run_recording(self, calls, coordinator="t2zw"):
        def run(args, **k):
            calls.append(args)
            if args[0] == deploy.FIND_NOTIFY:
                return subprocess.CompletedProcess(args, 0 if coordinator else 1, stdout=(coordinator or "") + "\n", stderr="")
            return subprocess.CompletedProcess(args, 0, stdout=b"", stderr=b"")
        return run

    def test_a_problem_goes_to_the_coordinator_once_and_never_the_inbox(self):
        calls = []
        with mock.patch.object(deploy.subprocess, "run", self.run_recording(calls)):
            st = {}
            deploy.card(st, "x", "Title", "body")
            deploy.card(st, "x", "Title", "body")
        sends = [c[1:] for c in calls if c[0] != deploy.FIND_NOTIFY]
        self.assertEqual(sends, [["send", "t2zw", "Shepherdr deploy: Title\nbody"]])

    def test_notify_in_devices_json_wins_over_the_live_coordinator(self):
        with open(os.path.join(self.dir, "devices.json"), "w") as f:
            json.dump({"notify": "abcd", "devices": []}, f)
        calls = []
        with mock.patch.object(deploy.subprocess, "run", self.run_recording(calls)):
            deploy.card({}, "x", "Title", "body")
        self.assertEqual([c[1:] for c in calls], [["send", "abcd", "Shepherdr deploy: Title\nbody"]])

    def test_no_live_coordinator_means_the_log_only(self):
        calls = []
        with mock.patch.object(deploy.subprocess, "run", self.run_recording(calls, coordinator=None)):
            deploy.card({}, "x", "Title", "body")
        self.assertEqual([c[0] for c in calls], [deploy.FIND_NOTIFY])

    def test_the_same_failure_on_each_new_commit_is_sent_once(self):
        calls = []
        done = subprocess.CompletedProcess([], 0, stdout=b"", stderr=b"")
        with mock.patch.object(deploy.subprocess, "run", lambda args, **k: calls.append(args) or done):
            st = {}
            for sha, tmp in (("dbb2cb9e", "i_7bzfzy"), ("08a93ab1", "x9k2m4qa")):
                deploy.card(st, "prepare", f"Shepherdr {sha} wasn't deployed",
                            f"mod newspace at {sha} fails `herdr-app check`:\n"
                            f"    at draw (/tmp/shepherdr-deploy-{tmp}/.config/herdr-app/mods/newspace/main.js:302:21)")
            self.assertEqual(len(calls), 1)
            deploy.card(st, "prepare", "Shepherdr 12345678 wasn't deployed", "mod tasks at 12345678 fails")
            self.assertEqual(len(calls), 2, "a different failure was swallowed")

    def test_an_unreachable_coordinator_is_logged_not_raised(self):
        def gone(*a, **k):
            raise FileNotFoundError("hc")
        with mock.patch.object(deploy.subprocess, "run", gone):
            deploy.card({}, "x", "Title", "body")


class ScreenlessCheck(unittest.TestCase):
    """`herdr-app check` opens a window when it inherits a display, so every caller must strip it."""

    def test_the_deploy_mod_check_runs_without_a_display(self):
        src = open(os.path.join(ROOT, "ben", "deploy", "shepherdr-deploy")).read()
        call = src[src.index('["herdr-app", "check"'):]
        call = call[:call.index(")\n", call.index("timeout=120"))]
        self.assertIn("env=check_env", call)
        self.assertRegex(src, r'check_env = \{[^}]*not in \("DISPLAY", "WAYLAND_DISPLAY"\)')

    def test_the_artifact_check_runs_without_a_display(self):
        src = open(os.path.join(ROOT, "mods", "artifacts", "bin", "herdr-artifact")).read()
        calls = [l for l in src.split("\n") if '"herdr-app", "check"' in l]
        self.assertEqual(len(calls), 2)
        for l in calls:
            self.assertIn('["env", "-u", "DISPLAY", "-u", "WAYLAND_DISPLAY", "herdr-app", "check"', l)
        lines = src.split("\n")
        for i, l in enumerate(lines):
            if l in calls or l.strip() in [c.strip() for c in calls]:
                # The call must sit at the same depth as the comment above it (inside its with block).
                self.assertEqual(len(l) - len(l.lstrip()), len(lines[i - 1]) - len(lines[i - 1].lstrip()))


class Drift(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="shepherdr-deploy-home-")
        self.p = mock.patch.object(deploy, "HOME", self.home)
        self.p.start()

    def tearDown(self):
        self.p.stop()
        shutil.rmtree(self.home, ignore_errors=True)

    def put(self, rel, data):
        p = os.path.join(self.home, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "wb") as f:
            f.write(data)
        return deploy.mark(p, self.home)

    def test_live_edit_is_drift_only_when_it_matches_neither_side(self):
        old = self.put("a", b"old")
        new = deploy.hashlib.sha256(b"new").hexdigest()
        st = {"machines": {"server": {"marks": {"a": old, "b": old}}}}
        self.put("b", b"new")
        self.assertEqual(deploy.drift_here({"a": new, "b": new}, st), [], "untouched or already-new files are not drift")
        self.put("a", b"hand edit")
        self.assertEqual(deploy.drift_here({"a": new, "b": new}, st), ["a"])

    def test_first_deploy_uses_the_install_record(self):
        old = self.put("x", b"old")
        self.put(os.path.join(deploy.APP, "data", "shepherdr", "installed.json"), json.dumps({"files": {"x": old}}).encode())
        new = deploy.hashlib.sha256(b"new").hexdigest()
        self.assertEqual(deploy.drift_here({"x": new}, {"machines": {}}), [])
        self.put("x", b"hand edit")
        self.assertEqual(deploy.drift_here({"x": new}, {"machines": {}}), ["x"])


if __name__ == "__main__":
    unittest.main()


class TasksCheckTest(unittest.TestCase):
    """doctor --tasks after each install: a mismatch reaches the coordinator once per set of spaces, a skip or a
    broken result only reaches the log, and neither fails the deploy."""

    def setUp(self):
        self.sent, self.logged = [], []
        self.st = {}

        def hc_send(cmd, **kw):
            self.sent.append(cmd[-1])
            return subprocess.CompletedProcess(cmd, 0)

        for p in (mock.patch.object(deploy, "notify_to", lambda: "t-coord"),
                  mock.patch.object(deploy.subprocess, "run", hc_send),
                  mock.patch.object(deploy, "say", lambda *a: self.logged.append(" ".join(map(str, a))))):
            p.start()
            self.addCleanup(p.stop)

    def bad(self, n):
        return {"code": 1, "tail": [f"  ✗ Tasks panel in space 'ranger' (spf30d) shows 0 tasks, the web app {n}"]}

    def test_a_mismatch_is_sent_once_even_as_counts_change(self):
        deploy.tasks_check(self.st, "server", self.bad(150))
        deploy.tasks_check(self.st, "server", self.bad(151))
        self.assertEqual(len(self.sent), 1)
        self.assertIn("Tasks panel and web app disagree on server", self.sent[0])
        self.assertIn("Spaces: ranger.", self.sent[0])
        self.assertTrue(any("the web app 151" in x for x in self.logged), "counts go to the log")

    def test_a_cleared_mismatch_is_sent_again_when_it_returns(self):
        deploy.tasks_check(self.st, "server", self.bad(150))
        deploy.tasks_check(self.st, "server", {"code": 0, "tail": ["  ✓ Tasks panel matches"]})
        deploy.tasks_check(self.st, "server", self.bad(150))
        self.assertEqual(len(self.sent), 2)

    def test_pages_not_updating_get_their_own_card(self):
        deploy.tasks_check(self.st, "server", {"code": 1, "tail": ["  ✓ Tasks panel matches the web app in all 7 spaces",
            "  ✗ open web pages won't update after an install: the Shepherdr service doesn't tell them which page it serves"]})
        self.assertEqual(len(self.sent), 1)
        self.assertIn("Open web pages won't update on server", self.sent[0])

    def test_pages_card_and_tasks_card_dont_silence_each_other(self):
        stale = "  ✗ open web pages won't update after an install: the Shepherdr service doesn't tell them which page it serves"
        deploy.tasks_check(self.st, "server", {"code": 1, "tail": [stale]})
        deploy.tasks_check(self.st, "server", {"code": 1, "tail": [self.bad(150)["tail"][0], stale]})
        self.assertEqual(len(self.sent), 2)
        self.assertIn("Tasks panel and web app disagree on server", self.sent[1])
        deploy.tasks_check(self.st, "server", self.bad(150))
        deploy.tasks_check(self.st, "server", {"code": 1, "tail": [self.bad(150)["tail"][0], stale]})
        self.assertEqual(len(self.sent), 3, "the pages card comes back once it cleared")

    def test_couldnt_check_or_a_broken_result_only_logs(self):
        deploy.tasks_check(self.st, "mac", {"code": 2, "tail": ["  ? couldn't check: is the window open?"]})
        deploy.tasks_check(self.st, "mac", {"code": 1, "tail": None})
        deploy.tasks_check(self.st, "mac", "not a dict")
        deploy.tasks_check(self.st, "mac", None)
        self.assertEqual(len(self.sent), 1, "only the real mismatch (code 1) is sent")
        self.assertTrue(any("skipped" in x for x in self.logged))
        self.assertTrue(any("errored, carrying on" in x for x in self.logged))

    def test_space_names_with_quotes_reach_the_message(self):
        deploy.tasks_check(self.st, "server", {"code": 1, "tail": [
            "  ✗ Tasks panel in space \"Ben's\" (sp1) shows 0 tasks, the web app 2",
            "  ✗ Tasks panel in space 'ranger' (sp2) shows 0 tasks, the web app 1"]})
        self.assertIn("Spaces: Ben's, ranger.", self.sent[0])

    def test_a_missing_tool_counts_as_cannot_run(self):
        deploy.tasks_check(self.st, "mac", {"code": 2, "tail": [
            "  ? couldn't check the Tasks panel: couldn't read the open spaces (herdr-app ls; is the window open?): herdr-app is not installed or not on PATH"]})
        self.assertEqual(len(self.sent), 1)

    def test_a_check_that_cannot_run_is_sent_once_until_it_runs(self):
        missing = {"code": 2, "tail": ["  ? couldn't check the Tasks panel: Bun is not installed"]}
        deploy.tasks_check(self.st, "mac", missing)
        deploy.tasks_check(self.st, "mac", missing)
        self.assertEqual(len(self.sent), 1)
        self.assertIn("Tasks panel check can't run on mac", self.sent[0])
        deploy.tasks_check(self.st, "mac", {"code": 0, "tail": ["  ✓ Tasks panel matches"]})
        deploy.tasks_check(self.st, "mac", missing)
        self.assertEqual(len(self.sent), 2)
