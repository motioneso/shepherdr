#!/usr/bin/env python3
"""herdr-voice: the local voice for Herdr's chat call.

One always-on service on the RTX 5060 Ti. A call is one websocket on 127.0.0.1:<port>.
Hearing is faster-whisper, the end of speech is Silero VAD (CPU), the middle is Claude Haiku
(tool calls run in the caller, which owns the chat) and the voice is Kokoro.

Wire format (caller <-> service)
  caller -> service
    text   {"type":"start","prompt":str,"tools":[{name,description,input_schema}],"greeting":str}
    text   {"type":"update","text":str,"speak":bool}      speak: say it now; else a note for the next turn
    text   {"type":"tool_result","id":str,"result":str,"is_error":bool}
    binary 16 kHz mono PCM16 (the microphone, any chunk size)
  service -> caller
    text   {"type":"ready"} {"type":"state","state":"listening|thinking"} {"type":"interrupt"}
           {"type":"tool_call","id","name","input"} {"type":"user_transcript","text"}
           {"type":"agent_response","text"} {"type":"metric",...} {"type":"error","message"}
    binary 16 kHz mono PCM16 (the voice)

Environment (see ~/.config/herdr-voice/env): VOICE_PORT, ANTHROPIC_API_KEY, VOICE_STT_MODEL,
VOICE_STT_COMPUTE, VOICE_LLM_MODEL, VOICE_END_MS, VOICE_VOICE, VOICE_GPU_MATCH.
"""
import asyncio
import json
import os
import re
import resource
import sys
import time
from concurrent.futures import ThreadPoolExecutor

import numpy as np

os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("CUDA_DEVICE_ORDER", "PCI_BUS_ID")

PORT = int(os.environ.get("VOICE_PORT", "0") or 0)
STT_MODEL = os.environ.get("VOICE_STT_MODEL", "mobiuslabsgmbh/faster-whisper-large-v3-turbo")
STT_COMPUTE = os.environ.get("VOICE_STT_COMPUTE", "int8_float16")
LLM_MODEL = os.environ.get("VOICE_LLM_MODEL", "claude-haiku-5-5")
LLM_BACKEND = os.environ.get("VOICE_LLM_BACKEND", "api")
END_MS = int(os.environ.get("VOICE_END_MS", "600"))
VOICE = os.environ.get("VOICE_VOICE", "af_heart")
HOSTS = [h.strip() for h in os.environ.get("VOICE_HOSTS", "127.0.0.1").split(",") if h.strip()]
GPU_MATCH = os.environ.get("VOICE_GPU_MATCH", "5060")
SPEECH_HINT = os.environ.get("VOICE_HINT", "Herdr, Shepherdr, Claude, Bellwethr.")

FRAME = 512  # Silero frame at 16 kHz: 32 ms
FRAME_MS = 32
START_FRAMES = 3
BARGE_MS = 300
MAX_UTT_S = 30
HISTORY_MAX = 40

STYLE = ("\n- You are being heard, not read: plain short spoken sentences, no markdown, lists, emoji or symbols."
         "\n- Keep each reply to a sentence or two unless the person asks for more.")


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, file=sys.stderr, flush=True)


# ---------------------------------------------------------------- models

import torch  # noqa: E402

if not torch.cuda.is_available() or GPU_MATCH not in torch.cuda.get_device_name(0):
    log("refusing to start: visible GPU is", torch.cuda.get_device_name(0) if torch.cuda.is_available() else "none",
        "(need", GPU_MATCH, ")")
    sys.exit(3)

from faster_whisper import WhisperModel  # noqa: E402
from kokoro import KPipeline  # noqa: E402
import onnxruntime as ort  # noqa: E402
import faster_whisper  # noqa: E402
from scipy.signal import resample_poly  # noqa: E402

stt = None
tts = None
vad_session = None
stt_pool = ThreadPoolExecutor(1, "stt")
tts_pool = ThreadPoolExecutor(1, "tts")
stats = {"calls": 0, "turns": 0}


def load_models():
    global stt, tts, vad_session
    t = time.time()
    stt = WhisperModel(STT_MODEL, device="cuda", compute_type=STT_COMPUTE)
    tts = KPipeline(lang_code="a", repo_id="hexgrad/Kokoro-82M", device="cuda")
    o = ort.SessionOptions()
    o.intra_op_num_threads = 1
    o.inter_op_num_threads = 1
    o.log_severity_level = 4
    vad_session = ort.InferenceSession(
        os.path.join(os.path.dirname(faster_whisper.__file__), "assets", "silero_vad_v6.onnx"),
        sess_options=o, providers=["CPUExecutionProvider"])
    # warm both GPU models so the first call is not slow
    list(stt.transcribe(np.zeros(16000, dtype=np.float32), language="en")[0])
    synth("Ready.")
    log(f"models loaded in {time.time() - t:.1f}s on {torch.cuda.get_device_name(0)}")


class Vad:
    """Streaming Silero: one 512-sample frame in, a speech probability out."""

    def __init__(self):
        self.h = np.zeros((1, 1, 128), dtype=np.float32)
        self.c = np.zeros((1, 1, 128), dtype=np.float32)
        self.ctx = np.zeros(64, dtype=np.float32)

    def __call__(self, frame):
        x = np.concatenate([self.ctx, frame])[None, :].astype(np.float32)
        out, self.h, self.c = vad_session.run(None, {"input": x, "h": self.h, "c": self.c})
        self.ctx = frame[-64:]
        return float(np.asarray(out).reshape(-1)[0])


def synth(text):
    """Kokoro: text -> 16 kHz PCM16 bytes."""
    parts = []
    for r in tts(text, voice=VOICE, speed=1.0):
        a = r.audio.cpu().numpy() if hasattr(r.audio, "cpu") else np.asarray(r.audio)
        parts.append(a)
    if not parts:
        return b""
    a = resample_poly(np.concatenate(parts), 2, 3)
    return (np.clip(a, -1, 1) * 32767).astype(np.int16).tobytes()


def hear(audio):
    segs, _ = stt.transcribe(audio, language="en", beam_size=1, condition_on_previous_text=False,
                             initial_prompt=SPEECH_HINT, vad_filter=False, temperature=0.0)
    keep = []
    for s in segs:
        if s.no_speech_prob > 0.6 and s.avg_logprob < -1.0:
            continue
        keep.append(s.text)
    return " ".join(keep).strip()


NOISE = {"you", "thank you.", "thanks for watching!", "bye.", "thank you", "."}


def clean_for_speech(s):
    s = re.sub(r"https?://\S+", "a link", s)
    s = re.sub(r"[*_`#>]+", "", s)
    return re.sub(r"\s+", " ", s).strip()


SENT_END = re.compile(r"([.!?]+[\"')\]]*)(\s+|$)|\n+")
CLAUSE = re.compile(r"[,;:]\s")


class Splitter:
    """Turns streamed text into speakable pieces; the first piece flushes early for a quick start."""

    def __init__(self):
        self.buf = ""
        self.first = True

    def feed(self, text):
        self.buf += text
        out = []
        while True:
            m = SENT_END.search(self.buf)
            cut = m.end() if m else 0
            if self.first and not m:
                c = CLAUSE.search(self.buf, 20)
                if c:
                    cut = c.end()
            if not cut:
                break
            piece, self.buf = self.buf[:cut], self.buf[cut:]
            piece = clean_for_speech(piece)
            if piece:
                out.append(piece)
                self.first = False
        return out

    def rest(self):
        piece = clean_for_speech(self.buf)
        self.buf = ""
        return [piece] if piece else []


# ---------------------------------------------------------------- the middle

class ApiMiddle:
    """Claude through the Anthropic API. Swappable: anything with stream(system, tools, messages)."""

    def __init__(self):
        import anthropic
        key = os.environ.get("ANTHROPIC_API_KEY", "")
        if not key:
            raise RuntimeError("No ANTHROPIC_API_KEY for the voice service.")
        self.client = anthropic.AsyncAnthropic(api_key=key, base_url="https://api.anthropic.com", max_retries=1, timeout=30)

    async def stream(self, system, tools, messages, on_text):
        """Runs one model call; on_text(str) gets text as it streams. Returns (blocks, stop_reason)."""
        kw = dict(model=LLM_MODEL, max_tokens=400, system=system, messages=messages,
                  thinking={"type": "disabled"}, output_config={"effort": "low"})
        if tools:
            kw["tools"] = tools
        async with self.client.messages.stream(**kw) as s:
            async for t in s.text_stream:
                on_text(t)
            m = await s.get_final_message()
        blocks = []
        for b in m.content:
            if b.type == "text":
                blocks.append({"type": "text", "text": b.text})
            elif b.type == "tool_use":
                blocks.append({"type": "tool_use", "id": b.id, "name": b.name, "input": b.input})
        return blocks, m.stop_reason


middle = None


# ---------------------------------------------------------------- one call

class Call:
    def __init__(self, ws):
        self.ws = ws
        self.vad = Vad()
        self.pending = np.zeros(0, dtype=np.float32)
        self.preroll = []
        self.in_speech = False
        self.voiced = 0
        self.silence = 0
        self.utt = []
        self.utt_frames = 0
        self.last_voiced = 0.0
        self.speech_started = 0.0
        self.play_end = 0.0
        self.system = ""
        self.tools = []
        self.history = []
        self.notes = []
        self.queue = asyncio.Queue()
        self.cur = None
        self.waiters = {}
        self.started = asyncio.Event()
        self.closed = False
        self.eos_at = 0.0
        self.eos_voiced = 0.0
        self.first_audio_at = None
        self.cpu0 = time.process_time()

    # --- output
    async def say(self, obj):
        if not self.closed:
            try:
                await self.ws.send(json.dumps(obj))
            except Exception:
                self.closed = True

    async def audio(self, pcm):
        """Sends audio, paced so the caller never holds more than ~12 s ahead."""
        now = time.monotonic()
        lead = self.play_end - now
        if lead > 12:
            await asyncio.sleep(lead - 12)
        for i in range(0, len(pcm), 64000):
            if self.closed:
                return
            await self.ws.send(pcm[i:i + 64000])
        now = time.monotonic()
        self.play_end = max(self.play_end, now) + len(pcm) / 2 / 16000
        if self.first_audio_at is None:
            self.first_audio_at = now
            if self.eos_voiced:
                met = {"type": "metric", "end_of_speech_wait_ms": round((self.eos_at - self.eos_voiced) * 1000),
                       "last_voice_to_first_audio_ms": round((now - self.eos_voiced) * 1000),
                       "decision_to_first_audio_ms": round((now - self.eos_at) * 1000)}
                log("delay: wait %d ms, then %d ms to first audio (%d ms from last voice)" % (
                    met["end_of_speech_wait_ms"], met["decision_to_first_audio_ms"], met["last_voice_to_first_audio_ms"]))
                await self.say(met)
                self.eos_voiced = 0.0

    def speaking(self):
        return time.monotonic() < self.play_end

    # --- input
    async def mic(self, data):
        a = np.frombuffer(data[: len(data) & ~1], dtype=np.int16).astype(np.float32) / 32768
        self.pending = np.concatenate([self.pending, a]) if len(self.pending) else a
        while len(self.pending) >= FRAME:
            f, self.pending = self.pending[:FRAME], self.pending[FRAME:]
            await self.frame(f)

    async def frame(self, f):
        p = self.vad(f)
        now = time.monotonic()
        if p >= 0.5:
            self.last_voiced = now
        if not self.in_speech:
            self.preroll.append(f)
            self.preroll = self.preroll[-10:]
            self.voiced = self.voiced + 1 if p >= 0.5 else 0
            if self.voiced >= START_FRAMES:
                self.in_speech = True
                self.silence = 0
                self.speech_started = now
                self.utt = list(self.preroll)
                self.utt_frames = len(self.utt)
                self.preroll = []
                self.barged = False
            return
        self.utt.append(f)
        self.utt_frames += 1
        self.silence = 0 if p >= 0.35 else self.silence + 1
        # talking over the voice
        if (self.speaking() or (self.cur and not self.cur.done())) and not self.barged \
                and now - self.speech_started >= BARGE_MS / 1000 and self.silence == 0:
            self.barged = True
            await self.interrupt()
        if self.silence * FRAME_MS >= END_MS or self.utt_frames * FRAME_MS >= MAX_UTT_S * 1000:
            audio = np.concatenate(self.utt)
            keep = max(0, len(audio) - max(0, self.silence - 3) * FRAME)
            audio = audio[:keep]
            self.in_speech = False
            self.voiced = 0
            self.utt = []
            self.vad = Vad()
            if len(audio) >= 16000 * 0.3:
                self.eos_at = now
                self.eos_voiced = self.last_voiced
                asyncio.create_task(self.utterance(audio))

    async def interrupt(self):
        if self.cur and not self.cur.done():
            self.cur.cancel()
        if self.speaking() or self.cur is not None:
            await self.say({"type": "interrupt"})
        self.play_end = 0.0

    async def utterance(self, audio):
        t = time.monotonic()
        text = await asyncio.get_running_loop().run_in_executor(stt_pool, hear, audio)
        log(f"heard {len(audio) / 16000:.1f}s in {(time.monotonic() - t) * 1000:.0f} ms: {text!r}")
        if not text or text.lower() in NOISE:
            return
        self.first_audio_at = None
        await self.say({"type": "user_transcript", "text": text})
        await self.say({"type": "state", "state": "thinking"})
        # a new person's turn replaces a reply still being made
        if self.cur and not self.cur.done():
            self.cur.cancel()
            await self.say({"type": "interrupt"})
            self.play_end = 0.0
        await self.queue.put(("user", text))

    # --- turns
    async def worker(self):
        await self.started.wait()
        while not self.closed:
            item = await self.queue.get()
            kind, text = item[0], item[1]
            if kind == "update":
                # wait until the person has stopped talking
                while self.in_speech and not self.closed:
                    await asyncio.sleep(0.1)
            self.cur = asyncio.create_task(self.turn(kind, text))
            await asyncio.wait({self.cur})

    async def turn(self, kind, text):
        body = text
        if self.notes:
            body = "\n".join(self.notes) + "\n" + body
            self.notes = []
        self.history.append({"role": "user", "content": body})
        spoken = []
        try:
            await self.run_llm(spoken)
        except asyncio.CancelledError:
            if spoken:
                self.history.append({"role": "assistant", "content": " ".join(spoken) + " [interrupted]"})
            raise
        except Exception as e:  # noqa: BLE001
            log("turn failed:", repr(e)[:300])
            await self.say({"type": "error", "message": f"The voice model failed: {str(e)[:200]}"})
        finally:
            self.trim()
            await self.say({"type": "state", "state": "listening"})
            stats["turns"] += 1

    def trim(self):
        while len(self.history) > HISTORY_MAX:
            self.history.pop(0)
        while self.history and not (self.history[0]["role"] == "user" and isinstance(self.history[0]["content"], str)):
            self.history.pop(0)

    async def run_llm(self, spoken):
        msgs = self.history
        if middle is None:
            raise RuntimeError("no Anthropic key is set for the voice service")
        for _ in range(5):
            sp = Splitter()
            q = asyncio.Queue()

            def on_text(t):
                for piece in sp.feed(t):
                    q.put_nowait(piece)

            async def speaker():
                while True:
                    piece = await q.get()
                    if piece is None:
                        return
                    pcm = await asyncio.get_running_loop().run_in_executor(tts_pool, synth, piece)
                    spoken.append(piece)
                    await self.audio(pcm)

            spk = asyncio.create_task(speaker())
            try:
                blocks, stop = await middle.stream(self.system, self.tools, msgs, on_text)
                for piece in sp.rest():
                    q.put_nowait(piece)
            except BaseException:
                spk.cancel()
                raise
            q.put_nowait(None)
            await spk
            text = " ".join(b["text"] for b in blocks if b["type"] == "text").strip()
            calls = [b for b in blocks if b["type"] == "tool_use"]
            if text:
                await self.say({"type": "agent_response", "text": text})
            if not calls:
                if blocks:
                    msgs.append({"role": "assistant", "content": blocks})
                return
            results = []
            for c in calls:
                r, err = await self.client_tool(c)
                results.append({"type": "tool_result", "tool_use_id": c["id"], "content": r, "is_error": err})
            msgs.append({"role": "assistant", "content": blocks})
            msgs.append({"role": "user", "content": results})
            spoken.clear()

    async def client_tool(self, c):
        fut = asyncio.get_running_loop().create_future()
        self.waiters[c["id"]] = fut
        await self.say({"type": "tool_call", "id": c["id"], "name": c["name"], "input": c["input"]})
        try:
            return await asyncio.wait_for(fut, 25)
        except asyncio.TimeoutError:
            return "The tool did not answer.", True
        finally:
            self.waiters.pop(c["id"], None)

    # --- control
    async def control(self, m):
        t = m.get("type")
        if t == "start":
            self.system = str(m.get("prompt", "")) + STYLE
            self.tools = [{"name": x["name"], "description": x.get("description", ""),
                           "input_schema": x.get("input_schema") or {"type": "object", "properties": {}}}
                          for x in m.get("tools", [])][:8]
            greet = clean_for_speech(str(m.get("greeting", "")))
            self.started.set()
            await self.say({"type": "ready"})
            await self.say({"type": "state", "state": "listening"})
            if greet:
                self.history.append({"role": "user", "content": "[Update] The call just connected."})
                self.history.append({"role": "assistant", "content": greet})
                self.eos_voiced = 0.0
                await self.audio(await asyncio.get_running_loop().run_in_executor(tts_pool, synth, greet))
        elif t == "update":
            text = str(m.get("text", ""))[:4000]
            if m.get("speak"):
                await self.queue.put(("update", text))
            else:
                self.notes.append(text)
                self.notes = self.notes[-6:]
        elif t == "tool_result":
            f = self.waiters.get(m.get("id"))
            if f and not f.done():
                f.set_result((str(m.get("result", ""))[:12000], bool(m.get("is_error"))))

    async def run(self):
        w = asyncio.create_task(self.worker())
        try:
            async for msg in self.ws:
                if isinstance(msg, bytes):
                    if self.started.is_set() and len(msg) <= 256 * 1024:
                        await self.mic(msg)
                else:
                    try:
                        await self.control(json.loads(msg))
                    except (ValueError, KeyError):
                        pass
        finally:
            self.closed = True
            w.cancel()
            if self.cur:
                self.cur.cancel()
            for f in self.waiters.values():
                if not f.done():
                    f.cancel()


async def handle(ws):
    stats["calls"] += 1
    log("call open")
    try:
        await Call(ws).run()
    except Exception as e:  # noqa: BLE001
        log("call error:", repr(e)[:300])
    log("call closed")


def health(connection, request):
    if request.path == "/health":
        import json as j
        body = j.dumps({"ok": True, "calls": stats["calls"], "turns": stats["turns"], "gpu": torch.cuda.get_device_name(0),
                        "stt": STT_MODEL, "llm": LLM_MODEL, "cpu_s": round(time.process_time(), 1),
                        "rss_mb": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss // 1024}).encode()
        return connection.respond(200, body.decode())
    return None


async def main():
    global middle
    import websockets
    load_models()
    try:
        middle = ApiMiddle()
    except RuntimeError as e:
        log("no middle model:", e)
    async with websockets.serve(handle, HOSTS, PORT, process_request=health, max_size=1 << 20, ping_interval=20):
        log("listening on %s:%d" % (",".join(HOSTS), PORT))
        await asyncio.Future()


if __name__ == "__main__":
    if not PORT:
        log("VOICE_PORT is not set")
        sys.exit(2)
    asyncio.run(main())
