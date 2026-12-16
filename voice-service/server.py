#!/usr/bin/env python3
"""herdr-voice: the local voice for Herdr's chat call.

One always-on service on the RTX 5060 Ti. A call is one websocket on 127.0.0.1:<port>.
Hearing is faster-whisper, the end of speech is Silero VAD (CPU), the voice is Kokoro. What the person says goes to the agent (tidied by Haiku), and the agent's reply is read out as written.

Wire format (caller <-> service)
  caller -> service
    text   {"type":"start","greeting":str,"voice":str?,"speed":float?}   voice: one of voices.ALLOWED, else the service default
    text   {"type":"update","raw":str,"speak":bool}   speak: read raw aloud (the agent's reply)
    text   {"type":"tool_result","id":str,"result":str,"is_error":bool}
    binary 16 kHz mono PCM16 (the microphone, any chunk size)
  service -> caller
    text   {"type":"ready"} {"type":"state","state":"listening|thinking|waiting"} {"type":"interrupt"}
           {"type":"tool_call","id","name":"send_to_agent","input":{"text"}} {"type":"user_transcript","text"}
           {"type":"agent_response","text"} {"type":"metric",...} {"type":"error","message"}
    binary 16 kHz mono PCM16 (the voice, and the typing sound while the agent works)

Haiku only tidies the person's words (tidy.py) before they are sent; replies are read out as written.

Environment (see ~/.config/herdr-voice/env): VOICE_PORT, ANTHROPIC_API_KEY, VOICE_STT_MODEL,
VOICE_STT_COMPUTE, VOICE_TIDY_MODEL, VOICE_TIDY_TIMEOUT, VOICE_END_MS, VOICE_VOICE, VOICE_SPEED, VOICE_GPU_MATCH,
VOICE_ENGINE (kokoro, ming for the Ming clone voice, or qwen for Qwen3-TTS; both fall back to Kokoro), MING_PORT, QWEN_PORT.
VOICE_ENGINE=ha speaks each sentence with Home Assistant Cloud speech (HA_URL, HA_TOKEN, HA_TTS_VOICE, HA_TTS_LANG, HA_TIMEOUT_S); a sentence it cannot get in time is spoken by Kokoro.
"""
import asyncio
import json
import os
import re
import resource
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import numpy as np

os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("CUDA_DEVICE_ORDER", "PCI_BUS_ID")

PORT = int(os.environ.get("VOICE_PORT", "0") or 0)
STT_MODEL = os.environ.get("VOICE_STT_MODEL", "mobiuslabsgmbh/faster-whisper-large-v3-turbo")
STT_COMPUTE = os.environ.get("VOICE_STT_COMPUTE", "int8_float16")
END_MS = int(os.environ.get("VOICE_END_MS", "1300"))
VOICE = os.environ.get("VOICE_VOICE", "af_heart")


def _speed():
    try:
        return min(1.6, max(0.7, float(os.environ.get("VOICE_SPEED", "1.15"))))
    except ValueError:
        return 1.15


SPEED = _speed()
ENGINE = os.environ.get("VOICE_ENGINE", "kokoro").strip().lower()
MING_PORT = int(os.environ.get("MING_PORT", "0") or 0)
QWEN_PORT = int(os.environ.get("QWEN_PORT", "0") or 0)
MING_CPS = float(os.environ.get("MING_CPS", "16"))  # speech rate used to guess a sentence length
MING_MARGIN = float(os.environ.get("MING_MARGIN", "1.15"))
HOSTS = [h.strip() for h in os.environ.get("VOICE_HOSTS", "127.0.0.1").split(",") if h.strip()]
GPU_MATCH = os.environ.get("VOICE_GPU_MATCH", "5060")
SPEECH_HINT = os.environ.get("VOICE_HINT", "Herdr, Shepherdr, Claude, Bellwethr.")

FRAME = 512  # Silero frame at 16 kHz: 32 ms
FRAME_MS = 32
START_FRAMES = 3
VAD_START = float(os.environ.get("VOICE_VAD_START", "0.6"))  # speech chance that opens an utterance (breaths stay below it)
# After this much quiet, Smart Turn judges whether the person has finished; END_MS is the cap when it says not yet.
TURN_MIN_MS = int(os.environ.get("VOICE_TURN_MIN_MS", "500"))
TURN_RECHECK_FRAMES = 6  # ask again every ~200 ms of quiet until END_MS
TURN_DONE = float(os.environ.get("VOICE_TURN_DONE", "0.5"))
TURN_MODEL_PATH = os.environ.get("VOICE_TURN_MODEL", os.path.expanduser("~/.local/share/herdr-voice/smart-turn/smart-turn-v3.2-cpu.onnx"))
BARGE_MS = 450          # speech over the voice this long is checked for being the person
BARGE_RECHECK_MS = 500  # an echo is checked again this often while it goes on
ECHO_TAIL_S = 2.0       # the room still rings this long after a reading is cut off
OPENING_S = 3.0         # a reading's first two words, heard this soon, are enough to know it is the echo
MAX_UTT_S = 30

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
from voices import ALLOWED, choose, lang  # noqa: E402
import listen  # noqa: E402
from speech import has_words, is_own_voice, speakable, typing, without_own_voice  # noqa: E402
from tidy import tidy  # noqa: E402
from ming_client import MingClient, MingDown, ready_to_play  # noqa: E402
from ha_client import HaClient, HaDown  # noqa: E402

stt = None
tts = {}
vad_session = None
turn_model = None
turn_pool = ThreadPoolExecutor(1, "turn")
stt_pool = ThreadPoolExecutor(1, "stt")
tts_pool = ThreadPoolExecutor(1, "tts")
stats = {"calls": 0, "turns": 0}
ALT_PORT = {"ming": MING_PORT, "qwen": QWEN_PORT}.get(ENGINE, 0)
if ENGINE in ("ming", "qwen") and not ALT_PORT:
    log(ENGINE, "engine chosen but its port is not set; using Kokoro")
ming = MingClient("127.0.0.1", ALT_PORT) if ALT_PORT else None  # the second voice engine, whichever VOICE_ENGINE names
ming_pool = ThreadPoolExecutor(2, "ming")
ha = None
if ENGINE == "ha":
    if os.environ.get("HA_URL") and os.environ.get("HA_TOKEN"):
        ha = HaClient(os.environ["HA_URL"], os.environ["HA_TOKEN"], os.environ.get("HA_TTS_VOICE", "EthanNeural"),
                      os.environ.get("HA_TTS_LANG", "en-GB"), budget=float(os.environ.get("HA_TIMEOUT_S", "3")))
    else:
        log("ha engine chosen but HA_URL or HA_TOKEN is not set; using Kokoro")
ha_pool = ThreadPoolExecutor(2, "ha")


def load_models():
    global stt, tts, vad_session, turn_model
    t = time.time()
    stt = WhisperModel(STT_MODEL, device="cuda", compute_type=STT_COMPUTE)
    # one model shared by a British and an American pipeline (only the text-to-sound rules differ)
    first = KPipeline(lang_code=lang(VOICE), repo_id="hexgrad/Kokoro-82M", device="cuda")
    other = "a" if lang(VOICE) == "b" else "b"
    tts[lang(VOICE)] = first
    tts[other] = KPipeline(lang_code=other, repo_id="hexgrad/Kokoro-82M", model=first.model)
    o = ort.SessionOptions()
    o.intra_op_num_threads = 1
    o.inter_op_num_threads = 1
    o.log_severity_level = 4
    vad_session = ort.InferenceSession(
        os.path.join(os.path.dirname(faster_whisper.__file__), "assets", "silero_vad_v6.onnx"),
        sess_options=o, providers=["CPUExecutionProvider"])
    turn_model = listen.load_turn_model(TURN_MODEL_PATH, log) if TURN_MIN_MS < END_MS else None
    if TURN_MIN_MS >= END_MS:
        log("turn check off: VOICE_TURN_MIN_MS must be below VOICE_END_MS")
    # warm both GPU models so the first call is not slow
    list(stt.transcribe(np.zeros(16000, dtype=np.float32), language="en")[0])
    for v in ALLOWED:
        synth("Ready.", voice=v)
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


def synth(text, speed=None, voice=None):
    """Kokoro: text -> 16 kHz PCM16 bytes, in the call's voice (default: the service voice)."""
    voice = voice or VOICE
    parts = []
    for r in tts[lang(voice)](text, voice=voice, speed=speed or SPEED):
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
        if listen.drop_segment(s.no_speech_prob, s.avg_logprob, s.compression_ratio):
            log("dropped a segment as noise (no_speech %.2f, logprob %.2f)" % (s.no_speech_prob, s.avg_logprob))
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


class Call:
    def __init__(self, ws):
        self.ws = ws
        self.vad = Vad()
        self.pending = np.zeros(0, dtype=np.float32)
        self.preroll = []
        self.in_speech = False
        self.voiced = 0
        self.utt_voiced = 0
        self.turn_checked = 0
        self.turn_prob = None
        self.silence = 0
        self.utt = []
        self.utt_frames = 0
        self.last_voiced = 0.0
        self.speech_started = 0.0
        self.play_end = 0.0
        self.queue = asyncio.Queue()
        self.cur = None
        self.cur_kind = None
        self.tasks = set()
        self.typing_s = 2.5
        self.voice, self.speed = VOICE, SPEED
        self.own_voice_pick = False  # the caller asked for a voice, so the Ming clone voice is skipped
        self.waiters = {}
        self.started = asyncio.Event()
        self.closed = False
        self.eos_at = 0.0
        self.eos_voiced = 0.0
        self.first_audio_at = None
        self.cpu0 = time.process_time()
        self.waiting = False
        self.typing_task = None
        self.sends = 0
        self.checking = False
        self.next_check = 0.0
        self.said = []  # [text, started, ended] of what this call read out, newest last

    # --- output
    async def say(self, obj):
        if not self.closed:
            try:
                await self.ws.send(json.dumps(obj))
            except Exception:
                self.closed = True

    async def audio(self, pcm, metric=True):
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
        if metric and self.first_audio_at is None:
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
            self.voiced = self.voiced + 1 if p >= VAD_START else 0
            if self.voiced >= START_FRAMES:
                self.in_speech = True
                self.silence = 0
                self.speech_started = now
                self.utt = list(self.preroll)
                self.utt_frames = len(self.utt)
                self.utt_voiced = self.voiced
                self.turn_checked = 0
                self.preroll = []
                self.barged = False
            return
        self.utt.append(f)
        self.utt_frames += 1
        self.silence = 0 if p >= 0.35 else self.silence + 1
        if p >= VAD_START:
            self.utt_voiced += 1
        if self.silence == 0:
            self.turn_checked = 0
            self.turn_prob = None
        # talking over the voice
        if (self.speaking() or self.reply_running()) and not self.barged and not self.checking \
                and now - self.speech_started >= BARGE_MS / 1000 and now >= self.next_check and self.silence == 0:
            self.checking = True
            self.spawn(self.barge_check(np.concatenate(self.utt)[-16000 * 5:], self.speech_started))
        over = self.silence * FRAME_MS >= listen.end_cap(self.turn_prob, END_MS) or self.utt_frames * FRAME_MS >= MAX_UTT_S * 1000
        if not over and turn_model and self.silence * FRAME_MS >= TURN_MIN_MS and self.silence - self.turn_checked >= TURN_RECHECK_FRAMES:
            self.turn_checked = self.silence
            over = await self.turn_over()
        if over:
            audio = np.concatenate(self.utt)
            keep = max(0, len(audio) - max(0, self.silence - 3) * FRAME)
            audio = audio[:keep]
            self.in_speech = False
            self.voiced = 0
            self.utt = []
            self.vad = Vad()
            voiced, self.utt_voiced = self.utt_voiced, 0
            if len(audio) >= 16000 * 0.3 and not listen.enough_speech(voiced, FRAME_MS):
                log("dropped %.1f s of sound with only %d ms of speech" % (len(audio) / 16000, voiced * FRAME_MS))
            elif len(audio) >= 16000 * 0.3:
                self.eos_at = now
                self.eos_voiced = self.last_voiced
                self.spawn(self.utterance(audio, self.speech_started))

    async def turn_over(self):
        """After a pause, asks the end-of-turn model whether the person has finished. A failure means not yet."""
        audio = np.concatenate(self.utt)
        t = time.monotonic()
        try:
            prob = await asyncio.wait_for(asyncio.get_running_loop().run_in_executor(turn_pool, turn_model.predict, audio), 0.3)
        except Exception as e:  # noqa: BLE001
            log("turn check failed:", repr(e)[:200])
            return False
        self.turn_prob = prob
        done = prob >= TURN_DONE
        log("turn check: %.2f after %d ms of quiet (%s) in %d ms" % (prob, self.silence * FRAME_MS, "finished" if done else "waiting", (time.monotonic() - t) * 1000))
        return done

    def reply_running(self):
        return bool(self.cur and not self.cur.done() and self.cur_kind in ("reply", "update"))

    def spawn(self, coro):
        t = asyncio.create_task(coro)
        self.tasks.add(t)
        t.add_done_callback(self.tasks.discard)
        return t

    async def barge_check(self, audio, began):
        """Cuts the reading only when what is heard over it is not the reading's own echo."""
        try:
            text = await asyncio.get_running_loop().run_in_executor(stt_pool, hear, audio)
            if self.closed or not self.in_speech or self.began_of_speech() != began or self.barged:
                return
            if not has_words(text) or text.lower() in NOISE:
                return
            # own_voice returns what is left once the reading's echo is taken out: the person's words
            if self.own_voice(text, began):
                self.barged = True
                log("talk-over heard: %r" % text[:60])
                await self.interrupt()
            else:
                log("loud echo kept the reading going: %r" % text[:60])
        finally:
            self.checking = False
            self.next_check = time.monotonic() + BARGE_RECHECK_MS / 1000

    def began_of_speech(self):
        return self.speech_started

    async def interrupt(self):
        # only a reply being spoken is cut; a message still being tidied or sent must finish
        if self.reply_running():
            self.cur.cancel()
        if self.speaking() or self.reply_running():
            await self.say({"type": "interrupt"})
        self.play_end = 0.0

    async def utterance(self, audio, began=0.0):
        try:
            await self.utterance_inner(audio, began)
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001
            log("hearing failed:", repr(e)[:300])
            await self.say({"type": "error", "message": "The voice service could not hear that (%s)." % type(e).__name__})

    def own_voice(self, text, began):
        """Takes out the start of `text` when the mic heard the service's own voice (no echo cancelling on the caller)."""
        now = time.monotonic()
        self.said = [e for e in self.said if now - e[2] < 60]
        # only speech that began while a reading was playing: a short answer after it is the person's
        # (the echo of a reading that was just cut off can still arrive for a moment)
        live = [e for e in self.said if e[1] <= began <= max(e[2], self.play_end) + ECHO_TAIL_S]
        near = [e[0] for e in live]
        if not near:
            return text
        opening = [e[0] for e in live if began - e[1] < OPENING_S]
        if is_own_voice(text, near, opening):
            return ""
        return without_own_voice(text, near, opening)

    async def utterance_inner(self, audio, began=0.0):
        t = time.monotonic()
        text = await asyncio.get_running_loop().run_in_executor(stt_pool, hear, audio)
        log(f"heard {len(audio) / 16000:.1f}s in {(time.monotonic() - t) * 1000:.0f} ms, {len(text)} chars")
        if not text or text.lower() in NOISE or not has_words(text):
            return
        rest = self.own_voice(text, began)
        if rest != text:
            log("dropped its own voice from what was heard: %d of %d chars" % (len(text) - len(rest), len(text)))
            text = rest
            if not text:
                return
        self.first_audio_at = None
        await self.say({"type": "user_transcript", "text": text})
        await self.say({"type": "state", "state": "thinking"})
        # a new person's turn replaces a reply still being made
        if self.reply_running():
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
            if kind in ("update", "reply"):
                # wait until the person has stopped talking
                while self.in_speech and not self.closed:
                    await asyncio.sleep(0.1)
            self.cur_kind = kind
            self.cur = asyncio.create_task(self.direct_turn(kind, text))
            await asyncio.wait({self.cur})

    # --- direct mode: no model; the person's words go to the agent as they are and its reply is read out
    async def direct_turn(self, kind, text):
        try:
            if kind == "user":
                self.sends += 1
                t0 = time.time()
                raw_text = text
                text, ok = await tidy(text)
                log("tidy", "ok" if ok else "raw", "%d ms" % ((time.time() - t0) * 1000), "changed" if ok and text != raw_text else "same")
                result, err = await self.client_tool({"id": "direct%d" % self.sends, "name": "send_to_agent", "input": {"text": text}})
                if err:
                    log("send failed:", str(result)[:200])
                    self.waiting = False
                    await self.speak_text("I couldn't send that.")
                else:
                    self.waiting = True
                    if not self.typing_task or self.typing_task.done():
                        self.typing_task = asyncio.create_task(self.typing_loop())
            elif kind == "reply":
                self.waiting = False
                if self.typing_task:
                    self.typing_task.cancel()
                words = speakable(text)
                if words:
                    await self.say({"type": "agent_response", "text": words})
                    await self.speak_text(words)
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001
            log("direct turn failed:", repr(e)[:300])
            await self.say({"type": "error", "message": f"The voice service failed: {str(e)[:200]}"})
        finally:
            await self.say({"type": "state", "state": "waiting" if self.waiting else "listening"})
            stats["turns"] += 1

    async def speak_text(self, words):
        entry = [words, time.monotonic(), float("inf")]
        self.said.append(entry)
        try:
            await self.speak_pieces(words)
        finally:
            entry[2] = max(time.monotonic(), self.play_end)

    async def speak_pieces(self, words):
        sp = Splitter()
        for piece in sp.feed(words) + sp.rest():
            if ha and not self.own_voice_pick and ha.usable():
                t0 = time.monotonic()
                try:
                    pcm = await asyncio.wait_for(asyncio.get_running_loop().run_in_executor(ha_pool, ha.speak, piece), ha.budget + 3)
                except (HaDown, asyncio.TimeoutError) as e:
                    ha.fail()
                    log("ha voice unavailable, using Kokoro:", str(e) or "timed out")
                else:
                    log("speak ha %d ms to audio, %d chars" % ((time.monotonic() - t0) * 1000, len(piece)))
                    await self.audio(pcm, metric=False)
                    continue
            if ming and not self.own_voice_pick and ming.usable() and await self.speak_ming(piece):
                continue
            t0 = time.monotonic()
            pcm = await asyncio.get_running_loop().run_in_executor(tts_pool, synth, piece, self.speed, self.voice)
            log("speak kokoro %d ms to audio, %d chars" % ((time.monotonic() - t0) * 1000, len(piece)))
            await self.audio(pcm, metric=False)

    async def speak_ming(self, piece):
        """Streams one sentence from the Ming service. False means no audio came, so Kokoro should speak it."""
        loop = asyncio.get_running_loop()
        q = asyncio.Queue()
        stop = threading.Event()

        def pump():
            try:
                for b in ming.stream(piece, stop):
                    loop.call_soon_threadsafe(q.put_nowait, b)
                loop.call_soon_threadsafe(q.put_nowait, None)
            except Exception as e:  # noqa: BLE001
                loop.call_soon_threadsafe(q.put_nowait, e)

        loop.run_in_executor(ming_pool, pump)
        sent = False
        held, held_s, t0, first_s, first_t = [], 0.0, time.monotonic(), 0.0, 0.0
        try:
            while True:
                b = await q.get()
                if b is None or isinstance(b, Exception):
                    if isinstance(b, Exception):
                        if not sent:
                            log(ENGINE, "voice unavailable, using Kokoro:", str(b)[:120])
                            return False
                        log(ENGINE, "voice stopped part way:", str(b)[:120])
                        return True
                    for h in held:
                        await self.audio(h, metric=False)
                    return sent or bool(held)
                if sent:
                    await self.audio(b, metric=False)
                    continue
                held.append(b)
                held_s += len(b) / 2 / 16000
                if len(held) == 1:
                    first_s, first_t = held_s, time.monotonic() - t0
                lead = max(0.0, self.play_end - time.monotonic())
                if ready_to_play(held_s, time.monotonic() - t0, lead, len(piece), MING_CPS, MING_MARGIN, first_s, first_t):
                    for h in held:
                        await self.audio(h, metric=False)
                    held, sent = [], True
        finally:
            stop.set()

    async def typing_loop(self):
        """Keyboard typing while the agent works, never over the person or the voice."""
        n = 0
        await asyncio.sleep(1.0)
        end = time.monotonic() + 600
        while self.waiting and not self.closed and time.monotonic() < end:
            if not self.in_speech and not self.speaking() and not (self.cur and not self.cur.done()):
                await self.audio(typing(n, seconds=self.typing_s), metric=False)
                n += 1
            await asyncio.sleep(self.typing_s + 1.0)

    async def client_tool(self, c):
        fut = asyncio.get_running_loop().create_future()
        self.waiters[c["id"]] = fut
        await self.say({"type": "tool_call", "id": c["id"], "name": c["name"], "input": c["input"]})
        try:
            return await asyncio.wait_for(fut, 120)
        except asyncio.TimeoutError:
            return "The tool did not answer.", True
        finally:
            self.waiters.pop(c["id"], None)

    # --- control
    async def control(self, m):
        t = m.get("type")
        if t == "start":
            greet = clean_for_speech(str(m.get("greeting", "")))
            # a caller without echo cancellation mutes its mic while sound plays, so it asks for short clips
            self.typing_s = 2.5 if m.get("echo", True) else 0.8
            self.own_voice_pick = m.get("voice") in ALLOWED
            self.voice, self.speed = choose(m.get("voice"), m.get("speed"), VOICE, SPEED)
            log("call voice %s at speed %.2f" % (self.voice, self.speed))
            log("call start, caller echo cancelling:", bool(m.get("echo", True)))
            self.started.set()
            await self.say({"type": "ready"})
            await self.say({"type": "state", "state": "listening"})
            if greet:
                self.eos_voiced = 0.0
                await self.speak_text(greet)
        elif t == "update":
            raw = str(m.get("raw", ""))[:12000]
            if m.get("speak") and raw:
                await self.queue.put(("reply", raw))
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
                        m = json.loads(msg)
                        if isinstance(m, dict):
                            await self.control(m)
                    except (ValueError, KeyError, TypeError):
                        pass
        finally:
            self.closed = True
            w.cancel()
            if self.cur:
                self.cur.cancel()
            for t in list(self.tasks):
                t.cancel()
            for f in self.waiters.values():
                if not f.done():
                    f.cancel()


async def handle(ws):
    stats["calls"] += 1
    if stats.get("open", 0) >= 3:
        await ws.close(1013, "busy")
        return
    stats["open"] = stats.get("open", 0) + 1
    log("call open")
    try:
        await Call(ws).run()
    except Exception as e:  # noqa: BLE001
        log("call error:", repr(e)[:300])
    finally:
        stats["open"] -= 1
    log("call closed")


def health(connection, request):
    if request.path == "/health":
        import json as j
        body = j.dumps({"ok": True, "calls": stats["calls"], "turns": stats["turns"], "gpu": torch.cuda.get_device_name(0),
                        "stt": STT_MODEL, "voice_engine": ENGINE if (ming or ha) else "kokoro", "cpu_s": round(time.process_time(), 1),
                        "rss_mb": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss // 1024}).encode()
        return connection.respond(200, body.decode())
    return None


async def main():
    import websockets
    load_models()
    async with websockets.serve(handle, HOSTS, PORT, process_request=health, max_size=1 << 20, ping_interval=20):
        log("listening on %s:%d" % (",".join(HOSTS), PORT))
        await asyncio.Future()


if __name__ == "__main__":
    if not PORT:
        log("VOICE_PORT is not set")
        sys.exit(2)
    asyncio.run(main())
