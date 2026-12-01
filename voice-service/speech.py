"""Plain-text and sound helpers for the voice service (no GPU or model imports, so tests can load it)."""

import difflib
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


# ---- the service hearing its own voice -----------------------------------------------------

_WORD = re.compile(r"[\w']+")


def _words(text):
    # curly apostrophes (from the model's text) must match the plain ones the hearing produces
    text = text.replace("\u2019", "'").replace("\u2018", "'")
    return [(m.group(0).lower().strip("'"), m.start(), m.end()) for m in _WORD.finditer(text)]


def _same(a, b):
    if a == b:
        return True
    return len(a) >= 4 and len(b) >= 4 and difflib.SequenceMatcher(None, a, b).ratio() >= 0.8


def _same_cut(a, b):
    """Like _same, but `a` may be the cut-off start of `b` (the last word of a heard text, "repl" for "replying")."""
    return _same(a, b) or (len(a) >= 3 and b.startswith(a))


def without_own_voice(text, spoken, opening=()):
    """Drops the start of `text` that repeats words the service itself just said.

    `spoken` is a list of strings it read out. The longest run of leading words that
    also appears, in order, in one of them (three or more words) is removed. Returns the rest, which is "" when all of it was echo.
    Two words are enough when they are the first two words of a string in `opening` (a reading that just began).
    """
    heard = _words(text)
    best = 0
    for s in spoken:
        said = [w for w, _, _ in _words(s)]
        for start in range(len(said)):
            k = 0
            while k < len(heard) and start + k < len(said) and (
                    _same(heard[k][0], said[start + k]) or (k == len(heard) - 1 and _same_cut(heard[k][0], said[start + k]))):
                k += 1
            if k == 2 and start == 0 and s in opening:
                k = 3
            best = max(best, k)
    if best >= 3:
        if best >= len(heard):
            return ""
        return text[heard[best][1]:].strip()
    return text


_FILLER = {"um", "uh", "er", "erm", "ah", "oh", "hm", "hmm", "mm", "mmm", "mhm", "huh", "eh"}


def has_words(text):
    """False when `text` holds no real word, only punctuation, dots or filler sounds."""
    return any(w not in _FILLER for w, _, _ in _words(text) if any(c.isalnum() for c in w))


def _words_start(heard, s):
    """True when the heard words (the last may be cut off) are the first words of the reading `s`."""
    said = [w for w, _, _ in _words(s)]
    return len(said) >= len(heard) and all(
        _same(h, said[i]) or (i == len(heard) - 1 and _same_cut(h, said[i])) for i, h in enumerate(heard))


_ANSWERS = {"no", "not", "nor", "yes", "yep", "yeah", "nah", "but"}


def is_own_voice(text, spoken, opening=()):
    """True when all of `text` is the service's own reading heard back, even if a word was misheard.

    Needs three or more heard words. Each heard word must be found, in order, in one of the `spoken`
    strings, with at most one reading word skipped between matches. One heard word may be missing only
    when it is the first word, three letters or fewer, and not an answer word (a mishearing such as "hey" for "hi").
    """
    heard = [w for w, _, _ in _words(text)]
    if len(heard) == 2 and any(_words_start(heard, s) for s in opening):
        return True
    if len(heard) < 3:
        return False
    for s in spoken:
        said = [w for w, _, _ in _words(s)]
        pos = matched = 0
        missed = []
        for n, h in enumerate(heard):
            last = n == len(heard) - 1
            for i in range(pos, min(len(said), pos + 2) if matched else len(said)):
                if _same(h, said[i]) or (last and _same_cut(h, said[i])):
                    pos, matched = i + 1, matched + 1
                    break
            else:
                missed.append(h)
        if matched >= 2 and len(missed) <= len(heard) // 3 and all(m == heard[0] and len(m) <= 3 and m not in _ANSWERS for m in missed) \
                and (matched >= 3 or len(heard) == 3):
            return True
    return False
