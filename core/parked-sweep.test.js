// The parked sweep (lib/parked.js) with every herdr call faked: nothing here reaches a window or a core.
// The stop cases are GENE-18's: the saved layouts and labels from the two times every agent ended.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../lib/parked.js", import.meta.url), "utf8")
  .replace(/^import[\s\S]*?;\n/gm, "").replace(/^export /gm, "");

function sweeper({ panes = [], terminals = [], machines = [{ name: null, layout: "ready" }] } = {}) {
  const w = { panes, terminals, machines, kills: [], windowKills: [], toasts: [], logged: [], keeps: [] };
  const deps = {
    focused: () => null, shared: () => ({}), machines: () => w.machines, spaces: () => [],
    panes: () => w.panes, terminals: () => w.terminals, appHome: () => "/nonexistent",
    run: (name, args) => { if (name === "terminal.kill") w.windowKills.push(args.terminal); return null; },
    notify: (n) => { w.toasts.push(n.title); return null; },
    exec: async (_cmd, args) => { if (String(args?.[1] ?? "").includes("printf")) w.logged.push(args[4]); return { code: 0, stdout: "" }; },
    hc: async (args) => {
      if (args[0] === "kill") {
        w.kills.push(args[1]);
        const k = w.terminals.find((t) => t.address === args[1]);
        if (k) k.state = "finished";
      }
      if (args[0] === "keep") w.keeps.push(args[1]);
      return { code: 0, stdout: JSON.stringify({ keep: false }) };
    },
    console: { ...console, error: () => {} },
  };
  const api = new Function(...Object.keys(deps), `${source}\nreturn { sweep, chatForms, KILL_LIMIT, KILL_WINDOW };`)(...Object.values(deps));
  return { w, ...api };
}

const agent = (address, chat, more = {}) => ({ address, state: "live", labels: { "herdr.chat": chat, ...more.labels }, parent: more.parent ?? null });
const coord = (address, chat) => agent(address, chat, { labels: { "herdr.role": "coordinator" } });
const chatPane = (pane, tab = "tb1") => ({ pane, terminal: null, mod: "chat", tab });
const rawPane = (pane, terminal, tab = "tb1") => ({ pane, terminal, tab });
const ticks = (s, n, at = 0) => { for (let i = 0; i < n; i++) s.sweep(at + i * 5000); };

test("stop 1: a window switching to this layout ends nobody whose chat it never saw", () => {
  // 09:51: Ranger's Coordinator showed in chat pane p85f9bd, but its label named an older pane;
  // Moss's label was in the Mac's naming. The old sweep ended both 38 s after the layout switch.
  const s = sweeper({
    panes: [chatPane("p85f9bd0b"), chatPane("p69774ed0")],
    terminals: [coord("t26s", "p0f7139e6"), coord("t6n", "xbmx-1/p0000aaaa")],
  });
  ticks(s, 6);
  assert.deepEqual(s.w.kills, []);
  assert.deepEqual(s.w.windowKills, []);
});

test("stop 2: a Coordinator whose own pane goes, labelled from the Mac, keeps running", () => {
  // 11:45: general's Coordinator t27z had its own terminal pane and a Mac-written label. The pane
  // went and the tab came back as the Mac's chat block p0cb783; the server window ended it.
  const s = sweeper({ panes: [rawPane("p616f07cd", "t27z")], terminals: [coord("t27z", "xbmx-1/p0cb7838d")] });
  ticks(s, 3);
  s.w.panes = [chatPane("p0cb7838d")];
  ticks(s, 6, 15000);
  assert.deepEqual(s.w.kills, []);
});

test("a label in the Mac's naming finds its chat pane in the server's own window", () => {
  const s = sweeper({ panes: [chatPane("p0cb7838d")], terminals: [agent("t300", "xbmx-1/p0cb7838d")] });
  assert.deepEqual(s.chatForms("t300", "xbmx-1/p0cb7838d"), ["xbmx-1/p0cb7838d", "p0cb7838d"]);
  assert.deepEqual(s.chatForms("xbmx-1/t300", "p0cb7838d"), ["p0cb7838d", "xbmx-1/p0cb7838d"]);
  ticks(s, 1);
  s.w.panes = [];
  ticks(s, 3, 5000);
  assert.deepEqual(s.w.kills, ["t300"], "seen through the stripped form, then closed: it ends");
});

test("an agent whose chat tab the person closes still ends, through the core's kill", () => {
  const s = sweeper({ panes: [chatPane("p1")], terminals: [agent("t301", "p1")] });
  ticks(s, 2);
  assert.deepEqual(s.w.kills, []);
  s.w.panes = [];
  s.sweep(10000);
  assert.deepEqual(s.w.kills, [], "missing once is not enough");
  s.sweep(15000);
  assert.deepEqual(s.w.kills, ["t301"]);
  assert.deepEqual(s.w.windowKills, [], "never the window's terminal.kill, which ends every sub-agent too");
  assert.equal(s.w.logged.length, 1);
});

test("a Coordinator or an agent with live sub-agents never ends here, and says so", () => {
  const s = sweeper({
    panes: [chatPane("p1"), chatPane("p2")],
    terminals: [coord("t310", "p1"), agent("t311", "p2"), { address: "t312", state: "live", labels: {}, parent: "t311" }],
  });
  ticks(s, 2);
  s.w.panes = [];
  ticks(s, 4, 10000);
  assert.deepEqual(s.w.kills, []);
  assert.equal(s.w.toasts.length, 2);
  assert.equal(s.w.logged.length, 2);
});

test("past the limit in a minute it stops ending agents, toasts once, then ends again later", () => {
  const n = 5;
  const s = sweeper({
    panes: Array.from({ length: n }, (_, i) => chatPane(`p${i}`)),
    terminals: Array.from({ length: n }, (_, i) => agent(`t32${i}`, `p${i}`)),
  });
  ticks(s, 2);
  s.w.panes = [];
  ticks(s, 2, 10000);
  assert.equal(s.w.kills.length, s.KILL_LIMIT);
  assert.deepEqual(s.w.toasts, ["Stopped ending agents"]);
  assert.equal(s.w.logged.length, n, "every end and every refusal is logged");
  // The refused ones were seen go: they are not ended later by surprise.
  ticks(s, 4, 10000 + s.KILL_WINDOW);
  assert.equal(s.w.kills.length, s.KILL_LIMIT);
});

test("Coordinators with no chat link (restarted by hand) are left alone", () => {
  const s = sweeper({ panes: [], terminals: ["t29y", "t29z", "t2b0"].map((a) => ({ address: a, state: "live", labels: { "herdr.role": "coordinator" } })) });
  ticks(s, 6);
  assert.deepEqual(s.w.kills, []);
  assert.deepEqual(s.w.toasts, []);
});

test("an agent with its own pane is never judged by its chat label", () => {
  const s = sweeper({ panes: [chatPane("p1"), rawPane("p2", "t330")], terminals: [agent("t330", "p1")] });
  ticks(s, 2);
  s.w.panes = [];
  ticks(s, 4, 10000);
  assert.deepEqual(s.w.kills, [], "its pane went with it (the window ends a pane's terminal), so nothing here");
});

test("a machine whose layout has not loaded is never judged", () => {
  const s = sweeper({ machines: [{ name: null, layout: "ready" }, { name: "vm", layout: "loading" }], panes: [chatPane("vm/p1")], terminals: [agent("vm/t340", "p1")] });
  ticks(s, 2);
  s.w.panes = [];
  ticks(s, 4, 10000);
  assert.deepEqual(s.w.kills, []);
});

test("pane-chat's End agent uses the core's kill, never the window's", () => {
  const src = readFileSync(new URL("../mods/pane-chat/main.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /run\("terminal\.kill"/);
});
