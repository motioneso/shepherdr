#!/usr/bin/env python3
"""Coordinator deafen state and CLI. input_guard.py gates native terminal pastes.

Labels mirror the locked, atomically replaced state file for all app windows.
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
import socket
import stat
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
    if t.get("state") != "live" or not (t.get("labels", {}).get("herdr.role") == "coordinator" or t.get("template") in ("assistant", "coordinator")):
        raise RuntimeError("Choose a running coordinator")
    return t


def key_of(t):
    labels = t.get("labels", {})
    # The slot remains when a coordinator's CLI is restarted or replaced.
    if labels.get("herdr.chat.slot"):
        return labels["herdr.chat.slot"]
    space = labels.get("herdr.coordinator.space") or labels.get("herdr.space")
    tab = labels.get("herdr.coordinator.tab") or labels.get("herdr.tab")
    return 'place:' + json.dumps([space, tab]) if space else t["address"]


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
            directory = os.open(ROOT, os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)


def mirror(t, data):
    args = ["label", t["address"],
            "herdr.deafened=" + ("1" if data.get("deafened") else "0"),
            "herdr.asleep=" + ("1" if data.get("asleep") else "0"),
            "herdr.deafen.held=" + str(len(data["queue"]))]
    r = hc(args)
    if r.returncode:
        raise RuntimeError(r.stderr.strip() or "Could not update the deafen marker")


def automatic(prompt):
    text = prompt.lstrip()
    # Claude can wrap a multiline paste, including an hc delivery, in this tag.
    text = re.sub(r'^<pasted_content\b[^>]*>\s*', '', text)
    if text.startswith(("<hc>", "<hc broadcast", "<herdr-")):
        return True
    match = re.match(r'<hc\s+from="([^"]+)"', text)
    return bool(match and match[1] != "person")


def is_urgent(prompt):
    text = prompt.lstrip()
    text = re.sub(r'^<pasted_content\b[^>]*>\s*', '', text)
    if re.match(r'<hc\s+broadcast\b[^>]*\burgent="1"', text):
        return True
    body = re.sub(r'^<hc\s+from="[^"]*"\s*>\s*', '', text)
    return bool(re.match(r'<hc\s+urgent\s*/?>', body))


def coordinator_label(t):
    where = (t.get("labels") or {}).get("where") or ""
    space = where.split(" / ")[0].strip() if " / " in where else where.strip()
    return f"the {space} coordinator" if space else t["address"]


def sender(prompt):
    match = re.search(r'<hc\s+from="([^" ]+)', prompt) or re.search(r'<herdr-assistant\b[^>]*\bfrom="([^" ]+)', prompt)
    return match[1] if match and re.fullmatch(r'(?:[\w.>\-]+/)?t[0-9a-z]+', match[1]) else None


def send_plain(address, text, timeout=25):
    """Callerless terminal.send, as core/person-send.js; no argv text-size limit."""
    env = {k: v for k, v in os.environ.items() if k not in STRIP}
    requests = [
        {"jsonrpc": "2.0", "id": 1, "method": "hello", "params": {"generation": 1}},
        {"jsonrpc": "2.0", "id": 2, "method": "terminal.send", "params": {"terminal": address, "text": text}},
    ]
    r = subprocess.run([HC, "connect"], input="".join(json.dumps(x) + "\n" for x in requests),
                       capture_output=True, text=True, env=env, timeout=timeout)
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


APP_HOME = Path(os.environ.get("HERDR_APP_HOME", Path.home() / ".config" / "herdr-app"))
# A hook that died without cleaning up must not hold messages for ever.
CARD_STALE = 31 * 60


def card_open(t, now=None):
    """True while a question card (ask-hook.sh's request file) is open for this terminal."""
    now = time.time() if now is None else now
    try:
        for f in (APP_HOME / "data" / "chat-asks" / "req").glob(t["address"] + ".*.json"):
            if now - f.stat().st_mtime <= CARD_STALE:
                return True
    except OSError:
        pass
    return False


def hold_with_reason(t, text, sync=True, force=False, asking=False):
    """asking: a question card is open, so agent messages wait until it is answered."""
    with record(t) as data:
        reason = None
        if data.get("deafened"):
            reason = "deafened"
        elif data.get("asleep") and not force and not is_urgent(text):
            reason = "asleep"
        elif asking and not force and not is_urgent(text):
            reason = "asking"
        held = reason is not None
        if held:
            entry = {"at": time.time(), "text": text}
            if reason == "asking":
                entry["why"] = "asking"
            data["queue"].append(entry)
        count = len(data["queue"])
    # Persist before announcing success. A failed mirror must not cause a retry
    # to enqueue the same message again; it is repaired on the next intake/toggle.
    if sync:
        try:
            with record(t) as state:
                mirror(t, state)
        except (RuntimeError, OSError, subprocess.TimeoutExpired):
            pass
    return held, count, reason


def hold_incoming(t, text, force=False):
    """Hold for the CLI. A person's message (not automatic) is never held while asleep,
    so delivering it wakes the coordinator; manual deafen still holds it."""
    return hold_with_reason(t, text, force=force or not automatic(text))


def hold(t, text, sync=True, force=False):
    held, count, _ = hold_with_reason(t, text, sync=sync, force=force)
    return held, count


def summary(state):
    out = {"deafened": bool(state.get("deafened")), "asleep": bool(state.get("asleep")), "held": len(state["queue"])}
    if state.get("woke_at"):
        out["woke_at"] = state["woke_at"]
    return out


def digest(entries, reason="deafened"):
    why = {"asleep": "while asleep", "asking": "while a question card was open"}.get(reason, "while deafened")
    return (DIGEST + f"\n{len(entries)} messages held {why}, oldest first.\n\n"
            + "\n\n".join(f'{i}. {x["text"]}' for i, x in enumerate(entries, 1))
            + "\n</herdr-deafen-digest>")


def receipt(t, text, failure=None, reason="deafened"):
    source = sender(text)
    if not source or source == t['address'] or NOTICE in text:
        return
    try:
        if failure:
            words = f'{t["address"]} {failure}'
        elif reason == "asleep":
            name = coordinator_label(t)
            words = (f'held: {name} ({t["address"]}) is asleep. Your message is held until it wakes; '
                     f'do not wait for a reply. For emergencies, send with <hc urgent/> or '
                     f'herdr-deafen send --force {t["address"]} "<msg>".')
        elif reason == "asking":
            name = coordinator_label(t)
            words = (f'held: {name} ({t["address"]}) has a question card open for the person. Your message is held '
                     f'until it is answered; do not wait for a reply. For emergencies, send with <hc urgent/>.')
        else:
            words = f'{t["address"]} is deafened. Your message is held until undeafen; do not wait for a reply.'
        send_plain(source, f'{NOTICE}coordinator="{t["address"]}" reason="{reason}"/> {words}')
    except (RuntimeError, OSError, subprocess.TimeoutExpired):
        pass  # the durable hold succeeds even if the sender went away


def socket_path(t):
    directory = Path(tempfile.gettempdir()) / f'herdr-deafen-{os.getuid()}'
    directory.mkdir(mode=0o700, exist_ok=True)
    st = directory.lstat()
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
        raise RuntimeError('The deafen control directory must be private')
    key = str(ROOT.resolve()) + ':' + t['address']
    return str(directory / (hashlib.sha256(key.encode()).hexdigest()[:24] + '.sock'))


def control(t, action):
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(75)
        try:
            client.connect(socket_path(t))
        except OSError as e:
            raise RuntimeError('No input guard is running. This coordinator needs an approved restart to gain deafen.') from e
        client.sendall(json.dumps({'action': action}).encode() + b'\n')
        body = bytearray()
        while b'\n' not in body and len(body) < 65536:
            data = client.recv(4096)
            if not data: break
            body.extend(data)
        result = json.loads(body)
        if result.get('error'):
            raise RuntimeError(result['error'])
        return result


def main():
    if len(sys.argv) > 1 and sys.argv[1] == 'run':
        argv = sys.argv[2:]
        if argv[:1] == ['--']: argv = argv[1:]
        if not argv: raise SystemExit('herdr-deafen run -- <agent command>')
        from input_guard import run
        raise SystemExit(run(argv))
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("action", choices=("on", "off", "sleep", "wake", "status", "hold", "send"))
    p.add_argument("target", nargs="?", default=os.environ.get("HC_TERMINAL_ID"))
    p.add_argument("text", nargs="?")
    p.add_argument("--force", action="store_true", help="bypass asleep state for urgent delivery")
    args = p.parse_intermixed_args()
    try:
        if not args.target:
            raise RuntimeError("Run inside a coordinator or name its terminal")
        if "/" in args.target:
            machine, remote_target = args.target.rsplit("/", 1)
            cmd = [HC, "exec", "--on", machine, "--", "sh", "-c",
                   'exec "$HOME/.local/bin/herdr-deafen" "$@"', "deafen", args.action, remote_target]
            if args.action in ("hold", "send"):
                text = args.text if args.text is not None else sys.stdin.read()
                if args.action == "send" and not args.force and os.environ.get("HC_TERMINAL_ID") and not text.lstrip().startswith("<hc "):
                    text = f'<hc from="{os.environ["HC_TERMINAL_ID"]}">{text}</hc>'
                cmd.append(text)
            if args.force:
                cmd.append("--force")
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=75)
            if r.returncode:
                raise RuntimeError(r.stderr.strip() or r.stdout.strip() or "Remote deafen command failed")
            sys.stdout.write(r.stdout)
            return
        t = coordinator(args.target)
        if args.action == "hold":
            text = args.text if args.text is not None else sys.stdin.read()
            held, count, reason = hold_incoming(t, text, force=args.force)
            out = {"deafened": reason == "deafened", "asleep": reason == "asleep",
                   "held": count, "held_now": held, "reason": reason}
        elif args.action == "send":
            text = args.text if args.text is not None else sys.stdin.read()
            me = os.environ.get("HC_TERMINAL_ID")
            queued_text = f'<hc from="{me}">{text}</hc>' if (me and not text.lstrip().startswith("<hc ")) else text
            if not args.force:
                held, count, reason = hold_with_reason(t, queued_text, force=False, asking=card_open(t))
                if held:
                    out = {"delivered": False, "held": True, "count": count, "reason": reason,
                           "message": f"held: {coordinator_label(t)} is {reason}"}
                    print(json.dumps(out))
                    return
            else:
                # Respect manual deafen even with --force; only bypass asleep.
                held, count, reason = hold_with_reason(t, queued_text, force=True)
                if held:
                    out = {"delivered": False, "held": True, "count": count, "reason": reason,
                           "message": f"held: {coordinator_label(t)} is {reason}"}
                    print(json.dumps(out))
                    return
                if not is_urgent(text):
                    text = "<hc urgent/> " + text
            r = hc(["send", t["address"], text])
            if r.returncode:
                raise RuntimeError(r.stderr.strip() or r.stdout.strip() or "Delivery failed")
            out = {"delivered": True, "held": False, "forced": bool(args.force)}
        elif args.action in ("on", "off", "sleep", "wake"):
            out = control(t, args.action)
        else:
            with record(t) as data:
                out = summary(data)
        print(json.dumps(out))
    except Exception as e:
        print(str(e), file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
