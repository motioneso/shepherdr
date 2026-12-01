// The echo gate in core/echo-gate.js: talk-over opens the mic, the agent's own echo does not.
import { test, expect } from "bun:test";
import { EchoGate } from "./echo-gate.js";

const run = (g, mics, played) => mics.map((m) => g.pass(m, played));

test("with nothing playing, the mic always passes", () => {
  expect(run(new EchoGate(), [0, 100, 5000], null)).toEqual([true, true, true]);
});

test("the agent's own echo never opens the mic, even for a long reply", () => {
  const g = new EchoGate();
  const echo = Array.from({ length: 300 }, (_, i) => 900 + (i % 7) * 120); // 30 s of echo at 25-50% of 3000
  expect(run(g, echo, 3000).some(Boolean)).toBe(false);
});

test("a person talking over the voice opens the mic within about 300 ms and keeps it open", () => {
  const g = new EchoGate();
  run(g, Array(20).fill(1000), 3000); // echo teaches the gate
  const talk = run(g, [4500, 5200, 4800, 3000, 2500, 5000, 4000], 3000);
  expect(talk.slice(0, 2)).toEqual([false, true]);
  expect(talk.slice(1).every(Boolean)).toBe(true);
});

test("the mic closes again once the person stops and the echo returns", () => {
  const g = new EchoGate();
  run(g, Array(4).fill(800), 3000); // start of the playback
  run(g, [5000, 5000, 5000], 3000);
  expect(g.open).toBe(true);
  run(g, Array(10).fill(800), 3000);
  expect(g.open).toBe(false);
});

test("a single click does not open the mic", () => {
  const g = new EchoGate();
  expect(run(g, [900, 9000, 900, 900], 3000).some(Boolean)).toBe(false);
});

test("a quiet tail of the agent's voice does not teach a huge echo share", () => {
  const g = new EchoGate();
  run(g, Array(5).fill(900), 40);
  expect(g.ratio).toBeLessThan(1);
  expect(run(g, [5000, 5000], 3000)).toEqual([false, true]);
});

test("a silent piece inside a reply still counts as playing", () => {
  expect(new EchoGate().pass(1500, 0)).toBe(false);
});

test("a laptop whose mic hears the speaker louder than the file never opens the gate on the greeting", () => {
  const g = new EchoGate();
  // speaker level 3000, mic hears 2.2x of it (more than the starting guess allows)
  const echo = Array.from({ length: 40 }, (_, i) => 6600 + (i % 5) * 150);
  expect(run(g, echo, 3000).some(Boolean)).toBe(false);
});

test("talking over still opens the mic after the start of a playback has been learned", () => {
  const g = new EchoGate();
  run(g, Array(20).fill(6600), 3000);
  const talk = run(g, [30000, 32000, 31000, 30000], 3000);
  expect(talk.slice(1).every(Boolean)).toBe(true);
});

test("a person already talking when a sentence starts is heard right after the start-up pieces", () => {
  const g = new EchoGate();
  const talk = run(g, Array(10).fill(9000), 3000);
  expect(talk.slice(0, 4).some(Boolean)).toBe(false);
  expect(talk.slice(5).every(Boolean)).toBe(true);
});
