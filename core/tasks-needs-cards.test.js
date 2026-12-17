import { afterEach, describe, expect, mock, test } from "bun:test";

// Lightweight GPUI builder stub so the real mods/tasks/main.js Tasks view can run its full
// render(cx) / draw(cx) pipeline inside Bun tests without a window.
function makeEl() {
  const proxy = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "then") return undefined;
        if (prop === "on_click") return (fn) => { clicked = fn; return proxy; };
        if (prop === "child") return (c) => { if (typeof c === "string") chipText = c; return proxy; };
        if (prop === "when") {
          return (cond, fn) => {
            if (cond && typeof fn === "function") fn(proxy);
            return proxy;
          };
        }
        return () => proxy;
      },
    },
  );
  return proxy;
}

class FakeView {}
class FakeInputState {
  static new() { return new FakeInputState(); }
  value() { return ""; }
  set_value() {}
  on() {}
  focus() {}
  set_auto_grow() {}
}

let mockTerminals = [];
let mockSpaces = [];
let mockMachines = [];
// The person's layout (ben/layouts/shepherdr-here.json): a task thread view and the retired Inbox panel.
let mockLayout = { id: "root", children: [{ id: "tasks-thread" }, { id: "inbox", type: "block", content: { mod: "inbox" } }] };
let sharedState = {};
let lastOpenedThread = null;
let terminalsReadCount = 0;
let clicked = null;
let chipText = null;

mock.module("gpui-kit", () => ({
  View: FakeView,
  div: () => makeEl(),
  svg: () => makeEl(),
}));

mock.module("gpui-base", () => ({
  v_flex: () => makeEl(),
  h_flex: () => makeEl(),
  InputState: FakeInputState,
  Input: { new: () => makeEl() },
  TextareaState: FakeInputState,
  Textarea: { new: () => makeEl() },
}));

mock.module("herdr", () => ({
  machines: () => mockMachines,
  agents: () => [],
  panes: () => [],
  terminals: () => { terminalsReadCount++; return mockTerminals; },
  spaces: () => mockSpaces,
  exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  hc: async () => ({ code: 0, stdout: "", stderr: "" }),
  readTextFile: async () => null,
  writeTextFile: async () => {},
  watchFolder: () => new Promise(() => {}),
  appHome: () => "/work/herdr-app",
  home: () => "/work",
  run: () => {},
  settings: () => ({}),
  notify: () => {},
  focused: () => true,
  playSound: () => {},
  theme: () => ({
    background: "#111", surface: "#222", border: "#333", foreground: "#eee",
    muted: "#999", dim: "#777", hover: "#2a2a2a", selected: "#333",
    accent: "#48f", accent_foreground: "#fff", input: "#333",
  }),
  nextCommand: () => new Promise(() => {}),
  shared: (k) => sharedState[k],
  setShared: (k, v) => {
    sharedState[k] = v;
    if (k === "tasks.thread") lastOpenedThread = v;
  },
  openOverlay: () => {},
  layout: () => mockLayout,
}));


// A list as the panel keeps it (load()): one running task, GENE-5, and one to do.
function generalList() {
  const tasks = [
    { id: 5, state: "running", title: "Fix the mixer", started: 1000 },
    { id: 6, state: "todo", title: "Paint the shed" },
  ];
  return { folder: "/work/general", name: "general", slug: "general", prefix: "GENE", machine: null, config: {}, tasks,
    _active: tasks, _archived: [], _archivedById: new Map(), _byId: new Map(tasks.map((t) => [t.id, t])),
    _todoSeq: [tasks[1]], _todoIndex: new Map([[tasks[1], 0]]), _maxIdLen: 6 };
}

function panelOf(Tasks) {
  const panel = new Tasks();
  Object.assign(panel, { lists: [generalList()], ready: true, error: null, shutKeys: new Set(), openKeys: new Set(),
    allDone: new Set(), pageLimits: new Map(), filter: "all", allSpaces: false, spaceFilter: new Set(), asks: new Map(),
    reading: new Set(), prefixes: new Map(), query: FakeInputState.new(), addTitle: FakeInputState.new(),
    addDesc: FakeInputState.new(), listFocus: { focus() {} }, archivedOpen: false, adding: false, width: 480 });
  return panel;
}

const cx = { notify() {}, spawn() {}, timer: { after() {}, every() {} } };

describe("Needs you lists every waiting question card", () => {
  afterEach(() => { mockTerminals = []; mockSpaces = []; sharedState = {}; });

  test("3 cards from 2 agents, one Working, a coordinator in another space, beside an Inbox panel", async () => {
    const { default: Tasks } = await import("../mods/tasks/main.js");
    mockSpaces = [
      { id: "sp-general", name: "general", folder: "/work/general", machine: null, active: true },
      { id: "sp-other", name: "Ranger", folder: "/work/ranger", machine: null, active: false },
    ];
    mockMachines = [{ name: null, layout: "ready" }];
    mockTerminals = [
      // GENE-5's worker goes on working while its two questions wait
      { address: "tw1", state: "live", status: "working", labels: { "herdr.task": "general#5" } },
      // another space's coordinator, done with its turn, its question waiting
      { address: "tc2", state: "live", status: "done", labels: { "herdr.role": "coordinator", "herdr.coordinator.space": "sp-other" } },
    ];
    sharedState = { "inbox.asks": [
      { id: "tw1.1797480000.101", terminal: "tw1" },
      { id: "tw1.1797480060.102", terminal: "tw1" },
      { id: "tc2.1797480120.103", terminal: "tc2" },
    ] };
    const panel = panelOf(Tasks);
    const needs = [], rows = [];
    const needRow = panel.needRow.bind(panel), row = panel.row.bind(panel);
    panel.needRow = (x, t) => { needs.push(x); return needRow(x, t); };
    panel.row = (p, ...rest) => { rows.push(p.task.id); return row(p, ...rest); };
    panel.render(cx);
    // one row per card, the other space's coordinator's too
    expect(needs.filter((x) => x.kind === "ask").map((x) => x.id).sort()).toEqual(["tc2.1797480120.103", "tw1.1797480000.101", "tw1.1797480060.102"]);
    // the Working task shows as its cards in Needs you, not again under Working
    expect(rows).not.toContain(5);
    expect(rows).toContain(6);
  });

  test("a card answered or dismissed leaves Needs you, and the task goes back to Working", async () => {
    const { default: Tasks } = await import("../mods/tasks/main.js");
    mockSpaces = [{ id: "sp-general", name: "general", folder: "/work/general", machine: null, active: true }];
    mockMachines = [{ name: null, layout: "ready" }];
    mockTerminals = [{ address: "tw1", state: "live", status: "working", labels: { "herdr.task": "general#5" } }];
    sharedState = { "inbox.asks": [] };
    const panel = panelOf(Tasks);
    const needs = [], rows = [];
    const needRow = panel.needRow.bind(panel), row = panel.row.bind(panel);
    panel.needRow = (x, t) => { needs.push(x); return needRow(x, t); };
    panel.row = (p, ...rest) => { rows.push(p.task.id); return row(p, ...rest); };
    panel.render(cx);
    expect(needs.filter((x) => x.kind === "ask")).toEqual([]);
    expect(rows).toContain(5);
  });

  test("an item that is no card still keeps to the space in view", async () => {
    const { shownNeeds } = await import("./needs.js");
    const list = [{ kind: "ask", here: false }, { kind: "check", here: false }, { kind: "check", here: true }];
    expect(shownNeeds(list, { isCard: (x) => x.kind === "ask", inScope: (x) => x.here })).toEqual([list[0], list[2]]);
  });
});
