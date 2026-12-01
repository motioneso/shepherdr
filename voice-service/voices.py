"""Which Kokoro voice a call speaks in. A call may ask for one in its start message; anything else gets the service default."""

# Voices a caller may pick. am_adam is left out on purpose.
ALLOWED = ("bm_george", "am_michael", "af_heart", "af_bella", "bf_emma")


def lang(voice):
    """Kokoro language setup for a voice: b for British voices, else a."""
    return "b" if voice[:1] == "b" else "a"


def choose(voice, speed, default_voice, default_speed):
    """The (voice, speed) a call speaks with. An unknown voice or a bad speed falls back to the default."""
    v = voice if isinstance(voice, str) and voice in ALLOWED else default_voice
    try:
        s = float(speed)
        s = min(1.6, max(0.7, s)) if s == s else default_speed
    except (TypeError, ValueError):
        s = default_speed
    return v, s
