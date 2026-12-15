import { expect, test } from "bun:test";
import { spawnSync } from "child_process";

// The cases fake the whole window host, which other tests' fakes would clash with in one
// process, so they run in their own bun.
test("Inbox reply attachments (own process)", () => {
  const r = spawnSync("bun", ["test", "./test/inbox-attach.cases.js"], { encoding: "utf8", cwd: new URL("..", import.meta.url).pathname });
  expect(r.stderr + r.stdout).toMatch(/0 fail/);
  expect(r.status).toBe(0);
}, 60000);
