"""No helper copies itself over another machine's own install: herdr-artifact's and herdr-secret's
`--on` self-copy ask first, and `herdr-task machines sync` never re-points a link that is that
machine's own. hc is swapped for a recorder; the sync script runs against a throwaway HOME."""
import importlib.machinery
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(ROOT, "mods", "tasks", "bin"))
from herdr_task import machines  # noqa: E402


def load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, path)
    spec = importlib.util.spec_from_loader(name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


artifact = load("herdr_artifact_own_install", os.path.join(ROOT, "mods", "artifacts", "bin", "herdr-artifact"))
secret = load("herdr_secret_own_install", os.path.join(ROOT, "bin", "herdr-secret"))


class Calls:
    """Records each hc call. The install probe answers `probe` with exit code `code`; the vault
    probe succeeds only when the machine keeps a vault of its own (`vault`)."""

    def __init__(self, probe, code=0, vault=False):
        self.calls, self.probe, self.code, self.vault = [], probe, code, vault

    def __call__(self, args, *a, **k):
        self.calls.append(list(args))
        if "vault.json" in args[-1] and "secret-remote" in args[-1] and "test -f" in args[-1]:
            return types.SimpleNamespace(returncode=0 if self.vault else 1, stdout="", stderr="")
        if "echo own" in args[-1]:
            return types.SimpleNamespace(returncode=self.code, stdout=self.probe, stderr="")
        return types.SimpleNamespace(returncode=0, stdout="", stderr="")

    def writes(self):
        return [c for c in self.calls if c[:3] == ["hc", "file", "write"]]

    def touched_mark(self):
        return any('> "$HOME/.herdr/secret-remote"' in a for c in self.calls for a in c)


class SelfCopy(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="shepherdr-own-")
        self.patches = [mock.patch.object(artifact, "SYNC_HOLD", os.path.join(self.dir, "hold")),
                        mock.patch.object(secret, "SYNC_HOLD", os.path.join(self.dir, "hold")),
                        mock.patch.object(artifact, "STORE", self.dir)]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()
        shutil.rmtree(self.dir, ignore_errors=True)

    def artifact_on(self, calls):
        with mock.patch.object(artifact.subprocess, "run", calls), mock.patch.object(artifact, "run", calls), \
                mock.patch("sys.stdout"), mock.patch("sys.stderr"):
            artifact.remote("m1", ["list"])

    def secret_on(self, calls):
        with mock.patch.object(secret.subprocess, "run", calls), mock.patch("sys.stdout"), mock.patch("sys.stderr"):
            try:
                return secret.cmd_install("m1")
            except secret.Fail:
                return "fail"

    def test_artifact_own_install_is_not_written(self):
        calls = Calls("own\n")
        self.artifact_on(calls)
        self.assertEqual(calls.writes(), [])
        self.assertTrue(any(c[-2:] == ["herdr-artifact", "list"] for c in calls.calls))

    def test_artifact_unclear_probe_writes_nothing(self):
        calls = Calls("", code=1)
        self.artifact_on(calls)
        self.assertEqual(calls.writes(), [])

    def test_artifact_plain_machine_gets_a_copy(self):
        calls = Calls("plain\n")
        self.artifact_on(calls)
        self.assertEqual(len(calls.writes()), 1)

    def test_secret_own_install_is_not_written_but_is_marked(self):
        calls = Calls("own\n")
        self.assertEqual(self.secret_on(calls), 0)
        self.assertEqual(calls.writes(), [])
        self.assertTrue(calls.touched_mark())
        self.assertFalse(any("chmod" in a for c in calls.calls for a in c))

    def test_secret_own_install_with_a_vault_is_refused(self):
        calls = Calls("own\n", vault=True)
        self.assertEqual(self.secret_on(calls), "fail")
        self.assertEqual(calls.writes(), [])
        self.assertFalse(calls.touched_mark())

    def test_secret_unclear_probe_fails_without_writing(self):
        calls = Calls("", code=1)
        self.assertEqual(self.secret_on(calls), "fail")
        self.assertEqual(calls.writes(), [])

    def test_secret_plain_machine_gets_a_copy(self):
        calls = Calls("plain\n")
        self.assertEqual(self.secret_on(calls), 0)
        self.assertEqual(len(calls.writes()), 1)
        self.assertTrue(calls.touched_mark())


class SyncLinks(unittest.TestCase):
    """machines.INSTALL run for real in a throwaway HOME, the way hc exec runs it there."""

    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="shepherdr-own-home-")
        self.addCleanup(shutil.rmtree, self.home, True)
        for d in (".local/bin", ".local/share/herdr/bin", ".config/herdr-app/bin"):
            os.makedirs(os.path.join(self.home, d))
        for f in (".local/share/herdr/bin/herdr-x", ".config/herdr-app/bin/herdr-x"):
            open(os.path.join(self.home, f), "w").close()

    def link(self, target):
        p = os.path.join(self.home, ".local/bin/herdr-x")
        if os.path.lexists(p):
            os.remove(p)
        if target:
            os.symlink(os.path.join(self.home, target), p)
        return p

    def sync(self):
        x = {"op": "install", "stamp": ".herdr/stamp.json", "files": [], "touch": [], "version": "t", "from": "here",
             "links": [{"path": ".local/bin/herdr-x", "target": ".local/share/herdr/bin/herdr-x"}]}
        r = subprocess.run([sys.executable, "-c", machines.INSTALL], input=json.dumps(x), capture_output=True, text=True,
                           env={**os.environ, "HOME": self.home}, check=True)
        return json.loads(r.stdout)["links"][".local/bin/herdr-x"]

    def test_own_link_is_left_alone(self):
        p = self.link(".config/herdr-app/bin/herdr-x")
        self.assertEqual(self.sync(), "own copy")
        self.assertEqual(os.readlink(p), os.path.join(self.home, ".config/herdr-app/bin/herdr-x"))

    def test_missing_link_is_made(self):
        p = self.link(None)
        self.assertEqual(self.sync(), "installed")
        self.assertEqual(os.readlink(p), os.path.join(self.home, ".local/share/herdr/bin/herdr-x"))

    def test_stale_copy_link_is_moved(self):
        os.makedirs(os.path.join(self.home, ".local/share/herdr/old"))
        open(os.path.join(self.home, ".local/share/herdr/old/herdr-x"), "w").close()
        p = self.link(".local/share/herdr/old/herdr-x")
        self.assertEqual(self.sync(), "installed")
        self.assertEqual(os.readlink(p), os.path.join(self.home, ".local/share/herdr/bin/herdr-x"))


if __name__ == "__main__":
    unittest.main()
