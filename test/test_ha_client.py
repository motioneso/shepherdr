import http.server
import json
import os
import sys
import threading
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "voice-service"))
from ha_client import HaClient, HaDown  # noqa: E402

WAV = None


def make_wav():
    import subprocess
    return subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=d=0.5", "-f", "wav", "pipe:1"], capture_output=True).stdout


class Fake(http.server.BaseHTTPRequestHandler):
    mode = "ok"
    seen = []

    def log_message(self, *a):
        pass

    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        Fake.seen.append((self.headers.get("Authorization"), json.loads(self.rfile.read(n))))
        if Fake.mode == "500":
            self.send_response(500)
            self.end_headers()
            return
        body = json.dumps({"path": "/api/tts_proxy/x.wav"}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if Fake.mode == "slow":
            time.sleep(1.5)
        self.send_response(200)
        self.send_header("Content-Length", str(len(WAV)))
        self.end_headers()
        self.wfile.write(WAV)


class HaClientTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        global WAV
        WAV = make_wav()
        cls.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fake)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.url = "http://127.0.0.1:%d" % cls.srv.server_address[1]

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def setUp(self):
        Fake.mode = "ok"
        Fake.seen = []

    def test_speaks_16k_pcm_and_asks_for_the_voice(self):
        c = HaClient(self.url, "tok", voice="EthanNeural", language="en-GB")
        pcm = c.speak("Hello there.")
        self.assertAlmostEqual(len(pcm) / 2 / 16000, 0.5, delta=0.1)
        auth, body = Fake.seen[0]
        self.assertEqual(auth, "Bearer tok")
        self.assertEqual(body["engine_id"], "tts.home_assistant_cloud")
        self.assertEqual(body["language"], "en-GB")
        self.assertEqual(body["options"], {"voice": "EthanNeural"})

    def test_server_error_raises_and_rests(self):
        Fake.mode = "500"
        c = HaClient(self.url, "tok")
        with self.assertRaises(HaDown):
            c.speak("Hi.")
        self.assertFalse(c.usable())

    def test_slow_audio_gives_up_in_time(self):
        Fake.mode = "slow"
        c = HaClient(self.url, "tok", budget=0.5)
        t = time.monotonic()
        with self.assertRaises(HaDown):
            c.speak("Hi.")
        self.assertLess(time.monotonic() - t, 1.2)

    def test_odd_reply_shape_still_means_fallback(self):
        c = HaClient(self.url, "tok")
        c._call = lambda *a, **k: b"[1]"
        with self.assertRaises(HaDown):
            c.speak("Hi.")

    def test_unreachable_raises(self):
        c = HaClient("http://127.0.0.1:1", "tok", budget=1)
        with self.assertRaises(HaDown):
            c.speak("Hi.")

    def test_no_token_is_unusable(self):
        self.assertFalse(HaClient(self.url, "").usable())


if __name__ == "__main__":
    unittest.main()
