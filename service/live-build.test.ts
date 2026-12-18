import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildId } from "../web/shared/build.ts";
import { screenBuild } from "./build.ts";
import { Live } from "./live.ts";

const HTML = `<!doctype html><html><head><script type="module" src="./assets/index-AbC123.js"></script>
<script src="./assets/rolldown-runtime-X1.js"></script><link rel="stylesheet" href="./assets/index-Zz9.css"></head><body></body></html>`;

function page() {
  const sent: any[] = [];
  return { sent, ws: { data: { who: "ben" }, send: (t: string) => sent.push(JSON.parse(t)), getBufferedAmount: () => 0 } as any };
}

function live() {
  const hub = { on: () => () => {}, call: async () => ({ machines: [] }), terminals: new Map() } as any;
  const store = { on: () => {}, load: async () => ({}) } as any;
  return new Live(hub, store, () => null, "9.9.9");
}

test("screenBuild names the served page's files, as the page names its own", () => {
  const dir = mkdtempSync(join(tmpdir(), "screen-"));
  writeFileSync(join(dir, "index.html"), HTML);
  expect(screenBuild(dir)).toBe(buildId(HTML));
  expect(screenBuild(dir)).toBe("assets/index-AbC123.js assets/index-Zz9.css assets/rolldown-runtime-X1.js");
  expect(screenBuild(join(dir, "missing"))).toBe("");
});

test("a page that connects is told the screen build the service serves", () => {
  const l = live();
  l.screen = () => "assets/index-New.js";
  const { sent, ws } = page();
  l.join(ws);
  expect(sent[0].type).toBe("hello");
  expect(sent.find((m) => m.type === "build")).toEqual({ type: "build", id: "assets/index-New.js" });
});

test("no build message while the page isn't built", () => {
  const l = live();
  const { sent, ws } = page();
  l.join(ws);
  expect(sent.some((m) => m.type === "build")).toBe(false);
});
