import { test } from "node:test";
import assert from "node:assert/strict";
import { broadcastTargets, broadcastBody, sendBroadcast, sendOutcome, broadcastSummary } from "./broadcast.js";

const co = (address, space, machine) => ({ address, state: "live", labels: { "herdr.role": "coordinator", "herdr.coordinator.space": space } });
const spaces = [
  { id: "gen", name: "General", machine: null },
  { id: "xbmx/rng", name: "Ranger", machine: "xbmx" },
  { id: "moss", name: "Moss", machine: null },
  { id: "far/ha", name: "Home", machine: "far" },
];
const terminals = [co("t1", "gen"), co("xbmx/t9", "rng", "xbmx"), co("far/t3", "ha", "far")];
const machines = [{ name: null, layout: "ready" }, { name: "xbmx", layout: "ready" }, { name: "far", layout: "unavailable" }];

test("targets: one row per space with its state", () => {
  const rows = broadcastTargets(spaces, terminals, machines);
  assert.deepEqual(rows.map((r) => [r.name, r.state, r.address]), [
    ["General", "ready", "t1"], ["Ranger", "ready", "xbmx/t9"], ["Moss", "none", null], ["Home", "offline", null]]);
});

test("body names every space and says the others got it", () => {
  const b = broadcastBody("  router update  ", ["General", "Ranger"]);
  assert.match(b, /^<hc broadcast from="person"/);
  assert.match(b, /sent to 2 coordinators \(General, Ranger\)/);
  assert.match(b, /do not relay/);
  assert.ok(b.endsWith("router update"));
});

test("send reports delivered, blocked and failed; skips the rest", async () => {
  const rows = broadcastTargets(spaces, [...terminals, co("t5", "moss")], machines);
  const seen = [];
  const out = await sendBroadcast(rows, "hi", async (addr, body) => {
    seen.push(addr);
    assert.match(body, /hi$/);
    if (addr === "xbmx/t9") return { code: 1, stderr: JSON.stringify({ error: { kind: "blocked", message: "dialog" } }) };
    if (addr === "t5") throw new Error("boom");
    return { code: 0 };
  });
  assert.deepEqual(seen.sort(), ["t1", "t5", "xbmx/t9"]);
  assert.deepEqual(out.map((r) => r.state), ["delivered", "blocked", "failed", "offline"]);
  assert.equal(out[2].detail, "boom");
});

test("outcome of a plain-text refusal", () => {
  assert.equal(sendOutcome({ code: 1, stderr: "no such terminal" }).detail, "no such terminal");
});


test("deafened recipients stay eligible, are marked before sending, and report held", async () => {
  const terminal = co("t1", "gen"); terminal.labels["herdr.deafened"] = "1";
  const rows = broadcastTargets([spaces[0]], [terminal]);
  assert.equal(rows[0].deafened, true);
  const out = await sendBroadcast(rows, "later", async () => ({ code: 0, stdout: '{"deafened":true}' }));
  assert.equal(out[0].state, "deafened");
  assert.equal(out[0].detail, "Held until undeafen");
});

test("asleep recipients are marked, held by default, and forced when urgent", async () => {
  const terminal = co("t1", "gen"); terminal.labels["herdr.asleep"] = "1";
  const rows = broadcastTargets([spaces[0]], [terminal]);
  assert.equal(rows[0].asleep, true);
  const out = await sendBroadcast(rows, "later", async () => ({ code: 0, stdout: '{"asleep":true}' }));
  assert.equal(out[0].state, "asleep");
  assert.equal(out[0].detail, "Held while asleep");
  assert.match(broadcastSummary(out), /1 asleep, held/);

  const bodies = [];
  const forced = await sendBroadcast(rows, "disk full", async (_addr, body) => {
    bodies.push(body);
    return { code: 0, stdout: "" };
  }, () => {}, { force: true });
  assert.equal(forced[0].state, "delivered");
  assert.match(bodies[0], /urgent="1"/);
});
