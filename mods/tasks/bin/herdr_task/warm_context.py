"""Warm context: keep idle Claude Coordinators' prompt cache warm with tiny pings, and ask
large idle Claude task workers to write a compaction-checkpoint handoff before expiry so their
next wake starts fresh instead of paying a cold cache rebuild."""

import datetime
import fcntl
import json
import os
import re
import time

from .base import Fail, hc_json, HOME, now, STORE
from .agents import (
    agent_running, bg_hides, detail, from_person, held_ask, last_words, live_agents,
    log_tail, own_line, status_word, turn_began,
)
from .launch import closing_line, settings_block, where_line
from .news import deafen_ctl, news_read, news_send, READ, typing
from .output import say
from .sessions import session_of
from .settings import bare, DEFAULTS, notes, notes_part, SETTINGS
from .store import locate, read_list, Store, store_files
from .tick import proc_table, run_busy


# Single source of truth for defaults lives in settings.DEFAULTS["warm_context"].
# From 14-day empirical measurement (notes/warm-context.md):
# - 100% of main Claude sessions use the 1-hour cache; 82% of coordinator cold wakes occur in 1-2h,
#   88% within 4h. Stopping after 3h of no real activity (3 pings -> ~3h45m warm) maximizes net ROI.
# - Task agents only benefit from warm handoff at >=100k context; smaller contexts are cheaper to reload.
WARM_DEFAULTS = DEFAULTS["warm_context"]

STATE_FILE = os.path.join(STORE, ".warm-context.json")
LOG_FILE = os.path.join(STORE, ".warm-context.jsonl")
LOCK_FILE = os.path.join(STORE, ".warm-context.lock")
PENDING_TIMEOUT_MS = 4 * 60000    # a ping or handoff turn not seen finishing after 4m is closed
PING_COOLDOWN_MS = 10 * 60000     # never ping the same terminal twice within 10m (normal mode)
WAKE_GRACE_SEC = 60.0             # don't re-sleep a freshly woken coordinator before its first API call logs

# Task states that count as "in progress" for keep-warm and sleep decisions:
# - running (board: Working, Blocked, Needs you, In review)
# - ready with merge_requested (board: Merging)
# Excluded: todo, queued, on_hold (Hold), restart_paused, ready (waiting on human accept), done.
def task_in_progress(t):
    if not isinstance(t, dict):
        return False
    if t.get("on_hold") or t.get("restart_paused"):
        return False
    st = t.get("state")
    if st == "running":
        return True
    if st == "ready" and t.get("merge_requested"):
        return True
    return False


def busy_spaces_and_folders():
    """Return (spaces, folders) that currently have at least one task in progress."""
    spaces, folders = set(), set()
    for path in store_files():
        d = read_list(path)
        if not d:
            continue
        raw_folder = d.get("folder") or ""
        folder = os.path.realpath(raw_folder) if raw_folder and os.path.isdir(raw_folder) else raw_folder
        for t in d.get("tasks") or []:
            if task_in_progress(t):
                if t.get("space"):
                    spaces.add(bare(t["space"]))
                elif folder:
                    folders.add(folder)
    return spaces, folders


def space_is_busy(space, cwd, busy_spaces, busy_folders):
    if space and bare(space) in busy_spaces:
        return True
    if cwd:
        norm = os.path.realpath(cwd) if os.path.isdir(cwd) else cwd
        if norm in busy_folders:
            return True
    return False

PING_MSG = (
    "<herdr-keepwarm>Cache keep-warm ping. Do not run tools or take action. "
    "Reply only: <hc no-reply/></herdr-keepwarm>"
)


def checkpoints_dir():
    return os.environ.get("HERDR_COMPACT_CHECKPOINTS") or os.path.join(HOME, ".claude", "compact-checkpoints")


def _safe_addr(addr):
    # Matches session-note.sh: tr -c 'A-Za-z0-9_.-' '-' (1-to-1 character replacement).
    return re.sub(r"[^A-Za-z0-9_.-]", "-", str(addr))


def handoff_prompt(path):
    return (
        f'<herdr-warm-handoff path="{path}">'
        f"Your prompt cache is about to expire while you are idle. Before it goes cold, write a concise "
        f"compaction-checkpoint handoff to {path} so a fresh session can pick up seamlessly if you are "
        f"woken later. Include: what you are in the middle of (or what you finished if ready), any "
        f"running processes, branch/worktree state, what comes next, and pointers to key files rather "
        f"than pasted content. Do not run tests or make code changes. After writing {path}, reply only: "
        f"<hc no-reply/></herdr-warm-handoff>"
    )


def warm_settings():
    """Read everywhere.warm_context from ~/.herdr/shepherdr.json merged with WARM_DEFAULTS."""
    out = dict(WARM_DEFAULTS)
    try:
        with open(SETTINGS) as f:
            d = json.load(f)
    except (OSError, ValueError):
        d = {}
    wc = (d.get("everywhere") or {}).get("warm_context") if isinstance(d, dict) else None
    if isinstance(wc, dict):
        for k, v in wc.items():
            if k in out and v is not None:
                out[k] = v
    return out


def save_warm_settings(updates):
    """Update everywhere.warm_context keys in ~/.herdr/shepherdr.json atomically under its lock.
    Never overwrites an unreadable or corrupted settings file (only initializes on FileNotFoundError)."""
    os.makedirs(os.path.dirname(SETTINGS) or ".", exist_ok=True)
    os.makedirs(STORE, exist_ok=True)
    lock = open(os.path.join(STORE, ".shepherdr.json.lock"), "a")
    fcntl.flock(lock, fcntl.LOCK_EX)
    try:
        try:
            with open(SETTINGS, encoding="utf-8") as f:
                d = json.load(f)
        except FileNotFoundError:
            d = {}
        except (OSError, ValueError) as e:
            raise Fail(f"Couldn't read {SETTINGS}: {e}")
        if not isinstance(d, dict):
            raise Fail(f"{SETTINGS} must hold a JSON object.")
        d.setdefault("version", 1)
        ev = d.setdefault("everywhere", {})
        if not isinstance(ev, dict):
            raise Fail(f"{SETTINGS}: everywhere must be a JSON object.")
        wc = ev.setdefault("warm_context", {})
        if not isinstance(wc, dict):
            wc = {}
            ev["warm_context"] = wc
        for k, v in updates.items():
            if k in WARM_DEFAULTS:
                wc[k] = v
        tmp = f"{SETTINGS}.{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(d, f, indent=2)
        os.replace(tmp, SETTINGS)
    finally:
        fcntl.flock(lock, fcntl.LOCK_UN)
        lock.close()
    return warm_settings()


def parse_quiet_hours(spec):
    """Parse 'HH:MM-HH:MM' into (start_min, end_min), or None when disabled/empty."""
    if not spec or not str(spec).strip():
        return None
    m = re.fullmatch(r"\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*", str(spec))
    if not m:
        raise Fail(f"Quiet hours must look like 00:00-07:00 (got {spec!r}).")
    sh, sm, eh, em = (int(x) for x in m.groups())
    if not (0 <= sh <= 23 and 0 <= sm <= 59 and 0 <= eh <= 23 and 0 <= em <= 59):
        raise Fail(f"Quiet hours out of range: {spec!r}.")
    return (sh * 60 + sm, eh * 60 + em)


def in_quiet_hours(spec, dt=None):
    """True when local time `dt` (default now) falls inside quiet_hours 'HH:MM-HH:MM'."""
    if not spec or not str(spec).strip():
        return False
    try:
        parsed = parse_quiet_hours(spec)
    except Fail:
        return False
    if not parsed:
        return False
    start_m, end_m = parsed
    if start_m == end_m:
        return False
    dt = dt or datetime.datetime.now()
    cur_m = dt.hour * 60 + dt.minute
    if start_m > end_m:
        return cur_m >= start_m or cur_m < end_m
    return start_m <= cur_m < end_m


def _parse_iso(ts):
    if not ts:
        return None
    try:
        return datetime.datetime.fromisoformat(str(ts).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _is_internal_prompt(text):
    if not text:
        return False
    return "<herdr-keepwarm" in text or "<herdr-warm-handoff" in text


def _is_local_command_text(text):
    if not text:
        return False
    return ("<local-command-caveat>" in text or "<local-command-stdout>" in text
            or "<command-name>/clear</command-name>" in text)


def find_session_log(sid):
    """Find ~/.claude/projects/*/<sid>.jsonl on disk when a task record's log path is missing."""
    if not sid:
        return None
    base = os.path.join(HOME, ".claude", "projects")
    if not os.path.isdir(base):
        return None
    try:
        for d in os.listdir(base):
            p = os.path.join(base, d, f"{sid}.jsonl")
            if os.path.isfile(p):
                return p
    except OSError:
        pass
    return None


def transcript_stats(log_path, max_bytes=262144):
    """Inspect the tail of a Claude JSONL transcript (bounded read, never opens whole file).
    Skips sidechain, API-error, <synthetic>/zero-token assistant rows, and isMeta/compact/transcript-only
    user rows. Returns dict with last_api_ts, last_real_api_ts, last_real_user_ts, context_tokens,
    ttl ('1h'|'5m'), calls (deduplicated chronological list), or None."""
    entries = log_tail(log_path, max_bytes)
    if not entries:
        return None
    calls = {}
    order = []
    last_user_internal = False
    last_real_user_ts = None
    for d in entries:
        if d.get("isSidechain") or d.get("isApiErrorMessage"):
            continue
        dtype = d.get("type")
        if dtype == "user":
            if d.get("isMeta") or d.get("isCompactSummary") or d.get("isVisibleInTranscriptOnly"):
                continue
            txt = from_person(d)
            if txt is not None and txt.strip():
                if _is_local_command_text(txt):
                    continue
                is_int = _is_internal_prompt(txt)
                last_user_internal = is_int
                if not is_int:
                    ts_u = _parse_iso(d.get("timestamp"))
                    if ts_u is not None and (last_real_user_ts is None or ts_u > last_real_user_ts):
                        last_real_user_ts = ts_u
            continue
        if dtype != "assistant":
            continue
        msg = d.get("message")
        if not isinstance(msg, dict):
            continue
        model = msg.get("model") or ""
        if model == "<synthetic>":
            continue
        u = msg.get("usage")
        if not isinstance(u, dict):
            continue
        inp = int(u.get("input_tokens") or 0)
        cc_tot = int(u.get("cache_creation_input_tokens") or 0)
        cr = int(u.get("cache_read_input_tokens") or 0)
        out = int(u.get("output_tokens") or 0)
        if (inp + cc_tot + cr + out) <= 0:
            continue
        ts = _parse_iso(d.get("timestamp"))
        if ts is None:
            continue
        mid = msg.get("id") or d.get("requestId") or d.get("uuid")
        cc = u.get("cache_creation") or {}
        rec = {
            "id": mid,
            "ts": ts,
            "ts_end": ts,
            "model": model or "unknown",
            "input_tokens": inp,
            "cache_creation_input_tokens": cc_tot,
            "cache_read_input_tokens": cr,
            "output_tokens": out,
            "ephemeral_5m_input_tokens": int(cc.get("ephemeral_5m_input_tokens") or 0),
            "ephemeral_1h_input_tokens": int(cc.get("ephemeral_1h_input_tokens") or 0),
            "internal": last_user_internal,
        }
        if mid not in calls:
            calls[mid] = rec
            order.append(mid)
        else:
            prev = calls[mid]
            rec["ts"] = min(prev["ts"], ts)
            rec["ts_end"] = max(prev["ts_end"], ts)
            rec["internal"] = prev["internal"]
            calls[mid] = rec
    if not order:
        return None
    seq = sorted((calls[m] for m in order), key=lambda x: x["ts"])
    last = seq[-1]
    ctx = (
        last["input_tokens"]
        + last["cache_creation_input_tokens"]
        + last["cache_read_input_tokens"]
        + last["output_tokens"]
    )
    # Derive TTL from the most recent call that actually wrote cache tokens (a 100% cache-read
    # turn has 0 ephemeral_5m and 0 ephemeral_1h even on a 5m session).
    ttl = "1h"
    for c in reversed(seq):
        if c["ephemeral_5m_input_tokens"] > 0 or c["ephemeral_1h_input_tokens"] > 0:
            ttl = "5m" if (c["ephemeral_5m_input_tokens"] > 0 and c["ephemeral_1h_input_tokens"] == 0) else "1h"
            break
    real_calls = [c for c in seq if not c["internal"]]
    last_real_ts = real_calls[-1]["ts_end"] if real_calls else None
    return {
        "last_api_ts": last["ts_end"],
        "last_real_api_ts": last_real_ts,
        "last_real_user_ts": last_real_user_ts,
        "context_tokens": ctx,
        "ttl": ttl,
        "model": last["model"],
        "last_call": last,
        "calls": seq,
    }


def est_cost_base_equiv(call):
    """Estimate cost in base-input-equivalent tokens (1h create=2.0x, 5m=1.25x, read=0.1x, out=5.0x)."""
    inp = call.get("input_tokens", 0)
    cr = call.get("cache_read_input_tokens", 0)
    cc_1h = call.get("ephemeral_1h_input_tokens", 0)
    cc_5m = call.get("ephemeral_5m_input_tokens", 0)
    cc_tot = call.get("cache_creation_input_tokens", 0)
    out = call.get("output_tokens", 0)
    if cc_1h == 0 and cc_5m == 0 and cc_tot > 0:
        cc_cost = 2.0 * cc_tot
    else:
        cc_cost = 2.0 * cc_1h + 1.25 * cc_5m
    return round(inp + 0.1 * cr + cc_cost + 5.0 * out, 1)


def is_claude_terminal(k, log=None):
    """True when terminal k runs Claude Code (never Codex, Gemini/agy, Muse, or Opencode)."""
    st = k.get("status")
    if isinstance(st, dict) and st.get("app"):
        return st["app"] == "claude-code"
    lbl = (k.get("labels") or {}).get("herdr.agent")
    if lbl:
        return lbl == "claude"
    fg = os.path.basename(((k.get("foreground") or {}).get("name") or ""))
    if fg == "claude":
        return True
    return bool(log and "/.claude/projects/" in log)


def _load_state():
    d = read_list(STATE_FILE) or {}
    if not isinstance(d, dict):
        d = {}
    d.setdefault("sessions", {})
    d.setdefault("quiet_read", {})
    d.setdefault("pending", [])
    d.setdefault("handoff_tried", {})
    return d


def _save_state(d):
    os.makedirs(STORE, exist_ok=True)
    tmp = f"{STATE_FILE}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(d, f, indent=1)
    os.replace(tmp, STATE_FILE)


def append_log(record):
    os.makedirs(STORE, exist_ok=True)
    with open(LOG_FILE, "a", encoding="utf-8") as f:
        f.write(json.dumps(record, ensure_ascii=False) + "\n")


def read_log(limit=50):
    if not os.path.isfile(LOG_FILE):
        return []
    rows = []
    try:
        with open(LOG_FILE, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    rows.append(json.loads(line))
                except ValueError:
                    continue
    except OSError:
        return []
    return rows[-limit:] if limit else rows


def _sum_calls(matched):
    if not matched:
        return None
    agg = {
        "model": matched[-1]["model"],
        "api_calls": len(matched),
        "input_tokens": sum(c["input_tokens"] for c in matched),
        "cache_read_input_tokens": sum(c["cache_read_input_tokens"] for c in matched),
        "cache_creation_input_tokens": sum(c["cache_creation_input_tokens"] for c in matched),
        "output_tokens": sum(c["output_tokens"] for c in matched),
        "ephemeral_1h_input_tokens": sum(c["ephemeral_1h_input_tokens"] for c in matched),
        "ephemeral_5m_input_tokens": sum(c["ephemeral_5m_input_tokens"] for c in matched),
    }
    agg["est_cost_base_equiv"] = est_cost_base_equiv(agg)
    return agg


def _task_context_footer(folder, task_id, addr):
    """Build the task's worktree, full-path herdr-task commands, and Settings block so a fresh
    session woken after /clear keeps its exact permissioned commands and review/proof/merge rules."""
    if not folder or task_id is None:
        return ""
    try:
        with Store(locate(folder), write=False) as s:
            t = next((x for x in s.data["tasks"] if x["id"] == task_id), None)
            if not t:
                return ""
            prev = next((a for a in reversed(t.get("agents") or []) if a.get("address") == addr), None)
            parent = (prev or {}).get("parent")
            argv = (prev or {}).get("argv")
            space = bare(t["space"]) if t.get("space") else None
            parts = [
                f"Task: {s.ref(t)} — {t['title']}",
                where_line(t),
                notes_part("Before you say ready", notes(s, t, "finish", space)),
                closing_line(s, t, parent, argv),
                settings_block(s, t, space, argv),
            ]
            return "\n\n".join(p for p in parts if p)
    except (Fail, OSError, ValueError):
        return ""


def _clear_and_arm_handoff(addr, warm_path, k, task_footer="", expected_old_sid=None):
    """Write hc-<addr>.md (worker's warm handoff + task commands/settings footer), arm the .warm
    marker for session-note.sh, send /clear, and wait until a NEW session id is observed.
    Returns (cleared: bool, final_k: dict, new_sid: str | None, new_log: str | None)."""
    cdir = checkpoints_dir()
    os.makedirs(cdir, exist_ok=True)
    safe = _safe_addr(addr)
    target = os.path.join(cdir, f"hc-{safe}.md")
    marker = os.path.join(cdir, f"hc-{safe}.warm")
    try:
        with open(warm_path, encoding="utf-8", errors="replace") as f:
            body = f.read().strip()
    except OSError:
        return False, k, None, None
    full_body = body + (f"\n\n## Task context & commands\n\n{task_footer}\n" if task_footer else "\n")
    with open(target, "w", encoding="utf-8") as f:
        f.write(full_body)
    with open(marker, "w", encoding="utf-8") as f:
        f.write(warm_path + "\n")

    old_turn = k.get("turn") or 0
    pid = (k.get("foreground") or {}).get("pid")
    old_sid = (session_of(pid)[0] if pid else None) or expected_old_sid
    if not old_sid:
        try:
            os.remove(marker)
        except OSError:
            pass
        return False, k, None, None
    if not news_send(addr, "/clear", check=False):
        try:
            os.remove(marker)
        except OSError:
            pass
        return False, k, None, None

    deadline = time.time() + 12.0
    settled_sid_at = None
    new_k = k
    new_sid = None
    new_log = None
    while time.time() < deadline:
        time.sleep(0.5)
        cur = hc_json("get", addr)
        if not cur or cur.get("state") != "live":
            new_k = cur or new_k
            break
        new_k = cur
        cur_pid = (cur.get("foreground") or {}).get("pid")
        cur_sid, cur_log = session_of(cur_pid) if cur_pid else (None, None)
        if cur_sid and cur_sid != old_sid:
            new_sid, new_log = cur_sid, cur_log
            if status_word(cur) != "working":
                if (cur.get("turn") or 0) > old_turn:
                    return True, new_k, new_sid, new_log
                # Give herdr-core up to 2s to finish bumping turn after session switch.
                if settled_sid_at is None:
                    settled_sid_at = time.time()
                elif time.time() - settled_sid_at >= 2.0:
                    return True, new_k, new_sid, new_log

    if new_sid:
        return True, new_k, new_sid, new_log
    # /clear did not switch sessions: disarm marker so a later manual /clear never loads it.
    try:
        os.remove(marker)
    except OSError:
        pass
    return False, new_k, None, None


def _update_task_after_handoff(folder, task_id, addr, sid, warm_path, ctx_before, cleared,
                               final_k, cleared_sid=None, cleared_log=None, prev_waits=None,
                               prev_turn_began=None, pre_api_ts=None,
                               failed=False, interrupted=False):
    """Clear warm_handoff_pending on the task store, record warm_handoff when written, sync
    t['agents'] to the cleared session/log, and bump turn guards (unless interrupted)."""
    if not folder or task_id is None:
        return
    try:
        with Store(locate(folder)) as s:
            t = next((x for x in s.data["tasks"] if x["id"] == task_id), None)
            if not t:
                return
            t.pop("warm_handoff_pending", None)
            if interrupted:
                s.dirty = True
                return
            if not failed and warm_path and os.path.isfile(warm_path):
                wh = {
                    "path": warm_path,
                    "session": sid,
                    "cleared_session": cleared_sid if cleared else None,
                    "address": addr,
                    "at": now(),
                    "pre_api_ts": pre_api_ts,
                    "context_tokens": ctx_before,
                    "cleared": bool(cleared),
                }
                if prev_waits:
                    wh["prev_waits"] = prev_waits
                if prev_turn_began:
                    wh["prev_turn_began"] = prev_turn_began
                t["warm_handoff"] = wh
            if cleared and cleared_sid:
                for a in reversed(t.get("agents") or []):
                    if a.get("address") == addr:
                        a["session"] = cleared_sid
                        a["log"] = cleared_log  # None until new session writes its JSONL; lets retry_pass refresh it
                        break
            # Bump ready_turns and question.turns matching agents.ready_turns():
            # guard_turn = turn + (1 if working else 0) so the handoff + /clear turns do not
            # falsely mark a Ready task as working-again or clear a Needs-you question.
            if isinstance(final_k, dict) and final_k.get("turn") is not None:
                guard_turn = (final_k.get("turn") or 0) + (1 if status_word(final_k) == "working" else 0)
                if t.get("state") == "ready" and isinstance(t.get("ready_turns"), dict):
                    t["ready_turns"][addr] = max(t["ready_turns"].get(addr, 0), guard_turn)
                if isinstance((t.get("question") or {}).get("turns"), dict) and addr in t["question"]["turns"]:
                    t["question"]["turns"][addr] = max(t["question"]["turns"][addr], guard_turn)
            s.dirty = True
    except (Fail, OSError, ValueError):
        pass


def finalize_pending(state, report, now_ms=None):
    """Complete any pending ping or handoff entries once their turns end (or time out)."""
    now_ms = now() if now_ms is None else now_ms
    still = []
    for item in state.get("pending") or []:
        addr = item["address"]
        kind = item["kind"]
        k = hc_json("get", addr)
        timed_out = (now_ms - item["sent_at"]) >= PENDING_TIMEOUT_MS
        live = bool(k and k.get("state") == "live")
        # Treat both working and blocked (e.g. a permission prompt) as in-flight until timeout.
        in_flight = live and status_word(k) in ("working", "blocked")

        if in_flight and not timed_out:
            still.append(item)
            continue

        stats = transcript_stats(item.get("log"))
        post_calls = [c for c in (stats["calls"] if stats else []) if c["ts"] > item["pre_api_ts"]]
        if live and not post_calls and (now_ms - item["sent_at"]) < 25000:
            still.append(item)
            continue

        internal_calls = [c for c in post_calls if c["internal"]]
        real_calls = [c for c in post_calls if not c["internal"]]
        usage = _sum_calls(internal_calls or post_calls)

        rec = {
            "ts": now_ms,
            "iso": datetime.datetime.fromtimestamp(now_ms / 1000.0, tz=datetime.timezone.utc).isoformat(),
            "kind": kind,
            "role": item["role"],
            "address": addr,
            "space": item.get("space"),
            "task": item.get("task"),
            "session": item.get("session"),
            "context_before": item.get("context_before"),
            "handoff_path": item.get("handoff_path"),
            "status": "ok" if usage else ("timeout" if timed_out else "no_usage"),
        }
        if usage:
            rec.update(usage)

        if kind == "handoff":
            warm_path = item.get("handoff_path")
            pre_turn = item.get("pre_turn")
            turn_jumped = live and pre_turn is not None and (k.get("turn") or 0) > pre_turn + 1
            real_user_arrived = bool(stats and stats.get("last_real_user_ts") and stats["last_real_user_ts"] > item["pre_api_ts"])
            real_woke = bool(real_calls) or real_user_arrived or turn_jumped
            if real_woke:
                # A real message arrived during or right after the handoff: NEVER wipe it with /clear!
                if warm_path and os.path.isfile(warm_path):
                    try:
                        os.remove(warm_path)
                    except OSError:
                        pass
                rec["status"] = "interrupted"
                rec["wrote_handoff"] = False
                rec["cleared"] = False
                _update_task_after_handoff(
                    item.get("task_folder"), item.get("task_id"), addr,
                    item.get("session"), warm_path, item.get("context_before"),
                    False, k, interrupted=True,
                )
                report.setdefault("warm_handoffs_done", []).append({
                    "address": addr, "task": item.get("task"), "wrote": False, "cleared": False,
                    "interrupted": True, "cost_base_equiv": rec.get("est_cost_base_equiv"),
                })
            else:
                wrote_ok = bool(warm_path and os.path.isfile(warm_path) and os.path.getsize(warm_path) >= 50)
                cleared, final_k, cleared_sid, cleared_log = False, k, None, None
                interrupted_late = False
                if wrote_ok and live and not in_flight and not timed_out and agent_running(k) and not typing(addr, k):
                    # Re-check live status & transcript right after typing() (which can take up to 3s).
                    k_now = hc_json("get", addr)
                    st_now = transcript_stats(item.get("log"))
                    late_user = bool(st_now and st_now.get("last_real_user_ts") and st_now["last_real_user_ts"] > item["pre_api_ts"])
                    late_real = bool(st_now and any(not c["internal"] and c["ts"] > item["pre_api_ts"] for c in st_now["calls"]))
                    late_turn = bool(k_now and pre_turn is not None and (k_now.get("turn") or 0) > pre_turn + 1)
                    if late_user or late_real or late_turn or (k_now and status_word(k_now) in ("working", "blocked")):
                        interrupted_late = True
                        final_k = k_now or k
                    elif k_now and k_now.get("state") == "live" and agent_running(k_now):
                        footer = _task_context_footer(item.get("task_folder"), item.get("task_id"), addr)
                        cleared, final_k, cleared_sid, cleared_log = _clear_and_arm_handoff(
                            addr, warm_path, k_now, footer, expected_old_sid=item.get("session"),
                        )
                if interrupted_late:
                    if warm_path and os.path.isfile(warm_path):
                        try:
                            os.remove(warm_path)
                        except OSError:
                            pass
                    rec["status"] = "interrupted"
                    rec["wrote_handoff"] = False
                    rec["cleared"] = False
                    _update_task_after_handoff(
                        item.get("task_folder"), item.get("task_id"), addr,
                        item.get("session"), warm_path, item.get("context_before"),
                        False, final_k, interrupted=True,
                    )
                    report.setdefault("warm_handoffs_done", []).append({
                        "address": addr, "task": item.get("task"), "wrote": False, "cleared": False,
                        "interrupted": True, "cost_base_equiv": rec.get("est_cost_base_equiv"),
                    })
                else:
                    rec["wrote_handoff"] = wrote_ok
                    rec["cleared"] = cleared
                    _update_task_after_handoff(
                        item.get("task_folder"), item.get("task_id"), addr,
                        item.get("session"), warm_path, item.get("context_before"),
                        cleared, final_k, cleared_sid=cleared_sid, cleared_log=cleared_log,
                        prev_waits=item.get("prev_waits"), prev_turn_began=item.get("prev_turn_began"),
                        pre_api_ts=item.get("pre_api_ts"), failed=not wrote_ok,
                    )
                    report.setdefault("warm_handoffs_done", []).append({
                        "address": addr, "task": item.get("task"), "wrote": wrote_ok, "cleared": cleared,
                        "cost_base_equiv": rec.get("est_cost_base_equiv"),
                    })
        else:
            sess = state["sessions"].setdefault(addr, {})
            if stats and stats.get("last_api_ts"):
                sess["last_ping_api_ts"] = stats["last_api_ts"]
            report.setdefault("warm_pings_done", []).append({
                "address": addr, "space": item.get("space"),
                "cache_read": rec.get("cache_read_input_tokens"),
                "cache_create": rec.get("cache_creation_input_tokens"),
                "cost_base_equiv": rec.get("est_cost_base_equiv"),
            })

        append_log(rec)

    state["pending"] = still
    if state.get("quiet_read"):
        news_read(state["quiet_read"])


def ping_coordinators(cfg, state, report, now_ms=None, only_addrs=None,
                      force_idle_min=None, force_min_tokens=None,
                      force_ttl_min=None, ignore_quiet=False, allow_5m=False):
    """Send a tiny keep-warm ping to idle Claude Coordinators nearing cache expiry."""
    if not cfg.get("ping_enabled", True):
        return
    now_ms = now() if now_ms is None else now_ms
    now_s = now_ms / 1000.0
    dt = datetime.datetime.fromtimestamp(now_s)
    if not ignore_quiet and in_quiet_hours(cfg.get("quiet_hours"), dt):
        return

    from .restart import active_run
    if active_run():
        return

    interval_min = cfg["ping_interval_min"] if force_idle_min is None else force_idle_min
    min_tokens = cfg["ping_min_context_tokens"] if force_min_tokens is None else force_min_tokens
    ttl_min = cfg["cache_ttl_min"] if force_ttl_min is None else force_ttl_min
    max_idle_sec = float(cfg["ping_max_idle_hours"]) * 3600.0
    pending_addrs = {p["address"] for p in state.get("pending") or []}
    cooldown_ms = 5000 if force_idle_min is not None else PING_COOLDOWN_MS

    resp = hc_json("ls", "--label", "herdr.role=coordinator")
    if resp is None:
        return
    busy_spaces, busy_folders = busy_spaces_and_folders()
    coords = resp.get("terminals", [])
    live_addrs = set()
    for raw in coords:
        addr = raw.get("address")
        if not addr or raw.get("state") != "live" or "/" in addr:
            continue
        live_addrs.add(addr)
        if only_addrs is not None and addr not in only_addrs:
            continue
        if addr in pending_addrs or held_ask(addr):
            continue
        k = detail(raw)
        if not agent_running(k) or status_word(k) in ("working", "blocked"):
            continue
        labels = k.get("labels") or {}
        if labels.get("herdr.deafened") == "1" or labels.get("herdr.asleep") == "1":
            continue
        space = labels.get("herdr.coordinator.space") or labels.get("herdr.space")
        if not space_is_busy(space, k.get("cwd"), busy_spaces, busy_folders):
            continue
        pid = (k.get("foreground") or {}).get("pid")
        sid, log = session_of(pid) if pid else (None, None)
        if not sid or not log or not is_claude_terminal(k, log):
            continue
        stats = transcript_stats(log)
        if not stats or not stats.get("last_api_ts"):
            continue
        if stats["ttl"] == "5m" and not allow_5m:
            continue

        # Update persistent session state (tracks real non-ping activity across pings).
        # If every call in the tail was an internal ping (last_real_api_ts is None while
        # last_call["internal"] is True), do NOT reset last_real_ts to the ping's timestamp.
        sess = state["sessions"].get(addr)
        if not sess or sess.get("sid") != sid:
            init_real = stats["last_real_api_ts"] if stats["last_real_api_ts"] is not None else (
                0.0 if stats["last_call"]["internal"] else stats["last_api_ts"]
            )
            sess = {
                "sid": sid,
                "log": log,
                "last_real_ts": init_real,
                "ping_count": 0,
                "last_ping_sent": 0,
            }
            state["sessions"][addr] = sess
        else:
            sess["log"] = log
            if stats.get("last_real_api_ts") and stats["last_real_api_ts"] > (sess.get("last_real_ts") or 0) + 1.0:
                sess["last_real_ts"] = stats["last_real_api_ts"]
                sess["ping_count"] = 0

        if stats["context_tokens"] < min_tokens:
            continue
        idle_sec = now_s - stats["last_api_ts"]
        last_real_ts = sess.get("last_real_ts")
        if not last_real_ts:
            continue
        real_idle_sec = now_s - last_real_ts
        if idle_sec < interval_min * 60.0:
            continue
        # Never ping after cache has already expired (would pay a cold rebuild for nothing).
        if idle_sec >= max(0.5, ttl_min - 0.5) * 60.0:
            continue
        if real_idle_sec >= max_idle_sec:
            continue
        if now_ms - (sess.get("last_ping_sent") or 0) < cooldown_ms:
            continue
        if typing(addr, k):
            continue
        k = hc_json("get", addr)
        if not k or k.get("state") != "live" or not agent_running(k) or status_word(k) in ("working", "blocked"):
            continue

        if news_send(addr, PING_MSG, check=False):
            sess["last_ping_sent"] = now_ms
            sess["ping_count"] = int(sess.get("ping_count") or 0) + 1
            labels = k.get("labels") or {}
            space = labels.get("herdr.coordinator.space") or labels.get("herdr.space")
            # Preserve read state so a silent <hc no-reply/> ping never triggers an unread dot.
            if labels.get(READ) is not None and k.get("turn") is not None and str(labels.get(READ)) == str(k.get("turn")) and addr not in state["quiet_read"]:
                state["quiet_read"][addr] = {"turn": k.get("turn"), "at": now_ms}
            state["pending"].append({
                "kind": "ping",
                "role": "coordinator",
                "address": addr,
                "space": space,
                "task": None,
                "session": sid,
                "log": log,
                "sent_at": now_ms,
                "pre_api_ts": stats["last_api_ts"],
                "pre_turn": k.get("turn") or 0,
                "context_before": stats["context_tokens"],
            })
            report.setdefault("warm_pings", []).append({
                "address": addr, "space": space, "idle_min": round(idle_sec / 60.0, 1),
                "context_tokens": stats["context_tokens"], "ping_count": sess["ping_count"],
            })

    if only_addrs is None:
        for addr in list(state["sessions"]):
            if addr not in live_addrs:
                state["sessions"].pop(addr, None)


def handoff_tasks(cfg, state, report, now_ms=None, only_addrs=None, only_folder=None,
                  force_idle_min=None, force_min_tokens=None, force_ttl_min=None, allow_5m=False):
    """Ask large idle Claude task agents nearing cache expiry to write a compaction-checkpoint
    handoff while warm, then clear them into a fresh session on completion.
    Runs slow hc/typing/send I/O outside the task Store write lock, committing warm_handoff_pending
    to disk BEFORE sending the prompt so UI/scheduler observers never flicker Ready -> Working."""
    if not cfg.get("handoff_enabled", True):
        return
    from .restart import active_run
    if active_run():
        return

    now_ms = now() if now_ms is None else now_ms
    now_s = now_ms / 1000.0
    idle_min = cfg["handoff_idle_min"] if force_idle_min is None else force_idle_min
    min_tokens = cfg["handoff_min_context_tokens"] if force_min_tokens is None else force_min_tokens
    ttl_min = cfg["cache_ttl_min"] if force_ttl_min is None else force_ttl_min
    pending_addrs = {p["address"] for p in state.get("pending") or []}
    tried = state.setdefault("handoff_tried", {})
    # Prune old tried entries (>7 days)
    for k_sid in [s_id for s_id, ts in tried.items() if now_ms - ts > 7 * 86400000]:
        tried.pop(k_sid, None)
    ptable = None

    for path in store_files(only_folder):
        d = read_list(path)
        folder = (d or {}).get("folder")
        if not d or not folder or not os.path.isdir(folder):
            continue
        loc = locate(folder)
        slug = Store(loc, write=False).slug
        prefix = d.get("prefix") or ""

        # Phase 1: read-only eligibility scan (NO write lock held across hc/typing I/O)
        for t in d.get("tasks") or []:
            if t.get("state") not in ("running", "ready") or t.get("on_hold"):
                continue
            if t.get("retry") or t.get("merge_requested") or (t.get("pr") or {}).get("news"):
                continue
            pend = t.get("warm_handoff_pending")
            if pend and (now_ms - (pend.get("at") or 0)) < PENDING_TIMEOUT_MS:
                continue
            key = f"{slug}#{t['id']}"
            live = [detail(k) for k in live_agents(key)]
            workers = [k for k in live if agent_running(k) and (k.get("labels") or {}).get("herdr.role") != "reviewer"]
            if not workers:
                continue
            k = workers[-1]
            addr = k["address"]
            if "/" in addr:
                continue
            if only_addrs is not None and addr not in only_addrs:
                continue
            if addr in pending_addrs or held_ask(addr):
                continue
            if status_word(k) in ("working", "blocked"):
                continue
            if bg_hides(t, workers):
                continue
            pid = (k.get("foreground") or {}).get("pid")
            if pid:
                if ptable is None:
                    ptable = proc_table()
                root = os.path.realpath(t["worktree"]) if t.get("mode") == "worktree" and t.get("worktree") else None
                if run_busy({pid}, root, ptable):
                    continue
            sid, log = session_of(pid) if pid else (None, None)
            if not sid or not log or not is_claude_terminal(k, log):
                continue
            # At most one handoff attempt per session id (prevents retry storms on failure/no_usage).
            if sid in tried or (t.get("warm_handoff") or {}).get("session") == sid:
                continue
            stats = transcript_stats(log)
            if not stats or not stats.get("last_api_ts"):
                continue
            if stats["ttl"] == "5m" and not allow_5m:
                continue
            if stats["context_tokens"] < min_tokens:
                continue
            idle_sec = now_s - stats["last_api_ts"]
            if idle_sec < idle_min * 60.0:
                continue
            if idle_sec >= max(0.5, ttl_min - 1.0) * 60.0:
                continue
            if typing(addr, k):
                continue
            k = hc_json("get", addr)
            if not k or k.get("state") != "live" or not agent_running(k) or status_word(k) in ("working", "blocked"):
                continue

            cdir = checkpoints_dir()
            os.makedirs(cdir, exist_ok=True)
            warm_path = os.path.join(cdir, f"warm-{sid}.md")
            prev_waits = (own_line(t) or last_words(t)) if t.get("state") == "running" else None
            prev_turn_began = turn_began(t) if t.get("state") == "running" else None

            # Phase 2: short locked write to commit warm_handoff_pending BEFORE waking the agent
            stamped = False
            task_ref = f"{prefix}-{t['id']}" if prefix else f"#{t['id']}"
            with Store(loc) as s:
                cur_t = next((x for x in s.data["tasks"] if x["id"] == t["id"]), None)
                if (cur_t and cur_t.get("state") in ("running", "ready")
                        and not cur_t.get("retry") and not cur_t.get("merge_requested")
                        and not (cur_t.get("pr") or {}).get("news")):
                    cur_pend = cur_t.get("warm_handoff_pending")
                    if not (cur_pend and (now_ms - (cur_pend.get("at") or 0)) < PENDING_TIMEOUT_MS):
                        cur_t["warm_handoff_pending"] = {
                            "address": addr,
                            "session": sid,
                            "path": warm_path,
                            "at": now_ms,
                            "turn": k.get("turn") or 0,
                            "ctx": stats["context_tokens"],
                        }
                        task_ref = s.ref(cur_t)
                        s.dirty = True
                        stamped = True
            if not stamped:
                continue

            # Phase 3: send handoff prompt outside the Store write lock
            if not news_send(addr, handoff_prompt(warm_path), check=False):
                with Store(loc) as s:
                    cur_t = next((x for x in s.data["tasks"] if x["id"] == t["id"]), None)
                    if cur_t and (cur_t.get("warm_handoff_pending") or {}).get("session") == sid:
                        cur_t.pop("warm_handoff_pending", None)
                        s.dirty = True
                continue

            tried[sid] = now_ms
            pending_addrs.add(addr)
            state["pending"].append({
                "kind": "handoff",
                "role": "worker",
                "address": addr,
                "space": bare(t["space"]) if t.get("space") else None,
                "task": task_ref,
                "task_folder": folder,
                "task_id": t["id"],
                "session": sid,
                "log": log,
                "sent_at": now_ms,
                "pre_api_ts": stats["last_api_ts"],
                "pre_turn": k.get("turn") or 0,
                "context_before": stats["context_tokens"],
                "handoff_path": warm_path,
                "prev_waits": prev_waits,
                "prev_turn_began": prev_turn_began,
            })
            report.setdefault("warm_handoffs", []).append({
                "address": addr, "task": task_ref, "idle_min": round(idle_sec / 60.0, 1),
                "context_tokens": stats["context_tokens"], "path": warm_path,
            })


def sleep_coordinators(cfg, state, report, now_ms=None, only_addrs=None, force_ttl_min=None):
    """Mark guarded Claude Coordinators as asleep when their prompt cache has expired AND their
    space has no tasks in progress; wake them when a task starts or their cache becomes warm."""
    from .restart import active_run
    if active_run():
        return
    now_ms = now() if now_ms is None else now_ms
    now_s = now_ms / 1000.0
    ttl_min = cfg["cache_ttl_min"] if force_ttl_min is None else force_ttl_min

    resp = hc_json("ls", "--label", "herdr.role=coordinator")
    if resp is None:
        return
    busy_spaces, busy_folders = busy_spaces_and_folders()
    for raw in resp.get("terminals", []):
        addr = raw.get("address")
        if not addr or raw.get("state") != "live" or "/" in addr:
            continue
        if only_addrs is not None and addr not in only_addrs:
            continue
        k = detail(raw)
        if not agent_running(k):
            continue
        labels = k.get("labels") or {}
        if labels.get("herdr.deafen.guard") != "1":
            continue
        space = labels.get("herdr.coordinator.space") or labels.get("herdr.space")
        asleep = labels.get("herdr.asleep") == "1"
        busy = space_is_busy(space, k.get("cwd"), busy_spaces, busy_folders)
        if busy or status_word(k) in ("working", "blocked"):
            if asleep:
                res = deafen_ctl(addr, "wake", timeout=75)
                if res is not None and not res.get("asleep"):
                    report.setdefault("coordinators_woken", []).append({"address": addr, "space": space, "why": "busy" if busy else "active"})
            continue

        pid = (k.get("foreground") or {}).get("pid")
        sid, log = session_of(pid) if pid else (None, None)
        if not sid or not log or not is_claude_terminal(k, log):
            continue
        stats = transcript_stats(log)
        if not stats or not stats.get("last_api_ts"):
            continue
        ttl_sec = 300.0 if stats["ttl"] == "5m" else float(ttl_min) * 60.0
        idle_sec = now_s - stats["last_api_ts"]
        expired = idle_sec >= ttl_sec

        if expired:
            if not asleep:
                st = deafen_ctl(addr, "status") or {}
                woke_at = float(st.get("woke_at") or 0)
                if woke_at and (now_s - woke_at) < WAKE_GRACE_SEC:
                    continue
                res = deafen_ctl(addr, "sleep")
                if res is not None and res.get("asleep"):
                    report.setdefault("coordinators_slept", []).append({
                        "address": addr, "space": space, "idle_min": round(idle_sec / 60.0, 1),
                    })
        else:
            if asleep:
                res = deafen_ctl(addr, "wake", timeout=75)
                if res is not None and not res.get("asleep"):
                    report.setdefault("coordinators_woken", []).append({"address": addr, "space": space, "why": "warm"})


def warm_context_pass(report, now_ms=None, only_addrs=None, only_folder=None,
                      force_idle_min=None, force_min_tokens=None, force_ttl_min=None,
                      ignore_quiet=False, allow_5m=False):
    """One scheduler pass (serialized by .warm-context.lock): finalize completed pings/handoffs,
    sleep/wake idle coordinators, then trigger new pings/handoffs if enabled."""
    os.makedirs(STORE, exist_ok=True)
    lock = open(LOCK_FILE, "a")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        lock.close()
        return
    try:
        cfg = warm_settings()
        state = _load_state()
        finalize_pending(state, report, now_ms=now_ms)
        sleep_coordinators(
            cfg, state, report, now_ms=now_ms, only_addrs=only_addrs, force_ttl_min=force_ttl_min,
        )
        if cfg.get("enabled", True):
            ping_coordinators(
                cfg, state, report, now_ms=now_ms, only_addrs=only_addrs,
                force_idle_min=force_idle_min, force_min_tokens=force_min_tokens,
                force_ttl_min=force_ttl_min, ignore_quiet=ignore_quiet, allow_5m=allow_5m,
            )
            handoff_tasks(
                cfg, state, report, now_ms=now_ms, only_addrs=only_addrs, only_folder=only_folder,
                force_idle_min=force_idle_min, force_min_tokens=force_min_tokens,
                force_ttl_min=force_ttl_min, allow_5m=allow_5m,
            )
        _save_state(state)
    finally:
        fcntl.flock(lock, fcntl.LOCK_UN)
        lock.close()


def cmd_warm_context(args):
    sub = getattr(args, "warm", None) or "show"
    if sub == "show":
        cfg = warm_settings()
        rows = read_log(0)
        pings = [r for r in rows if r.get("kind") == "ping"]
        handoffs = [r for r in rows if r.get("kind") == "handoff"]
        out = {
            "settings": cfg,
            "in_quiet_hours": in_quiet_hours(cfg.get("quiet_hours")),
            "log_file": LOG_FILE,
            "counts": {"pings": len(pings), "handoffs": len(handoffs)},
            "totals": {
                "ping_cost_base_equiv": round(sum(r.get("est_cost_base_equiv") or 0 for r in pings), 1),
                "handoff_cost_base_equiv": round(sum(r.get("est_cost_base_equiv") or 0 for r in handoffs), 1),
            },
        }
        status = "on" if cfg["enabled"] else "off"
        qh = cfg["quiet_hours"] or "none"
        text = (
            f"Warm context: {status} (quiet hours: {qh})\n"
            f"  Coordinator pings: {'on' if cfg['ping_enabled'] else 'off'}, every {cfg['ping_interval_min']}m, "
            f"stop after {cfg['ping_max_idle_hours']}h idle, min {cfg['ping_min_context_tokens']:,} tokens\n"
            f"  Task warm handoff: {'on' if cfg['handoff_enabled'] else 'off'}, at {cfg['handoff_idle_min']}m idle, "
            f"min {cfg['handoff_min_context_tokens']:,} tokens\n"
            f"  Logged: {len(pings)} ping(s), {len(handoffs)} handoff(s) in {LOG_FILE}"
        )
        say(args, out, text)
        return
    if sub in ("on", "off"):
        cfg = save_warm_settings({"enabled": sub == "on"})
        say(args, {"enabled": cfg["enabled"], "settings": cfg}, f"Warm context turned {sub}.")
        return
    if sub == "set":
        cur = warm_settings()
        ttl = cur.get("cache_ttl_min", 60)
        updates = {}
        if args.quiet is not None:
            if args.quiet.strip():
                parse_quiet_hours(args.quiet)
            updates["quiet_hours"] = args.quiet.strip()
        if args.ping is not None:
            updates["ping_enabled"] = args.ping == "on"
        if args.handoff is not None:
            updates["handoff_enabled"] = args.handoff == "on"
        if args.ping_interval is not None:
            if args.ping_interval < 1 or args.ping_interval >= ttl:
                raise Fail(f"--ping-interval must be between 1 and {ttl - 1} minutes.")
            updates["ping_interval_min"] = args.ping_interval
        if args.max_idle_hours is not None:
            if args.max_idle_hours <= 0:
                raise Fail("--max-idle-hours must be > 0.")
            updates["ping_max_idle_hours"] = args.max_idle_hours
        if args.ping_min_tokens is not None:
            updates["ping_min_context_tokens"] = max(0, args.ping_min_tokens)
        if args.handoff_idle is not None:
            if args.handoff_idle < 1 or args.handoff_idle >= ttl - 1:
                raise Fail(f"--handoff-idle must be between 1 and {ttl - 2} minutes.")
            updates["handoff_idle_min"] = args.handoff_idle
        if args.handoff_min_tokens is not None:
            updates["handoff_min_context_tokens"] = max(0, args.handoff_min_tokens)
        if not updates:
            raise Fail("Give at least one setting to change.")
        cfg = save_warm_settings(updates)
        say(args, {"settings": cfg}, "Warm context settings saved.")
        return
    if sub == "log":
        rows = read_log(args.limit)
        lines = []
        for r in rows:
            lines.append(
                f"{r.get('iso', '')[:19]}  {r.get('kind', ''):7s}  {r.get('address', ''):5s}  "
                f"ctx={r.get('context_before') or 0:>7,}  cr={r.get('cache_read_input_tokens') or 0:>7,}  "
                f"cc={r.get('cache_creation_input_tokens') or 0:>6,}  out={r.get('output_tokens') or 0:>5,}  "
                f"base_eq={r.get('est_cost_base_equiv') or 0:>8,.0f}  {r.get('status', '')}"
            )
        say(args, {"entries": rows, "log_file": LOG_FILE}, "\n".join(lines) or "No warm-context events logged yet.")
        return
    if sub == "pass":
        report = {}
        only = {x.strip() for x in args.only.split(",") if x.strip()} if args.only else None
        warm_context_pass(
            report,
            only_addrs=only,
            only_folder=args.folder,
            force_idle_min=args.force_idle_min,
            force_min_tokens=args.force_min_tokens,
            force_ttl_min=args.force_ttl_min,
            ignore_quiet=args.ignore_quiet,
            allow_5m=args.allow_5m,
        )
        say(args, report, json.dumps(report) if report else "Nothing to do.")
        return
    raise Fail(f"Unknown warm-context command: {sub}")
