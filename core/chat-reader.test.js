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
