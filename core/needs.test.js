import { describe, expect, test } from "bun:test";
import { needKind } from "./needs.js";

// A task as `herdr-task list --json` gives it.
const task = (x) => ({ state: "running", status: "working", needs: null, aside: null, attention: null, ...x });

describe("which tasks count as Needs you in the inbox", () => {
  test("an idle aside adds no row", () => {
    expect(needKind(task({ aside: "idle", status: "working" }))).toBeNull();
  });
  test("an aside with a leftover attention line adds no row", () => {
    expect(needKind(task({ aside: "attention", attention: "Looks stuck" }))).toBeNull();
    expect(needKind(task({ on_hold: 1, status: "needs", needs: "asks" }))).toBeNull();
  });
  test("stopped and provider asides add no row", () => {
    expect(needKind(task({ aside: "stopped" }))).toBeNull();
    expect(needKind(task({ aside: "provider" }))).toBeNull();
  });
  test("with no Coordinator the old kinds count again", () => {
    expect(needKind(task({ status: "needs", needs: "attention", attention: "Looks stuck" }))).toBe("check");
    expect(needKind(task({ status: "needs", needs: "reply" }))).toBe("waiting");
    expect(needKind(task({ status: "needs", needs: "stopped" }))).toBe("stopped");
    expect(needKind(task({ status: "needs", needs: "provider" }))).toBe("waiting");
  });
  test("an asking agent, a flagged question and a sign-in still count", () => {
    expect(needKind(task({ status: "needs", needs: "asks" }))).toBe("asks");
    expect(needKind(task({ status: "needs", needs: "question" }))).toBe("waiting");
  });
  test("a question flagged on a Ready task still counts", () => {
    expect(needKind(task({ state: "ready", status: "needs", needs: "question" }))).toBe("waiting");
  });
  test("a ready task is a merge, never a need", () => {
    expect(needKind(task({ state: "ready", status: "ready" }))).toBe("merge");
  });
});
