"""bin/herdr-remote-view against a fake camofox: it opens one page under a private user name, draws a changed picture
once, never shows the name, and closes the session when told to stop. (Copied to a folder of its own: the repo's
package.json makes node read a script here as a module.)"""
import json
import os
import shutil
import signal
import struct
import subprocess
import tempfile
import threading
import time
import unittest
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROOT, "bin", "herdr-remote-view")


def png(w, h, shade):
    def chunk(t, d):
        c = struct.pack(">I", len(d)) + t + d
        return c + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    raw = b"".join(b"\x00" + bytes([shade, shade, shade]) * w for _ in range(h))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


class Fake(BaseHTTPRequestHandler):
    log = []
    shots = 0

    def log_message(self, *a):
        pass

    def reply(self, code, body, ctype="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(code)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def body(self):
        n = int(self.headers.get("content-length") or 0)
        return json.loads(self.rfile.read(n) or b"{}")

    def do_GET(self):
        Fake.log.append(("GET", self.path))
        if self.path.startswith("/tabs/t1/screenshot"):
            Fake.shots += 1
            # The same picture every time but the first two: a still page.
            return self.reply(200, png(320, 200, 40 if Fake.shots < 3 else 90), "image/png")
        if self.path.startswith("/tabs"):
            return self.reply(200, {"running": True, "tabs": [{"tabId": "t1", "listItemId": "remote", "url": "https://claude.ai/login"}] if Fake.log_open else []})
        self.reply(404, {})

    def do_POST(self):
        b = self.body()
        Fake.log.append(("POST", self.path, b))
        if self.path == "/tabs":
            Fake.log_open = True
            return self.reply(200, {"tabId": "t1", "url": b.get("url")})
        self.reply(200, {"ok": True})

    def do_DELETE(self):
        Fake.log.append(("DELETE", self.path))
        Fake.log_open = False
        self.reply(200, {"ok": True})


@unittest.skipUnless(shutil.which("node"), "needs node")
class RemoteViewWithFakeCamofox(unittest.TestCase):
    def test_opens_draws_once_hides_the_name_and_closes(self):
        Fake.log, Fake.shots, Fake.log_open = [], 0, False
        srv = ThreadingHTTPServer(("127.0.0.1", 0), Fake)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        with tempfile.TemporaryDirectory() as home, tempfile.TemporaryDirectory() as bindir:
            script = os.path.join(bindir, "herdr-remote-view")
            shutil.copy(SCRIPT, script)
            browser = os.path.join(home, ".herdr", "browser")
            os.makedirs(browser)
            open(os.path.join(browser, "remote.view"), "w").close()
            env = {**os.environ, "HOME": home, "CAMOFOX_URL": f"http://127.0.0.1:{srv.server_address[1]}"}
            p = subprocess.Popen(["node", script], env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            try:
                deadline = time.time() + 20
                while time.time() < deadline and Fake.shots < 8:
                    time.sleep(0.2)
                p.send_signal(signal.SIGTERM)
                out, err = p.communicate(timeout=15)
            finally:
                if p.poll() is None:
                    p.kill()
                srv.shutdown()
            idfile = os.path.join(browser, "remote.camofox")
            with open(idfile) as f:
                name = f.read().strip()
            self.assertEqual(oct(os.stat(idfile).st_mode & 0o777), "0o600")
            self.assertRegex(name, r"^herdr-remote-[0-9a-f]{36}$")
            # The page was made under that name, once, from the sign-in address.
            posts = [e for e in Fake.log if e[0] == "POST" and e[1] == "/tabs"]
            self.assertEqual(len(posts), 1)
            self.assertEqual(posts[0][2]["userId"], name)
            self.assertEqual(posts[0][2]["url"], "https://claude.ai/code")
            # Two different pictures were seen, and drawn: a new image goes up, the old one is deleted after.
            text = out.decode("latin1")
            self.assertEqual(text.count("a=T"), 2, text[:400])
            self.assertEqual(text.count("a=d,d=I"), 1)
            self.assertGreaterEqual(Fake.shots, 8)
            # The name is in no output, and the session is closed on the way out.
            self.assertNotIn(name, text)
            self.assertNotIn(name, err.decode("latin1"))
            self.assertIn(("DELETE", "/sessions/" + name), Fake.log)

    def test_camofox_missing_is_said_plainly(self):
        with tempfile.TemporaryDirectory() as home, tempfile.TemporaryDirectory() as bindir:
            script = os.path.join(bindir, "herdr-remote-view")
            shutil.copy(SCRIPT, script)
            browser = os.path.join(home, ".herdr", "browser")
            os.makedirs(browser)
            open(os.path.join(browser, "remote.view"), "w").close()
            env = {**os.environ, "HOME": home, "CAMOFOX_URL": "http://127.0.0.1:9"}
            p = subprocess.Popen(["node", script], env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            time.sleep(3)
            p.send_signal(signal.SIGTERM)
            out, _ = p.communicate(timeout=15)
            self.assertIn("answering", out.decode("latin1"))


if __name__ == "__main__":
    unittest.main()
