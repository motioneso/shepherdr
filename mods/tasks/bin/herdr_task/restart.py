"""Persistent state and local agent snapshots for a box restart."""
import fcntl
import json
import os
import re
import sqlite3
import subprocess
import tempfile
import time
from pathlib import Path

from .base import Fail

HOME_DIR = Path.home()
RESTART_DIR = HOME_DIR / ".herdr" / "restart"
AGENTS = {"claude-code", "codex", "muse", "opencode"}
PHASES = ("winding-down", "rebooting", "resuming", "done", "cancelled")


def active_run() -> dict | None:
    """Return the newest unfinished run, ordered by its timestamp directory."""
    for path in sorted(RESTART_DIR.glob("*/run.json"), reverse=True):
        try:
            run = json.loads(path.read_text())
        except (OSError, ValueError):
            continue
        if isinstance(run, dict) and run.get("phase") not in ("done", "cancelled"):
            return run
    return None


def save_run(run: dict) -> None:
    directory = RESTART_DIR / run["id"]
    directory.mkdir(parents=True, exist_ok=True)
    path = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", dir=directory, delete=False) as file:
            path = Path(file.name)
            json.dump(run, file, indent=2)
            file.flush()
            os.fsync(file.fileno())
        os.replace(path, directory / "run.json")
    finally:
        if path is not None:
            path.unlink(missing_ok=True)


def new_run(now_ms: int) -> dict:
    RESTART_DIR.mkdir(parents=True, exist_ok=True)
    # The window and phone can both start a run at the same time.
    with (RESTART_DIR / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if active_run():
            raise Fail("A restart is already running")
        run = {"id": time.strftime("%Y%m%d-%H%M%S"), "phase": "winding-down", "started_ms": now_ms,
               "forced": False, "agents": {}}
        try:
            (RESTART_DIR / run["id"]).mkdir()
        except FileExistsError:
            raise Fail("A restart was just saved. Try again in a second.") from None
        (RESTART_DIR / run["id"] / "notes").mkdir()
        save_run(run)
        return run


def agent_terms(ls: list[dict]) -> list[dict]:
    return [term for term in ls if term.get("agent") in AGENTS and term.get("name") != "herdr-automations"]


def busy_runs(pid: int, cli_started_s: float, procs: list[dict] | None = None) -> list[str]:
    """List top-most busy descendants, ignoring helpers started with the CLI."""
    if procs is None:
        try:
            output = subprocess.run(["ps", "-eo", "pid,ppid,lstart,args"], stdout=subprocess.PIPE,
                                    stderr=subprocess.DEVNULL, text=True, timeout=10, check=True,
                                    env=dict(os.environ, LC_ALL="C")).stdout
        except (OSError, subprocess.SubprocessError) as error:
            raise Fail("Could not read background runs") from error
        procs = []
        for line in output.splitlines():
            fields = line.split(None, 7)
            if len(fields) < 8:
                continue
            try:
                started_s = time.mktime(time.strptime(" ".join(fields[2:7]), "%a %b %d %H:%M:%S %Y"))
                procs.append({"pid": int(fields[0]), "ppid": int(fields[1]), "start_s": started_s,
                              "argv": fields[7].split()})
            except (ValueError, OverflowError):
                continue
    children = {}
    for proc in procs:
        children.setdefault(proc["ppid"], []).append(proc)
    labels, seen = [], {pid}
    pending = list(reversed(children.get(pid, [])))
    while pending:
        proc = pending.pop()
        if proc["pid"] in seen:
            continue
        seen.add(proc["pid"])
        if proc["start_s"] > cli_started_s + 120:
            labels.append(" ".join(proc["argv"])[:120])
        else:
            pending.extend(reversed(children.get(proc["pid"], [])))
    return labels


def record_for(term: dict, get: dict) -> dict:
    run = active_run()
    if run is None:
        raise Fail("No restart is running")
    foreground = get.get("foreground") or {}
    labels = dict(get.get("labels") or {})
    cwd = get.get("cwd") or term.get("cwd") or ""
    started_ms = get.get("created_ms") or 0
    pid = foreground.get("pid")
    agent = term["agent"]
    session = session_of(agent, pid, cwd, started_ms) if pid and (agent == "claude-code" or started_ms) else None
    return {
        "address": term["address"], "where": term.get("where") or labels.get("where"), "agent": agent,
        "argv": list(foreground.get("argv") or []), "cwd": cwd, "pid": pid, "started_ms": started_ms,
        "labels": labels, "session": session, "task": labels.get("herdr.task"),
        "status": "asked", "note": str(RESTART_DIR / run["id"] / "notes" / f"{term['address']}.md"),
    }


def session_of(agent: str, pid: int, cwd: str, started_ms: int) -> str | None:
    if agent == "claude-code":
        try:
            data = json.loads((HOME_DIR / ".claude" / "sessions" / f"{pid}.json").read_text())
            return (data.get("sessionId") or None) if isinstance(data, dict) else None
        except (OSError, ValueError):
            return None
    if agent == "opencode":
        return _opencode_session(cwd, started_ms)
    folders = {
        "codex": HOME_DIR / ".codex" / "sessions",
        "muse": HOME_DIR / ".local" / "share" / "muse" / "sessions",
    }
    if agent not in folders:
        return None
    logs = []
    for path in folders[agent].rglob("*.jsonl"):
        try:
            modified = path.stat().st_mtime * 1000
        except OSError:
            continue
        if modified > started_ms:
            logs.append((modified, path))
    for _, path in sorted(logs, reverse=True):
        # Match core/agents.js sessionOf; rollout stems end in the conversation UUID.
        match = re.search(r"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$", path.stem)
        session = match[1] if match else None
        if agent == "muse" and path.name == "session.jsonl":
            session = path.parent.name
        if session is None:
            continue
        try:
            with path.open() as file:
                head = file.read(262144)
        except (OSError, UnicodeError):
            continue
        for line in head.splitlines():
            try:
                data = json.loads(line)
            except ValueError:
                continue
            if _has_cwd(data, cwd):
                return session
    return None


def _has_cwd(data, cwd):
    """Read structured cwd fields, including Muse's nested JSON records."""
    if isinstance(data, dict):
        if "cwd" in data or "workspace_root" in data:
            return data.get("cwd", data.get("workspace_root")) == cwd
        return any(_has_cwd(value, cwd) for value in data.values())
    if isinstance(data, list):
        return any(_has_cwd(value, cwd) for value in data)
    if isinstance(data, str):
        try:
            return _has_cwd(json.loads(data), cwd)
        except ValueError:
            pass
    return False


def _opencode_session(cwd, started_ms):
    # The installed CLI supports --session; query its store without creating or changing it.
    path = HOME_DIR / ".local" / "share" / "opencode" / "opencode.db"
    try:
        with sqlite3.connect(path.as_uri() + "?mode=ro", uri=True) as db:
            row = db.execute("SELECT id FROM session WHERE directory = ? AND time_updated > ? "
                             "ORDER BY time_updated DESC LIMIT 1", (cwd, started_ms)).fetchone()
        return row[0] if row else None
    except sqlite3.Error:
        return None
