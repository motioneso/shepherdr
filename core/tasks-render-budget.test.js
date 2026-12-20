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

function buildStressList({ folder, slug, prefix, runningCount, queuedCount, todoCount, archivedCount, maxRunning = 10 }) {
  const tasks = [];
  let id = 1;
  for (let i = 0; i < runningCount; i++) {
    tasks.push({ id: id++, state: "running", title: `Running task ${i}`, started: 1000 + i });
  }
  for (let i = 0; i < queuedCount; i++) {
    const task = { id: id++, state: "queued", title: `Queued task ${i}` };
    if (i % 3 === 0) task.after = [1]; // waits on running task #1
    else if (i % 3 === 1) task.held = "server's memory is 92% full";
    tasks.push(task);
  }
  for (let i = 0; i < todoCount; i++) {
    tasks.push({ id: id++, state: "todo", title: `Todo task ${i}` });
  }
  for (let i = 0; i < archivedCount; i++) {
    tasks.push({ id: id++, state: "done", archived: 1000 + i, done_at: 1000 + i, title: `Archived task ${i}` });
  }
  const _active = [];
  const _archived = [];
  const _archivedById = new Map();
  const _byId = new Map();
  const _todo = [];
  let _maxIdLen = 0;
  for (const task of tasks) {
    _byId.set(task.id, task);
    const len = prefix.length + 1 + String(task.id).length;
    if (len > _maxIdLen) _maxIdLen = len;
    if (task.archived && task.state === "done") {
      _archived.push(task);
      _archivedById.set(String(task.id), task);
    } else {
      _active.push(task);
      if (task.state === "todo" && !task.archived) _todo.push(task);
    }
  }
  const _todoIndex = new Map(_todo.map((t, i) => [t, i]));
  return {
    folder,
    name: slug,
    slug,
    prefix,
    machine: null,
    config: { max_running: maxRunning },
    tasks,
    _active,
    _archived,
    _archivedById,
    _byId,
    _todoSeq: _todo,
    _todoIndex,
    _maxIdLen,
  };
}

describe("Tasks panel render budget with many queued tasks", () => {
  afterEach(() => {
    mockTerminals = [];
    mockSpaces = [];
    mockMachines = [];
    sharedState = {};
    lastOpenedThread = null;
    terminalsReadCount = 0;
  });

  test("caches runningCount once per list per render and stays well inside the 50ms budget across 1,000+ tasks and 80 queued rows", async () => {
    const { default: Tasks } = await import("../mods/tasks/main.js");
    const big = buildStressList({
      folder: "/work/ranger",
      slug: "ranger",
      prefix: "RG",
      runningCount: 10,
      queuedCount: 80,
      todoCount: 150,
      archivedCount: 700,
      maxRunning: 10,
    });
    const other = buildStressList({
      folder: "/work/general",
      slug: "general",
      prefix: "GENE",
      runningCount: 2,
      queuedCount: 20,
      todoCount: 40,
      archivedCount: 200,
      maxRunning: 10,
    });

    mockSpaces = [
      { id: "sp-ranger", name: "Ranger", folder: "/work/ranger", machine: null, active: true },
      { id: "sp-general", name: "general", folder: "/work/general", machine: null, active: false },
    ];
    mockMachines = [{ name: null, layout: "ready" }];
    mockTerminals = [
      ...Array.from({ length: 10 }, (_, i) => ({
        address: `t-rg-${i}`,
        state: "live",
        status: "working",
        labels: { "herdr.task": `ranger#${i + 1}` },
      })),
      ...Array.from({ length: 2 }, (_, i) => ({
        address: `t-gn-${i}`,
        state: "live",
        status: "working",
        labels: { "herdr.task": `general#${i + 1}` },
      })),
    ];
    sharedState = {};
    lastOpenedThread = null;

    const panel = new Tasks();
    panel.lists = [big, other];
    panel.ready = true;
    panel.error = null;
    panel.shutKeys = new Set();
    panel.openKeys = new Set();
    panel.allDone = new Set();
    panel.pageLimits = new Map();
    panel.filter = "all";
    panel.allSpaces = false;
    panel.spaceFilter = new Set();
    panel.asks = new Map();
    panel.reading = new Set();
    panel.prefixes = new Map();
    panel.query = FakeInputState.new();
    panel.addTitle = FakeInputState.new();
    panel.addDesc = FakeInputState.new();
    panel.listFocus = { focus() {} };
    panel.archivedOpen = false;
    panel.adding = false;
    panel.width = 480;

    // Spy on list.tasks.filter and panel.live to prove queueReason never rescans list.tasks per queued row
    let taskFilterCalls = 0;
    const origFilter = big.tasks.filter.bind(big.tasks);
    big.tasks.filter = (...args) => {
      taskFilterCalls++;
      return origFilter(...args);
    };
    let liveCalls = 0;
    const origLive = panel.live.bind(panel);
    panel.live = (list, task) => {
      liveCalls++;
      return origLive(list, task);
    };
    let rowCalls = 0;
    const origRow = panel.row.bind(panel);
    panel.row = (...args) => {
      rowCalls++;
      return origRow(...args);
    };

    const fakeCx = {
      notify() {},
      spawn() {},
      timer: { after() {}, every() {} },
    };

    // Warm up once, then measure single-space render (80 queued tasks in Ranger, 940 total tasks in Ranger)
    panel.render(fakeCx);
    taskFilterCalls = 0;
    liveCalls = 0;
    rowCalls = 0;
    terminalsReadCount = 0;

    panel.render(fakeCx);

    // list.tasks.filter must NOT be called at all during render (previously called 2x per queued row = 60+ full scans!)
    expect(taskFilterCalls).toBe(0);
    // terminals() read at most once per full render
    expect(terminalsReadCount).toBeLessThanOrEqual(1);
    // live() is called at most once per running task in place() (runningCount uses liveMap directly),
    // NOT 10 * 30 = 300+ times across queued rows!
    expect(liveCalls).toBeLessThanOrEqual(25);
    // Best of 5 post-warmup draws filters out transient GC/load spikes while enforcing the 50ms budget
    const bestOf = (n, fn) => Math.min(...Array.from({ length: n }, () => { const s = performance.now(); fn(); return performance.now() - s; }));
    expect(bestOf(5, () => panel.render(fakeCx))).toBeLessThan(50);

    // Verify queueReason produces exact reasons for all 3 queued kinds
    panel.frame = { at: Date.now() };
    expect(panel.queueReason(big, big.tasks[10])).toBe("after RG-1");
    expect(panel.queueReason(big, big.tasks[11])).toBe("Waits: 10 tasks are running here");
    expect(panel.queueReason(other, other.tasks[3])).toBe("Waits: server's memory is 92% full");
    expect(panel.queueReason(other, other.tasks[4])).toBe("Starts soon");
    panel.frame = null;

    // Verify target(p) computes queued note lazily on click (0 queueReason calls during target(),
    // 1 on click) and resolves liveMap/terminals() at most once outside render().
    let qrCalls = 0;
    const origQR = panel.queueReason.bind(panel);
    panel.queueReason = (...args) => { qrCalls++; return origQR(...args); };
    const queuedPlacement = panel.place(big, big.tasks[10]);
    qrCalls = 0;
    terminalsReadCount = 0;
    const openFn = panel.target(queuedPlacement);
    expect(typeof openFn).toBe("function");
    expect(qrCalls).toBe(0);
    openFn();
    expect(qrCalls).toBe(1);
    expect(terminalsReadCount).toBeLessThanOrEqual(1);
    expect(lastOpenedThread?.note).toBe("After RG-1");
    panel.queueReason = origQR;

    // Now switch to All mode across all 1,202 tasks (100 queued tasks across both spaces) and verify budget
    panel.allSpaces = true;
    panel.render(fakeCx);
    taskFilterCalls = 0;
    liveCalls = 0;
    rowCalls = 0;
    terminalsReadCount = 0;

    panel.render(fakeCx);

    expect(taskFilterCalls).toBe(0);
    expect(terminalsReadCount).toBeLessThanOrEqual(1);
    // 12 running tasks across both spaces -> at most 12 live() calls in place() (runningCount uses liveMap directly)
    expect(liveCalls).toBeLessThanOrEqual(30);
    // Bounded rendering in All mode: 12 running + 12 queued + 12 todo = 36 rows max
    expect(rowCalls).toBeLessThanOrEqual(40);
    expect(bestOf(5, () => panel.render(fakeCx))).toBeLessThan(50);
  });
});

describe("All mode grouping switch", () => {
  test("flips between status and space through the kept setting", async () => {
    const { default: Tasks } = await import("../mods/tasks/main.js");
    const panel = new Tasks();
    const t = { background: "#111", hover: "#222", muted: "#999", foreground: "#eee" };

    panel.groupChip("space", t);
    expect(chipText).toBe("By space");
    clicked({}, { notify() {} });
    expect(sharedState["tasks.groupby"]).toBe("status");

    panel.groupChip("status", t);
    expect(chipText).toBe("By status");
    clicked({}, { notify() {} });
    expect(sharedState["tasks.groupby"]).toBe("space");

    panel.groupChip("machine-space", t);
    expect(chipText).toBe("By machine");
    clicked({}, { notify() {} });
    expect(sharedState["tasks.groupby"]).toBe("status");
  });
});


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

  test("a held task's card is listed, marked on hold", async () => {
    const { default: Tasks } = await import("../mods/tasks/main.js");
    mockSpaces = [{ id: "sp-general", name: "general", folder: "/work/general", machine: null, active: true }];
    mockMachines = [{ name: null, layout: "ready" }];
    mockTerminals = [{ address: "tw1", state: "live", status: "working", labels: { "herdr.task": "general#5", "herdr.hold": "1" } }];
    sharedState = { "inbox.asks": [{ id: "tw1.1797480000.101", terminal: "tw1" }] };
    const panel = panelOf(Tasks);
    const needs = [], subs = [];
    const needRow = panel.needRow.bind(panel), line = panel.line.bind(panel);
    panel.needRow = (x, t) => { needs.push(x); return needRow(x, t); };
    panel.line = (id, p, t) => { if (id.startsWith("need-")) subs.push(p.sub); return line(id, p, t); };
    panel.render(cx);
    expect(needs.filter((x) => x.kind === "ask").map((x) => [x.id, x.held])).toEqual([["tw1.1797480000.101", true]]);
    expect(subs.some((s) => String(s).startsWith("On hold"))).toBe(true);
  });

  test("clicking a card's row opens its agent's chat at that card", async () => {
    const { default: Tasks } = await import("../mods/tasks/main.js");
    mockSpaces = [{ id: "sp-general", name: "general", folder: "/work/general", machine: null, active: true }];
    mockMachines = [{ name: null, layout: "ready" }];
    mockTerminals = [{ address: "tw1", state: "live", status: "working", labels: { "herdr.task": "general#5" } }];
    sharedState = { "inbox.asks": [{ id: "tw1.1797480000.101", terminal: "tw1" }, { id: "tw1.1797480060.102", terminal: "tw1" }] };
    lastOpenedThread = null;
    const panel = panelOf(Tasks);
    const go = new Map();
    const line = panel.line.bind(panel);
    panel.line = (id, p, t) => { if (id.startsWith("need-")) go.set(id, p.go); return line(id, p, t); };
    panel.render(cx);
    go.get("need-ask:tw1.1797480060.102")();
    // the request names the card clicked, the second of its agent's two
    expect(sharedState["chat.jumpreq"]).toMatchObject({ terminal: "tw1", ask: "tw1.1797480060.102" });
    expect(Date.now() - sharedState["chat.jumpreq"].at).toBeLessThan(5000);
    // and the agent's chat opens, as before
    expect(lastOpenedThread?.terminal).toBe("tw1");
  });

  test("an item that is no card still keeps to the space in view", async () => {
    const { shownNeeds } = await import("./needs.js");
    const list = [{ kind: "ask", here: false }, { kind: "check", here: false }, { kind: "check", here: true }];
    expect(shownNeeds(list, { isCard: (x) => x.kind === "ask", inScope: (x) => x.here })).toEqual([list[0], list[2]]);
  });
});
