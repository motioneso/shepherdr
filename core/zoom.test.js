import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { zoomOf, layoutPx, layoutPoint, layoutSize } from "./zoom.js";
import { columnEdges, bandLayout, bandHit, bandActs } from "./chat-view.js";

describe("window px to layout px", () => {
  test("zoom falls back to 1", () => {
    expect(zoomOf({ zoom: 0.9 })).toBe(0.9);
    for (const s of [undefined, {}, { zoom: 0 }, { zoom: -1 }, { zoom: "x" }]) expect(zoomOf(s)).toBe(1);
  });

  test("divides numbers and leaves the rest", () => {
    expect(layoutPx(90, 0.9)).toBeCloseTo(100);
    expect(layoutPx(undefined, 0.9)).toBeUndefined();
    expect(layoutPoint({ x: 45, y: 9, other: 1 }, 0.9)).toEqual({ x: 50, y: 10, other: 1 });
    expect(layoutSize({ width: 900, height: 450 }, 0.9)).toEqual({ width: 1000, height: 500 });
    expect(layoutPoint(null, 0.9)).toBeNull();
  });
});

// Measured on the server window at zoom 0.9: a pane 1226 window px wide. The app draws layout px times the zoom and
// reports presses in window px, so a press on a drawn button is that button's layout centre times the zoom.
describe("a click on a drawn hover button hits that button at any zoom", () => {
  const W = 1226, z = 0.9;
  const press = (band, what) => { const p = band.parts.find((q) => q.what === what); return (p.x + p.w / 2) * z; };

  for (const side of ["agent", "user"]) {
    test(`${side} message`, () => {
      const acts = bandActs(side, "hello");
      const band = bandLayout({ ...columnEdges(layoutPx(W, z)), side, acts, time: "10:42" });
      for (const what of [...acts, "react"]) expect(bandHit(band, layoutPx(press(band, what), z))?.what).toBe(what);
    });
  }

  test("unconverted, Reply on an agent message hits Copy (Ben's report)", () => {
    const acts = bandActs("agent", "hello");
    const band = bandLayout({ ...columnEdges(W), side: "agent", acts, time: "10:42" });
    expect(bandHit(band, press(band, "reply"))?.what).toBe("copy");
  });
});

// herdr-artifact copies the window's markup.js into each artifact alone, so it keeps its own zoomOf and layoutPx.
test("the artifacts' Mark up keeps the same zoomOf and layoutPx as this file", () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
  const fn = (src, name) => src.match(new RegExp(`function ${name}\\([^]*?\\n\\}`))?.[0];
  const core = read("./zoom.js"), markup = read("../mods/artifacts/markup.js");
  expect(markup).not.toMatch(/from "\.\/core\//);
  for (const name of ["zoomOf", "layoutPx"]) {
    expect(fn(markup, name)).toBeTruthy();
    expect(fn(markup, name)).toBe(fn(core, name));
  }
});
