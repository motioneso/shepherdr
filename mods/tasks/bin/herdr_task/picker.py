"""Integrates `llm-pick` into Shepherdr worker, reviewer, and outcome reporting."""

import json
import os
import shlex
import shutil
import subprocess
import time

PICKER_BIN = os.environ.get("HERDR_LLM_PICK") or shutil.which("llm-pick") or os.path.expanduser("~/llm-usage-panel/bin/llm-pick")
STARTABLE = {"claude", "agy", "codex", "opencode", "muse"}
TIMEOUT_SECS = 10


def _available():
    if os.environ.get("HERDR_TASK_NO_PICKER"):
        return False
    return bool(PICKER_BIN and os.path.isfile(PICKER_BIN) and os.access(PICKER_BIN, os.X_OK))


def _entry_to_pick(entry):
    hint = (entry.get("hint") or "").strip()
    parts = shlex.split(hint) if hint else []
    if not parts:
        return None
    exe = os.path.basename(parts[0])
    if exe not in STARTABLE or not shutil.which(exe):
        return None
    model = entry.get("cli_model") or ""
    if not model:
        for i, tok in enumerate(parts[:-1]):
            if tok in ("--model", "-m"):
                model = parts[i + 1]
                break
    return {
        "agent": exe,
        "model": model or None,
        "effort": entry.get("effort") or None,
        "picker_model": entry.get("model"),
        "picker_plan": entry.get("plan"),
        "picker_reason": entry.get("reason") or "",
    }


CACHE_SECS = 60
CACHE_FILE = os.path.expanduser("~/.herdr/tasks/.picker-cache.json")


def _cached_entries(cmd):
    """llm-pick's entries for cmd, reused for CACHE_SECS so plain reads skip the slow scan."""
    key = " ".join(cmd[1:])
    try:
        with open(CACHE_FILE) as f:
            cache = json.load(f)
    except (OSError, ValueError):
        cache = {}
    hit = cache.get(key)
    if hit and time.time() - hit.get("at", 0) < CACHE_SECS:
        return hit["entries"]
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=TIMEOUT_SECS)
        if res.returncode != 0 or not res.stdout.strip():
            return None
        entries = json.loads(res.stdout).get("entries") or []
    except Exception:
        return None
    cache = {k: v for k, v in cache.items() if time.time() - v.get("at", 0) < CACHE_SECS}
    cache[key] = {"at": time.time(), "entries": entries}
    try:
        tmp = f"{CACHE_FILE}.{os.getpid()}.tmp"
        with open(tmp, "w") as f:
            json.dump(cache, f)
        os.replace(tmp, CACHE_FILE)
    except OSError:
        pass
    return entries


def pick_for_task(task_type="build", failed=0, named=None, effort=None):
    """Queries `llm-pick <task_type> --json` and returns the top runnable agent pick, or None."""
    if not _available():
        return None
    cmd = [PICKER_BIN, task_type or "build", "--json"]
    if failed and failed > 0:
        cmd += ["--failed", str(int(failed))]
    if named:
        cmd += ["--model", str(named)]
    if effort:
        cmd += ["--effort", str(effort)]
    entries = _cached_entries(cmd)
    if entries is None:
        return None
    for e in entries:
        p = _entry_to_pick(e)
        if p:
            return p
    return None


def report_outcome(task_type, model, result="ok", attempts=1, tokens=(0, 0)):
    """Reports a completed or failed task outcome back to `llm-pick report` (best-effort)."""
    if not _available() or not model:
        return
    cmd = [
        PICKER_BIN, "report", task_type or "build", str(model),
        "--tokens", str(int(tokens[0])), str(int(tokens[1])),
        "--result", result,
        "--attempts", str(max(1, int(attempts))),
    ]
    try:
        subprocess.run(cmd, capture_output=True, text=True, timeout=5)
    except Exception:
        pass
