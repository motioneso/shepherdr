import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { pilotFor, everywhereOf, headerDetail, presetOf, STARTER, EVENTS, PRESETS, apTarget, apArgv, isBlankBeat, readDue, READ_EVERY_MS, fanOut, skipNote, sourceMachine, heartbeatArgv } from "./autopilot.js";
import { SECTIONS } from "./settings.js";

const { cases, blank } = JSON.parse(readFileSync(new URL("./autopilot.cases.json", import.meta.url), "utf8"));

for (const c of cases) {
  test(`what applies in a space: ${c.name}`, () => {
    const a = pilotFor(c.file, c.space);
    expect({ on: a.on, every: a.every, events: a.events }).toEqual(c.expect);
  });
}

test("herdr-task's list of views is read as the file's map is", () => {
  const view = { space: "sp1", on: true, every: "weekdays 9:00", events: ["ready"], next_run: 5, trigger: "Weekdays at 9:00" };
  expect(pilotFor({ everywhere: { every: "weekdays 9:00", events: ["ready"] }, spaces: [view] }, "sp1")).toEqual(view);
});

test("Everywhere's defaults until set", () => {
  expect(everywhereOf(null)).toEqual({ every: "every 60 minutes", events: [] });
  expect(everywhereOf({ everywhere: { every: null, events: ["stalled", "added"] } })).toEqual({ every: null, events: ["added", "stalled"] });
});

test("the header's words", () => {
  expect(headerDetail({ on: false, next_run: 1 })).toBe("");
  expect(headerDetail({ on: true, pending: {} })).toBe("Queued");
  expect(headerDetail({ on: true, inflight: {}, pending: {} })).toBe("Waking");
  expect(headerDetail({ on: true, events: ["ready"] })).toBe("On events");
  expect(headerDetail({ on: true, events: [] })).toBe("Run now only");
  expect(presetOf(" Every 60 Minutes ")).toBe("every 60 minutes");
  expect(presetOf("every 2 hours")).toBe(null);
});

test("Autopilot is one setting: not in a space's own settings", () => {
  expect(SECTIONS.find((s) => s.id === "autopilot").space).toBeFalsy();
});

test("the starter heartbeat, events and default schedule are herdr-task's", () => {
  const py = readFileSync(new URL("../mods/tasks/bin/herdr_task/autopilot.py", import.meta.url), "utf8");
  expect(py).toContain(`STARTER = """${STARTER}"""`);
  const auto = readFileSync(new URL("../mods/tasks/bin/herdr_task/automations.py", import.meta.url), "utf8");
  expect(auto).toContain(`EVENTS = [${EVENTS.map(([v]) => `"${v}"`).join(", ")}]`);
  expect(py).toContain(`DEFAULT_EVERY = "${PRESETS[2][0]}"`);
});

const coordinator = (address, extra = {}) => ({ address, state: "live", labels: { "herdr.role": "coordinator", ...extra } });

test("a Coordinator's switch finds its machine and space", () => {
  // Terminal (or a chat pane's agent): the machine is in the address, the space is that machine's own id.
  expect(apTarget("xbmx/t1", { "herdr.role": "coordinator", "herdr.space": "sphome" })).toEqual({ machine: "xbmx", space: "sphome" });
  expect(apTarget("xbmx/t1", { "herdr.role": "coordinator", "herdr.coordinator.space": "sp2" })).toEqual({ machine: "xbmx", space: "sp2" });
  expect(apTarget("t1", { "herdr.role": "coordinator", "herdr.space": "sp1" })).toEqual({ machine: null, space: "sp1" });
  // A lazy slot (its Coordinator not started) holds the app's id: "<machine>/<id>" on another machine.
  expect(apTarget(null, {}, { space: "xbmx/sp3" })).toEqual({ machine: "xbmx", space: "sp3" });
  expect(apTarget(null, {}, { space: "sp3" })).toEqual({ machine: null, space: "sp3" });
});

test("anything that is not a Coordinator has no switch", () => {
  expect(apTarget("xbmx/t1", { "herdr.role": "worker", "herdr.space": "sp1" })).toBe(null);
  expect(apTarget("xbmx/t1", {})).toBe(null);
  expect(apTarget("xbmx/t1", { "herdr.role": "coordinator" })).toBe(null);
  expect(apTarget(null, {}, { space: null })).toBe(null);
  expect(apTarget(null, null, null)).toBe(null);
});

test("a flip for another machine's space goes there; a local one does not", () => {
  expect(apArgv({ machine: "xbmx", space: "sphome" }, ["on"])).toEqual(["--on", "xbmx", "autopilot", "on", "--space", "sphome", "--json"]);
  expect(apArgv({ machine: "xbmx", space: "sphome" }, ["show"])).toEqual(["--on", "xbmx", "autopilot", "show", "--space", "sphome", "--json"]);
  expect(apArgv({ machine: null, space: "sp1" }, ["off"])).toEqual(["autopilot", "off", "--space", "sp1", "--json"]);
});

test("a remote space is read at most every 15 s, and at once after a flip", () => {
  expect(READ_EVERY_MS).toBe(15000);
  expect(readDue(1000, 1000 + 14999, false)).toBe(false);
  expect(readDue(1000, 1000 + 15000, false)).toBe(true);
  expect(readDue(1000, 1001, true)).toBe(true);
  expect(readDue(undefined, 5, false)).toBe(true);
});

for (const c of blank.cases) {
  test(`is the heartbeat still empty: ${c.name}`, () => {
    const text = c.text === null ? null : c.text.replace("$STARTER", STARTER);
    expect(isBlankBeat(text)).toBe(c.blank);
  });
}

test("herdr-task's own empty-heartbeat report follows the same cases", () => {
  const py = readFileSync(new URL("../mods/tasks/bin/herdr_task/autopilot.py", import.meta.url), "utf8");
  expect(py).toContain("heartbeat_blank=");
});

test("the settings page shows the machine whose Coordinators it serves", () => {
  // This computer has a Coordinator: it is the source.
  expect(sourceMachine([coordinator("t1", { "herdr.space": "a" }), coordinator("xbmx/t2")], ["xbmx"])).toBe(null);
  // Only a connected machine has one: the first such machine.
  expect(sourceMachine([coordinator("xbmx/t2"), coordinator("vm/t3")], ["vm", "xbmx"])).toBe("vm");
  // A machine not in the connected list is not a source; workers and dead terminals do not count.
  expect(sourceMachine([coordinator("gone/t1"), { address: "vm/t9", state: "live", labels: { "herdr.role": "worker" } },
    { address: "t5", state: "gone", labels: { "herdr.role": "coordinator" } }], ["vm"])).toBe(null);
  expect(sourceMachine([], ["vm"])).toBe(null);
  // A lazy slot (Coordinator not started) counts, here or on a machine.
  expect(sourceMachine([], ["xbmx"], { 1: { space: "xbmx/sp1" } })).toBe("xbmx");
  expect(sourceMachine([], ["xbmx"], { 1: { space: "xbmx/sp1" }, 2: { space: "sp4" } })).toBe(null);
});

test("the heartbeat is written by a command that goes to its machine", () => {
  expect(heartbeatArgv("xbmx", "Hi\n-x")).toEqual(["--on", "xbmx", "autopilot", "heartbeat", "--text=Hi\n-x", "--json"]);
  expect(heartbeatArgv(null, "")).toEqual(["autopilot", "heartbeat", "--text=", "--json"]);
});

test("settings writes go to this computer and every machine; an unreachable one is skipped, the rest are saved", async () => {
  const calls = [];
  const run = async (m) => { calls.push(m); if (m === "down") throw new Error("hc: timed out"); };
  const r = await fanOut([null, "xbmx", "down", "vm"], run);
  expect(calls.sort()).toEqual([null, "down", "vm", "xbmx"].sort());
  expect(r.saved).toEqual([null, "xbmx", "vm"]);
  expect(r.skipped).toEqual([{ machine: "down", error: "hc: timed out" }]);
  expect(skipNote(r.skipped)).toBe("Couldn't reach down, so it wasn't saved there.");
  expect(skipNote([{ machine: "a" }, { machine: "b" }])).toBe("Couldn't reach a and b, so they weren't saved there.");
  expect(skipNote([])).toBe("");
});
