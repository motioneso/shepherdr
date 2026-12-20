import { describe, expect, test } from "bun:test";
import { Compat } from "./compat.ts";

// A reader as ChatReader leaves it once its log is found, and the terminal record herdr-deafen's wrapper leaves.
const reader = (kind: string | null, state = "ready") => ({ kind, state, pinned: false, start: 0, path: "/x", machine: null, addr: "t1", conv: { items: [] }, jobs: () => [] });
const term = (extra: any = {}) => ({ state: "live", status: { state: "idle" }, foreground: { name: "python3", pid: 1 }, ...extra });

describe("Compat.chat for Gemini and OpenCode terminals", () => {
  for (const [kind, app] of [["agy", "antigravity"], ["opencode", "opencode"]] as const) {
    test(`${kind}: cli passes through and there is no unsupported notice`, () => {
      const c: any = new Compat();
      const out = c.chat("t:t1", reader(kind), term({ status: { app, state: "idle" }, labels: { "herdr.agent": kind } }));
      expect(out.cli).toBe(kind);
      expect(out.notice ?? null).toBe(null);
    });
  }
  test("agy found only by the herdr.agent label is still a chat agent", () => {
    const c: any = new Compat();
    const out = c.chat("t:t1", reader("agy"), term({ labels: { "herdr.agent": "agy" } }));
    expect(out.cli).toBe("agy");
    expect(out.notice ?? null).toBe(null);
  });
  test("a terminal that is not a chat agent still says unsupported", () => {
    const c: any = new Compat();
    expect(c.chat("t:t1", reader(null, "none"), term()).notice).toBe("unsupported");
  });
  test("claude and codex keep their cli", () => {
    const c: any = new Compat();
    expect(c.chat("t:t1", reader("codex"), term({ status: { app: "codex", state: "idle" } })).cli).toBe("codex");
    expect(c.chat("t:t1", reader("claude"), term({ status: { app: "claude-code", state: "idle" } })).cli).toBe("claude");
  });
});

import { current, line } from "../core/agents.js";
describe("what a Gemini or OpenCode chat runs on", () => {
  test("current() names the CLI itself, not Codex, and reads the log's model", () => {
    const c = current("agy", ["--model", "gemini-x"], { model: "gemini-helium-high" }, {});
    expect(c.agent).toBe("agy");
    expect(c.model).toBe("gemini-helium-high");
    expect(line(c)).toContain("Antigravity");
    expect(current("opencode", ["-m", "glm"], {}, {}).agent).toBe("opencode");
  });
});
