"""Client for Home Assistant Cloud speech (plain standard library, so tests can load it)."""
import http.client
import json
import subprocess
import time
from urllib.parse import urlsplit


class HaDown(Exception):
    """Home Assistant could not give audio in time; the caller falls back to Kokoro."""


class HaClient:
    COOLDOWN = 20.0  # seconds to skip Home Assistant after a failure, so each sentence does not wait on it

    def __init__(self, url, token, voice="EthanNeural", language="en-GB", engine="tts.home_assistant_cloud", budget=3.0):
        u = urlsplit(url)
        self.scheme, self.host, self.port = u.scheme or "http", u.hostname, u.port or (443 if u.scheme == "https" else 80)
        self.token, self.voice, self.language, self.engine, self.budget = token, voice, language, engine, budget
        self.down_until = 0.0

    def usable(self):
        return bool(self.host and self.token) and time.monotonic() >= self.down_until

    def _conn(self, timeout):
        cls = http.client.HTTPSConnection if self.scheme == "https" else http.client.HTTPConnection
        return cls(self.host, self.port, timeout=timeout)

    def fetch(self, text, deadline):
        """Returns (audio bytes, format). Raises on any failure or when the deadline passes."""
        body = json.dumps({"engine_id": self.engine, "message": text, "language": self.language,
                           "options": {"voice": self.voice}})
        h = {"Authorization": "Bearer " + self.token, "Content-Type": "application/json"}
        path = json.loads(self._call("POST", "/api/tts_get_url", body, h, deadline))["path"]
        data = self._call("GET", path, None, h, deadline)  # the proxy waits until the audio is made
        if not data:
            raise OSError("no audio")
        return data

    def _call(self, method, path, body, headers, deadline):
        conn = self._conn(max(0.1, deadline - time.monotonic()))
        try:
            conn.request(method, path, body, headers)
            r = conn.getresponse()
            if r.status != 200:
                raise OSError("%s status %d" % (path.split("/")[-1][:20], r.status))
            return r.read()
        finally:
            conn.close()

    def fail(self):
        """Rests Home Assistant for COOLDOWN (also used when the caller's own timer runs out)."""
        self.down_until = time.monotonic() + self.COOLDOWN

    def speak(self, text):
        """Text -> 16 kHz mono PCM16 bytes. Raises HaDown on failure (and rests for COOLDOWN)."""
        deadline = time.monotonic() + self.budget
        try:
            data = self.fetch(text, deadline)
            p = subprocess.run(["ffmpeg", "-v", "error", "-i", "pipe:0", "-f", "s16le", "-ac", "1", "-ar", "16000", "pipe:1"],
                               input=data, capture_output=True, timeout=max(1.0, deadline - time.monotonic() + 2))
            if p.returncode != 0 or not p.stdout:
                raise OSError("could not decode audio")
            return p.stdout
        except Exception as e:  # noqa: BLE001  any failure means Kokoro speaks the sentence
            self.fail()
            raise HaDown(str(e)[:120]) from e
