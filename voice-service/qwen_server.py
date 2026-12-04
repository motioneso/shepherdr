#!/usr/bin/env python3
"""herdr-qwen-voice: Qwen3-TTS 0.6B (CustomVoice presets, or the Base model cloning one reference clip) for the call, as its own small service.

Runs in the Qwen Python environment, on the RTX 5060 Ti only. The call service posts one sentence and reads
back 16 kHz mono PCM16 while it is still being made. Same wire format as the Ming service.

  POST /speak  {"text": "...", "voice": "ryan"}  ->  raw PCM16 until the sentence ends (connection close ends it)
  GET  /health                                   ->  JSON

Environment: QWEN_PORT (required), QWEN_HOST (127.0.0.1), QWEN_MODEL (Hub id or folder; a Base model clones QWEN_REF with
its words in QWEN_REF_TEXT), QWEN_SPEAKER (ryan, presets only),
QWEN_FIRST (frames before the first audio, 4), QWEN_CHUNK (frames per later chunk, 8), QWEN_TEMP (0.9),
QWEN_GPU_MATCH (5060), QWEN_MAX_SEQ (1024).
"""
import json
import os
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

os.environ.setdefault("CUDA_DEVICE_ORDER", "PCI_BUS_ID")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

PORT = int(os.environ.get("QWEN_PORT", "0") or 0)
HOST = os.environ.get("QWEN_HOST", "127.0.0.1")
MODEL = os.environ.get("QWEN_MODEL", "Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice")
SPEAKER = os.environ.get("QWEN_SPEAKER", "ryan").lower()
REF = os.environ.get("QWEN_REF", os.path.expanduser("~/.local/share/herdr-voice/ming/ref.wav"))
REF_TEXT = os.environ.get("QWEN_REF_TEXT", os.path.expanduser("~/.local/share/herdr-voice/ming/ref.txt"))
FX = os.environ.get("QWEN_FX", "") not in ("", "0")
FIRST = int(os.environ.get("QWEN_FIRST", "4"))
CHUNK = int(os.environ.get("QWEN_CHUNK", "8"))
TEMP = float(os.environ.get("QWEN_TEMP", "0.9"))
GPU_MATCH = os.environ.get("QWEN_GPU_MATCH", "5060")
MAX_SEQ = int(os.environ.get("QWEN_MAX_SEQ", "1024"))
MAX_PIECE = 200  # characters; longer text is cut at a comma or space and spoken in parts
IN_SR, OUT_SR = 24000, 16000
RATIO_IN, RATIO_OUT = 3, 2
CTX_FRAMES = 25  # codec frames of earlier speech fed to the vocoder so chunk joins stay clean
SAMPLES_PER_FRAME = IN_SR * 4 // 50  # 12.5 frames per second -> 1920 samples
EDGE = 240  # 24 kHz samples of context and look-ahead for the resampler (a multiple of RATIO_IN)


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
            out.append(text[:limit].strip())
            text = text[limit:].strip()
            continue
        out.append(text[:cut + 1].strip())
        text = text[cut + 1:].strip()
    if text:
        out.append(text)
    return out


class Resampler:
    """24 kHz float to 16 kHz PCM16 in pieces, holding back EDGE samples so every join has context on both sides."""

    def __init__(self, torch, torchaudio):
        self.t, self.ta = torch, torchaudio
        self.buf = torch.zeros(0)
        self.done = 0  # input samples already turned into output (a multiple of RATIO_IN)

    def _run(self, final):
        t = self.t
        s = max(0, self.done - EDGE)
        if final:
            n = len(self.buf) - self.done
            if n <= 0:
                return b""
            seg = self.buf[s:]
            seg = t.nn.functional.pad(seg, (0, (-len(seg)) % RATIO_IN))
        else:
            n = ((len(self.buf) - EDGE - self.done) // RATIO_IN) * RATIO_IN
            if n <= 0:
                return b""
            seg = self.buf[s:self.done + n + EDGE]
        y = self.ta.functional.resample(seg, IN_SR, OUT_SR)
        skip = (self.done - s) // RATIO_IN * RATIO_OUT
        y = y[skip:skip + n * RATIO_OUT // RATIO_IN]
        self.done += n
        return (y.clamp(-1, 1) * 32767).short().cpu().numpy().tobytes()

    def feed(self, a):
        self.buf = self.t.cat([self.buf, a.float().cpu()])
        return self._run(False)

    def finish(self):
        return self._run(True)


class TechFilter:
    """Light real-time effect on 16 kHz PCM16 blocks: a little presence, a slow short-delay flanger and a faint ring.

    It only looks backwards, so it adds no delay and no pauses. Switch it on with QWEN_FX=1.
    """

    RATE = 16000
    HIST = 128  # samples of past input kept for the delay tap

    def __init__(self):
        import numpy as np
        self.n = 0
        self.hist = np.zeros(self.HIST)
        self.prev = 0.0

    def run(self, pcm):
        import numpy as np
        x = np.frombuffer(pcm, np.int16).astype(np.float64) / 32768
        if not len(x):
            return pcm
        t = (self.n + np.arange(len(x))) / self.RATE
        self.n += len(x)
        full = np.concatenate([self.hist, x])
        off = self.HIST + np.arange(len(x))
        # presence: add a share of the high-passed signal
        lead = np.concatenate([[self.prev], x[:-1]])
        y = x + 0.45 * (x - 0.92 * lead)
        # flanger: one delayed copy, delay swings between 1 and 3.5 ms
        d = (2.25 + 1.25 * np.sin(2 * np.pi * 0.35 * t)) * self.RATE / 1000
        pos = off - d
        i0 = np.floor(pos).astype(int)
        fr = pos - i0
        tap = full[i0] * (1 - fr) + full[i0 + 1] * fr
        y = (y + 0.45 * tap) / 1.25
        # ring: faint metallic edge
        y = y * (1 - 0.12) + 0.12 * y * np.sin(2 * np.pi * 110 * t)
        self.hist = full[-self.HIST:]
        self.prev = x[-1]
        return (np.clip(y, -1, 1) * 32767).astype(np.int16).tobytes()


class Engine:
    def __init__(self):
        import torch
        import torchaudio
        if not torch.cuda.is_available() or GPU_MATCH not in torch.cuda.get_device_name(0):
            log("refusing to start: visible GPU is",
                torch.cuda.get_device_name(0) if torch.cuda.is_available() else "none", "(need", GPU_MATCH, ")")
            sys.exit(3)
        self.torch, self.torchaudio = torch, torchaudio
        import qwen_fast
        from qwen_tts import Qwen3TTSModel
        self.qf = qwen_fast
        self.wrap = Qwen3TTSModel.from_pretrained(MODEL, device_map="cuda:0", dtype=torch.bfloat16)
        self.m = self.wrap.model
        self.clone = self.m.tts_model_type == "base"
        if not self.clone and self.m.tts_model_type != "custom_voice":
            log("QWEN_MODEL must be a CustomVoice or Base model")
            sys.exit(4)
        self.talker, self.cfg = self.m.talker, self.m.config.talker_config
        self.speakers = [] if self.clone else [s.lower() for s in self.wrap.get_supported_speakers()]
        self.ref_code = None
        if self.clone:
            with open(REF_TEXT, encoding="utf-8") as f:
                ref_text = f.read().strip()
            self.prompt = self.wrap.create_voice_clone_prompt(ref_audio=REF, ref_text=ref_text)
            self.ref_code = self.prompt[0].ref_code.to("cuda:0")  # earlier speech for the vocoder to start from
        elif SPEAKER not in self.speakers:
            log("unknown speaker", SPEAKER, "of", self.speakers)
            sys.exit(5)
        dt = torch.bfloat16
        self.pg = qwen_fast.PredictorGraph(self.talker.code_predictor, self.cfg.hidden_size, "cuda:0", dt, TEMP, 50)
        self.tg = qwen_fast.TalkerGraph(self.talker.model, self.cfg, "cuda:0", dt, MAX_SEQ)
        self.pg.capture(0)
        self.tg.capture(0)
        self.stash = {}

        class Stash(Exception):
            pass

        def grab(**kw):  # the stock pipeline builds the prompt, then hands it here instead of generating
            self.stash.update(kw)
            raise Stash()

        self.talker.generate = grab
        self.Stash = Stash
        self.lock = threading.Lock()

    def _prompt(self, text, speaker):
        self.stash.clear()
        try:
            if self.clone:
                self.wrap.generate_voice_clone(text=text, language="English", voice_clone_prompt=self.prompt)
            else:
                self.wrap.generate_custom_voice(text=text, language="English", speaker=speaker)
        except self.Stash:
            pass
        s = self.stash
        return s["inputs_embeds"], s["attention_mask"], s["trailing_text_hidden"], s["tts_pad_embed"]

    def _wave(self, window):
        wav, _ = self.m.speech_tokenizer.decode({"audio_codes": window.unsqueeze(0)})
        return self.torch.as_tensor(wav[0]).flatten()

    def _piece(self, text, speaker):
        torch = self.torch
        args = self._prompt(text, speaker)
        rs = Resampler(torch, self.torchaudio)
        fx = TechFilter() if FX else None
        codes = None if self.ref_code is None else self.ref_code[-CTX_FRAMES:]
        for c in self.qf.stream_codes(self.talker, *args, self.cfg, self.pg, self.tg, FIRST, CHUNK, TEMP):
            codes = c if codes is None else torch.cat([codes, c])
            n_new = c.shape[0]
            ctx = min(CTX_FRAMES, codes.shape[0] - n_new)
            audio = self._wave(codes[-(n_new + ctx):])
            out = rs.feed(audio[ctx * SAMPLES_PER_FRAME:])
            if out:
                yield fx.run(out) if fx else out
        out = rs.finish()
        if out:
            yield fx.run(out) if fx else out

    def speak(self, text, voice=None):
        """Yields 16 kHz PCM16 byte blocks for `text`."""
        speaker = (voice or SPEAKER).lower()
        if speaker not in self.speakers:
            speaker = SPEAKER
        with self.lock, self.torch.inference_mode():
            for part in split_text(text):
                yield from self._piece(part, speaker)


ENGINE = None


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"  # the body ends when the connection closes

    def log_message(self, *a):
        pass

    def do_GET(self):
        if self.path != "/health":
            self.send_error(404)
            return
        body = json.dumps({"ok": ENGINE is not None, "model": MODEL, "speaker": "clone" if ENGINE.clone else SPEAKER,
                           "speakers": ENGINE.speakers, "gpu": ENGINE.torch.cuda.get_device_name(0)}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.path != "/speak":
            self.send_error(404)
            return
        try:
            n = max(0, min(int(self.headers.get("Content-Length", "0")), 1 << 20))
            req = json.loads(self.rfile.read(n) or b"{}")
            text = str(req.get("text", "")).strip()
            voice = req.get("voice")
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
        gen = ENGINE.speak(text, voice)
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
        log("QWEN_PORT is not set")
        sys.exit(2)
    t = time.time()
    ENGINE = Engine()
    for _ in ENGINE.speak("Ready."):
        pass
    log("qwen loaded in %.1f s on %s" % (time.time() - t, ENGINE.torch.cuda.get_device_name(0)))
    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    srv.daemon_threads = True
    srv.serve_forever()


if __name__ == "__main__":
    main()
