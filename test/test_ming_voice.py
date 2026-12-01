import os
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "voice-service"))
from ming_client import MingClient, MingDown, ready_to_play  # noqa: E402
from ming_server import split_text  # noqa: E402


def serve(body, cut=False):
    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.0"

        def log_message(self, *a):
            pass

        def do_POST(self):
            self.rfile.read(int(self.headers.get("Content-Length", "0")))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(body)
            if cut:
                self.wfile.flush()
                self.connection.shutdown(2)

    srv = HTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


class Client(unittest.TestCase):
    def test_streams_all_bytes_in_even_blocks(self):
        body = bytes(range(256)) * 100 + b"x"
        srv = serve(body)
        c = MingClient("127.0.0.1", srv.server_port)
        c.BLOCK = 999
        blocks = list(c.stream("hi"))
        srv.shutdown()
        srv.server_close()
        self.assertTrue(all(len(b) % 2 == 0 for b in blocks))
        self.assertEqual(b"".join(blocks), body[:-1])

    def test_dead_service_raises_and_pauses_use(self):
        c = MingClient("127.0.0.1", 1)
        self.assertTrue(c.usable())
        with self.assertRaises(MingDown):
            list(c.stream("hi"))
        self.assertFalse(c.usable())

    def test_empty_answer_counts_as_down(self):
        srv = serve(b"")
        c = MingClient("127.0.0.1", srv.server_port)
        with self.assertRaises(MingDown):
            list(c.stream("hi"))
        srv.shutdown()
        srv.server_close()
        self.assertFalse(c.usable())

    def test_passes_bytes_on_as_they_arrive(self):
        import time

        class H(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.0"

            def log_message(self, *a):
                pass

            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"ab" * 500)
                self.wfile.flush()
                time.sleep(1.5)
                self.wfile.write(b"cd" * 500)

        srv = HTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        t0 = time.time()
        first = None
        for b in MingClient("127.0.0.1", srv.server_port).stream("hi"):
            first = first or time.time() - t0
        srv.shutdown()
        srv.server_close()
        self.assertLess(first, 1.0)

    def test_stop_event_ends_the_stream(self):
        srv = serve(b"ab" * 100000)
        c = MingClient("127.0.0.1", srv.server_port)
        c.BLOCK = 1000
        stop = threading.Event()
        n = 0
        for _ in c.stream("hi", stop):
            n += 1
            stop.set()
        srv.shutdown()
        srv.server_close()
        self.assertEqual(n, 1)


class Split(unittest.TestCase):
    def test_short_text_is_one_part(self):
        self.assertEqual(split_text("Hello there."), ["Hello there."])

    def test_long_text_is_cut_at_commas_within_the_limit(self):
        t = "word " * 10 + "end, " + "more " * 20 + "done."
        parts = split_text(t, 60)
        self.assertTrue(all(len(p) <= 60 for p in parts))
        self.assertEqual(" ".join(parts).replace(" ", ""), t.replace(" ", ""))

class GreetingUsesReplyPath(unittest.TestCase):
    """server.py loads the speech models on import, so this reads the source."""

    def test_greeting_goes_through_speak_text(self):
        src = open(os.path.join(os.path.dirname(__file__), "..", "voice-service", "server.py")).read()
        start = src.index('if t == "start":')
        block = src[start:src.index('elif t == "update":', start)]
        self.assertIn("await self.speak_text(greet)", block)
        self.assertNotIn("synth", block)

class HoldRule(unittest.TestCase):
    def test_waits_for_about_half_when_slow(self):
        # 64 chars is about 4 s. After a 1 s startup the work runs at 1.9 s per second of audio.
        self.assertFalse(ready_to_play(1.0, 2.1, 0, 64, first_s=0.4, first_t=1.0))
        self.assertTrue(ready_to_play(2.3, 4.5, 0, 64, first_s=0.4, first_t=1.0))

    def test_starts_at_once_when_fast(self):
        self.assertTrue(ready_to_play(1.2, 1.7, 0, 200, first_s=0.4, first_t=1.0))

    def test_waits_for_a_rate(self):
        self.assertFalse(ready_to_play(0.4, 1.0, 0, 10, first_s=0.4, first_t=1.0))

    def test_queued_audio_shortens_the_wait(self):
        self.assertTrue(ready_to_play(1.0, 2.1, 4.0, 64, first_s=0.4, first_t=1.0))


if __name__ == "__main__":
    unittest.main()
