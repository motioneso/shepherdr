"""Plain-text and sound helpers for the voice service (no GPU or model imports, so tests can load it)."""

import math
import random
import re
import struct

MAX_SPOKEN = 6000

FENCE = re.compile(r"```.*?(```|\Z)", re.S)
TABLE_LINE = re.compile(r"^\s*\|.*\|?\s*$")
TABLE_RULE = re.compile(r"^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$")


def _tables(text):
    """Replaces each run of table lines with one spoken note."""
    out, run = [], 0
    for line in text.split("\n"):
        if TABLE_LINE.match(line) and line.count("|") >= 2:
            run += 1
            continue
        if run:
            out.append("There's a table on screen.")
            run = 0
        out.append(line)
    if run:
        out.append("There's a table on screen.")
    return "\n".join(out)


def speakable(text):
    """Chat markdown as words to say. Code blocks and tables become a short note; the rest is read as written."""
    s = str(text or "").replace("\r", "")
    s = FENCE.sub("\nThere's a code block on screen.\n", s)
    s = _tables(s)
    s = re.sub(r"!\[[^\]]*\]\([^)]*\)", "an image", s)
    s = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", s)
    s = re.sub(r"https?://\S+", "a link", s)
    s = re.sub(r"<[^>\n]+>", "", s)
    s = re.sub(r"`([^`\n]+)`", r"\1", s)
    s = re.sub(r"(\*\*|__|\*|~~)", "", s)
    s = re.sub(r"^\s{0,3}#{1,6}\s*", "", s, flags=re.M)
    s = re.sub(r"^\s*>\s?", "", s, flags=re.M)
    s = re.sub(r"^\s*([-*+]|\d+[.)])\s+", "", s, flags=re.M)
    s = re.sub(r"^\s*([-*_]\s*){3,}$", "", s, flags=re.M)
    lines = []
    for line in s.split("\n"):
        line = re.sub(r"[ \t]+", " ", line).strip()
        if line and line[-1] not in ".!?:;,":
            line += "."
        if line:
            lines.append(line)
    out = "\n".join(lines)
    if len(out) > MAX_SPOKEN:
        out = out[:MAX_SPOKEN].rsplit(" ", 1)[0] + ". The rest is on screen."
    return out


def typing(n=0, rate=16000, seconds=2.5):
    """Synthesised keyboard typing as 16-bit mono PCM: short bursts of keystrokes with uneven gaps."""
    rng = random.Random(1000 + n)
    total = int(rate * seconds)
    buf = [0.0] * total
    t = 0.05
    while t < seconds - 0.12:
        for _ in range(rng.randint(3, 8)):
            if t >= seconds - 0.12:
                break
            _key(buf, int(t * rate), rate, rng)
            t += rng.uniform(0.07, 0.19)
        t += rng.uniform(0.25, 0.6)
    peak = max(abs(v) for v in buf) or 1.0
    scale = 0.3 / peak
    return b"".join(struct.pack("<h", int(v * scale * 32767)) for v in buf)


def _key(buf, start, rate, rng):
    """One keystroke: a bright click over a short low thock."""
    amp = rng.uniform(0.6, 1.0)
    f = rng.uniform(90, 150)
    last = 0.0
    for i in range(int(rate * 0.045)):
        if start + i >= len(buf):
            break
        t = i / rate
        noise = rng.uniform(-1, 1)
        click = (noise - last) * math.exp(-t * 700)
        last = noise
        thock = 0.5 * math.sin(2 * math.pi * f * t) * math.exp(-t * 90)
        buf[start + i] += amp * (click * 0.6 + thock)
