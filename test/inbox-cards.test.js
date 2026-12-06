import { describe, expect, test } from "bun:test";
import { mergeCards, badgeCount, openCards, addressOf, fallbackTarget, fallbackAgent, reroutedReplyLine, reroutedLabel, chatTarget, boxRows } from "../ben/mods/inbox/cards.js";

describe("inbox cards merge and local support", () => {
  test("reads local cards and deduplicates remote loopback pointing at same box", () => {
    const c1 = { id: "c-20261130-130415-d94f", state: "open", created: 200, terminal: "t29h", space: "sp1" };
    const c2 = { id: "c-20261130-120000-aaaa", state: "open", created: 100, terminal: "t1", space: "sp2" };
    const lists = new Map([
      ["", [c1]],
      ["xbmx-1", [c1, c2]],
    ]);
    // Even if remote appears before null in machines array, local (null) takes priority and avoids duplicates.
    const merged = mergeCards(["xbmx-1", null], lists);
    expect(merged.map((c) => c.id)).toEqual([c1.id, c2.id]);
    expect(merged[0].machine).toBeNull();
    expect(merged[1].machine).toBe("xbmx-1");
    expect(badgeCount(merged)).toBe(2);
    expect(openCards(merged).map((c) => c.id)).toEqual([c1.id, c2.id]);
  });

  test("local card addresses resolve without machine prefix", () => {
    const card = { id: "c-1", terminal: "t29h", space: "sp1", tab: "tb1" };
    expect(addressOf(null, card)).toBe("t29h");
    expect(addressOf("xbmx-1", card)).toBe("xbmx-1/t29h");
    const agents = [
      { space: "sp1", tab: "tb1", tab_name: "Coordinator", address: "t29h" },
      { space: "xbmx-1/sp1", tab: "xbmx-1/tb1", tab_name: "Coordinator", address: "xbmx-1/t29h" },
    ];
    expect(fallbackTarget(agents, null, card)).toBe("t29h");
    expect(fallbackTarget(agents, "xbmx-1", card)).toBe("xbmx-1/t29h");
  });

  test("fallbackTarget finds Ranger Coordinator, Claude Code by marker, skips task workers and other spaces", () => {
    const rangerCard = { id: "c-r", terminal: "t-dead", task: "RG-12", space: "sp-ranger", tab: "tb-gone" };
    const agents = [
      { space: "sp-other", tab: "tb0", tab_name: "Moss Coordinator", role: "coordinator", address: "t-moss", space_name: "Moss" },
      { space: "sp-ranger", tab: "tb1", tab_name: "Ranger Coordinator", address: "t-ranger", space_name: "Ranger" },
      { space: "sp-gen", tab: "tb2", tab_name: "Claude Code", template: "assistant", address: "t-gen", space_name: "general" },
      { space: "sp-empty", tab: "tb3", tab_name: "Coordinator", task: "X-1", parent: "t-dead", address: "t-worker" },
    ];
    expect(fallbackTarget(agents, null, rangerCard)).toBe("t-ranger");
    expect(fallbackAgent(agents, null, rangerCard)?.space_name).toBe("Ranger");
    expect(fallbackTarget(agents, null, { id: "c-g", space: "sp-gen", tab: "" })).toBe("t-gen");
    expect(fallbackTarget(agents, null, { id: "c-e", space: "sp-empty", tab: "tb3" })).toBeNull();
    expect(reroutedReplyLine(rangerCard, "Ship it")).toBe("Re: RG-12 - Ship it (sent to you because the RG-12 agent has ended)");
    expect(reroutedLabel("Ranger")).toBe("Sent to the Ranger coordinator");
  });
});

describe("task name and reply box", () => {
  const terms = [
    { address: "w1", labels: { "herdr.task": "1" } },
    { address: "c1", labels: { "herdr.role": "coordinator" } },
    { address: "vm/w2", labels: { "herdr.task": "2" } },
  ];
  test("a task worker opens its task view", () => {
    expect(chatTarget({ terminal: "w1", task: "GENE-1" }, terms).kind).toBe("task");
    expect(chatTarget({ terminal: "w2", task: "T-2", machine: "vm" }, terms)).toMatchObject({ kind: "task", address: "vm/w2" });
  });
  test("a coordinator card with no task opens the coordinator", () => {
    expect(chatTarget({ terminal: "c1", task: "" }, terms)).toMatchObject({ kind: "agent", address: "c1" });
  });
  test("an ended agent opens the list only when a task is named", () => {
    expect(chatTarget({ terminal: "gone", task: "GENE-1" }, terms).kind).toBe("list");
    expect(chatTarget({ terminal: "gone", task: "" }, terms)).toBeNull();
  });
  test("box rows follow the wrapped text and stop at the cap", () => {
    expect(boxRows(0, 16)).toBe(1);
    expect(boxRows(16, 16)).toBe(1);
    expect(boxRows(48, 16)).toBe(3);
    expect(boxRows(400, 16)).toBe(8);
  });
});
