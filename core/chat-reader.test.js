import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatReader, PAGE, KEEP } from "./chat-reader.js";
import { LOG } from "./chat-log.js";

const io = { sh: async (script, args) => {
  const p = Bun.spawn(["sh", "-c", script, ...args], { stdout: "pipe", stderr: "ignore" });
  return { code: 0, stdout: await new Response(p.stdout).text() };
} };
const line = (i) => JSON.stringify({ parentUuid: null, isSidechain: false, type: "user", message: { role: "user", content: `message number ${i} ` + "x".repeat(1500) }, uuid: `u${i}`, timestamp: "2026-11-04T15:50:49.652Z" });

test("a search can read back to the log's first message, and the log gaining does not trim it away", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chat-reader-"));
  const f = join(dir, "log.jsonl");
  const total = KEEP + 3 * PAGE;
  writeFileSync(f, Array.from({ length: total }, (_, i) => line(i)).join("\n") + "\n");
  const r = new ChatReader(io, "t1");
  Object.assign(r, { path: f, kind: "claude" });
  await r.pull();
  const has = (n) => r.conv.items.some((x) => x.text?.startsWith(`message number ${n} `));
  expect(has(0)).toBe(false);
  let guard = 0;
  while (r.start && guard++ < 100) await r.earlier();
  expect(has(0)).toBe(true);
  expect(r.start).toBe(0);
  writeFileSync(f, Array.from({ length: total + 5 }, (_, i) => line(i)).join("\n") + "\n");
  await r.pull();
  expect(has(0)).toBe(true);
  expect(has(total + 4)).toBe(true);
  rmSync(dir, { recursive: true });
});

// ---- Gemini (agy) and OpenCode terminals ----
import { kindOf } from "./chat-reader.js";

test("kindOf knows Gemini and OpenCode, also behind herdr-deafen's python3 wrapper", () => {
  expect(kindOf({ status: { app: "antigravity" } })).toBe("agy");
  expect(kindOf({ status: { app: "agy" } })).toBe("agy");
  expect(kindOf({ status: { app: "opencode" } })).toBe("opencode");
  expect(kindOf({ foreground: { name: "agy" } })).toBe("agy");
  expect(kindOf({ foreground: { name: "python3" }, labels: { "herdr.agent": "agy" } })).toBe("agy");
  expect(kindOf({ foreground: { name: "python3" }, labels: { "herdr.agent": "opencode" } })).toBe("opencode");
  expect(kindOf({ status: { app: "claude-code" }, foreground: { name: "python3" }, labels: { "herdr.agent": "agy" } })).toBe("claude");
  expect(kindOf({ status: { app: "codex" } })).toBe("codex");
  expect(kindOf({ foreground: { name: "python3" } })).toBe(null);
  expect(kindOf({ foreground: { name: "python3" }, labels: { "herdr.agent": "muse" } })).toBe(null);
});

test("locate finds a Gemini log through a wrapper process, and the reader reads its turns", async () => {
  const home = mkdtempSync(join(tmpdir(), "agy-home-"));
  const id = "12345678-aaaa-bbbb-cccc-1234567890ab";
  const base = join(home, ".gemini/antigravity-cli");
  const logs = join(base, "brain", id, ".system_generated/logs");
  Bun.spawnSync(["mkdir", "-p", logs, join(base, "presence")]);
  writeFileSync(join(base, "presence", `${id}.lock`), "");
  writeFileSync(join(logs, "transcript_full.jsonl"), [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-20T10:00:00Z", content: "<USER_REQUEST>\nhello gemini\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nx\n</ADDITIONAL_METADATA>" },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-20T10:00:02Z", model: "gemini-x", content: "Hi there, I am Gemini.", tool_calls: [] },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n");
  // the wrapper (like herdr-deafen's python3) holds nothing; its child holds the presence lock open
  const wrapper = Bun.spawn(["bash", "-c", `bash -c 'exec 3<"${join(base, "presence", id + ".lock")}"; exec sleep 30' & wait`], { env: { ...process.env, HOME: home }, stdout: "ignore", stderr: "ignore" });
  try {
    await Bun.sleep(300);
    const env = { ...process.env, HOME: home };
    const homeIo = { sh: async (script, args) => {
      const p = Bun.spawn(["sh", "-c", script, ...args], { stdout: "pipe", stderr: "ignore", env });
      return { code: 0, stdout: await new Response(p.stdout).text() };
    } };
    const r = new ChatReader(homeIo, "t1");
    const term = { status: { app: "antigravity" }, foreground: { name: "python3", pid: wrapper.pid }, labels: { "herdr.agent": "agy" } };
    expect(await r.locate(term)).toBe(true);
    expect(r.kind).toBe("agy");
    expect(r.path).toBe(join(logs, "transcript_full.jsonl"));
    await r.pull();
    expect(r.conv.items.filter((x) => x.kind === "user").map((x) => x.text)).toEqual(["hello gemini"]);
    expect(r.conv.items.filter((x) => x.kind === "agent").map((x) => x.text)).toEqual(["Hi there, I am Gemini."]);
    expect(r.state).not.toBe("none");
  } finally {
    Bun.spawnSync(["pkill", "-P", String(wrapper.pid)]);
    wrapper.kill();
    rmSync(home, { recursive: true });
  }
});
