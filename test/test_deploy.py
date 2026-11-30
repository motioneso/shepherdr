"""ben/deploy/shepherdr-deploy: layouts coming back into the fork, live blocks kept, and the server
drift guard. Uses throwaway git repos only; nothing reaches a machine and no card is posted."""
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

PATH = "ben/layouts/shepherdr-here.json"


def layout(panel, term=None):
    return json.dumps({"type": "column", "children": [
        {"id": "tasks-thread-term", "type": "block", "content": term},
        {"id": "side", "type": "block", "content": {"mod": panel}}]}, indent=2).encode()


def look(text, mtime=0):
    return {"layouts": {"shepherdr-here.json": {"text": base64.b64encode(text).decode(), "mtime": mtime}}}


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
        sh("git", "add", ".", cwd=self.repo)
        sh("git", "commit", "-q", "-m", "start", cwd=self.repo)
        self.c = {"repo": self.repo, "branch": "main"}
        self.cards = []
        self.patches = [mock.patch.object(deploy, "CONF", os.path.join(self.dir, "conf")),
                        mock.patch.object(deploy, "LAYOUTS", {"shepherdr-here.json": PATH}),
                        mock.patch.object(deploy, "card", lambda st, key, title, body: self.cards.append(key)),
                        mock.patch.object(deploy, "say", lambda *a: None)]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()
        shutil.rmtree(self.dir, ignore_errors=True)

    def fork(self):
        return json.loads(sh("git", "show", f"main:{PATH}", cwd=self.repo))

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

    def test_a_problem_goes_to_the_coordinator_once_and_never_the_inbox(self):
        calls = []
        done = subprocess.CompletedProcess([], 0, stdout=b"", stderr=b"")
        with mock.patch.object(deploy.subprocess, "run", lambda args, **k: calls.append(args) or done):
            st = {}
            deploy.card(st, "x", "Title", "body")
            deploy.card(st, "x", "Title", "body")
        self.assertEqual([c[1:] for c in calls], [["send", "t29h", "Shepherdr deploy: Title\nbody"]])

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
