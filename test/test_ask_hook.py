"""Claude's PermissionRequest hook (mods/chat/ask-hook.sh) on a throwaway app home: a question always waits for its
card; a permission only while a chat shows the agent."""

import json
import os
import shutil
import subprocess
import tempfile
import time
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# ASK_HOOK: another copy to check (an older one, to see these fail)
HOOK = os.environ.get("ASK_HOOK") or os.path.join(ROOT, "mods", "chat", "ask-hook.sh")
QUESTION = {"tool_name": "AskUserQuestion", "tool_input": {"questions": [
    {"question": "Which fruit?", "header": "Fruit", "multiSelect": False,
     "options": [{"label": "Apple (Recommended)", "description": "Crunchy"}, {"label": "Pear", "description": "Soft"}]}]}}
PERMISSION = {"tool_name": "Bash", "tool_input": {"command": "ls"}}


class AskHook(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="shep-hook-")
        self.asks = os.path.join(self.home, "data", "chat-asks")
        # hc as the hook reads it: the agent is live and blocked on its prompt
        self.bin = os.path.join(self.home, "bin")
        os.makedirs(self.bin)
        with open(os.path.join(self.bin, "hc"), "w") as f:
            f.write('#!/bin/sh\necho \'{"state":"live","status":{"state":"blocked"}}\'\n')
        os.chmod(os.path.join(self.bin, "hc"), 0o755)
        self.env = {**os.environ, "HERDR_APP_HOME": self.home, "HC_TERMINAL_ID": "t99",
                    "PATH": f"{self.bin}:{os.environ['PATH']}"}

    def tearDown(self):
        shutil.rmtree(self.home)

    def start(self, req):
        p = subprocess.Popen(["sh", HOOK], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=self.env, text=True)
        p.stdin.write(json.dumps(req))
        p.stdin.close()
        return p

    def finish(self, p):
        p.wait(timeout=5)
        return p.stdout.read()

    def filed(self, p, wait=5):
        d = os.path.join(self.asks, "req")
        end = time.time() + wait
        while time.time() < end and p.poll() is None:
            names = [n for n in os.listdir(d)] if os.path.isdir(d) else []
            if names:
                return names[0][:-5]
            time.sleep(0.05)
        return None

    def test_question_waits_with_no_chat_open(self):
        p = self.start(QUESTION)
        try:
            rid = self.filed(p)
            self.assertIsNotNone(rid, "the question is filed for its card though no chat shows the agent")
            self.assertTrue(rid.startswith("t99."))
            # no chat flag at all, and it still waits
            time.sleep(1)
            self.assertIsNone(p.poll())
            answer = json.dumps({"hookSpecificOutput": {"hookEventName": "PermissionRequest",
                                                         "decision": {"behavior": "allow"}}})
            with open(os.path.join(self.asks, "ans", f"{rid}.json"), "w") as f:
                f.write(answer)
            out = self.finish(p)
            self.assertEqual(out, answer)
            self.assertFalse(os.path.exists(os.path.join(self.asks, "req", f"{rid}.json")))
        finally:
            p.kill()

    def test_permission_does_nothing_with_no_chat_open(self):
        p = self.start(PERMISSION)
        out = self.finish(p)
        self.assertEqual(out, "")
        d = os.path.join(self.asks, "req")
        self.assertEqual(os.listdir(d) if os.path.isdir(d) else [], [])

    def test_permission_waits_while_a_chat_shows(self):
        os.makedirs(os.path.join(self.asks, "open"))
        open(os.path.join(self.asks, "open", "t99"), "w").close()
        p = self.start(PERMISSION)
        try:
            self.assertIsNotNone(self.filed(p))
        finally:
            p.kill()


if __name__ == "__main__":
    unittest.main()
