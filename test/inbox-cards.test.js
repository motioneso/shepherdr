import { describe, expect, test } from "bun:test";
import { mergeCards, badgeCount, openCards, addressOf, fallbackTarget } from "../ben/mods/inbox/cards.js";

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
});
