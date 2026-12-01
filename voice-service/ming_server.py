#!/usr/bin/env python3
"""herdr-ming-voice: the Ming-3.0-tts clone voice for the call, as its own small service.

Runs in the Ming Python environment (torch 2.7 / CUDA 12.8), on the RTX 5060 Ti only.
The call service posts one sentence and reads back 16 kHz mono PCM16 while it is still being made.

  POST /speak  {"text": "..."}  ->  raw PCM16 until the sentence ends (connection close ends it)
  GET  /health                  ->  JSON

Environment: MING_PORT (required), MING_HOST (127.0.0.1), MING_SRC, MING_MODEL, MING_REF (wav), MING_REF_TEXT (txt),
MING_STEPS (4), MING_CFG (2.0), MING_FIRST (4 patches before the first audio), MING_CHUNK (5), MING_GPU_MATCH (5060).
"""
import json
import os
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

os.environ.setdefault("CUDA_DEVICE_ORDER", "PCI_BUS_ID")

PORT = int(os.environ.get("MING_PORT", "0") or 0)
HOST = os.environ.get("MING_HOST", "127.0.0.1")
HOME = os.path.expanduser("~/.local/share/herdr-voice/ming")
SRC = os.environ.get("MING_SRC", HOME + "/src")
MODEL = os.environ.get("MING_MODEL", HOME + "/model")
REF = os.environ.get("MING_REF", HOME + "/ref.wav")
REF_TEXT = os.environ.get("MING_REF_TEXT", HOME + "/ref.txt")
STEPS = int(os.environ.get("MING_STEPS", "4"))
CFG = float(os.environ.get("MING_CFG", "2.0"))
FIRST = int(os.environ.get("MING_FIRST", "4"))
CHUNK = int(os.environ.get("MING_CHUNK", "5"))
GPU_MATCH = os.environ.get("MING_GPU_MATCH", "5060")
MAX_PIECE = 120  # characters; longer text is cut at a comma or space and spoken in parts
IN_SR, OUT_SR = 44100, 16000
RATIO_IN, RATIO_OUT = 441, 160  # 44100 -> 16000 in whole blocks


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, file=sys.stderr, flush=True)


def split_text(text, limit=MAX_PIECE):
    """Cuts long text into parts of at most `limit` characters, at a comma, then a space."""
    text = re.sub(r"\s+", " ", text).strip()
    out = []
    while len(text) > limit:
        cut = max(text.rfind(c, 0, limit) for c in (",", ";", ":"))
        if cut < limit // 2:
            cut = text.rfind(" ", 0, limit)
        if cut <= 0:
            cut = limit
        out.append(text[:cut + 1].strip())
        text = text[cut + 1:].strip()
    if text:
        out.append(text)
    return out


class Resampler:
    """44.1 kHz float to 16 kHz PCM16 in pieces, with context so the joins are clean."""

    def __init__(self, torch, torchaudio):
        self.t, self.ta = torch, torchaudio
        self.buf = torch.zeros(0)
        self.done = 0  # input samples already turned into output (a multiple of RATIO_IN until the end)

    def _run(self, final):
        t = self.t
        s = max(0, self.done - RATIO_IN)
        if final:
            keep_in = len(self.buf) - self.done
            if keep_in <= 0:
                return b""
            seg = self.buf[s:]
            seg = t.nn.functional.pad(seg, (0, (-len(seg)) % RATIO_IN))
        else:
            n = ((len(self.buf) - RATIO_IN - self.done) // RATIO_IN) * RATIO_IN
            if n <= 0:
                return b""
            keep_in = n
            seg = self.buf[s:self.done + n + RATIO_IN]
        y = self.ta.functional.resample(seg, IN_SR, OUT_SR)
        skip = (self.done - s) // RATIO_IN * RATIO_OUT
        y = y[skip:skip + keep_in * RATIO_OUT // RATIO_IN]
        self.done += keep_in
        return (y.clamp(-1, 1) * 32767).short().cpu().numpy().tobytes()

    def feed(self, a):
        self.buf = self.t.cat([self.buf, a.cpu()])
        return self._run(False)

    def finish(self):
        return self._run(True)


class Engine:
    def __init__(self):
        import torch
        import torchaudio
        if not torch.cuda.is_available() or GPU_MATCH not in torch.cuda.get_device_name(0):
            log("refusing to start: visible GPU is",
                torch.cuda.get_device_name(0) if torch.cuda.is_available() else "none", "(need", GPU_MATCH, ")")
            sys.exit(3)
        self.torch, self.torchaudio = torch, torchaudio
        sys.path.insert(0, SRC)
        from ming_tts import MingTTS
        import tts_tasks
        self.tts_tasks = tts_tasks
        self.m = MingTTS(MODEL, device="cuda:0", text_normalization=False)
        self.M = self.m.model
        if self.m.sample_rate != IN_SR:
            log("unexpected sample rate", self.m.sample_rate)
            sys.exit(4)
        with open(REF_TEXT, encoding="utf-8") as f:
            self.ref_text = f.read().strip()
        fl = self.M.flowloss
        orig = fl.sample
        fl.sample = lambda z, h, c, ps, **k: orig(z, h, c, ps, steps=STEPS, **{a: b for a, b in k.items() if a != "steps"})
        self.latent, self.spk = self.m.prepare_prompt(REF, True)
        self.lock = threading.Lock()

    def _patches(self, text):
        torch = self.torch
        req = self.tts_tasks.build_task_generation_kwargs(
            "TTS", text=text, language_id="English", prompt_wav_path=REF,
            prompt_text=self.ref_text, use_spk_emb=True, cfg=CFG)
        M = self.M
        state, pkv, buf, first = (None, None, None), None, [], True
        with torch.inference_mode(), torch.autocast(device_type="cuda", dtype=torch.bfloat16):
            gen = M.sample(prompt=req["prompt"], text=text, spk_emb=[e.clone() for e in self.spk],
                           instruction=None, prompt_latent=self.latent, prompt_text=self.ref_text,
                           max_decode_steps=1000, cfg=req["cfg"], sigma=req["sigma"], temperature=0,
                           use_zero_spk_emb=False)
            try:
                for tok, last in gen:
                    buf.append(tok)
                    if len(buf) >= (FIRST if first else CHUNK) or last:
                        lat = torch.cat(buf, dim=1)
                        buf = []
                        wav, state, pkv = M.audio.decode(lat, past_key_values=pkv, use_cache=True,
                                                         stream_state=state, last_chunk=last)
                        a = wav.float().reshape(-1)
                        if a.numel():
                            first = False
                            yield a
                    if last:
                        break
            finally:
                gen.close()

    def speak(self, text):
        """Yields 16 kHz PCM16 byte blocks for `text`."""
        with self.lock:
            for part in split_text(text):
                rs = Resampler(self.torch, self.torchaudio)
                for a in self._patches(part):
                    out = rs.feed(a)
                    if out:
                        yield out
                out = rs.finish()
                if out:
                    yield out


ENGINE = None


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"  # the body ends when the connection closes

    def log_message(self, *a):
        pass

    def do_GET(self):
        if self.path != "/health":
            self.send_error(404)
            return
        body = json.dumps({"ok": ENGINE is not None, "steps": STEPS,
                           "gpu": ENGINE.torch.cuda.get_device_name(0)}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.path != "/speak":
            self.send_error(404)
            return
        try:
            n = int(self.headers.get("Content-Length", "0"))
            text = str(json.loads(self.rfile.read(n) or b"{}").get("text", "")).strip()
        except (ValueError, OSError):
            self.send_error(400)
            return
        if not text:
            self.send_error(400, "no text")
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.end_headers()
        t0, first, total = time.time(), None, 0
        gen = ENGINE.speak(text)
        try:
            for block in gen:
                if first is None:
                    first = time.time() - t0
                total += len(block)
                self.wfile.write(block)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            log("caller left after %.1f s of audio" % (total / 32000))
        except Exception as e:  # noqa: BLE001
            log("speak failed:", repr(e)[:300])
        finally:
            gen.close()
        log("spoke %d chars, first audio %s, %.1f s audio in %.1f s" % (
            len(text), "%.2f s" % first if first else "none", total / 32000, time.time() - t0))


def main():
    global ENGINE
    if not PORT:
        log("MING_PORT is not set")
        sys.exit(2)
    t = time.time()
    ENGINE = Engine()
    for _ in ENGINE.speak("Ready."):
        pass
    log("ming loaded in %.1f s on %s" % (time.time() - t, ENGINE.torch.cuda.get_device_name(0)))
    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    srv.daemon_threads = True
    srv.serve_forever()


if __name__ == "__main__":
    main()
