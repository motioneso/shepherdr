"""Agent sessions: the Claude Code or Codex session a task's agent runs, so it can resume."""

import json
import os
import re
import shutil

from .base import HOME, run
from .agents import agent_running, detail


# ---- agent sessions -------------------------------------------------------------------------

def _proc_children():
    """{parent pid: [child pids]} from /proc in one pass, or None where /proc is missing."""
    if not os.path.isdir("/proc/self"):
        return None
    tree = {}
    for n in os.listdir("/proc"):
        if not n.isdigit():
            continue
        try:
            with open(f"/proc/{n}/stat") as f:
                ppid = f.read().rsplit(")", 1)[1].split()[1]
        except (OSError, IndexError):
            continue
        tree.setdefault(ppid, []).append(n)
    return tree


def kids(pid, tree=None):
    tree = _proc_children() if tree is None else tree
    if tree is not None:
        out = []
        for p in tree.get(str(pid), []):
            out.append(p)
            out.extend(kids(p, tree))
        return out
    r = run(["pgrep", "-P", str(pid)])
    out = []
    for p in r.stdout.split():
        out.append(p)
        out.extend(kids(p))
    return out


def session_of(pid):
    """(session id, log path) of the agent process pid (or a child), as mods/chat/log.js finds it:
    Claude Code names its session in ~/.claude/sessions/<pid>.json; Codex holds its rollout open."""
    for p in [str(pid)] + kids(pid):
        j = os.path.join(HOME, ".claude", "sessions", p + ".json")
        if os.path.isfile(j):
            try:
                with open(j) as f:
                    sid = json.load(f).get("sessionId")
            except (OSError, ValueError):
                sid = None
            if sid:
                log = None
                base = os.path.join(HOME, ".claude", "projects")
                for d in os.listdir(base) if os.path.isdir(base) else []:
                    f = os.path.join(base, d, sid + ".jsonl")
                    if os.path.isfile(f):
                        log = f
                        break
                return sid, log
        files = []
        fd = f"/proc/{p}/fd"
        if os.path.isdir(fd):
            try:
                entries = os.listdir(fd)
            except OSError:
                entries = []
            for n in entries:
                try:
                    files.append(os.readlink(os.path.join(fd, n)))
                except OSError:
                    pass
        elif shutil.which("lsof"):
            files = [l[1:] for l in run(["lsof", "-p", p, "-Fn"]).stdout.split("\n") if l.startswith("n")]
        for f in files:
            m = re.search(r"/rollout-.*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$", f)
            if m:
                return m.group(1), f
            m = re.search(r"/\.gemini/antigravity-cli/(?:conversations/([0-9a-fA-F-]+)\.db|presence/([0-9a-fA-F-]+)\.lock$)", f)
            if m:
                sid = m.group(1) or m.group(2)
                for name in ("transcript_full.jsonl", "transcript.jsonl"):
                    log = os.path.join(HOME, ".gemini", "antigravity-cli", "brain", sid, ".system_generated", "logs", name)
                    if os.path.isfile(log):
                        return sid, log
                return sid, None
    return None, None


def refresh_sessions(s, task, live):
    """Records each live agent's current session (it changes on /clear)."""
    for k in live:
        k = detail(k)
        pid = (k.get("foreground") or {}).get("pid")
        a = next((a for a in task["agents"] if a["address"] == k["address"]), None)
        if not pid or not a or not agent_running(k):
            continue
        sid, log = session_of(pid)
        if sid and (a.get("session"), a.get("log")) != (sid, log):
            a["session"], a["log"] = sid, log
            s.dirty = True
