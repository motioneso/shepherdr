"""bin/herdr-browser finds agent-browser where npm puts it for one user, on the short PATH the window and the web
service run with."""
import os
import subprocess
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROOT, "bin", "herdr-browser")
with open(SCRIPT) as f:
    PIN = next(l.split("=", 1)[1].strip().strip('"') for l in f if l.startswith("PIN="))
SHORT_PATH = "/usr/bin:/bin"
# System folders that would answer before, or instead of, a fake home's.
SYSTEM = [os.path.join(d, "agent-browser") for d in ("/usr/bin", "/bin", "/opt/homebrew/bin", "/usr/local/bin")]

STUB = f"""#!/bin/sh
case "$1" in --version) echo "agent-browser {PIN}" ;; *) echo '{{"success":true,"data":{{"sessions":[]}}}}' ;; esac
"""


ECHO = f"""#!/bin/sh
case "$1" in --version) echo "agent-browser {PIN}" ;; *) printf 'chrome=%s\\n' "${{AGENT_BROWSER_EXECUTABLE_PATH-unset}}" ;; esac
"""
SYSTEM_CHROME = "/opt/google/chrome/chrome"


class UsesTheSystemChrome(unittest.TestCase):
    """agent-browser's own Chrome has no usable sandbox on Ubuntu 23.10+; the installed Google Chrome does."""

    def run_with(self, **extra):
        with tempfile.TemporaryDirectory() as d:
            stub = os.path.join(d, "agent-browser")
            with open(stub, "w") as f:
                f.write(ECHO)
            os.chmod(stub, 0o755)
            env = {"HOME": d, "PATH": SHORT_PATH, "HERDR_BROWSER_BIN": stub, **extra}
            r = subprocess.run([SCRIPT, "--own", "--task", "test#1", "get", "url"], env=env, capture_output=True, text=True, timeout=30)
            self.assertEqual(r.returncode, 0, r.stderr)
            return r.stdout.strip()

    def test_default(self):
        want = SYSTEM_CHROME if os.access(SYSTEM_CHROME, os.X_OK) else "unset"
        self.assertEqual(self.run_with(), f"chrome={want}")

    def test_switch_back_to_agent_browsers_own(self):
        self.assertEqual(self.run_with(HERDR_BROWSER_CHROME="none"), "chrome=unset")

    def test_a_chrome_set_for_agent_browser_wins(self):
        self.assertEqual(self.run_with(AGENT_BROWSER_EXECUTABLE_PATH="/x/chrome"), "chrome=/x/chrome")


class FindsAgentBrowser(unittest.TestCase):
    def run_in(self, home):
        env = {"HOME": home, "PATH": SHORT_PATH, "HERDR_BROWSER_BIN": ""}
        return subprocess.run([SCRIPT, "--own", "--task", "test#1", "session", "list", "--json"],
                              env=env, capture_output=True, text=True, timeout=30)

    def test_npm_user_prefix(self):
        if any(os.path.exists(p) for p in SYSTEM[:2]):
            self.skipTest("agent-browser is on the short PATH on this machine")
        with tempfile.TemporaryDirectory() as home:
            d = os.path.join(home, ".npm-global", "bin")
            os.makedirs(d)
            stub = os.path.join(d, "agent-browser")
            with open(stub, "w") as f:
                f.write(STUB)
            os.chmod(stub, 0o755)
            r = self.run_in(home)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn('"sessions":[]', r.stdout)

    def test_missing_says_so(self):
        if any(os.path.exists(p) for p in SYSTEM):
            self.skipTest("agent-browser is in a system folder on this machine")
        with tempfile.TemporaryDirectory() as home:
            r = self.run_in(home)
            self.assertEqual(r.returncode, 127)
            self.assertIn("agent-browser isn't installed here", r.stderr)
            if os.access(SYSTEM_CHROME, os.X_OK):
                self.assertNotIn("agent-browser install", r.stderr)


if __name__ == "__main__":
    unittest.main()
