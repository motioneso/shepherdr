import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8")
  .replace(/^import[\s\S]*?;\n/gm, "").replace(/^export default /gm, "").replace(/^export /gm, "");
const load = (path, names, deps = {}) => new Function(...Object.keys(deps), `${source(path)}\nreturn { ${names} };`)(...Object.values(deps));
const helpers = (exec, deps = {}) => load("lib/coordinator.js", "restartCommand, restartStatus, restartCounts, restartLast, machineOfSpace", { exec, ...deps });

for (const machine of [undefined, "xbmx"]) {
  for (const name of ["restartCommand", "restartStatus", "restartCounts", "restartLast"]) {
    test(`${name} routes to ${machine ?? "this machine"}`, async () => {
      const calls = [];
      const api = helpers(async (...args) => { calls.push(args); return { code: 0, stdout: "{}" }; });
      if (name === "restartCommand") await api[name]("status", machine, "--json");
      else await api[name](machine);
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0][2] ?? {}, machine ? { on: machine } : {});
      if (name === "restartCounts") assert.deepEqual(calls[0].slice(0, 2), ["hc", ["ls", "--json"]]);
      if (name === "restartStatus" || name === "restartCommand") assert.deepEqual(calls[0][1], ["restart", "status", "--json"]);
    });
  }
}

test("space machine follows the existing prefix rule", () => {
  const api = helpers(() => { throw Error("unexpected exec"); });
  assert.equal(api.machineOfSpace("xbmx/spranger"), "xbmx");
  assert.equal(api.machineOfSpace("spranger"), "local");
});

test("missing restart command has a plain refusal", async () => {
  const api = helpers(async () => ({ code: 2, stderr: "herdr-task: error: invalid choice: 'restart'" }));
  await assert.rejects(api.restartCommand("status", "xbmx", "--json"), { message: "xbmx does not have the restart button installed yet" });
});

test("unreachable status and last run are nothing new", async () => {
  const api = helpers(async () => { throw Error("offline"); });
  assert.equal(await api.restartStatus("xbmx"), null);
  assert.equal(await api.restartLast("xbmx"), null);
});

const chain = () => new Proxy({}, { get: (_target, key) => key === "then" ? undefined : () => chain() });
function chromeHarness(space = "xbmx/spranger") {
  const state = new Map(), calls = [], overlays = [];
  let last = {}, fail = false;
  const titles = [];
  const deps = {
    View: class {}, focused: () => ({ space }), shared: (k) => state.get(k), setShared: (k, v) => state.set(k, v),
    machineOfSpace: (id) => String(id).includes("/") ? id.split("/")[0] : "local",
    exec: async (...args) => { calls.push(args); if (fail) throw Error("offline"); return { code: 0, stdout: JSON.stringify(last) }; },
    openOverlay: (o) => overlays.push(o), props: () => ({}),
    herdrApi: { setWindowTitle: (t) => { titles.push(t); } },
  };
  const api = load("mods/workspace-chrome-shepherdr/main.js", "restartOpen, WorkspaceChrome", deps);
  return { ...api, state, calls, overlays, titles, focus: (v) => { space = v; }, last: (v) => { last = v; }, fail: () => { fail = true; } };
}

for (const [space, machine] of [["xbmx/spranger", "xbmx"], ["spranger", ""]]) {
  test(`button captures machine for ${space}`, async () => {
    const h = chromeHarness(space);
    h.last({ id: "run-1", phase: "winding-down" });
    await h.restartOpen();
    assert.equal(h.state.get("restart.machine"), machine);
    assert.deepEqual(h.calls[0][2] ?? {}, machine ? { on: machine } : {});
    assert.equal(h.overlays[0].props.machine, machine);
  });
}

test("header keeps the run's machine through focus changes and offline reads", async () => {
  const h = chromeHarness();
  h.last({ id: "run-1", phase: "rebooting" });
  await h.restartOpen();
  h.focus("local-space");
  h.fail();
  let poll;
  new h.WorkspaceChrome().init({}, { spawn: (fn) => { poll = fn({ sleep: () => { throw Error("end poll"); } }); } });
  await assert.rejects(poll, /end poll/);
  assert.deepEqual(h.calls.at(-1)[2], { on: "xbmx" });
  assert.equal(h.state.get("restart.machine"), "xbmx");
  assert.deepEqual(h.titles, ["Bellwethr"]);
});

function dialogHarness({ machine = "xbmx", available = true, view = "restart-confirm", startResult = JSON.stringify({ id: "run-1" }), gate = null, startFails = false } = {}) {
  const calls = [], footers = [], state = new Map(), opened = [];
  const deps = {
    closeOverlay: () => {}, openRestart: (v, m) => opened.push([v, m]),
    shared: (k) => state.get(k), setShared: (k, v) => state.set(k, v), INSTRUCTIONS: { notes: {} }, View: class {}, props: () => ({ view, machine }),
    restartStatus: async (m) => { calls.push(["poll", m]); return { id: "run-1", phase: "rebooting" }; },
    restartLast: async (m) => { calls.push(["last", m]); return { id: "run-1", phase: "done" }; },
    restartCounts: async (m) => { calls.push(["counts", m]); return { agents: 2, spaces: 1 }; },
    restartCommand: async (v, m, ...flags) => { calls.push([v, m, ...flags]); if (!available) throw Error(`${m} does not have the restart button installed yet`); if (v === "start") { await gate; if (startFails) throw Error("A restart is already running"); } return v === "start" ? startResult : "{}"; },
    theme: () => ({}), div: chain, v_flex: chain, h_flex: chain,
    dialogFooter: (o) => { footers.push(o); return chain(); }, TEXT: {}, plainError: (e) => e.message,
  };
  const { Coordinator } = load("mods/coordinator/main.js", "Coordinator", deps);
  return { Coordinator, calls, footers, state, opened };
}

test("confirm refuses unsupported machines before enabling start", async () => {
  const h = dialogHarness({ available: false });
  const view = new h.Coordinator();
  let ready;
  view.init({}, { focus_handle: () => ({ focus() {} }), spawn: (fn) => { ready = fn({ notify() {} }); } });
  await ready;
  view.restartConfirm();
  assert.equal(h.footers[0].primary.disabled, true);
  assert.equal(h.footers[0].note, "xbmx does not have the restart button installed yet");
  assert.deepEqual(h.calls, [["status", "xbmx", "--json"]]);
});

test("confirm names its machine and commands retain it", async () => {
  const h = dialogHarness();
  const view = new h.Coordinator();
  let ready, title;
  view.init({}, { focus_handle: () => ({ focus() {} }), spawn: (fn) => { ready = fn({ notify() {} }); } });
  await ready;
  view.restartFrame = (_id, heading) => { title = heading; };
  view.restartConfirm();
  assert.equal(title, "Restart or shut down xbmx?");
  await view.restartDo({ notify() {} }, "cancel");
  assert.deepEqual(h.calls.at(-1), ["cancel", "xbmx"]);
});

async function readyView(options) {
  const h = dialogHarness(options);
  const view = new h.Coordinator();
  let ready;
  // The waiting and force screens poll forever; their tests set the run by hand.
  view.init({}, { focus_handle: () => ({ focus() {} }), spawn: (fn) => { if (!options?.view?.match(/wait|force/)) ready = fn({ notify() {} }); } });
  await ready;
  return { h, view };
}

test("confirm offers Restart and Shut down; only Restart starts, and without the shutdown flag", async () => {
  const { h, view } = await readyView();
  view.restartFrame = () => {};
  view.restartConfirm();
  const footer = h.footers[0];
  assert.equal(footer.primary.label, "Restart");
  assert.equal(footer.secondary.label, "Shut down");
  await footer.primary.onClick({}, { notify() {} });
  assert.deepEqual(h.calls.at(-1), ["start", "xbmx", "--json"]);
});

test("Shut down opens its own confirmation and starts nothing", async () => {
  const { h, view } = await readyView();
  view.restartFrame = () => {};
  view.restartConfirm();
  h.footers[0].secondary.onClick({}, { notify() {} });
  assert.equal(h.calls.some((c) => c[0] === "start"), false);
  assert.deepEqual(h.opened, [["restart-shutdown", "xbmx"]]);
});

test("the shut down confirmation names the power-off, ignores Enter, and starts with --shutdown", async () => {
  const { h, view } = await readyView({ view: "restart-shutdown" });
  let args;
  view.restartFrame = (...a) => { args = a; };
  view.restartShutdown();
  assert.equal(args[1], "Shut down xbmx?");
  assert.equal(args[4], undefined, "no Enter shortcut");
  const footer = h.footers[0];
  assert.equal(footer.primary.label, "Shut down");
  await footer.primary.onClick({}, { notify() {} });
  assert.deepEqual(h.calls.at(-1), ["start", "xbmx", "--json", "--shutdown"]);
  assert.equal(h.state.get("restart.machine"), "xbmx");
});

test("a second press while a start is in flight is ignored, the button shows Starting..., and a refusal re-enables it", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { h, view } = await readyView({ view: "restart-confirm", gate, startFails: true });
  let args;
  view.restartFrame = (...a) => { args = a; };
  view.restartConfirm();
  const first = h.footers.at(-1).primary;
  const cx = { notify() {} };
  const one = first.onClick({}, cx);
  const two = first.onClick({}, cx);
  assert.equal(h.calls.filter((c) => c[0] === "start").length, 1, "second press sent nothing");
  view.restartConfirm();
  const busy = h.footers.at(-1);
  assert.equal(busy.primary.label, "Starting...");
  assert.equal(busy.primary.disabled, true);
  assert.equal(busy.secondary.disabled, true);
  release();
  await Promise.all([one, two]);
  view.restartConfirm();
  const after = h.footers.at(-1);
  assert.equal(after.primary.label, "Restart");
  assert.equal(after.primary.disabled, false);
  assert.equal(after.note, "A restart is already running");
});

test("a shut down run shows shut down words on the waiting and force screens", async () => {
  const { h, view } = await readyView({ view: "restart-wait" });
  const titles = [];
  view.restartFrame = (_id, title) => { titles.push(title); };
  view.run = { id: "r", phase: "rebooting", reboot_failed: true, power_off: true, agents: {} };
  view.restartWait();
  view.run = { id: "r", phase: "winding-down", stopped: 1, total: 2, power_off: true, agents: {} };
  view.restartWait();
  view.restartForce();
  assert.equal(titles[0], "Shut down didn't happen");
  assert.equal(h.footers[1].primary.label, "Shut down now anyway");
  assert.equal(titles[2], "Shut down now anyway?");
  assert.equal(h.footers[2].primary.label, "Shut down now");
});

test("an older herdr-task on a machine refuses the shutdown flag plainly", async () => {
  const api = helpers(async () => ({ code: 2, stderr: "herdr-task: error: unrecognized arguments: --shutdown", stdout: "" }));
  await assert.rejects(api.restartCommand("start", "xbmx", "--json", "--shutdown"), { message: "xbmx cannot shut down from here yet" });
});

test("dismissing a confirm never pins a machine without a run", async () => {
  const h = chromeHarness();
  await h.restartOpen();
  h.focus("spranger");
  await h.restartOpen();
  assert.equal(h.state.get("restart.machine"), undefined);
  assert.equal(h.overlays.at(-1).props.machine, "");
});

test("completed run opens After for its pinned machine, then releases it", async () => {
  const h = chromeHarness();
  h.last({ id: "run-1", phase: "rebooting" });
  await h.restartOpen();
  h.focus("spranger");
  h.last({ id: "run-1", phase: "done" });
  let poll;
  new h.WorkspaceChrome().init({}, { spawn: (fn) => { poll = fn({ sleep: () => { throw Error("end poll"); } }); } });
  await assert.rejects(poll, /end poll/);
  assert.equal(h.overlays.at(-1).props.view, "restart-after");
  assert.equal(h.overlays.at(-1).props.machine, "xbmx");
  assert.equal(h.state.get("restart.machine"), null);
});

test("old completion cannot release a newer pinned run", async () => {
  const h = chromeHarness();
  h.last({ id: "run-2", phase: "winding-down" });
  await h.restartOpen();
  h.last({ id: "run-1", phase: "done" });
  let poll;
  new h.WorkspaceChrome().init({}, { spawn: (fn) => { poll = fn({ sleep: () => { throw Error("end poll"); } }); } });
  await assert.rejects(poll, /end poll/);
  assert.equal(h.overlays.length, 1);
  assert.equal(h.state.get("restart.machine"), "xbmx");
});

test("reopening while the pinned machine is offline keeps the waiting screen", async () => {
  const h = chromeHarness();
  h.last({ id: "run-1", phase: "rebooting" });
  await h.restartOpen();
  h.focus("spranger");
  h.fail();
  await h.restartOpen();
  assert.equal(h.overlays.at(-1).props.view, "restart-wait");
  assert.equal(h.overlays.at(-1).props.machine, "xbmx");
});

for (const screen of ["restart-wait", "restart-force", "restart-after"]) {
  test(`${screen} reads its captured machine`, async () => {
    const h = dialogHarness({ view: screen });
    const view = new h.Coordinator();
    let ready;
    view.init({}, { focus_handle: () => ({ focus() {} }), spawn: (fn) => {
      ready = fn({ notify() {}, sleep: async () => { view.gone = true; } });
    } });
    await ready;
    assert.deepEqual(h.calls, [[screen === "restart-after" ? "last" : "poll", "xbmx"]]);
  });
}

test("starting pins the captured machine and cancelling releases it", async () => {
  const h = dialogHarness();
  const view = new h.Coordinator();
  view.machine = "xbmx";
  await view.restartDo({ notify() {} }, "start");
  assert.deepEqual(h.calls, [["start", "xbmx", "--json"]]);
  assert.equal(h.state.get("restart.machine"), "xbmx");
  assert.equal(h.state.get("restart.run"), "run-1");
  await view.restartDo({ notify() {} }, "cancel");
  assert.equal(h.state.get("restart.machine"), null);
});

test("successful empty status releases a stale pin and selects the focused space", async () => {
  const h = chromeHarness();
  h.last({ id: "run-old", phase: "winding-down" });
  await h.restartOpen();
  h.focus("spranger");
  // A later finished run replaced run-old in history. The status command now reports no active run.
  h.last({});
  await h.restartOpen();
  assert.equal(h.state.get("restart.machine"), null);
  assert.equal(h.state.get("restart.run"), null);
  assert.equal(h.overlays.at(-1).props.view, "restart-confirm");
  assert.equal(h.overlays.at(-1).props.machine, "");
  assert.deepEqual(h.calls.at(-1)[2], {});
});

test("a successful start stays successful when its reply has no readable run id", async () => {
  const h = dialogHarness({ startResult: "" });
  const view = new h.Coordinator();
  view.machine = "xbmx";
  let opened = false;
  await view.restartDo({ notify() {} }, "start", () => { opened = true; });
  assert.equal(opened, true);
  assert.equal(view.error, null);
  assert.equal(h.state.get("restart.machine"), "xbmx");
});
