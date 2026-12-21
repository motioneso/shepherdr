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
# Outcome words newer llm-pick accepts; older ones only know ok, failed and escalated.
OLD_RESULTS = {"accepted": "ok", "accepted_with_fixes": "ok", "abandoned": "failed"}


def _run(cmd):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=TIMEOUT_SECS)


def _query(cmd, extra=()):
    """Runs llm-pick with each optional flag in `extra` (a list of argv chunks) and drops them all
    if this llm-pick rejects one (argparse exits 2). Returns the parsed JSON dict or None."""
    try:
        for argv in ([*cmd, *[x for chunk in extra for x in chunk]], cmd) if extra else (cmd,):
            res = _run(argv)
            if res.returncode == 2 and argv is not cmd:
                continue
            if res.returncode != 0 or not res.stdout.strip():
                return None
            return json.loads(res.stdout)
    except Exception:
        return None
    return None


def _cached_doc(cmd):
    """llm-pick's JSON for cmd (--no-log when supported), reused for CACHE_SECS so plain reads
    skip the slow scan and never log a decision."""
    key = " ".join(cmd[1:])
    try:
        with open(CACHE_FILE) as f:
            cache = json.load(f)
    except (OSError, ValueError):
        cache = {}
    hit = cache.get(key)
    if hit and time.time() - hit.get("at", 0) < CACHE_SECS and "entries" in hit:
        return {"entries": hit["entries"]}
    doc = _query(cmd, extra=[["--no-log"]])
    if doc is None:
        return None
    entries = doc.get("entries") or []
    cache = {k: v for k, v in cache.items() if time.time() - v.get("at", 0) < CACHE_SECS}
    # Preview entries only: a cached decision_id must never reach a launched task.
    cache[key] = {"at": time.time(), "entries": entries}
    try:
        tmp = f"{CACHE_FILE}.{os.getpid()}.tmp"
        with open(tmp, "w") as f:
            json.dump(cache, f)
        os.replace(tmp, CACHE_FILE)
    except OSError:
        pass
    return {"entries": entries}


def _build_cmd(task_type, failed, named, effort):
    cmd = [PICKER_BIN, task_type or "build", "--json"]
    if failed and failed > 0:
        cmd += ["--failed", str(int(failed))]
    if named:
        cmd += ["--model", str(named)]
    if effort:
        cmd += ["--effort", str(effort)]
    return cmd


def _first_pick(entries):
    for e in entries or []:
        p = _entry_to_pick(e)
        if p:
            return p
    return None


def pick_for_preview(task_type="build", failed=0, named=None, effort=None):
    """Top runnable pick for a read-only screen: cached, and logs no decision."""
    if not _available():
        return None
    doc = _cached_doc(_build_cmd(task_type, failed, named, effort))
    return _first_pick(doc.get("entries")) if doc else None


def pick_for_launch(task_type="build", failed=0, named=None, effort=None, parent_decision=None):
    """Top runnable pick for an agent about to start: uncached and logged. The pick carries the
    top-level decision_id when llm-pick gives one, so the outcome can be joined to it later."""
    if not _available():
        return None
    extra = [["--parent-decision", str(parent_decision)]] if parent_decision else []
    doc = _query(_build_cmd(task_type, failed, named, effort), extra=extra)
    if not doc:
        return None
    pick = _first_pick(doc.get("entries"))
    if pick and doc.get("decision_id"):
        pick["decision_id"] = doc["decision_id"]
    return pick


def pick_for_task(task_type="build", failed=0, named=None, effort=None):
    """Older name for pick_for_preview."""
    return pick_for_preview(task_type, failed, named, effort)


def log_tokens(path, max_bytes=64 * 1024 * 1024):
    """(input, output) tokens summed over a Claude session log, or None when unknown. One count
    per API message id; skips sidechains and logs over max_bytes."""
    try:
        if not path or os.path.getsize(path) > max_bytes:
            return None
        seen, tin, tout = set(), 0, 0
        with open(path, errors="replace") as f:
            for line in f:
                if '"usage"' not in line:
                    continue
                try:
                    d = json.loads(line)
                except ValueError:
                    continue
                msg = d.get("message") if isinstance(d, dict) else None
                u = msg.get("usage") if isinstance(msg, dict) else None
                if d.get("type") != "assistant" or d.get("isSidechain") or not isinstance(u, dict):
                    continue
                mid = msg.get("id") or d.get("uuid")
                if mid in seen:
                    continue
                seen.add(mid)
                tin += sum(int(u.get(k) or 0) for k in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"))
                tout += int(u.get("output_tokens") or 0)
        return (tin, tout) if seen else None
    except (OSError, ValueError, TypeError):
        return None


def report_outcome(task_type, model, result="ok", attempts=1, tokens=None, decision_id=None, effort=None, route=None,
                   parent_decision=None):
    """Reports an outcome to `llm-pick report` (best-effort). Newer flags (--decision, --effort,
    --route, --parent-decision, and result words beyond ok/failed/escalated) are dropped, one
    step at a time, when this llm-pick rejects them; tokens=None sends none (older llm-pick that
    insists gets 0 0). Returns True when a report went through."""
    if not _available() or not model:
        return False
    base = [PICKER_BIN, "report", task_type or "build", str(model), "--attempts", str(max(1, int(attempts)))]
    tok = ["--tokens", str(int(tokens[0])), str(int(tokens[1]))] if tokens else []
    newer = []
    if decision_id:
        newer += ["--decision", str(decision_id)]
    if effort:
        newer += ["--effort", str(effort)]
    if route:
        newer += ["--route", str(route)]
    if parent_decision:
        newer += ["--parent-decision", str(parent_decision)]
    tries = [base + newer + tok + ["--result", result]]
    if newer:
        tries.append(base + tok + ["--result", result])
    if result in OLD_RESULTS:
        tries.append(base + tok + ["--result", OLD_RESULTS[result]])
    if not tok:
        tries.append(base + ["--tokens", "0", "0", "--result", OLD_RESULTS.get(result, result)])
    for cmd in tries:
        try:
            rc = subprocess.run(cmd, capture_output=True, text=True, timeout=5).returncode
        except Exception:
            return False
        if rc == 0:
            return True
        if rc != 2:  # only a rejected flag (argparse exit 2) is worth a plainer retry
            return False
    return False
