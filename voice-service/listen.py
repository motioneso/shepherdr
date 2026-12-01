"""Listening helpers for the call service: the end-of-turn model and the breath/noise rules.

Pure functions plus one small model wrapper, so they can be tested without the GPU or a socket.
"""

import os
import time

import numpy as np

# faster-whisper segment rules. A segment is dropped when any rule fires.
NO_SPEECH_SURE = float(os.environ.get("VOICE_NO_SPEECH_SURE", "0.85"))  # the model alone is this sure it is not speech
LOGPROB_FLOOR = float(os.environ.get("VOICE_LOGPROB_FLOOR", "-1.6"))    # average word confidence this low is a guess
COMPRESSION_MAX = 2.4                                                   # repeated text is a loop, not speech
MIN_SPEECH_MS = int(os.environ.get("VOICE_MIN_SPEECH_MS", "160"))       # less voiced audio than this never reaches Whisper


def drop_segment(no_speech_prob, avg_logprob, compression_ratio=0.0):
    """True when a Whisper segment looks like a breath, noise or a hallucination."""
    if no_speech_prob > 0.6 and avg_logprob < -1.0:
        return True
    if no_speech_prob > NO_SPEECH_SURE:
        return True
    if avg_logprob < LOGPROB_FLOOR:
        return True
    if compression_ratio > COMPRESSION_MAX:
        return True
    return False


def enough_speech(voiced_frames, frame_ms):
    """True when an utterance holds enough voiced audio to be worth transcribing."""
    return voiced_frames * frame_ms >= MIN_SPEECH_MS


class TurnModel:
    """Pipecat Smart Turn v3 (ONNX, CPU): the chance that the person has finished their turn."""

    SECONDS = 8
    RATE = 16000

    def __init__(self, path):
        import onnxruntime as ort
        from transformers import WhisperFeatureExtractor

        so = ort.SessionOptions()
        so.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        so.inter_op_num_threads = 1
        so.intra_op_num_threads = 1
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        self.session = ort.InferenceSession(path, sess_options=so, providers=["CPUExecutionProvider"])
        self.features = WhisperFeatureExtractor(chunk_length=self.SECONDS)

    def predict(self, audio):
        """audio: float32 mono 16 kHz, the turn so far. Returns the finished chance, 0 to 1."""
        n = self.SECONDS * self.RATE
        a = np.asarray(audio, dtype=np.float32)[-n:]
        f = self.features(a, sampling_rate=self.RATE, return_tensors="np", padding="max_length",
                          max_length=n, truncation=True, do_normalize=True)
        x = f.input_features.astype(np.float32)
        return float(self.session.run(None, {"input_features": x})[0].reshape(-1)[0])


def load_turn_model(path, log=print):
    """The end-of-turn model, or None when it is switched off, missing or fails to load."""
    if not path:
        return None
    if not os.path.exists(path):
        log("turn model not found at %s: using the fixed wait only" % path)
        return None
    try:
        t = time.monotonic()
        m = TurnModel(path)
        m.predict(np.zeros(16000, dtype=np.float32))  # warm up
        log("turn model loaded in %.1f s" % (time.monotonic() - t))
        return m
    except Exception as e:  # noqa: BLE001
        log("turn model failed to load (%s): using the fixed wait only" % repr(e)[:200])
        return None


LONG_END_MS = int(os.environ.get("VOICE_LONG_END_MS", "3000"))  # wait this long when the turn model is sure the person is not done
TURN_SURE_NOT = float(os.environ.get("VOICE_TURN_SURE_NOT", "0.1"))


def end_cap(turn_prob, end_ms):
    """Quiet needed to end the turn: the long wait if the model is very sure the person is mid-thought."""
    if turn_prob is not None and turn_prob < TURN_SURE_NOT:
        return max(end_ms, LONG_END_MS)
    return end_ms
