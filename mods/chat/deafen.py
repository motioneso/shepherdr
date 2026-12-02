#!/usr/bin/env python3
"""Persistent coordinator deafen; UserPromptSubmit gate and herdr-deafen CLI.

Only this hook can intercept raw hc traffic before an agent sees it. The chat log
is too late. Labels are a UI mirror; the locked, atomically replaced file is truth.
"""
import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time

ROOT = Path(os.environ.get("HERDR_DEAFEN_DIR", Path.home() / ".herdr" / "deafen"))
HC = os.environ.get("SHEPHERDR_HC", "hc")
DIGEST = "<herdr-deafen-digest>"
NOTICE = "<herdr-deafened "
STRIP = ("HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SCOPE", "HC_CORE_ID")


def hc(args):
    return subprocess.run([HC, *args], capture_output=True, text=True, timeout=15)


def coordinator(address):
    r = hc(["get", address, "--json"])
    if r.returncode:
        raise RuntimeError(r.stderr.strip() or "Coordinator is not reachable")
    t = json.loads(r.stdout)
    if t.get("state") != "live" or t.get("labels", {}).get("herdr.role") != "coordinator":
        raise RuntimeError("Choose a running coordinator")
    return t


def key_of(t):
    labels = t.get("labels", {})
    # The slot remains when a coordinator's CLI is restarted or replaced.
    return labels.get("herdr.chat.slot") or t["address"]


@contextmanager
def record(t):
    ROOT.mkdir(parents=True, exist_ok=True, mode=0o700)
    stem = ROOT / hashlib.sha256(key_of(t).encode()).hexdigest()
    with open(str(stem) + ".lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        path = Path(str(stem) + ".json")
        try:
            data = json.loads(path.read_text())
        except FileNotFoundError:
            data = {"deafened": False, "queue": []}
        yield data
        fd, tmp = tempfile.mkstemp(dir=ROOT)
        try:
            with os.fdopen(fd, "w") as out:
                json.dump(data, out, ensure_ascii=False)
                out.flush()
                os.fsync(out.fileno())
            os.replace(tmp, path)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)


def mirror(t, data, active=False):
    args = ["label", t["address"], "herdr.deafened=" + ("1" if data["deafened"] else "0"),
            "herdr.deafen.held=" + str(len(data["queue"]))]
    if active:
        args.append("herdr.deafen.hook=1")
    r = hc(args)
    if r.returncode:
        raise RuntimeError(r.stderr.strip() or "Could not update the deafen marker")


def automatic(prompt):
    text = prompt.lstrip()
    # Claude can wrap a multiline paste, including an hc delivery, in this tag.
    text = re.sub(r'^<pasted_content\b[^>]*>\s*', '', text)
    if text.startswith(DIGEST):
        return False
    if text.startswith("<hc broadcast") or text.startswith("<herdr-"):
        return True
    match = re.match(r'<hc\s+from="([^"]+)"', text)
    return bool(match and match[1] != "person")


def sender(prompt):
    match = re.search(r'<hc\s+from="([^" ]+)', prompt)
    return match[1] if match and re.fullmatch(r'(?:[\w.>\-]+/)?t[0-9a-z]+', match[1]) else None


def send_plain(address, text):
    """Callerless terminal.send, as core/person-send.js; no argv text-size limit."""
    env = {k: v for k, v in os.environ.items() if k not in STRIP}
    requests = [
        {"jsonrpc": "2.0", "id": 1, "method": "hello", "params": {"generation": 1}},
        {"jsonrpc": "2.0", "id": 2, "method": "terminal.send", "params": {"terminal": address, "text": text}},
    ]
    r = subprocess.run([HC, "connect"], input="".join(json.dumps(x) + "\n" for x in requests),
                       capture_output=True, text=True, env=env, timeout=25)
    for line in r.stdout.splitlines():
        try:
            reply = json.loads(line)
        except ValueError:
            continue
        if reply.get("id") == 2:
            if "error" in reply:
                raise RuntimeError(reply["error"].get("message", "Delivery refused"))
            return
    raise RuntimeError(r.stderr.strip() or "No delivery acknowledgement")


def hold(t, text):
    with record(t) as data:
        held = data["deafened"]
        if held:
            data["queue"].append({"at": time.time(), "text": text})
        count = len(data["queue"])
    # Persist before announcing success. A failed mirror must not cause a retry
    # to enqueue the same message again; it is repaired on the next hook/toggle.
    try:
        mirror(t, {"deafened": held, "queue": [None] * count})
    except (RuntimeError, OSError, subprocess.TimeoutExpired):
        pass
    return held, count


def hook():
    event = json.load(sys.stdin)
    address = os.environ.get("HC_TERMINAL_ID")
    if not address:
        return
    prompt = event.get("prompt", "")
    sys._deafen_prompt = prompt
    # The digest is our callerless delivery while off() owns the queue lock.
    # It must not acquire that lock, or a synchronous prompt hook could deadlock.
    if prompt.lstrip().startswith(DIGEST):
        return
    try:
        t = coordinator(address)
    except RuntimeError:
        return  # workers and ordinary terminals are not affected
    with record(t) as data:
        snapshot = {"deafened": data["deafened"], "queue": list(data["queue"])}
    mirror(t, snapshot, active=True)
    if not automatic(prompt):
        return
    held, _ = hold(t, prompt)
    if not held:
        return
    source = sender(prompt)
    if source and source != address and NOTICE not in prompt:
        # A separate receipt: hc itself acknowledges transport, not model delivery.
        # Do not bounce receipts if both ends are deafened.
        try:
            send_plain(source, f'{NOTICE}coordinator="{address}"/> {address} is deafened. Your message is held until undeafen; do not wait for a reply.')
        except (RuntimeError, OSError, subprocess.TimeoutExpired):
            pass
    print(json.dumps({"decision": "block", "reason": "Coordinator is deafened. Message held for the digest.",
                      "hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "suppressOriginalPrompt": True}}))


def toggle(t, enabled):
    with record(t) as data:
        if enabled and t.get("labels", {}).get("herdr.deafen.hook") != "1":
            raise RuntimeError("Deafen hook is not active. Trust the hook, then send this coordinator a direct message first.")
        if not enabled and data["queue"]:
            entries = data["queue"]
            text = DIGEST + f'\n{len(entries)} messages held while deafened, oldest first.\n\n'
            text += "\n\n".join(f'{i}. {x["text"]}' for i, x in enumerate(entries, 1))
            text += "\n</herdr-deafen-digest>"
            send_plain(t["address"], text)
            data["queue"] = []
        data["deafened"] = enabled
        snapshot = {"deafened": enabled, "queue": list(data["queue"])}
    mirror(t, snapshot)
    return snapshot


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("action", choices=("on", "off", "status", "hold", "hook"))
    p.add_argument("target", nargs="?", default=os.environ.get("HC_TERMINAL_ID"))
    p.add_argument("text", nargs="?")
    args = p.parse_args()
    if args.action == "hook":
        try:
            hook()
        except Exception as e:
            # A direct message always passes, even if state storage is unavailable.
            # Tagged input fails closed so a broken queue cannot wake a coordinator.
            if not automatic(getattr(sys, "_deafen_prompt", "")):
                return
            print(json.dumps({"decision": "block", "reason": "Deafen intake could not save this message; retry after fixing: " + str(e)}))
        return
    try:
        if not args.target:
            raise RuntimeError("Run inside a coordinator or name its terminal")
        t = coordinator(args.target)
        if args.action == "hold":
            held, count = hold(t, args.text if args.text is not None else sys.stdin.read())
            out = {"deafened": held, "held": count}
        elif args.action in ("on", "off"):
            data = toggle(t, args.action == "on")
            out = {"deafened": data["deafened"], "held": len(data["queue"])}
        else:
            with record(t) as data:
                out = {"deafened": data["deafened"], "held": len(data["queue"])}
        print(json.dumps(out))
    except Exception as e:
        print(str(e), file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
