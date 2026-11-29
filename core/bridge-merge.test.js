import { expect, test } from "bun:test";
import { withOwnIcons } from "../lib/bridge-merge.js";
import { renamer, relocate } from "./host.js";

// the Mac (id M) links the server as "xbmx-1"; the server (host, id S) links no machine at all
const mac = { id: "M", links: { "xbmx-1": "S" } }, server = { id: "S", links: {} };

test("cause: a host that doesn't link this machine can't name its own spaces, so their icons are dropped", () => {
  const sent = relocate("spaces-chat", { icons: { sp7: "🏠", "xbmx-1/sp1": "🧭" }, sections: [], pinned: [], machines: {} }, renamer(mac, server));
  expect(sent.icons).toEqual({ sp1: "🧭" });
});

test("an own icon the document lacks and never had is kept", () => {
  const here = { icons: { sp7: "🏠", "xbmx-1/sp1": "🧭" } }, there = { icons: { "xbmx-1/sp1": "🧭" } };
  expect(withOwnIcons(here, there, { icons: { "xbmx-1/sp1": "🧭" } }).icons).toEqual({ sp7: "🏠", "xbmx-1/sp1": "🧭" });
  expect(withOwnIcons(here, there, undefined).icons.sp7).toBe("🏠");
});

test("an icon the web removed (the document had it before) is not kept", () => {
  const here = { icons: { sp7: "🏠" } }, there = { icons: {} };
  expect(withOwnIcons(here, there, { icons: { sp7: "🏠" } })).toBe(there);
});

test("the document's icon wins over the window's, and other machines' ids are never kept", () => {
  expect(withOwnIcons({ icons: { sp7: "🏠" } }, { icons: { sp7: "🌿" } }, {}).icons).toEqual({ sp7: "🌿" });
  const there = { icons: {} };
  expect(withOwnIcons({ icons: { "xbmx-1/sp1": "🧭" } }, there, {})).toBe(there);
});

test("odd values pass through", () => {
  expect(withOwnIcons(undefined, { a: 1 }, null)).toEqual({ a: 1 });
  expect(withOwnIcons({ icons: { sp7: "🏠" } }, undefined, null)).toBe(undefined);
});
