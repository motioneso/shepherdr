// Sends the person's words to a terminal with no caller, matching service/hub.ts Hub.send().
// Why not herdr's hc() with "send":
//   1. Calling `hc send` through herdr inherits herdr-app's process environment. If herdr-app was launched from
//      inside any Herdr terminal (for instance a task agent or a shell inside Herdr), HC_TERMINAL_ID
//      stays set and herdr-core wraps every message the person types in <hc from="<that terminal>">
//      (even after that terminal finished), making the agent answer that terminal and splitting the chat.
//   2. Even without HC_TERMINAL_ID, `hc send` sets caller="ppid:<pid>", which another machine's core
//      wraps in <hc from="<machine>/ppid:<pid>">.
// Speaking `hc connect` JSON-RPC `terminal.send` with no `caller` (and terminal env vars stripped)
// lands the text as plain input from the person, locally and on any machine, returning hc send's
// { code, stdout, stderr } shape for core/send.js refusal().
// Note: like `hc send`, text passes as one argv entry (Linux MAX_ARG_STRLEN is 128 KiB).
// Shared core: the source is core/person-send.js; bin/sync-shared copies it into the mods in lib/COPIES.

export const STRIP_ENV = ["HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SCOPE", "HC_CORE_ID"];

// Python 3.9+ stdlib helper invoked via `exec("python3", ["-c", SEND_SCRIPT, addr, text])`.
export const SEND_SCRIPT = String.raw`import json, os, shutil, subprocess, sys

def fail(kind, message):
    sys.stderr.write(json.dumps({"error": {"kind": kind, "message": str(message)}}) + "\n")
    sys.exit(1)

def err_of(err):
    if not isinstance(err, dict):
        return None, str(err or "It didn't go through.")
    data = err.get("data")
    kind = (data.get("kind") if isinstance(data, dict) else None) or err.get("kind")
    msg = err.get("message") or "It didn't go through."
    return kind, str(msg)

if len(sys.argv) < 3 or not sys.argv[1]:
    fail("invalid", "No target terminal.")

addr, text = sys.argv[1], sys.argv[2]
hc = os.environ.get("SHEPHERDR_HC") or shutil.which("hc")
if not hc:
    home = os.path.expanduser("~")
    for cand in (os.path.join(home, ".local", "bin", "hc"), "/opt/homebrew/bin/hc", "/usr/local/bin/hc"):
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            hc = cand
            break
if not hc:
    fail("unavailable", "herdr-core (hc) is not installed.")

env = dict(os.environ)
for k in ("HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SCOPE", "HC_CORE_ID"):
    env.pop(k, None)

try:
    proc = subprocess.Popen(
        [hc, "connect"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
    )
except OSError as e:
    fail("unavailable", str(e))

def read_reply(want_id):
    while True:
        line = proc.stdout.readline()
        if not line:
            err = proc.stderr.read().strip() if proc.stderr else ""
            fail("unavailable", err or "herdr-core closed the connection.")
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        if isinstance(msg, dict) and msg.get("id") == want_id:
            return msg

def write_req(obj):
    try:
        proc.stdin.write(json.dumps(obj) + "\n")
        proc.stdin.flush()
    except (BrokenPipeError, OSError) as e:
        err = ""
        try:
            err = proc.stderr.read().strip() if proc.stderr else ""
        except Exception:
            pass
        fail("unavailable", err or str(e))

try:
    write_req({"jsonrpc": "2.0", "id": 1, "method": "hello", "params": {"generation": 1}})
    hello = read_reply(1)
    if "error" in hello:
        fail(*err_of(hello["error"]))

    write_req({"jsonrpc": "2.0", "id": 2, "method": "terminal.send", "params": {"terminal": addr, "text": text}})
    reply = read_reply(2)
    if "error" in reply:
        fail(*err_of(reply["error"]))

    result = reply.get("result")
    sys.stdout.write(json.dumps(result if result is not None else {}) + "\n")
finally:
    for stream in (proc.stdin, proc.stdout, proc.stderr):
        try:
            if stream:
                stream.close()
        except Exception:
            pass
    try:
        proc.wait(timeout=2)
    except Exception:
        try:
            proc.terminate()
            proc.wait(timeout=1)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
`;

export const SEND_TIMEOUT = 120_000;

/** Sends `text` to `addr` as plain person input (no caller). Returns hc's { code, stdout, stderr } shape. */
export async function sendAsPerson(runExec, addr, text) {
  const target = String(addr ?? "").replace(/\0/g, "");
  const body = String(text ?? "").replace(/\0/g, "");
  try {
    return await runExec("python3", ["-c", SEND_SCRIPT, target, body], { timeout: SEND_TIMEOUT });
  } catch (e) {
    return { code: 1, stdout: "", stderr: JSON.stringify({ error: { kind: "unavailable", message: String(e?.message ?? e) } }) };
  }
}

/** Wraps an `hc(args)` function so `["send", addr, text]` goes via sendAsPerson (no caller), as service/actions.ts asPerson() does. */
export function asPersonHc(baseHc, runExec) {
  return (args) => (
    Array.isArray(args) && args[0] === "send" && args.length === 3 && !String(args[1] ?? "").startsWith("-")
      ? sendAsPerson(runExec, args[1], args[2])
      : baseHc(args)
  );
}
