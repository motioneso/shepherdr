"""shepherdr doctor --tasks' page check: the running service must tell open web pages the installed page's build,
or they keep an old page after every install (GENE-227)."""
import http.server
import importlib.machinery
import importlib.util
import json
import os
import tempfile
import threading
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
loader = importlib.machinery.SourceFileLoader("shepherdr_cli", os.path.join(ROOT, "bin", "shepherdr"))
spec = importlib.util.spec_from_loader("shepherdr_cli", loader)
sh = importlib.util.module_from_spec(spec)
loader.exec_module(sh)

HTML = ('<head><script type="module" src="./assets/index-AbC123.js"></script>'
        '<script src="./assets/rolldown-runtime-X1.js"></script><link rel="stylesheet" href="./assets/index-Zz9.css"></head>')
BUILD = "assets/index-AbC123.js assets/index-Zz9.css assets/rolldown-runtime-X1.js"


class ScreenCheck(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()
        os.makedirs(os.path.join(self.root, sh.SHARE, "web", "dist"))
        with open(os.path.join(self.root, sh.SHARE, "web", "dist", "index.html"), "w") as f:
            f.write(HTML)
        self.health = {}
        test = self

        class H(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                body = json.dumps(test.health).encode()
                self.send_response(200)
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *a):
                pass

        self.srv = http.server.HTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.addCleanup(self.srv.shutdown)
        self.said = []
        for p in (mock.patch.dict(os.environ, {"SHEPHERDR_PORT": str(self.srv.server_address[1])}),
                  mock.patch.object(sh, "say", lambda m: self.said.append(m))):
            p.start()
            self.addCleanup(p.stop)

    def test_page_build_matches_the_web_apps_own(self):
        self.assertEqual(sh.page_build(HTML), BUILD)

    def test_a_service_that_names_no_page_fails(self):
        self.health = {"ok": True, "version": "3.1.2"}
        self.assertEqual(sh.screen_check(self.root, wait=0), 1)
        self.assertIn("doesn't tell them which page it serves", self.said[-1])

    def test_a_service_on_an_older_page_fails(self):
        self.health = {"ok": True, "screen": "assets/index-Old.js"}
        self.assertEqual(sh.screen_check(self.root, wait=0), 1)
        self.assertIn("older page", self.said[-1])

    def test_the_installed_page_passes(self):
        self.health = {"ok": True, "screen": BUILD}
        self.assertEqual(sh.screen_check(self.root, wait=0), 0)

    def test_no_service_couldnt_check_and_no_web_app_passes(self):
        self.srv.shutdown()
        self.srv.server_close()
        with mock.patch.dict(os.environ, {"SHEPHERDR_PORT": "1"}):
            self.assertEqual(sh.screen_check(self.root, wait=0), 2)
        self.assertEqual(sh.screen_check(tempfile.mkdtemp(), wait=0), 0)

    def test_doctor_tasks_fails_on_either_check(self):
        with mock.patch.object(sh, "tasks_panel_check", lambda r: 0), mock.patch.object(sh, "screen_check", lambda r: 1):
            self.assertEqual(sh.cmd_tasks_check(self.root), 1)
        with mock.patch.object(sh, "tasks_panel_check", lambda r: 2), mock.patch.object(sh, "screen_check", lambda r: 0):
            self.assertEqual(sh.cmd_tasks_check(self.root), 2)


if __name__ == "__main__":
    unittest.main()
