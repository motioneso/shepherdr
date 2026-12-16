"""PTY boundary for a coordinator: hold complete native pastes before the CLI sees them."""
import errno
import fcntl
import json
import os
import pty
import select
import signal
import socket
import sys
import termios
import threading
import tty
import uuid
import time
from concurrent.futures import ThreadPoolExecutor

import deafen as d
import coordinator_launch as launch

START, END = b'\x1b[200~', b'\x1b[201~'
ENABLE, DISABLE = b'\x1b[?2004h', b'\x1b[?2004l'


def write_all(fd, data):
    while data:
        n = os.write(fd, data)
        data = data[n:]


class Pastes:
    """Recognize framing across arbitrary reads; hold the paste and its submit together.

    Ordinary keystrokes, cursor keys and terminal query responses pass immediately.
    The outer terminal always has bracketed paste enabled, even in a CLI's menu.
    """
    def __init__(self, paste, write):
        self.paste, self.write = paste, write
        self.pending = b''
        self.body = None
        self.drop_enter = False

    def feed(self, data):
        self.pending += data
        while self.pending:
            if self.drop_enter:
                self.drop_enter = False
                if self.pending[:1] in (b'\r', b'\n'):
                    self.pending = self.pending[1:]
                    continue
            marker = START if self.body is None else END
            at = self.pending.find(marker)
            if at >= 0:
                before, self.pending = self.pending[:at], self.pending[at + len(marker):]
                if self.body is None:
                    self.write(before)
                    self.body = bytearray()
                else:
                    self.body.extend(before)
                    replacement = self.paste(bytes(self.body))
                    self.body = None
                    if replacement is None:
                        self.drop_enter = True
                    else:
                        self.write(replacement)
                continue
            # Retain only a possible split marker, never a whole line of typing.
            keep = next((n for n in range(min(len(marker)-1, len(self.pending)), 0, -1)
                         if self.pending.endswith(marker[:n])), 0)
            now = self.pending[:-keep] if keep else self.pending
            self.pending = self.pending[-keep:] if keep else b''
            if self.body is None:
                self.write(now)
            else:
                self.body.extend(now)
            break

    def flush_key(self):
        # A lone Escape is a real key too, not necessarily the start of a paste.
        if self.body is None and self.pending:
            self.write(self.pending)
            self.pending = b''


class Output:
    """Keep the outer framing active; remember whether to frame pastes for the child."""
    def __init__(self):
        self.pending = b''
        self.bracketed = False

    def feed(self, data):
        self.pending += data
        out = bytearray()
        while self.pending:
            if self.pending.startswith((ENABLE, DISABLE)):
                self.bracketed = self.pending.startswith(ENABLE)
                out.extend(ENABLE)
                self.pending = self.pending[len(ENABLE):]
                continue
            # Native recovery must restart the guard as well as the CLI.
            if self.pending.startswith(b'\x1b]7577;'):
                ends = [(self.pending.find(x, 7), x) for x in (b'\x07', b'\x1b\\')]
                ends = [(i, x) for i, x in ends if i >= 0]
                if not ends:
                    break
                i, end = min(ends)
                out.extend(wrap_resume(self.pending[:i + len(end)]))
                self.pending = self.pending[i + len(end):]
                continue
            prefixes = (ENABLE, DISABLE, b'\x1b]7577;')
            if any(p.startswith(self.pending) for p in prefixes):
                break
            # Skip ordinary output in blocks instead of copying a frame per byte.
            at = self.pending.find(b'\x1b', 1)
            if at < 0: at = len(self.pending)
            out.extend(self.pending[:at]); self.pending = self.pending[at:]
        return bytes(out)


def wrap_resume(sequence):
    """Preserve opaque OSC authentication fields; only change a JSON argv."""
    at = sequence.find(b'{')
    end = -2 if sequence.endswith(b'\x1b\\') else -1
    if at >= 0:
        try:
            obj = json.loads(sequence[at:end])
            argv = obj.get('argv')
            if isinstance(argv, list) and argv and all(isinstance(a, str) for a in argv):
                obj['argv'] = [sys.executable, os.path.join(os.path.dirname(__file__), 'deafen.py'), 'run', '--', *argv]
                return sequence[:at] + json.dumps(obj, separators=(',', ':')).encode() + sequence[end:]
        except (ValueError, AttributeError):
            pass
    return sequence


class Guard:
    def __init__(self, terminal, master):
        self.t, self.master = terminal, master
        self.output = Output()
        self.labels = ThreadPoolExecutor(max_workers=1)
        self.receipts = ThreadPoolExecutor(max_workers=2)
        self.wakes = ThreadPoolExecutor(max_workers=1)
        self.release = None
        self.release_lock = threading.Lock()
        self.asking_held = False
        self.asleep = False
        self.waking = threading.Event()
        self.stopped = threading.Event()
        self.server = None
        self.path = d.socket_path(terminal)

    def trigger_wake(self):
        if not self.asleep or self.waking.is_set() or self.stopped.is_set():
            return
        self.waking.set()
        def run_wake():
            try:
                d.control(self.t, 'wake')
            except Exception:
                pass
            finally:
                self.waking.clear()
        self.wakes.submit(run_wake)

    def mirror(self):
        # Read fresh when the job runs; never publish an old held count after a toggle.
        def update():
            try:
                with d.record(self.t) as state:
                    snapshot = dict(state)
                d.mirror(self.t, snapshot)
            except Exception:
                pass
        self.labels.submit(update)

    def frame(self, body):
        return START + body + END if self.output.bracketed else body

    def paste(self, body):
        text = body.decode('utf-8', 'replace').replace('\r\n', '\n').replace('\r', '\n')
        release = self.release
        if release and text == release['token']:
            action = release.get('action', 'off')
            try:
                with d.record(self.t) as state:
                    if action == 'asking':
                        mine = [x for x in state['queue'] if x.get('why') == 'asking']
                        if state.get('deafened') or state.get('asleep'):
                            # Those switches own the delivery now: the next undeafen or wake sends these too.
                            for x in mine: x.pop('why', None)
                        elif mine and d.card_open(self.t):
                            pass  # another card opened while this was on its way; wait for it
                        elif mine:
                            write_all(self.master, self.frame(d.digest(mine, reason='asking').encode()) + b'\r')
                            state['queue'] = [x for x in state['queue'] if x.get('why') != 'asking']
                        self.asking_held = bool(mine) and d.card_open(self.t)
                    elif action == 'wake':
                        if not state.get('deafened') and state['queue']:
                            write_all(self.master, self.frame(d.digest(state['queue'], reason='asleep').encode()) + b'\r')
                            state['queue'] = []
                        state.pop('asleep', None)
                        state['woke_at'] = time.time()
                        self.asleep = False
                    else:
                        if not state.get('asleep') and state['queue']:
                            # Native delivery of the token has respected the person's draft.
                            # Replace it here, so all holds up to this instant form ONE digest.
                            write_all(self.master, self.frame(d.digest(state['queue'], reason='deafened').encode()) + b'\r')
                            state['queue'] = []
                        state['deafened'] = False
                    release['result'] = d.summary(state)
            except Exception as e:
                release['result'] = {'error': str(e)}
            finally:
                release['event'].set()
                self.mirror()
            return None  # also consume native token's submit; never a second empty turn
        if text.startswith('<herdr-deafen-release token="'):
            # A timed-out native delivery may arrive later. It is only a control
            # frame, never a held message or a prompt to show the coordinator.
            return None
        if not d.automatic(text):
            if self.asleep:
                self.trigger_wake()
            return self.frame(body)
        try:
            held, _, reason = d.hold_with_reason(self.t, text, sync=False, asking=d.card_open(self.t))
        except Exception as e:
            self.receipts.submit(d.receipt, self.t, text, 'could not save your message; retry: ' + str(e))
            return None  # fail closed; never spend a turn on failed automatic intake
        if not held:
            if self.asleep and d.is_urgent(text):
                self.trigger_wake()
            return self.frame(body)
        if reason == 'asking':
            self.asking_held = True
        self.mirror()
        self.receipts.submit(d.receipt, self.t, text, reason=reason)
        return None

    def terminal_blocked(self):
        r = d.hc(['get', self.t['address'], '--json'])
        try:
            st = json.loads(r.stdout).get('status')
        except ValueError:
            return False
        return (st.get('state') if isinstance(st, dict) else st) == 'blocked'

    def watch_card(self):
        """Deliver what waited for a question card once it is answered or closed."""
        wait = .5
        while not self.stopped.wait(wait):
            wait = .5
            if d.card_open(self.t):
                # `herdr-deafen send` holds from another process, so look at the queue when the card ends.
                self.asking_held = True
                continue
            if not self.asking_held:
                continue
            try:
                with d.record(self.t) as state:
                    waiting = any(x.get('why') == 'asking' for x in state['queue'])
                if not waiting:
                    self.asking_held = False
                # The hook can give up (30 minutes) while the dialog is still showing.
                elif not self.terminal_blocked():
                    self._run_release('asking')
            except Exception:
                wait = 5  # back off while the coordinator is unreachable

    def _run_release(self, action):
        with self.release_lock:
            return self._release(action)

    def _release(self, action):
        release = {'token': '<herdr-deafen-release token="' + uuid.uuid4().hex + '"/>',
                   'action': action, 'event': threading.Event(), 'result': None}
        self.release = release
        try:
            # Includes the no-queue case: same serialization with incoming holds.
            until = time.monotonic() + 70
            d.send_plain(self.t['address'], release['token'], timeout=70)
            if not release['event'].wait(max(0, until - time.monotonic())):
                raise RuntimeError('The coordinator did not acknowledge ' + ('wake' if action == 'wake' else 'undeafen'))
            return release['result']
        finally:
            self.release = None

    def controls(self):
        # One control at a time; the PTY pump keeps running during native delivery.
        while not self.stopped.is_set():
            try:
                client, _ = self.server.accept()
            except OSError:
                return
            with client:
                client.settimeout(75)
                try:
                    request = b''
                    while b'\n' not in request and len(request) < 1024:
                        part = client.recv(1024)
                        if not part: break
                        request += part
                    action = json.loads(request)['action']
                    if action == 'on':
                        with d.record(self.t) as state:
                            state['deafened'] = True
                            result = d.summary(state)
                        self.mirror()
                    elif action == 'sleep':
                        with d.record(self.t) as state:
                            state['asleep'] = True
                            self.asleep = True
                            result = d.summary(state)
                        self.mirror()
                    elif action == 'off':
                        result = self._run_release('off')
                    elif action == 'wake':
                        with d.record(self.t) as state:
                            manual_deaf = bool(state.get('deafened'))
                            if manual_deaf:
                                state.pop('asleep', None)
                                state['woke_at'] = time.time()
                                self.asleep = False
                                result = d.summary(state)
                        if manual_deaf:
                            self.mirror()
                        else:
                            result = self._run_release('wake')
                    elif action == 'ping':
                        result = {'active': True}
                    else:
                        raise RuntimeError('Unknown deafen control')
                except Exception as e:
                    result = {'error': str(e)}
                try:
                    client.sendall(json.dumps(result).encode() + b'\n')
                except OSError:
                    pass

    def start(self):
        self.server = socket.socket(socket.AF_UNIX)
        try:
            self.server.bind(self.path)
        except OSError:
            # Only remove a dead socket; an active guard must never be replaced.
            try:
                d.control(self.t, 'ping')
            except (OSError, RuntimeError):
                os.unlink(self.path); self.server.bind(self.path)
            else:
                raise RuntimeError('This coordinator already has an input guard')
        self.server.listen(4)
        with d.record(self.t) as state:
            self.asleep = bool(state.get('asleep'))
            self.asking_held = any(x.get('why') == 'asking' for x in state['queue'])
        threading.Thread(target=self.controls, daemon=True).start()
        threading.Thread(target=self.watch_card, daemon=True).start()
        self.mirror()
        d.hc(['label', self.t['address'], 'herdr.deafen.guard=1'])

    def stop(self):
        self.stopped.set()
        if self.server:
            self.server.close()
            try: os.unlink(self.path)
            except FileNotFoundError: pass
        self.labels.shutdown(wait=False, cancel_futures=True)
        self.receipts.shutdown(wait=False, cancel_futures=True)
        self.wakes.shutdown(wait=False, cancel_futures=True)


def run(argv):
    address = os.environ.get('HC_TERMINAL_ID')
    terminal = d.coordinator(address) if address else {}
    argv, env = launch.prepare(argv, terminal)
    if not address:
        launch.poll_lock(argv, env)
        os.execvpe(argv[0], argv, env)
    old = termios.tcgetattr(0)
    pid, master = pty.fork()
    if pid == 0:
        launch.poll_lock(argv, env)
        os.execvpe(argv[0], argv, env)
    guard = Guard(terminal, master)
    def resize(*_):
        try:
            fcntl.ioctl(master, termios.TIOCSWINSZ, fcntl.ioctl(0, termios.TIOCGWINSZ, b'\0' * 8))
        except OSError: pass
    def end(sig, _frame):
        end.at = time.monotonic()
        try: os.killpg(pid, sig)
        except ProcessLookupError: pass
    signal.signal(signal.SIGWINCH, resize)
    signal.signal(signal.SIGTERM, end)
    signal.signal(signal.SIGHUP, end)
    resize()
    status = 1
    try:
        tty.setraw(0)
        guard.start()
        write_all(1, ENABLE)
        def on_write(data):
            write_all(master, data)
            if guard.asleep and b'\r' in data:
                guard.trigger_wake()
        incoming = Pastes(guard.paste, on_write)
        last_input = time.monotonic()
        while True:
            pending_key = incoming.pending and incoming.body is None
            delay = max(0, .03 - (time.monotonic() - last_input)) if pending_key else .25
            readable, _, _ = select.select([0, master], [], [], delay)
            if pending_key and time.monotonic() - last_input >= .03:
                incoming.flush_key()
            if getattr(end, 'at', None) and time.monotonic() - end.at > 2:
                try: os.killpg(pid, signal.SIGKILL)
                except ProcessLookupError: pass
                end.at = None
            if master in readable:
                try: data = os.read(master, 65536)
                except OSError as e:
                    if e.errno != errno.EIO: raise
                    break
                if not data: break
                write_all(1, guard.output.feed(data))
            if 0 in readable:
                data = os.read(0, 65536)
                if not data: break
                last_input = time.monotonic()
                incoming.feed(data)
        # Closing input or an EOF must not leave the inner session behind.
        try: os.killpg(pid, signal.SIGHUP)
        except ProcessLookupError: pass
        until = time.monotonic() + 2
        while True:
            done, status = os.waitpid(pid, os.WNOHANG)
            if done: break
            if time.monotonic() >= until:
                try: os.killpg(pid, signal.SIGKILL)
                except ProcessLookupError: pass
                _, status = os.waitpid(pid, 0)
                break
            time.sleep(.02)
    finally:
        guard.stop()
        termios.tcsetattr(0, termios.TCSANOW, old)
        write_all(1, DISABLE)
        os.close(master)
        try: os.killpg(pid, signal.SIGHUP)
        except ProcessLookupError: pass
    code = os.waitstatus_to_exitcode(status)
    if code < 0:
        # Preserve signal death for hc keep's recovery semantics.
        signal.signal(-code, signal.SIG_DFL)
        os.kill(os.getpid(), -code)
    return code
