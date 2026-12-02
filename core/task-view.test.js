import { describe, expect, test } from "bun:test";
import { taskTabs, tabOf, modeOf, withMode, restoreTerminal } from "./task-view.js";

describe("task view tabs", () => {
  test("no Terminal tab", () => {
    expect(taskTabs({ desc: true, browser: true })).toEqual(["desc", "chat", "files", "changes", "browser"]);
    expect(taskTabs()).toEqual(["chat", "files", "changes"]);
  });
  test("Pull request only with one", () => {
    expect(taskTabs({ pr: true })).toContain("pr");
    expect(taskTabs()).not.toContain("pr");
  });
  test("the terminal lights Chat", () => {
    expect(tabOf("term")).toBe("chat");
    expect(tabOf("files")).toBe("files");
  });
});

describe("mode memory", () => {
  test("defaults to chat", () => {
    expect(modeOf(undefined, "t1")).toBe("chat");
    expect(modeOf({ t1: "terminal" }, "t1")).toBe("terminal");
    expect(modeOf({ t1: "terminal" }, "t2")).toBe("chat");
  });
  test("chat forgets, terminal remembers, dead agents are pruned", () => {
    expect(withMode({ t1: "terminal" }, "t1", "chat")).toEqual({});
    expect(withMode({ t1: "terminal" }, "t2", "terminal", ["t2"])).toEqual({ t2: "terminal" });
    expect(withMode({ t1: "terminal" }, "t2", "terminal", ["t1", "t2"])).toEqual({ t1: "terminal", t2: "terminal" });
  });
  test("restores only a live agent on Chat", () => {
    const base = { modes: { t1: "terminal" }, terminal: "t1", live: true, shown: "chat" };
    expect(restoreTerminal(base)).toBe(true);
    expect(restoreTerminal({ ...base, shown: "files" })).toBe(false);
    expect(restoreTerminal({ ...base, live: false })).toBe(false);
    expect(restoreTerminal({ ...base, modes: {} })).toBe(false);
  });
});
