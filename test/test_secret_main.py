"""herdr-secret on a remote-marked machine keeps, removes and lists in the main machine's vault.

Every subprocess call is swapped for a fake hc. Its `exec --on <main>` runs the real herdr-secret
as the main machine, against a throwaway vault and home, so the main side is the real code. Every
argv and every byte of output is captured, and the value is checked to be in none of them.
"""

import contextlib
import importlib.machinery
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.path.join(ROOT, "bin", "herdr-secret")


def load():
    loader = importlib.machinery.SourceFileLoader("herdr_secret_main_test", BIN)
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


secret = load()
REAL_RUN = subprocess.run

VALUE = "s3cr3t-VALUE-never-shown-7f9e"
MAIN = "hub"            # the main machine, as the screen names it
MAIN_ID = "5f9f" * 8
ME = "10.0.0.7"       # the screen, as the main machine names it
ME_ID = "b22c" * 8
LAB_ID = "1ab0" * 8        # a third machine: "lab" here, "lab-main" on the main machine


class FakeHc:
    """subprocess.run for hc. up=False: the main machine can't be reached."""

    def __init__(self, main_home, up=True):
        self.main_home, self.up = main_home, up
        self.argv, self.out = [], []

    def __call__(self, cmd, input=None, stdin=None, stdout=None, stderr=None, text=False, timeout=None, **kw):
        cmd = list(cmd)
        self.argv.append(cmd)

        def done(code, out="", err=""):
            self.out += [out, err]
            if not text:
                out, err = out.encode(), err.encode()
            return subprocess.CompletedProcess(cmd, code, out, err)

        if cmd[:3] == ["hc", "machine", "ls"]:
            return done(0, json.dumps({"machines": [{"name": MAIN, "id": MAIN_ID, "state": "connected" if self.up else "lost"},
                                                    {"name": "lab", "id": LAB_ID, "state": "connected"},
                                                    {"name": "ghost", "id": "0" * 32, "state": "connected"}]}))
        if cmd[:3] == ["hc", "server", "status"]:
            return done(0, json.dumps({"core": {"id": ME_ID, "name": "laptop"}}))
        if cmd[:2] == ["hc", "exec"]:
            on = cmd[cmd.index("--on") + 1]
            if not self.up or on != MAIN:
                return done(255, "", f"machine {on} unreachable")
            rest = cmd[cmd.index("--") + 1:]
            if rest[:3] == ["hc", "machine", "ls"]:
                return done(0, json.dumps({"machines": [{"name": ME, "id": ME_ID, "state": "connected"},
                                                        {"name": "lab-main", "id": LAB_ID, "state": "connected"}]}))
            if rest[:2] == ["sh", "-c"] and rest[2] == secret.MAIN_TOOL:
                env = {**os.environ, "HOME": self.main_home, "HERDR_SECRET_VAULT": os.path.join(self.main_home, ".herdr", "vault.json")}
                data = input if isinstance(input, bytes) else (input or "").encode()
                r = REAL_RUN([sys.executable, BIN, *rest[4:]], input=data, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                return done(r.returncode, r.stdout.decode(), r.stderr.decode())
            if rest[:2] == ["sh", "-c"] and rest[2] == secret.NOT_REMOTE:
                return done(1)
        raise AssertionError(f"unexpected call: {cmd}")


class RemoteScreen(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        t = self.tmp.name
        self.main_home = os.path.join(t, "main")
        os.makedirs(os.path.join(self.main_home, ".herdr"))
        self.local_vault = os.path.join(t, "screen", ".herdr", "vault.json")
        self.mark = os.path.join(t, "screen", ".herdr", "secret-remote")
        os.makedirs(os.path.dirname(self.mark))
        with open(self.mark, "w") as f:
            f.write(MAIN_ID + "\n")
        self.hc = FakeHc(self.main_home)
        self.printed = io.StringIO()

    def tearDown(self):
        self.tmp.cleanup()

    def cli(self, *argv, stdin=""):
        """herdr-secret <argv> on the screen; its exit code (a Fail raises)."""
        fake_in = io.StringIO(stdin)
        fake_in.isatty = lambda: False
        with mock.patch.object(secret.subprocess, "run", self.hc), mock.patch.object(secret, "REMOTE_MARK", self.mark), \
                mock.patch.object(secret, "VAULT", self.local_vault), mock.patch.object(sys, "stdin", fake_in), \
                contextlib.redirect_stdout(self.printed):
            return secret.main(list(argv))

    def main_vault(self):
        with open(os.path.join(self.main_home, ".herdr", "vault.json")) as f:
            return json.load(f)["secrets"]

    def assert_value_hidden(self):
        for argv in self.hc.argv:
            self.assertFalse(any(VALUE in str(a) for a in argv), f"value in argv: {argv[:4]}")
        self.assertNotIn(VALUE, "".join(self.hc.out))
        self.assertNotIn(VALUE, self.printed.getvalue())

    def test_space_on_main_is_kept_unqualified_there(self):
        self.assertEqual(self.cli("set", "TOKEN", "--space", f"{MAIN}/sp855c", stdin=VALUE + "\n"), 0)
        [e] = self.main_vault()
        self.assertEqual((e["name"], e["scope"], e["machine"], e["space"], e["value"]), ("TOKEN", "space", None, "sp855c", VALUE))
        self.assertFalse(os.path.exists(self.local_vault), "the screen's own vault was written")
        self.assertIn("Kept TOKEN.", self.printed.getvalue())
        sent = [c for c in self.hc.argv if "--stdin" in c]
        self.assertEqual(len(sent), 1)
        self.assert_value_hidden()

    def test_every_scope_maps_to_main_names(self):
        cases = [
            ([], ("everywhere", None, None)),
            (["--machine"], ("machine", ME, None)),
            (["--machine", MAIN], ("machine", None, None)),
            (["--machine", "lab"], ("machine", "lab-main", None)),
            (["--space", "spLocal"], ("space", None, f"{ME}/spLocal")),
            (["--space", "lab/spThird"], ("space", None, "lab-main/spThird")),
        ]
        for flags, want in cases:
            self.cli("set", "K", *flags, stdin=VALUE)
        key = lambda x: tuple(str(v) for v in x)
        got = sorted(((e["scope"], e["machine"], e["space"]) for e in self.main_vault()), key=key)
        self.assertEqual(got, sorted((want for _, want in cases), key=key))
        self.assert_value_hidden()

    def test_names_come_back_in_screen_terms_and_rm_removes_there(self):
        for flags in ([], ["--space", f"{MAIN}/spA"], ["--space", "spLocal"], ["--machine"], ["--space", "lab/spL"]):
            self.cli("set", "K", *flags, stdin=VALUE)
        self.printed = io.StringIO()
        self.cli("names", "--json")
        rows = json.loads(self.printed.getvalue())
        key = lambda x: tuple(str(v) for v in x)
        self.assertEqual(sorted(((r["scope"], r["machine"], r["space"]) for r in rows), key=key),
                         sorted([("everywhere", None, None), ("space", None, f"{MAIN}/spA"), ("space", None, "spLocal"), ("machine", None, None),
                                 ("space", None, "lab/spL")], key=key))
        self.assertFalse(any("value" in r for r in rows))
        self.cli("rm", "K", "--space", f"{MAIN}/spA")
        self.assertNotIn(("space", "spA"), [(e["scope"], e["space"]) for e in self.main_vault()])
        self.assertEqual(len(self.main_vault()), 4)
        self.assert_value_hidden()

    def test_a_machine_the_main_one_doesnt_know_is_refused(self):
        for flags in (["--machine", "ghost"], ["--space", "ghost/spG"]):
            with self.assertRaisesRegex(secret.Fail, "doesn't know ghost"):
                self.cli("set", "K", *flags, stdin=VALUE)
        self.assertFalse(os.path.exists(os.path.join(self.main_home, ".herdr", "vault.json")))
        self.assert_value_hidden()

    def test_unreachable_main_fails_and_keeps_nothing_here(self):
        self.hc.up = False
        with self.assertRaises(secret.Fail) as e:
            self.cli("set", "TOKEN", "--space", f"{MAIN}/sp855c", stdin=VALUE)
        self.assertIn("main machine", str(e.exception))
        self.assertNotIn(VALUE, str(e.exception))
        self.assertNotIn("Kept", self.printed.getvalue())
        self.assertFalse(os.path.exists(self.local_vault))
        self.assert_value_hidden()

    def test_main_refusing_is_a_failure(self):
        # The main machine's herdr-secret fails: nothing is kept anywhere, and "Kept" is never said.
        orig = self.hc.__call__

        def broken(cmd, **kw):
            r = orig(cmd, **kw)
            if secret.MAIN_TOOL in cmd and "set" in cmd:
                return subprocess.CompletedProcess(cmd, 1, b"", b"herdr-secret: disk full")
            return r
        self.hc = broken
        self.hc.argv, self.hc.out = [], []
        with self.assertRaisesRegex(secret.Fail, "disk full"):
            self.cli("set", "TOKEN", stdin=VALUE)
        self.assertNotIn("Kept", self.printed.getvalue())

    def test_empty_mark_finds_the_one_machine_with_a_vault(self):
        with open(self.mark, "w") as f:
            f.write("")
        orig = self.hc

        def probe(cmd, **kw):
            if cmd[:2] == ["hc", "exec"] and secret.NOT_REMOTE in cmd:
                orig.argv.append(list(cmd))
                return subprocess.CompletedProcess(cmd, 0 if cmd[cmd.index("--on") + 1] == MAIN else 1, b"", b"")
            return orig(cmd, **kw)
        probe.argv, probe.out = orig.argv, orig.out
        self.hc = probe
        self.cli("set", "TOKEN", stdin=VALUE)
        self.assertEqual(self.main_vault()[0]["scope"], "everywhere")

    def test_install_never_marks_a_machine_that_keeps_a_vault(self):
        calls = []

        def run(cmd, **kw):
            calls.append(list(cmd))
            return subprocess.CompletedProcess(cmd, 0, "", "")
        with mock.patch.object(secret.subprocess, "run", run), mock.patch.object(secret, "REMOTE_MARK", os.path.join(self.tmp.name, "none")), \
                mock.patch.object(secret, "SYNC_HOLD", os.path.join(self.tmp.name, "none")):
            with self.assertRaisesRegex(secret.Fail, "own vault"):
                secret.cmd_install("hub")
        self.assertFalse(any(c[:3] == ["hc", "file", "write"] for c in calls))
        with mock.patch.object(secret.subprocess, "run", run), mock.patch.object(secret, "REMOTE_MARK", self.mark):
            with self.assertRaisesRegex(secret.Fail, "Only the main machine"):
                secret.cmd_install("hub")


class MainMachine(unittest.TestCase):
    """No mark: set keeps the value in this machine's vault, as before, and calls no hc."""

    def test_set_writes_the_local_vault(self):
        with tempfile.TemporaryDirectory() as t:
            vault = os.path.join(t, "vault.json")
            calls = []
            fake_in = io.StringIO(VALUE + "\n")
            fake_in.isatty = lambda: False
            out = io.StringIO()
            with mock.patch.object(secret, "REMOTE_MARK", os.path.join(t, "none")), mock.patch.object(secret, "VAULT", vault), \
                    mock.patch.object(secret.subprocess, "run", lambda *a, **k: calls.append(a) or None), \
                    mock.patch.object(sys, "stdin", fake_in), contextlib.redirect_stdout(out):
                self.assertEqual(secret.main(["set", "TOKEN", "--space", "spA"]), 0)
            with open(vault) as f:
                [e] = json.load(f)["secrets"]
            self.assertEqual((e["scope"], e["machine"], e["space"], e["value"]), ("space", None, "spA", VALUE))
            self.assertEqual(oct(os.stat(vault).st_mode & 0o777), "0o600")
            self.assertEqual(calls, [])
            self.assertNotIn(VALUE, out.getvalue())


if __name__ == "__main__":
    unittest.main()
