import { test } from "node:test";
import assert from "node:assert/strict";
import { argvFor, coordinatorCommand } from "./agents.js";

test("changing a guarded coordinator's model keeps CLI flags without guard delimiters", () => {
  for (const kind of ["claude", "codex"]) {
    const old = { agent: kind, session: "session", argv: ["python3", "/app/mods/chat/deafen.py", "run", "--", kind, "--add-dir", "/project"] };
    const next = argvFor({agent: kind, model: "chosen", perm: "auto"}, old);
    assert.equal(next.argv.filter((x) => x === "--").length, 0);
    assert.ok(next.argv.includes("--add-dir"));
    assert.ok(next.argv.includes("/project"));
    assert.equal(next.resume, true);
  }
});

test("coordinator commands wrap chosen CLIs once", () => {
  const wrapped = coordinatorCommand("exec codex --no-daemon");
  assert.match(wrapped, /herdr-deafen" run -- codex --no-daemon$/);
  assert.equal(coordinatorCommand(wrapped), wrapped);
});

test("Claude restart retains the channel value and session", () => {
  const next = argvFor({ agent: "claude" }, { agent: "claude", session: "session", argv: ["claude", "--channels", "plugin:telegram@claude-plugins-official"] });
  assert.equal(next.argv[next.argv.indexOf("--channels") + 1], "plugin:telegram@claude-plugins-official");
  assert.deepEqual(next.argv.slice(-2), ["--resume", "session"]);
});

test("a malformed old channel flag never survives without its value", () => {
  for (const argv of [["claude", "--channels"], ["claude", "--channels", "--model", "sonnet"]]) {
    const next = argvFor({ agent: "claude" }, { agent: "claude", argv });
    assert.ok(!next.argv.includes("--channels"));
  }
});
