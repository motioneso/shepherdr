"""Client for the Ming voice service (plain standard library, so tests can load it)."""
import http.client
import json
import time


class MingDown(Exception):
    """The Ming service could not give audio; the caller falls back to Kokoro."""


class MingClient:
    BLOCK = 8192
    COOLDOWN = 20.0  # seconds to skip Ming after a failure, so each sentence does not wait on a dead service

    def __init__(self, host, port, connect_timeout=1.0, read_timeout=6.0):
        self.host, self.port = host, port
        self.connect_timeout, self.read_timeout = connect_timeout, read_timeout
        self.down_until = 0.0

    def usable(self):
        return time.monotonic() >= self.down_until

    def stream(self, text, stop=None):
        """Yields PCM16 blocks. Raises MingDown if nothing could be read at all. `stop` is a threading.Event."""
        conn = http.client.HTTPConnection(self.host, self.port, timeout=self.connect_timeout)
        got = False
        odd = b""
        try:
            conn.request("POST", "/speak", json.dumps({"text": text}), {"Content-Type": "application/json"})
            conn.sock.settimeout(self.read_timeout)
            resp = conn.getresponse()
            if resp.status != 200:
                raise OSError("status %d" % resp.status)
            while not (stop and stop.is_set()):
                b = resp.read1(self.BLOCK)
                if not b:
                    break
                got = True
                b = odd + b
                odd = b[len(b) - len(b) % 2:]
                b = b[:len(b) - len(odd)]
                if b:
                    yield b
            if not got:
                raise OSError("no audio")
        except (OSError, http.client.HTTPException) as e:
            if not got:
                self.down_until = time.monotonic() + self.COOLDOWN
                raise MingDown(str(e)) from e
            raise
        finally:
            conn.close()


def ready_to_play(got_s, gen_s, lead_s, chars, cps=16.0, margin=1.15, first_s=0.0, first_t=0.0):
    """True once playback can start without stalling before the sentence ends.

    got_s    seconds of audio made so far
    gen_s    seconds spent making it, counted from the request
    lead_s   seconds of earlier audio still queued ahead of this sentence
    chars    length of the sentence, used to guess its total length
    first_s  seconds of audio in the first chunk
    first_t  time the first chunk arrived (the fixed startup cost, left out of the rate)
    """
    if got_s - first_s < 0.5:
        return False
    r = (gen_s - first_t) / (got_s - first_s)  # seconds of work per second of audio
    if r <= 1.0:
        return True
    total = chars / cps
    return got_s + lead_s / r >= total * (1.0 - 1.0 / r) * margin
