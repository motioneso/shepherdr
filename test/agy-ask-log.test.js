import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { LOG, Conversation, records } from "../core/chat-log.js";
import { askText, matchQuestionItems, words } from "../core/asks.js";

const FIXTURE = new URL("./fixtures/agy-ask-parked.jsonl", import.meta.url).pathname;

// A real agy run: its ask_question was refused by ask-hook.sh so the card could hold it.
function replay(file) {
  const r = spawnSync("sh", ["-c", LOG, "log", "page", file, "999999999999999", "200"], { encoding: "utf8" });
  const c = new Conversation("agy");
  c.feed(records(r.stdout).records);
  return c;
}

describe("agy question held by its card", () => {
  const c = replay(FIXTURE);
  const asks = c.items.filter((i) => i.kind === "ask");

  test("the question is one ask item, parked (the card owns it), not dismissed", () => {
    expect(asks.length).toBe(1);
    expect(asks[0].text).toBe("Pick a colour\n\nPick toppings");
    expect(asks[0].closed).toBe("parked");
    expect(c.open.size).toBe(0);
  });

  test("the waiting card claims that item", () => {
    const req = { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Pick a colour", options: [] }, { question: "Pick toppings", options: [] }] } };
    const card = { words: words(req), req };
    expect(askText(card)).toBe(asks[0].text);
    const m = matchQuestionItems(c.items, [{ text: askText(card), at: asks[0].at, card }]);
    expect([...m.values()]).toEqual([card]);
  });

  test("a plain refusal (not the card's) still reads as dismissed", () => {
    const c2 = new Conversation("agy");
    const l1 = { type: "PLANNER_RESPONSE", created_at: "2026-12-20T00:00:00Z", step_index: 2, tool_calls: [{ name: "ask_question", args: { questions: [{ question: "Q?", options: ["a"] }] } }] };
    c2.feed([{ off: 1, kind: "J", data: JSON.stringify(l1) }, { off: 2, kind: "R", data: "AGY_DONE" }]);
    expect(c2.items.find((i) => i.kind === "ask").closed).toBe("dismissed");
  });
});
