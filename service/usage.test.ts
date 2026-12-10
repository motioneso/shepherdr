import { describe, expect, test } from "bun:test";
import { planUsage, type Run } from "./usage.ts";

const fake = (have: Record<string, string>, calls: string[] = []): Run => async (argv, on) => {
  const where = on ?? "here";
  const what = argv[2].includes("llm-pick") ? "pick" : "feed";
  calls.push(`${what}@${where}`);
  const text = have[`${what}@${where}`];
  return text === undefined ? { code: 1, stdout: "" } : { code: 0, stdout: text };
};

describe("planUsage", () => {
  test("reads this machine's feed and runs the picker here", async () => {
    const calls: string[] = [];
    const r = await planUsage(fake({ "feed@here": "F", "pick@here": "P" }, calls), ["mac"], true);
    expect(r).toEqual({ ok: true, on: null, feed: "F", picks: "P" });
    expect(calls).toEqual(["feed@here", "pick@here"]);
  });

  test("falls back to the first linked machine with a feed, and runs the picker there", async () => {
    const r = await planUsage(fake({ "feed@server": "F", "pick@server": "P" }), ["laptop", "server"], true);
    expect(r).toEqual({ ok: true, on: "server", feed: "F", picks: "P" });
  });

  test("no feed anywhere: nothing, never a made-up reading", async () => {
    expect(await planUsage(fake({}), ["laptop"], true)).toEqual({ ok: true, on: null, feed: null, picks: null });
  });

  test("a failing picker leaves picks null; without withPicks it isn't run", async () => {
    const calls: string[] = [];
    expect((await planUsage(fake({ "feed@here": "F" }), [], true)).picks).toBeNull();
    await planUsage(fake({ "feed@here": "F" }, calls), [], false);
    expect(calls).toEqual(["feed@here"]);
  });

  test("an unreachable machine is skipped", async () => {
    const run: Run = async (argv, on) => { if (on === "gone") throw new Error("offline"); return on === "ok" && !argv[2].includes("llm-pick") ? { code: 0, stdout: "F" } : { code: 1, stdout: "" }; };
    expect(await planUsage(run, ["gone", "ok"], false)).toEqual({ ok: true, on: "ok", feed: "F", picks: null });
  });
});
