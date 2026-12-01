import { expect, test } from "bun:test";

// The dialog's render check mocks Herdr's modules, and bun's module mocks leak into other files in the same
// run: so it runs in its own bun process.
test("megaphone dialog renders, sends and lists delivered / not delivered", () => {
  const p = Bun.spawnSync(["bun", "test", "./service/broadcast-view.harness.js"], { cwd: new URL("..", import.meta.url).pathname, env: { ...process.env } });
  expect(p.exitCode, new TextDecoder().decode(p.stderr)).toBe(0);
});
