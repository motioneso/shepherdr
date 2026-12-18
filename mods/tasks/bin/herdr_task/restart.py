"""Persistent state and local agent snapshots for a box restart."""

from __future__ import annotations
from contextlib import contextmanager
import fcntl
import hashlib
import logging
import json
import os
import re
import shlex
import sqlite3
import subprocess
import tempfile
import time
import urllib.parse
import urllib.request
from pathlib import Path

from . import base, news, store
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


def new_run(now_ms: int, **fields) -> dict:
    RESTART_DIR.mkdir(parents=True, exist_ok=True)
    # The window and phone can both start a run at the same time.
    with (RESTART_DIR / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if active_run():
            raise Fail("A restart is already running")
        run = {"id": time.strftime("%Y%m%d-%H%M%S"), "phase": "winding-down", "started_ms": now_ms,
               "forced": False, "agents": {}, **fields}
        try:
            (RESTART_DIR / run["id"]).mkdir()
        except FileExistsError:
            raise Fail("A restart was just saved. Try again in a second.") from None
        (RESTART_DIR / run["id"] / "notes").mkdir()
        save_run(run)
        return run


def agent_terms(ls: list[dict]) -> list[dict]:
    return [term for term in ls if "/" not in term.get("address", "/")
            and term.get("agent") in AGENTS and term.get("name") != "herdr-automations"]


def busy_runs(pid: int, cli_started_s: float, procs: list[dict] | None = None) -> list[str]:
    """List top-most busy descendants, ignoring helpers started with the CLI.

    The CLI's own row in ps sets its start; cli_started_s is the fallback when that row is missing.
    """
    if procs is None:
        try:
            output = subprocess.run(["ps", "-eo", "pid,ppid,stat,lstart,args"], stdout=subprocess.PIPE,
                                    stderr=subprocess.DEVNULL, text=True, timeout=10, check=True,
                                    env=dict(os.environ, LC_ALL="C")).stdout
        except (OSError, subprocess.SubprocessError) as error:
            raise Fail("Could not read background runs") from error
        procs = []
        for line in output.splitlines():
            fields = line.split(None, 8)
            if len(fields) < 9:
                continue
            try:
                started_s = time.mktime(time.strptime(" ".join(fields[3:8]), "%a %b %d %H:%M:%S %Y"))
                procs.append({"pid": int(fields[0]), "ppid": int(fields[1]), "stat": fields[2],
                              "start_s": started_s, "argv": fields[8].split()})
            except (ValueError, OverflowError):
                continue
    children = {}
    for proc in procs:
        if proc["pid"] == pid:
            cli_started_s = proc["start_s"]
        if not proc.get("stat", "").startswith("Z"):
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
    rec = {
        "address": term["address"], "where": term.get("where") or labels.get("where"), "agent": agent,
        "argv": list(foreground.get("argv") or []), "cwd": cwd, "pid": pid, "started_ms": started_ms,
        "labels": labels, "session": session, "task": labels.get("herdr.task"),
        "status": "asked", "note": str(RESTART_DIR / run["id"] / "notes" / f"{term['address']}.md"),
    }
    config = opencode_config(pid) if agent == "opencode" and pid else None
    if config:
        rec["opencode_config"] = config
    return rec


def opencode_config(pid: int) -> str | None:
    """The model an OpenCode agent's inline config names (herdr-task puts it there), as a config
    of that model alone. Anything else in it stays out of restart records and typed commands."""
    try:
        with open(f"/proc/{pid}/environ", "rb") as f:
            env = f.read().split(b"\0")
    except OSError:
        return None
    key = b"OPENCODE_CONFIG_CONTENT="
    raw = next((e[len(key):] for e in env if e.startswith(key)), None)
    try:
        model = json.loads(raw).get("model") if raw else None
    except (ValueError, AttributeError):
        return None
    return json.dumps({"model": model}) if isinstance(model, str) and model else None


def session_of(agent: str, pid: int, cwd: str, started_ms: int) -> str | None:
    if agent == "claude-code":
        from .sessions import kids
        for child in [pid, *kids(pid)]:
            try:
                data = json.loads((HOME_DIR / ".claude" / "sessions" / f"{child}.json").read_text())
                if isinstance(data, dict) and data.get("sessionId"):
                    return data["sessionId"]
            except (OSError, ValueError):
                continue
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


WIND_DOWN = """The box is about to restart. Please stop safely:
1. Let anything already running finish (tests, background shells, builds). Start nothing new.
2. Commit work in progress on your branch if your project allows it.
3. Write a resume note to {note}: what you were doing, what is done, what is next, and what you were waiting on.
4. Then run: herdr-task restart stopped {address}"""
WIND_DOWN_OFF = WIND_DOWN.replace("is about to restart", "is about to shut down and stay off until someone powers it on")


@contextmanager
def _run_lock():
    with (RESTART_DIR / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def _screen(address):
    data = base.hc_json("read", address, "--lines", "400")
    if not isinstance(data, dict) or not isinstance(data.get("text"), str):
        raise Fail(f"Could not read the screen for {address}")
    return data["text"]


def _pause_tasks(run):
    addresses = set(run["agents"])
    for path in store.store_files():
        data = store.read_list(path)
        if not store.is_task_list(data):
            continue
        if not any(task.get("restart_paused") != run["id"] and
                   any(agent.get("address") in addresses for agent in task.get("agents") or [])
                   for task in data["tasks"]):
            continue
        loc = {"folder": data["folder"], "kind": data.get("kind", "folder"),
               "name": data.get("name") or Path(data["folder"]).name, "common": None}
        with store.Store(loc) as tasks:
            for task in tasks.data["tasks"]:
                if any(agent.get("address") in addresses for agent in task.get("agents") or []):
                    if task.get("restart_paused") != run["id"]:
                        task["restart_paused"] = run["id"]
                        tasks.dirty = True


def _unreadable(rec, now_ms):
    rec.setdefault("unreadable_ms", now_ms)
    if now_ms - rec.get("activity_ms", now_ms) >= 600000:
        rec["status"] = "silent"
    elif rec["status"] == "stopped":
        rec["status"] = "writing"


def _discover(run, now_ms):
    listing = base.hc_json("ls")
    terms = listing.get("terminals") if isinstance(listing, dict) else None
    if not isinstance(terms, list):
        raise Fail("Could not read the agents on this box")
    for term in agent_terms(terms):
        address = term["address"]
        if run.get("only") and address not in run["only"]:
            continue
        # A task on hold (herdr-task hold) is not wound down or brought back: it waits to be taken off hold.
        if (term.get("labels") or {}).get("herdr.hold"):
            continue
        if address in run["agents"] and not run["agents"][address].get("snapshot_pending"):
            continue
        details = base.hc_json("get", address)
        pending = not isinstance(details, dict)
        rec = record_for(term, {} if pending else details)
        rec["activity_ms"] = run["agents"].get(address, {}).get("activity_ms", now_ms)
        if pending:
            rec["snapshot_pending"] = True
            _unreadable(rec, now_ms)
        run["agents"][address] = rec
    save_run(run)
    _pause_tasks(run)
    for rec in run["agents"].values():
        if "asked_ms" not in rec and not rec.get("blocked") and not rec.get("snapshot_pending"):
            try:
                ask(run, rec)
            except (Fail, OSError):
                _unreadable(rec, now_ms)
    save_run(run)


def start(now_ms: int, only: list[str] | None = None, dry_reboot: bool = False, power_off: bool = False) -> dict:
    """Begin a wind-down. only limits it to those terminals; dry_reboot quits them instead of rebooting.

    power_off makes the final step a power-off, not a reboot. Everything before it is the same.
    """
    if dry_reboot and not only:
        raise Fail("--dry-reboot needs --only, so it quits only the agents you name")
    if only and not dry_reboot:
        raise Fail("--only is for a check and needs --dry-reboot, so the real box is never rebooted")
    run = new_run(now_ms, **({"only": list(only), "dry_reboot": dry_reboot} if only else {}),
                  **({"power_off": True} if power_off else {}))
    with _run_lock():
        try:
            _discover(run, now_ms)
            if only and not run["agents"]:
                raise Fail(f"No agent found in {', '.join(only)}")
        except BaseException:
            # A run left winding down with no agents reads as ready, and the daemon would reboot.
            unpause_tasks(run)
            run["phase"] = "cancelled"
            save_run(run)
            raise
    return run


def ask(run: dict, rec: dict) -> None:
    text = _screen(rec["address"])
    rec["screen_hash"] = hashlib.sha256(text.encode()).hexdigest()
    rec.setdefault("activity_ms", run["started_ms"])
    blocked = news.typing(rec["address"])
    if not blocked:
        blocked = base.run(["hc", "send", rec["address"], (WIND_DOWN_OFF if run.get("power_off") else WIND_DOWN).format(**rec)],
                          env=_sender_env()).returncode
    if blocked:
        text = _screen(rec["address"])
        Path(rec["note"]).write_text("# Waiting on Ben when the restart began\n\n" + text)
        rec.update(status="stopped", blocked=True)
    rec["asked_ms"] = rec["activity_ms"]
    save_run(run)


def mark_stopped(address: str) -> None:
    if not RESTART_DIR.is_dir():
        raise Fail("No restart is running")
    with _run_lock():
        run = active_run()
        if run is None or run.get("phase") != "winding-down":
            raise Fail("No restart is winding down")
        if address not in run["agents"]:
            raise Fail(f"{address} is not part of this restart")
        run["agents"][address]["stopped_ms"] = base.now()
        save_run(run)


def _refresh_signals(run):
    # An agent may have marked itself stopped since the daemon loaded its copy.
    saved = active_run()
    if saved and saved["id"] == run["id"]:
        for address, rec in run["agents"].items():
            stopped_ms = saved["agents"].get(address, {}).get("stopped_ms")
            if stopped_ms is not None:
                rec["stopped_ms"] = stopped_ms
        if "holdout_ping_ms" in saved:
            run["holdout_ping_ms"] = saved["holdout_ping_ms"]


def _idle_state(rec, state):
    return state in ("idle", "done") or (state == "blocked" and rec.get("blocked"))


def poll(run: dict, now_ms: int) -> dict:
    with _run_lock():
        saved = _read_run(run)
        if saved["phase"] != "winding-down":
            run.clear()
            run.update(saved)
            return {"stopped": 0, "total": len(run["agents"]), "ready": False}
        _refresh_signals(run)
        _discover(run, now_ms)
        for rec in run["agents"].values():
            if rec.get("snapshot_pending"):
                _unreadable(rec, now_ms)
                continue
            try:
                text = _screen(rec["address"])
                details = base.hc_json("get", rec["address"]) or {}
                status = details.get("status")
                state = status.get("state") if isinstance(status, dict) else status
                runs = busy_runs(rec["pid"], rec["started_ms"] / 1000) if rec.get("pid") else []
            except (Fail, OSError):
                _unreadable(rec, now_ms)
                continue
            rec.pop("unreadable_ms", None)
            digest = hashlib.sha256(text.encode()).hexdigest()
            if digest != rec.get("screen_hash"):
                rec["screen_hash"] = digest
                rec["activity_ms"] = now_ms
            rec.setdefault("activity_ms", now_ms)
            if re.search(r"\b[1-9]\d* shells? still running\b", text, re.IGNORECASE):
                runs.append("Background shells still running")
            was_running = bool(rec.get("runs"))
            rec["runs"] = runs
            if runs:
                rec["status"] = "running"
                if not was_running:
                    rec["since_ms"] = now_ms
            elif not _idle_state(rec, state):
                # A stop signal can arrive before the turn ends, or another agent can
                # wake a stopped agent. Neither is safe to reboot between tool calls.
                rec["status"] = "writing" if rec.get("stopped_ms") is not None else "asked"
                rec.pop("since_ms", None)
            elif (rec.get("blocked") or rec.get("stopped_ms") is not None) and Path(rec["note"]).is_file():
                rec["status"] = "stopped"
                rec.pop("since_ms", None)
            else:
                rec["status"] = "writing" if rec.get("stopped_ms") is not None else "asked"
                rec.pop("since_ms", None)
            if rec["status"] != "stopped" and now_ms - rec["activity_ms"] >= 600000:
                rec["status"] = "silent"
        save_run(run)
        stopped = sum(rec["status"] == "stopped" for rec in run["agents"].values())
        total = len(run["agents"])
        return {"stopped": stopped, "total": total, "ready": stopped == total}


def holdout_ping(run: dict, now_ms: int) -> str | None:
    with _run_lock():
        if _read_run(run)["phase"] != "winding-down":
            return None
        _refresh_signals(run)
        holdouts = [rec for rec in run["agents"].values() if rec["status"] != "stopped"]
        if not holdouts or run.get("holdout_ping_ms") is not None or now_ms - run["started_ms"] < 3600000:
            return None
        run["holdout_ping_ms"] = now_ms
        save_run(run)
        names = ", ".join(rec.get("where") or rec["address"] for rec in holdouts)
        return f"The box is still waiting to {'shut down' if run.get('power_off') else 'restart'} after an hour. Still holding it up: {names}."


def phone(text: str) -> None:
    try:
        folder = HOME_DIR / ".claude" / "channels" / "telegram"
        token = None
        for line in (folder / ".env").read_text().splitlines():
            key, sep, value = line.strip().removeprefix("export ").partition("=")
            if sep and key.strip() == "TELEGRAM_BOT_TOKEN":
                token = value.strip().strip("\"'")
        if not token:
            raise ValueError("missing phone configuration")
        chat = json.loads((folder / "access.json").read_text())["allowFrom"][0]
        request = urllib.request.Request(f"https://api.telegram.org/bot{token}/sendMessage",
                                         data=urllib.parse.urlencode({"chat_id": chat, "text": text}).encode())
        with urllib.request.urlopen(request, timeout=10) as response:
            if not json.load(response).get("ok"):
                raise ValueError("phone message refused")
    except Exception:
        # Exception text can contain the token-bearing URL.
        logging.getLogger(__name__).warning("Could not send the restart phone message")


REBOOT = ["systemctl", "reboot"]
POWEROFF = ["systemctl", "poweroff"]
CANCEL = ("The box restart was cancelled. Carry on where you left off. Your note is at {note} if you "
          "had started stopping.")
CANCEL_OFF = CANCEL.replace("box restart", "box shut down")


def _read_run(run):
    return json.loads((RESTART_DIR / run["id"] / "run.json").read_text())


def boot_ms() -> int:
    uptime_s = float(Path("/proc/uptime").read_text().split()[0])
    return int((time.time() - uptime_s) * 1000)


DRY_QUIT = {"codex": "/quit"}
DRY_QUIT_WAIT_S = 60


def _at_shell(address: str) -> bool:
    name = ((base.hc_json("get", address) or {}).get("foreground") or {}).get("name")
    return bool(name) and os.path.basename(name) in base.SHELLS


def _dry_reboot(run):
    # Quitting each agent leaves its terminal at a shell, as after a real boot.
    # The command goes in as key presses: hc send would wrap it as a chat message.
    for rec in run["agents"].values():
        keys = list(DRY_QUIT.get(rec["agent"], "/exit")) + ["enter"]
        if base.run(["hc", "keys", rec["address"], *keys]).returncode:
            raise Fail(f"Could not quit {rec['address']}")
    deadline = time.monotonic() + DRY_QUIT_WAIT_S
    waiting = set(run["agents"])
    while waiting:
        waiting = {key for key in waiting if not _at_shell(run["agents"][key]["address"])}
        if not waiting:
            break
        if time.monotonic() > deadline:
            raise Fail(f"Still not at a shell: {', '.join(sorted(waiting))}")
        time.sleep(2)
    run["dry_boot_ms"] = base.now()
    save_run(run)


def _booted(run):
    return bool(run.get("dry_boot_ms")) or boot_ms() > run.get("reboot_ms", run["started_ms"])


def reboot(run: dict) -> None:
    # Persist the request before calling this; a refusal is recovered by step().
    command = POWEROFF if run.get("power_off") else REBOOT
    # The command this run would send is kept, so a check with the box left alone can show it.
    run["power_cmd"] = command
    save_run(run)
    if run.get("dry_reboot"):
        try:
            _dry_reboot(run)
        except (Fail, OSError):
            logging.getLogger(__name__).warning("Could not quit the agents for a dry reboot")
        return
    try:
        result = base.run(command)
        if result.returncode:
            logging.getLogger(__name__).warning("The box %s request was refused", command[-1])
    except (Fail, OSError):
        logging.getLogger(__name__).warning("Could not request the box %s", command[-1])


BATCH = 3
RESUME = ("You were stopped for a box restart. Carry on from your note at {note}.\n"
          "If you were waiting on Ben, keep waiting and ask again.")
RESUME_OFF = RESUME.replace("box restart", "box shut down")
FORCED_RESUME = ("\nThe restart was forced while you were still running {runs}. "
                 "Check that work before trusting it finished.")


def resume_argv(rec: dict) -> list[str]:
    argv = list(rec["argv"])
    session = rec.get("session")
    if not argv:
        return argv
    agent = rec["agent"]
    if agent not in AGENTS:
        return argv
    cli = "claude" if agent == "claude-code" else agent
    at = next((i for i, arg in enumerate(argv) if Path(arg).name == cli), None)
    if at is not None:
        argv = argv[at:]
    optional_value_flags = set()
    value_flags = {"-c", "--config", "-m", "--model", "-p", "--profile", "-s", "--sandbox",
                   "-a", "--ask-for-approval", "-C", "--cd", "--add-dir", "-i", "--image",
                   "--enable", "--disable", "--local-provider", "--oss"}
    if agent == "claude-code":
        value_flags = {"--model", "--effort", "--settings", "--permission-mode", "--add-dir",
                       "--mcp-config", "--append-system-prompt", "--system-prompt", "--allowedTools",
                       "--allowed-tools", "--disallowedTools", "--disallowed-tools", "--agent",
                       "--agents", "--plugin-dir", "--channels", "--fallback-model", "--output-format",
                       "--input-format", "--name", "--setting-sources", "--betas", "--debug-file",
                       "--max-turns", "--max-budget-usd", "--tools", "--permission-prompt-tool", "-n"}
        optional_value_flags = {"-w", "--worktree", "-d", "--debug"}
    elif agent == "opencode":
        value_flags = {"--model", "-m", "--agent", "--port", "--hostname", "--log-level",
                       "--prompt", "--file", "-f"}
    session_flags = {"--resume", "-r", "--session-id"} if agent == "claude-code" else {"--session", "-s"}
    if agent in ("codex", "muse"):
        session_flags = set()
    bare = {"--continue", "-c", "--fork-session"} if agent == "claude-code" else {"--last", "--all"}
    if agent == "opencode":
        bare = {"--continue", "-c"}
    # OpenCode's --prompt holds the brief it started with; the resume sends its own message.
    dropped = {"--prompt"} if agent == "opencode" else set()
    out = [argv[0]]
    index = 1
    while index < len(argv):
        arg = argv[index]
        index += 1
        if arg in session_flags:
            if index < len(argv) and not argv[index].startswith("-"):
                index += 1
        elif arg in dropped:
            index += 1
        elif any(arg.startswith(flag + "=") for flag in dropped):
            continue
        elif arg in bare or any(arg.startswith(flag + "=") for flag in session_flags):
            continue
        elif agent == "claude-code" and arg == "--channels" and (index >= len(argv) or argv[index].startswith("-")):
            continue
        elif arg in value_flags:
            out.append(arg)
            if index < len(argv):
                out.append(argv[index])
                index += 1
        elif arg in optional_value_flags:
            out.append(arg)
            # A one-word value belongs to the flag; a prompt has spaces.
            if index < len(argv) and not argv[index].startswith("-") and not any(c.isspace() for c in argv[index]):
                out.append(argv[index])
                index += 1
        elif arg.startswith("-"):
            out.append(arg)
        # Other words are the old subcommand, session, or initial task prompt.
    if session:
        if agent in ("codex", "muse"):
            out = [out[0], "resume", *out[1:], session]
        else:
            out += ["--resume" if agent == "claude-code" else "--session", session]
    if rec.get("opencode_config"):
        # Its model came from the environment, which the live argv doesn't show.
        if "--standalone" not in out:
            out.insert(1, "--standalone")
        out = ["env", "OPENCODE_CONFIG_CONTENT=" + rec["opencode_config"], *out]
    if rec.get("labels", {}).get("herdr.role") == "coordinator":
        out = [str(HOME_DIR / ".local/bin/herdr-deafen"), "run", "--", *out]
    return out


def _checkpoint_resume(rec):
    run = active_run()
    if not run or run["phase"] != "resuming" or rec["address"] not in run["agents"]:
        raise Fail("Could not save agent restart progress")
    run["agents"][rec["address"]] = rec
    save_run(run)


def _resume_held(rec, status):
    if news.typing(rec["address"]):
        now_ms = base.now()
        held_ms = rec.setdefault("held_ms", now_ms)
        rec["status"] = "held" if now_ms - held_ms >= 600000 else status
        return True
    rec.pop("held_ms", None)
    return False


def resume_one(rec: dict) -> bool:
    message = (RESUME_OFF if rec.get("power_off") else RESUME).format(note=rec["note"])
    if rec.get("forced"):
        message += FORCED_RESUME.format(runs=", ".join(rec.get("runs") or []) or "your work")
    rec["status"] = "failed"
    argv = resume_argv(rec)
    if not argv:
        return False
    try:
        if not rec.get("launch_sent"):
            deadline = time.monotonic() + 120
            while time.monotonic() < deadline:
                data = base.hc_json("get", rec["address"])
                if _resume_held(rec, "stopped"):
                    return False
                foreground = ((data or {}).get("foreground") or {}).get("name")
                if foreground:
                    if os.path.basename(foreground) not in base.SHELLS:
                        return False
                    break
                time.sleep(2)
            else:
                return False
            # A crash after this checkpoint must never type a launch into an agent.
            rec.update(status="launching", launch_sent=True)
            _checkpoint_resume(rec)
            rec["status"] = "failed"
            if base.run(["hc", "send", rec["address"], shlex.join(argv)]).returncode:
                return False
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            data = base.hc_json("get", rec["address"])
            if _resume_held(rec, "launching"):
                return False
            if isinstance(data, dict):
                status = data.get("status") or {}
                state = status.get("state") if isinstance(status, dict) else status
                app = status.get("app") if isinstance(status, dict) else None
                foreground = (data.get("foreground") or {}).get("name")
                is_agent = (data.get("agent") or app) == rec["agent"]
                if is_agent and (not foreground or os.path.basename(foreground) not in base.SHELLS) and state == "idle":
                    if base.run(["hc", "send", rec["address"], message]).returncode:
                        return False
                    rec["status"] = "back"
                    return True
            time.sleep(2)
    except (Fail, OSError):
        rec["status"] = "failed"
        logging.getLogger(__name__).warning("Could not resume a restart agent")
    return False


def resume_pass(run: dict) -> None:
    if run["phase"] != "resuming":
        return
    pending = [rec for rec in run["agents"].values() if rec["status"] not in ("back", "failed", "held")]
    attempted = 0
    for rec in pending:
        was_launched = rec.get("launch_sent")
        rec.setdefault("forced", bool(run.get("forced") and rec["status"] != "stopped"))
        rec.setdefault("power_off", bool(run.get("power_off")))
        resume_one(rec)
        save_run(run)
        # A held draft leaves room for other agents. A new launch still uses a slot,
        # even if its note is held, so we never start more than BATCH agents at once.
        if rec["status"] in ("back", "failed", "held") or (rec.get("launch_sent") and not was_launched):
            attempted += 1
            if attempted == BATCH:
                break
    if any(rec["status"] not in ("back", "failed", "held") for rec in run["agents"].values()):
        return
    unpause_tasks(run)
    run.update(phase="done", done_ms=base.now())
    # Mark done before notification: recovery must not repeat a completion message.
    save_run(run)
    records = list(run["agents"].values())
    back = sum(rec["status"] == "back" for rec in records)
    clock = time.strftime("%H:%M", time.localtime(run["done_ms"] / 1000))
    message = f"Box back up at {clock}. {back} of {len(records)} agents working again."
    failed = [rec.get("where") or rec["address"] for rec in records if rec["status"] == "failed"]
    if failed:
        message += f" Not back: {', '.join(failed)}."
    held = [rec.get("where") or rec["address"] for rec in records if rec["status"] == "held"]
    if held:
        message += f" Waiting on you: {', '.join(held)}."
    phone(message)


def step(run: dict, now_ms: int) -> dict:
    ready = False
    failure_message = None
    # Saved pids may belong to unrelated processes after a boot. Do not poll them.
    if run["phase"] == "winding-down" and not _booted(run):
        ready = poll(run, now_ms)["ready"]
        if not ready:
            message = holdout_ping(run, now_ms)
            if message:
                phone(message)
    with _run_lock():
        # Cancel, force, retry, or another daemon pass may have changed the phase.
        saved = _read_run(run)
        run.clear()
        run.update(saved)
        if run["phase"] == "winding-down" and _booted(run):
            run.update(forced=True, phase="resuming")
            save_run(run)
            resume_pass(run)
        elif run["phase"] == "winding-down" and ready:
            try:
                listing = base.hc_json("ls")
                terms = listing.get("terminals") if isinstance(listing, dict) else None
                if not isinstance(terms, list):
                    raise Fail("Could not recheck the agents before restarting")
                states = {term["address"]: term.get("status") for term in terms}
                idle = True
                for rec in run["agents"].values():
                    status = states.get(rec["address"])
                    state = status.get("state") if isinstance(status, dict) else status
                    if not _idle_state(rec, state):
                        idle = False
                        break
            except (Fail, OSError):
                idle = False
            if not idle:
                save_run(run)
                return run
            run.update(phase="rebooting", reboot_ms=now_ms)
            save_run(run)
            reboot(run)
        elif run["phase"] == "rebooting":
            if _booted(run):
                run["phase"] = "resuming"
                run.pop("reboot_failed", None)
                save_run(run)
                resume_pass(run)
            elif now_ms - run["reboot_ms"] >= 120000 and not run.get("reboot_failed"):
                run["reboot_failed"] = True
                save_run(run)
                failure_message = ("The box did not shut down. Open Herdr to try again or cancel." if run.get("power_off")
                                   else "The box did not restart. Open Herdr to try again or cancel.")
        elif run["phase"] == "resuming":
            resume_pass(run)
    if failure_message:
        phone(failure_message)
    return run


def unpause_tasks(run: dict) -> None:
    for path in store.store_files():
        data = store.read_list(path)
        if not store.is_task_list(data) or not any(task.get("restart_paused") == run["id"]
                                                  for task in data["tasks"]):
            continue
        loc = {"folder": data["folder"], "kind": data.get("kind", "folder"),
               "name": data.get("name") or Path(data["folder"]).name, "common": None}
        with store.Store(loc) as tasks:
            for task in tasks.data["tasks"]:
                if task.get("restart_paused") == run["id"]:
                    del task["restart_paused"]
                    tasks.dirty = True


def _require_run():
    run = active_run()
    if run is None:
        raise Fail("No restart is running")
    return run


def cancel() -> None:
    RESTART_DIR.mkdir(parents=True, exist_ok=True)
    with _run_lock():
        run = _require_run()
        failed = (run["phase"] == "rebooting" and run.get("reboot_failed") and
                  not _booted(run))
        if run["phase"] != "winding-down" and not failed:
            raise Fail("The restart cannot be cancelled after the box has begun restarting")
        for rec in run["agents"].values():
            if rec.get("blocked"):
                continue
            try:
                if news.typing(rec["address"]):
                    continue
                base.run(["hc", "send", rec["address"], (CANCEL_OFF if run.get("power_off") else CANCEL).format(**rec)],
                         env=_sender_env())
            except (Fail, OSError):
                logging.getLogger(__name__).warning("Could not send a restart cancellation")
        unpause_tasks(run)
        run["phase"] = "cancelled"
        save_run(run)


def force() -> None:
    RESTART_DIR.mkdir(parents=True, exist_ok=True)
    with _run_lock():
        run = _require_run()
        if run["phase"] != "winding-down":
            raise Fail("No restart is winding down")
        run.update(forced=True, phase="rebooting", reboot_ms=base.now())
        save_run(run)
        reboot(run)


def retry() -> None:
    RESTART_DIR.mkdir(parents=True, exist_ok=True)
    with _run_lock():
        run = _require_run()
        if run["phase"] != "rebooting" or not run.get("reboot_failed"):
            raise Fail("The box restart has not failed")
        run.pop("reboot_failed", None)
        run["reboot_ms"] = base.now()
        save_run(run)
        reboot(run)


HC_SENDER_VARS = ("HC_TERMINAL_ID", "HC_SCOPE")


def _sender_env():
    return {name: value for name, value in os.environ.items() if name not in HC_SENDER_VARS}


def daemon() -> None:
    # Started from an agent's shell, hc would wrap every typed line as that agent's chat note.
    for name in HC_SENDER_VARS:
        os.environ.pop(name, None)
    while True:
        try:
            run = active_run()
            if run is not None:
                step(run, base.now())
        except (Fail, OSError, ValueError):
            logging.getLogger(__name__).warning("Could not advance the box restart")
        time.sleep(5)
