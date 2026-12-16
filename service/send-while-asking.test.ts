import { expect, test } from "bun:test";
import { act } from "./actions.ts";

// A message typed in the web chat while the agent's question card is open must not reach the
// agent's dialog (which would decline the card): it is held until the agent stops asking.
const sends: unknown[][] = [];
const terminal = (state: string) => ({ state: "live", status: { state }, labels: {}, kind: "claude" });
const hub = (state: string): any => ({
  terminals: new Map([["t1", terminal(state)]]),
  send: async (...a: unknown[]) => { sends.push(a); return { code: 0, stdout: "", stderr: "" }; },
});

test("a message while the agent is blocked on a card is held, not sent", async () => {
  const r: any = await act(hub("blocked"), { type: "send", addr: "t1", text: "one more thing" }, {} as any);
  expect(r).toEqual({ ok: true, waiting: true, waitsFor: "turn" });
  expect(sends.length).toBe(0);
});
