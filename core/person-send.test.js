import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sendAsPerson, asPersonHc } from "./person-send.js";
import { refusal, sendBody, reactionLine } from "./send.js";
import { Conversation } from "./chat-log.js";
import { briefLabel, senderName } from "./chat-view.js";

function spawnExec(extraEnv = {}) {
  return async (cmd, args) => {
    const p = Bun.spawn([cmd, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
      env: { ...process.env, ...extraEnv },
    });
    const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, stdout, stderr };
  };
}

function makeFakeHc(dir, body) {
  const file = join(dir, "fake-hc");
  writeFileSync(file, `#!/usr/bin/env python3\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

const hasLiveCore = (() => {
  const probe = Bun.spawnSync(["which", "hc"]);
  if (probe.exitCode !== 0) return false;
  return Bun.spawnSync(["hc", "server", "status"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
})();

describe("core/person-send", () => {
  test("strips terminal identity env vars and sends terminal.send with no caller", async () => {
    const dir = mkdtempSync(join(tmpdir(), "person-send-"));
    try {
      const logFile = join(dir, "capture.json");
      const fakeHc = makeFakeHc(dir, `
import json, os, sys
assert sys.argv[1:] == ["connect"], sys.argv
captured = {
    "env_present": {k: os.environ.get(k) for k in ("HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SCOPE", "HC_CORE_ID") if k in os.environ},
    "requests": [],
}
# Emit a blank line and a notification before replying to hello to verify framing tolerance.
sys.stdout.write("\\n")
sys.stdout.write(json.dumps({"jsonrpc": "2.0", "method": "heartbeat", "params": {}}) + "\\n")
sys.stdout.flush()
for line in sys.stdin:
    req = json.loads(line)
    captured["requests"].append(req)
    if req["id"] == 1:
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"generation": 1, "version": "0.1.20"}}) + "\\n")
    elif req["id"] == 2:
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": 2, "result": {"started": True, "status": "idle", "turn": 4}}) + "\\n")
        sys.stdout.flush()
        break
    sys.stdout.flush()
with open(${JSON.stringify(logFile)}, "w") as f:
    json.dump(captured, f)
`);
      const text = "--leading-dash\n" + reactionLine("👍", "hello");
      const r = await sendAsPerson(spawnExec({
        SHEPHERDR_HC: fakeHc,
        HC_TERMINAL_ID: "t99",
        HC_TERMINAL_SOCKET: "/tmp/stale.sock",
        HC_SCOPE: "stale-scope",
        HC_CORE_ID: "stale-core",
      }), "laptop/t7", text);
      expect(r.code).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual({ started: true, status: "idle", turn: 4 });
      const captured = JSON.parse(await Bun.file(logFile).text());
      expect(captured.env_present).toEqual({});
      expect(captured.requests).toEqual([
        { jsonrpc: "2.0", id: 1, method: "hello", params: { generation: 1 } },
        { jsonrpc: "2.0", id: 2, method: "terminal.send", params: { terminal: "laptop/t7", text } },
      ]);
      expect("caller" in captured.requests[1].params).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("translates JSON-RPC blocked/not_found errors into refusal() shape", async () => {
    const dir = mkdtempSync(join(tmpdir(), "person-send-err-"));
    try {
      const fakeHc = makeFakeHc(dir, `
import json, sys
for line in sys.stdin:
    req = json.loads(line)
    if req["id"] == 1:
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"generation": 1}}) + "\\n")
    else:
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": 2, "error": {"code": -32000, "message": "t7 is waiting on a dialog", "data": {"kind": "blocked"}}}) + "\\n")
        sys.stdout.flush()
        break
    sys.stdout.flush()
`);
      const r = await sendAsPerson(spawnExec({ SHEPHERDR_HC: fakeHc, HC_TERMINAL_ID: "t99" }), "t7", "hello");
      expect(r.code).not.toBe(0);
      expect(refusal(r)).toEqual({ kind: "blocked", message: "t7 is waiting on a dialog" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("early exit / broken pipe from hc connect returns clean JSON refusal, never a Python traceback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "person-send-pipe-"));
    try {
      const fakeHc = makeFakeHc(dir, `
import sys
sys.stderr.write("core socket missing\\n")
sys.exit(1)
`);
      const r = await sendAsPerson(spawnExec({ SHEPHERDR_HC: fakeHc }), "t7", "hello");
      expect(r.code).not.toBe(0);
      expect(r.stderr).not.toContain("Traceback");
      expect(refusal(r)).toEqual({ kind: "unavailable", message: "core socket missing" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("asPersonHc routes send through sendAsPerson and delegates other hc commands", async () => {
    const calls = [];
    const baseHc = async (args) => { calls.push(["hc", args]); return { code: 0, stdout: "", stderr: "" }; };
    const fakeExec = async (cmd, args) => { calls.push(["exec", cmd, args[0], args[2], args[3]]); return { code: 0, stdout: '{"started":true}', stderr: "" }; };
    const wrapped = asPersonHc(baseHc, fakeExec);

    const r = await sendBody({ hc: wrapped, sleep: async () => {}, status: () => "idle" }, "t9", "codex", "hi there");
    expect(r.code).toBe(0);
    expect(calls).toEqual([["exec", "python3", "-c", "t9", "hi there"]]);

    await wrapped(["read", "t9", "--lines", "40"]);
    await wrapped(["keys", "t9", "esc"]);
    expect(calls.slice(1)).toEqual([
      ["hc", ["read", "t9", "--lines", "40"]],
      ["hc", ["keys", "t9", "esc"]],
    ]);
  });

  test("offline repro: polluted HC_TERMINAL_ID wraps hc send and splits chat view; sendAsPerson keeps one thread", async () => {
    const dir = mkdtempSync(join(tmpdir(), "person-send-repro-"));
    try {
      const inbox = join(dir, "delivered.jsonl");
      // Simulates herdr-core's exact caller rule: `hc send` uses HC_TERMINAL_ID as caller and wraps
      // text in <hc from="<id> <name>">...</hc>; `hc connect` terminal.send with no caller delivers plain text.
      const fakeHc = makeFakeHc(dir, `
import json, os, sys
inbox = ${JSON.stringify(inbox)}
names = {"t99": "gene-6-finished-task"}
def deliver(caller, text):
    if caller and caller in names:
        line = f'<hc from="{caller} {names[caller]}">{text}</hc>'
    else:
        line = text
    with open(inbox, "a") as f:
        f.write(json.dumps(line) + "\\n")
if sys.argv[1:2] == ["send"]:
    deliver(os.environ.get("HC_TERMINAL_ID"), sys.argv[3])
    sys.stdout.write(json.dumps({"started": True, "status": "idle", "turn": 1}) + "\\n")
elif sys.argv[1:2] == ["connect"]:
    for raw in sys.stdin:
        req = json.loads(raw)
        if req["id"] == 1:
            sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"generation": 1}}) + "\\n")
        elif req["id"] == 2:
            deliver(req["params"].get("caller"), req["params"]["text"])
            sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": 2, "result": {"started": True, "status": "idle", "turn": 2}}) + "\\n")
            sys.stdout.flush()
            break
        sys.stdout.flush()
`);
      const polluted = { ...process.env, HC_TERMINAL_ID: "t99", HC_SCOPE: "stale-scope" };
      const buggyProc = Bun.spawnSync([fakeHc, "send", "t1", "BUGGY_MSG"], { env: polluted });
      expect(buggyProc.exitCode).toBe(0);

      const fixedRes = await sendAsPerson(spawnExec({ SHEPHERDR_HC: fakeHc, HC_TERMINAL_ID: "t99", HC_SCOPE: "stale-scope" }), "t1", "FIXED_MSG");
      expect(fixedRes.code).toBe(0);

      const [buggyLine, fixedLine] = (await Bun.file(inbox).text()).trim().split("\n").map((l) => JSON.parse(l));
      expect(buggyLine).toBe('<hc from="t99 gene-6-finished-task">BUGGY_MSG</hc>');
      expect(fixedLine).toBe("FIXED_MSG");

      const conv = new Conversation("claude");
      conv.feed([
        { off: 1, kind: "J", data: JSON.stringify({ type: "user", timestamp: "2026-11-30T19:08:00.000Z", message: { role: "user", content: buggyLine } }) },
        { off: 2, kind: "J", data: JSON.stringify({ type: "user", timestamp: "2026-11-30T19:08:05.000Z", message: { role: "user", content: fixedLine } }) },
      ]);
      const users = conv.items.filter((x) => x.kind === "user");
      expect(users.length).toBe(2);
      expect(users[0].from).toBe("t99 gene-6-finished-task");
      expect(briefLabel(users[0], 0, { start: 0, sender: (f, t) => senderName(f, t) })).toBe("Message from GENE-6");
      expect(users[1].from).toBeUndefined();
      expect(users[1].text).toBe("FIXED_MSG");
      expect(briefLabel(users[1], 1, { start: 0, sender: (f, t) => senderName(f, t) })).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!hasLiveCore)("real herdr-core repro: polluted HC_TERMINAL_ID wraps hc send, sendAsPerson lands unwrapped in one thread", async () => {
    const runHc = (args, env = process.env) => {
      const p = Bun.spawnSync(["hc", ...args], { stdout: "pipe", stderr: "pipe", env });
      return { code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
    };

    const pyTarget = [
      "import sys",
      'sys.stdout.write("\\x1b]7501;state=idle:app=claude-code\\x1b\\\\")',
      "sys.stdout.flush()",
      "for line in sys.stdin:",
      '    sys.stdout.write("RECV:" + line)',
      "    sys.stdout.flush()",
    ].join("\n");
    const pySender = [
      "import sys, time",
      'sys.stdout.write("\\x1b]7501;state=idle:app=claude-code\\x1b\\\\")',
      "sys.stdout.flush()",
      "time.sleep(0.25)",
    ].join("\n");

    let target = null;
    let sender = null;
    try {
      const tRun = runHc(["run", "--bg", "--json", "--no-parent", "--no-notify", "--name", "gene50-test-target", "--", "python3", "-u", "-c", pyTarget]);
      expect(tRun.code).toBe(0);
      target = JSON.parse(tRun.stdout).address;

      const sRun = runHc(["run", "--bg", "--json", "--no-parent", "--no-notify", "--name", "gene-50-finished-task", "--", "python3", "-u", "-c", pySender]);
      expect(sRun.code).toBe(0);
      sender = JSON.parse(sRun.stdout).address;

      await Bun.sleep(700);
      expect(JSON.parse(runHc(["get", sender, "--json"]).stdout).state).toBe("finished");

      // Polluted environment simulating a herdr-app launched from inside the finished task terminal.
      const polluted = { ...process.env, HC_TERMINAL_ID: sender, HC_SCOPE: "stale-scope" };

      // 1. Reproduce the bug: plain `hc send` wraps the person's text in <hc from="<sender> gene-50-finished-task">.
      const buggy = runHc(["send", target, "BUGGY_PERSON_MSG"], polluted);
      expect(buggy.code).toBe(0);

      // 2. Verify the fix: sendAsPerson lands plain unwrapped text even with the exact same polluted env.
      const fixed = await sendAsPerson(spawnExec({ HC_TERMINAL_ID: sender, HC_SCOPE: "stale-scope" }), target, "FIXED_PERSON_MSG");
      expect(fixed.code).toBe(0);

      await Bun.sleep(250);
      const screen = runHc(["read", target]).stdout;
      const lines = screen.split("\n").filter((l) => l.startsWith("RECV:")).map((l) => l.slice(5).trim());
      const buggyLine = lines.find((l) => l.includes("BUGGY_PERSON_MSG"));
      const fixedLine = lines.find((l) => l.includes("FIXED_PERSON_MSG"));

      expect(buggyLine).toBe(`<hc from="${sender} gene-50-finished-task">BUGGY_PERSON_MSG</hc>`);
      expect(fixedLine).toBe("FIXED_PERSON_MSG");

      // 3. Verify how chat-log.js + chat-view.js render both: the buggy line is split out as
      // "Message from GENE-50", while the fixed line stays Ben's own bubble (no from, no briefLabel).
      const conv = new Conversation("claude");
      conv.feed([
        { off: 1, kind: "J", data: JSON.stringify({ type: "user", timestamp: "2026-11-30T19:08:00.000Z", message: { role: "user", content: buggyLine } }) },
        { off: 2, kind: "J", data: JSON.stringify({ type: "user", timestamp: "2026-11-30T19:08:05.000Z", message: { role: "user", content: fixedLine } }) },
      ]);
      const users = conv.items.filter((x) => x.kind === "user");
      expect(users.length).toBe(2);
      expect(users[0].from).toBe(`${sender} gene-50-finished-task`);
      expect(briefLabel(users[0], 0, { start: 0, sender: (f, t) => senderName(f, t) })).toBe("Message from GENE-50");
      expect(users[1].from).toBeUndefined();
      expect(users[1].text).toBe("FIXED_PERSON_MSG");
      expect(briefLabel(users[1], 1, { start: 0, sender: (f, t) => senderName(f, t) })).toBeNull();
    } finally {
      if (target) {
        runHc(["kill", target]);
        await Bun.sleep(150);
        runHc(["rm", target]);
      }
      if (sender) runHc(["rm", sender]);
    }
  }, 25_000);
});
