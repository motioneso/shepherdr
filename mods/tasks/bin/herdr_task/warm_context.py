"""Warm context: keep idle Claude Coordinators' prompt cache warm with tiny pings, and ask
large idle Claude task workers to write a compaction-checkpoint handoff before expiry so their
next wake starts fresh instead of paying a cold cache rebuild."""

import datetime
import fcntl
import json
import os
import re
import shutil
import time

from .base import Fail, hc_json, HOME, now, run, STORE
from .agents import (
    agent_log, agent_running, bg_hides, detail, from_person, held_ask, live_agents,
    log_tail, said, status_word,
)
from .news import news_read, news_send, NO_REPLY, READ, typing
from .output import say
from .sessions import session_of
from .settings import bare, SETTINGS
from .store import locate, read_list, Store, store_files
from .tick import proc_table, run_busy


# Defaults from 14-day empirical measurement (notes/warm-context.md):
# - 100% of main Claude sessions use the 1-hour cache; 82% of coordinator cold wakes occur in 1-2h,
#   88% within 4h. Stopping after 3h of no real activity (3 pings -> ~3h45m warm) maximizes net ROI.
# - Task agents only benefit from warm handoff at >=100k context; smaller contexts are cheaper to reload.
WARM_DEFAULTS = {
    "enabled": True,
    "ping_enabled": True,
    "ping_interval_min": 55,
    "ping_max_idle_hours": 3,
    "ping_min_context_tokens": 20000,
    "quiet_hours": "00:00-07:00",
    "handoff_enabled": True,
    "handoff_idle_min": 50,
    "handoff_min_context_tokens": 100000,
    "cache_ttl_min": 60,
}

STATE_FILE = os.path.join(STORE, ".warm-context.json")
LOG_FILE = os.path.join(STORE, ".warm-context.jsonl")
PENDING_TIMEOUT_MS = 4 * 60000    # a ping or handoff turn not seen finishing after 4m is closed
PING_COOLDOWN_MS = 10 * 60000     # never ping the same terminal twice within 10m (normal mode)

PING_MSG = (
    "<herdr-keepwarm>Cache keep-warm ping. Do not run tools or take action. "
    "Reply only: <hc no-reply/></herdr-keepwarm>"
)


def checkpoints_dir():
    return os.environ.get("HERDR_COMPACT_CHECKPOINTS") or os.path.join(HOME, ".claude", "compact-checkpoints")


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
    wc = (d.get("everywhere") or {}).get("warm_context")
    if isinstance(wc, dict):
        for k, v in wc.items():
            if k in out and v is not None:
                out[k] = v
    return out


def save_warm_settings(updates):
    """Update everywhere.warm_context keys in ~/.herdr/shepherdr.json atomically under its lock."""
    os.makedirs(os.path.dirname(SETTINGS) or ".", exist_ok=True)
    os.makedirs(STORE, exist_ok=True)
    lock = open(os.path.join(STORE, ".shepherdr.json.lock"), "a")
    fcntl.flock(lock, fcntl.LOCK_EX)
    try:
        try:
            with open(SETTINGS) as f:
                d = json.load(f)
        except (OSError, ValueError):
            d = {}
        if not isinstance(d, dict):
            d = {}
        d.setdefault("version", 1)
        ev = d.setdefault("everywhere", {})
        wc = ev.setdefault("warm_context", {})
        for k, v in updates.items():
            if k in WARM_DEFAULTS:
                wc[k] = v
        tmp = f"{SETTINGS}.{os.getpid()}.tmp"
        with open(tmp, "w") as f:
            json.dump(d, f, indent=2)
        os.replace(tmp, SETTINGS)
    finally:
        fcntl.flock(lock, fcntl.LOCK_UN)
        lock.close()
    return warm_settings()


def parse_quiet_hours(spec):
    """Parse 'HH:MM-HH:MM' into ((sh, sm), (eh, em)), or None when disabled/empty."""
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


def transcript_stats(log_path, max_bytes=262144):
    """Inspect the tail of a Claude JSONL transcript (bounded read, never opens whole file).
    Returns dict with last_api_ts, last_real_api_ts, context_tokens, ttl ('1h'|'5m'),
    calls (deduplicated list of recent API calls in chronological order), or None."""
    entries = log_tail(log_path, max_bytes)
    if not entries:
        return None
    calls = {}
    order = []
    last_user_internal = False
    for d in entries:
        if d.get("isSidechain") or d.get("isApiErrorMessage"):
            continue
        dtype = d.get("type")
        if dtype == "user":
            txt = from_person(d)
            if txt is not None and txt.strip():
                last_user_internal = _is_internal_prompt(txt)
            continue
        if dtype != "assistant":
            continue
        msg = d.get("message")
        if not isinstance(msg, dict):
            continue
        u = msg.get("usage")
        if not isinstance(u, dict):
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
            "model": msg.get("model") or "unknown",
            "input_tokens": int(u.get("input_tokens") or 0),
            "cache_creation_input_tokens": int(u.get("cache_creation_input_tokens") or 0),
            "cache_read_input_tokens": int(u.get("cache_read_input_tokens") or 0),
            "output_tokens": int(u.get("output_tokens") or 0),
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
    ttl = "5m" if (last["ephemeral_5m_input_tokens"] > 0 and last["ephemeral_1h_input_tokens"] == 0) else "1h"
    real_calls = [c for c in seq if not c["internal"]]
    last_real_ts = real_calls[-1]["ts_end"] if real_calls else None
    return {
        "last_api_ts": last["ts_end"],
        "last_real_api_ts": last_real_ts,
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
    return d


def _save_state(d):
    os.makedirs(STORE, exist_ok=True)
    tmp = f"{STATE_FILE}.{os.getpid()}.tmp"
    with open(tmp, "w") as f:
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


def _sum_calls_since(stats, since_ts):
    """Sum token usage across all deduplicated API calls starting after since_ts."""
    if not stats:
        return None
    matched = [c for c in stats["calls"] if c["ts"] > since_ts]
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


def _clear_and_arm_handoff(addr, warm_path, k):
    """Copy warm_path to hc-<addr>.md, arm the .warm marker for session-note.sh, and send /clear."""
    cdir = checkpoints_dir()
    os.makedirs(cdir, exist_ok=True)
    safe_addr = re.sub(r"[^A-Za-z0-9_.-]+", "-", str(addr))
    target = os.path.join(cdir, f"hc-{safe_addr}.md")
    marker = os.path.join(cdir, f"hc-{safe_addr}.warm")
    shutil.copyfile(warm_path, target)
    with open(marker, "w", encoding="utf-8") as f:
        f.write(warm_path + "\n")
    ok = news_send(addr, "/clear", check=False)
    if not ok:
        try:
            os.remove(marker)
        except OSError:
            pass
        return False, None
    # Wait briefly for /clear to switch session ID and settle to idle
    deadline = time.time() + 12.0
    old_turn = k.get("turn") or 0
    pid = (k.get("foreground") or {}).get("pid")
    old_sid = session_of(pid)[0] if pid else None
    new_k = k
    while time.time() < deadline:
        time.sleep(0.5)
        cur = hc_json("get", addr)
        if not cur or cur.get("state") != "live":
            break
        new_k = cur
        cur_pid = (cur.get("foreground") or {}).get("pid")
        cur_sid = session_of(cur_pid)[0] if cur_pid else None
        if status_word(cur) != "working" and ((cur.get("turn") or 0) > old_turn or (cur_sid and cur_sid != old_sid)):
            break
    return True, new_k


def _update_task_after_handoff(folder, task_id, addr, sid, warm_path, ctx_before, cleared, final_turn,
                               cleared_sid=None, failed=False):
    """Clear warm_handoff_pending on the task store, record warm_handoff, and bump turn guards."""
    if not folder or task_id is None:
        return
    try:
        with Store(locate(folder)) as s:
            t = next((x for x in s.data["tasks"] if x["id"] == task_id), None)
            if not t:
                return
            t.pop("warm_handoff_pending", None)
            if not failed and warm_path and os.path.isfile(warm_path):
                t["warm_handoff"] = {
                    "path": warm_path,
                    "session": sid,
                    "cleared_session": cleared_sid,
                    "address": addr,
                    "at": now(),
                    "context_tokens": ctx_before,
                    "cleared": bool(cleared),
                }
            # Bump ready_turns and question.turns so the warm handoff + /clear turns do not
            # falsely mark a Ready task as working-again or clear a Needs-you question.
            if final_turn is not None:
                if t.get("state") == "ready" and isinstance(t.get("ready_turns"), dict):
                    t["ready_turns"][addr] = max(t["ready_turns"].get(addr, 0), final_turn)
                if isinstance((t.get("question") or {}).get("turns"), dict) and addr in t["question"]["turns"]:
                    t["question"]["turns"][addr] = max(t["question"]["turns"][addr], final_turn)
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
        working = live and status_word(k) == "working"

        # Wait while still working (unless timed out)
        if working and not timed_out:
            still.append(item)
            continue

        stats = transcript_stats(item.get("log"))
        usage = _sum_calls_since(stats, item["pre_api_ts"])
        # If turn hasn't shown up in log yet and we're under 25s, wait one more tick
        if live and not usage and (now_ms - item["sent_at"]) < 25000:
            still.append(item)
            continue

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
            wrote_ok = bool(warm_path and os.path.isfile(warm_path) and os.path.getsize(warm_path) >= 50)
            cleared = False
            final_k = k
            if wrote_ok and live and agent_running(k) and not typing(addr, k):
                cleared, final_k = _clear_and_arm_handoff(addr, warm_path, k)
            rec["wrote_handoff"] = wrote_ok
            rec["cleared"] = cleared
            final_turn = (final_k or {}).get("turn") if isinstance(final_k, dict) else None
            final_pid = ((final_k or {}).get("foreground") or {}).get("pid") if isinstance(final_k, dict) else None
            cleared_sid = session_of(final_pid)[0] if (cleared and final_pid) else None
            _update_task_after_handoff(
                item.get("task_folder"), item.get("task_id"), addr,
                item.get("session"), warm_path, item.get("context_before"),
                cleared, final_turn, cleared_sid=cleared_sid, failed=not wrote_ok,
            )
            report.setdefault("warm_handoffs_done", []).append({
                "address": addr, "task": item.get("task"), "wrote": wrote_ok, "cleared": cleared,
                "cost_base_equiv": rec.get("est_cost_base_equiv"),
            })
        else:
            # Update session tracking so last_api_ts reflects the ping turn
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

    coords = (hc_json("ls", "--label", "herdr.role=coordinator") or {}).get("terminals", [])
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
        pid = (k.get("foreground") or {}).get("pid")
        sid, log = session_of(pid) if pid else (None, None)
        if not sid or not log or not is_claude_terminal(k, log):
            continue
        stats = transcript_stats(log)
        if not stats or not stats.get("last_api_ts"):
            continue
        if stats["ttl"] == "5m" and not allow_5m:
            continue

        # Update persistent session state (tracks real non-ping activity across pings)
        sess = state["sessions"].get(addr)
        if not sess or sess.get("sid") != sid:
            sess = {
                "sid": sid,
                "log": log,
                "last_real_ts": stats["last_real_api_ts"] or stats["last_api_ts"],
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
        real_idle_sec = now_s - (sess.get("last_real_ts") or stats["last_api_ts"])
        if idle_sec < interval_min * 60.0:
            continue
        # Never ping after cache has already expired (would pay a cold rebuild for nothing)
        if idle_sec >= max(0.5, ttl_min - 0.5) * 60.0:
            continue
        if real_idle_sec >= max_idle_sec:
            continue
        if now_ms - (sess.get("last_ping_sent") or 0) < cooldown_ms:
            continue
        if typing(addr, k):
            continue

        if news_send(addr, PING_MSG, check=False):
            sess["last_ping_sent"] = now_ms
            sess["ping_count"] = int(sess.get("ping_count") or 0) + 1
            labels = k.get("labels") or {}
            space = labels.get("herdr.coordinator.space") or labels.get("herdr.space")
            # Preserve read state so a silent <hc no-reply/> ping never triggers an unread dot
            if str(labels.get(READ)) == str(k.get("turn")) and addr not in state["quiet_read"]:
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
                "context_before": stats["context_tokens"],
            })
            report.setdefault("warm_pings", []).append({
                "address": addr, "space": space, "idle_min": round(idle_sec / 60.0, 1),
                "context_tokens": stats["context_tokens"], "ping_count": sess["ping_count"],
            })

    # Prune dead sessions from state when scanning all coordinators
    if only_addrs is None:
        for addr in list(state["sessions"]):
            if addr not in live_addrs:
                state["sessions"].pop(addr, None)


def handoff_tasks(cfg, state, report, now_ms=None, only_addrs=None, only_folder=None,
                  force_idle_min=None, force_min_tokens=None, force_ttl_min=None, allow_5m=False):
    """Ask large idle Claude task agents nearing cache expiry to write a compaction-checkpoint
    handoff while warm, then clear them into a fresh session on completion."""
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
    ptable = None

    for path in store_files(only_folder):
        d = read_list(path)
        folder = (d or {}).get("folder")
        if not d or not folder or not os.path.isdir(folder):
            continue
        candidates = [t for t in d.get("tasks") or [] if t.get("state") in ("running", "ready")]
        if not candidates:
            continue
        with Store(locate(folder)) as s:
            for t in s.data["tasks"]:
                if t.get("state") not in ("running", "ready"):
                    continue
                if t.get("retry") or t.get("merge_requested") or (t.get("pr") or {}).get("news"):
                    continue
                pend = t.get("warm_handoff_pending")
                if pend and (now_ms - (pend.get("at") or 0)) < PENDING_TIMEOUT_MS:
                    continue
                live = [detail(k) for k in live_agents(s.key(t))]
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
                    root = t.get("worktree") if t.get("mode") == "worktree" else None
                    if run_busy({pid}, root, ptable):
                        continue
                sid, log = session_of(pid) if pid else (None, None)
                if not sid or not log or not is_claude_terminal(k, log):
                    continue
                # Skip if already handed off for this exact session
                if (t.get("warm_handoff") or {}).get("session") == sid:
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

                cdir = checkpoints_dir()
                os.makedirs(cdir, exist_ok=True)
                warm_path = os.path.join(cdir, f"warm-{sid}.md")
                t["warm_handoff_pending"] = {
                    "address": addr,
                    "session": sid,
                    "path": warm_path,
                    "at": now_ms,
                    "turn": k.get("turn") or 0,
                    "ctx": stats["context_tokens"],
                }
                s.dirty = True
                if not news_send(addr, handoff_prompt(warm_path), check=False):
                    t.pop("warm_handoff_pending", None)
                    continue
                state["pending"].append({
                    "kind": "handoff",
                    "role": "worker",
                    "address": addr,
                    "space": bare(t["space"]) if t.get("space") else None,
                    "task": s.ref(t),
                    "task_folder": s.loc["folder"],
                    "task_id": t["id"],
                    "session": sid,
                    "log": log,
                    "sent_at": now_ms,
                    "pre_api_ts": stats["last_api_ts"],
                    "context_before": stats["context_tokens"],
                    "handoff_path": warm_path,
                })
                report.setdefault("warm_handoffs", []).append({
                    "address": addr, "task": s.ref(t), "idle_min": round(idle_sec / 60.0, 1),
                    "context_tokens": stats["context_tokens"], "path": warm_path,
                })


def warm_context_pass(report, now_ms=None, only_addrs=None, only_folder=None,
                      force_idle_min=None, force_min_tokens=None, force_ttl_min=None,
                      ignore_quiet=False, allow_5m=False):
    """One scheduler pass: finalize completed pings/handoffs, then trigger new ones if enabled."""
    cfg = warm_settings()
    state = _load_state()
    finalize_pending(state, report, now_ms=now_ms)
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


def cmd_warm_context(args):
    sub = getattr(args, "warm", None) or "show"
    if sub == "show":
        cfg = warm_settings()
        rows = read_log(200)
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
            if args.ping_interval < 1:
                raise Fail("--ping-interval must be >= 1.")
            updates["ping_interval_min"] = args.ping_interval
        if args.max_idle_hours is not None:
            if args.max_idle_hours <= 0:
                raise Fail("--max-idle-hours must be > 0.")
            updates["ping_max_idle_hours"] = args.max_idle_hours
        if args.ping_min_tokens is not None:
            updates["ping_min_context_tokens"] = max(0, args.ping_min_tokens)
        if args.handoff_idle is not None:
            if args.handoff_idle < 1:
                raise Fail("--handoff-idle must be >= 1.")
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
