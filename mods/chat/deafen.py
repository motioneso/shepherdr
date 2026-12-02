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
    args = ["label", t["address"], "herdr.deafened=" + ("1" if data["deafened"] else "0"),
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


def sender(prompt):
    match = re.search(r'<hc\s+from="([^" ]+)', prompt)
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


def hold(t, text, sync=True):
    with record(t) as data:
        held = data["deafened"]
        if held:
            data["queue"].append({"at": time.time(), "text": text})
        count = len(data["queue"])
    # Persist before announcing success. A failed mirror must not cause a retry
    # to enqueue the same message again; it is repaired on the next intake/toggle.
    if sync:
        try:
            with record(t) as state:
                mirror(t, state)
        except (RuntimeError, OSError, subprocess.TimeoutExpired):
            pass
    return held, count


def summary(state):
    return {"deafened": state["deafened"], "held": len(state["queue"])}


def digest(entries):
    return (DIGEST + f"\n{len(entries)} messages held while deafened, oldest first.\n\n"
            + "\n\n".join(f'{i}. {x["text"]}' for i, x in enumerate(entries, 1))
            + "\n</herdr-deafen-digest>")


def receipt(t, text, failure=None):
    source = sender(text)
    if not source or source == t['address'] or NOTICE in text:
        return
    try:
        words = failure or 'is deafened. Your message is held until undeafen; do not wait for a reply.'
        send_plain(source, f'{NOTICE}coordinator="{t["address"]}"/> {t["address"]} {words}')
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
    p.add_argument("action", choices=("on", "off", "status", "hold"))
    p.add_argument("target", nargs="?", default=os.environ.get("HC_TERMINAL_ID"))
    p.add_argument("text", nargs="?")
    args = p.parse_args()
    try:
        if not args.target:
            raise RuntimeError("Run inside a coordinator or name its terminal")
        t = coordinator(args.target)
        if args.action == "hold":
            held, count = hold(t, args.text if args.text is not None else sys.stdin.read())
            out = {"deafened": held, "held": count}
        elif args.action in ("on", "off"):
            out = control(t, args.action)
        else:
            with record(t) as data:
                out = {"deafened": data["deafened"], "held": len(data["queue"])}
        print(json.dumps(out))
    except Exception as e:
        print(str(e), file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
