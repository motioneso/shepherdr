import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { words } from "./asks.js";

// Lightweight GPUI builder stub that records element ids, click handlers, and leaf text
// so real Herdr mods can run their full render(cx) / draw(cx) pipeline inside Bun tests.
let nodesById = new Map();
let elementCount = 0;
let scrollCalls = [];
let timers = [];
let vlistRange = null;
let textViewIds = [];

function chain() { return this; }
const elProto = new Proxy(
  {},
  {
    get(_target, prop) {
      if (prop === "then") return undefined;
      if (typeof prop === "string") FakeEl.prototype[prop] = chain;
      return chain;
    },
  },
);

class FakeEl {
  constructor() {
    this._node = { id: null, onClick: null, texts: [], children: [] };
  }
  id(id) {
    this._node.id = id;
    nodesById.set(id, this._node);
    return this;
  }
  on_click(fn) {
    this._node.onClick = fn;
    return this;
  }
  child(c) {
    if (typeof c === "string" || typeof c === "number") this._node.texts.push(String(c));
    else if (c?._node) this._node.children.push(c._node);
    return this;
  }
  children(arr) {
    if (Array.isArray(arr)) for (const c of arr) this.child(c);
    return this;
  }
  when(cond, fn) {
    if (cond && typeof fn === "function") fn(this);
    return this;
  }
}
const collectTexts = (node) => (node ? [...node.texts, ...node.children.flatMap(collectTexts)] : []);
Object.setPrototypeOf(FakeEl.prototype, elProto);

function makeEl() {
  elementCount++;
  return new FakeEl();
}

class FakeView {}
class FakeInputState {
  static new(opts = {}) { return new FakeInputState(opts.value ?? ""); }
  constructor(v = "") { this._v = v; this._listeners = {}; }
  value() { return this._v; }
  set_value(v) { this._v = v; }
  on(ev, fn) { this._listeners[ev] = fn; }
  focus() {}
  release() {}
  set_rows() {}
  set_auto_grow() {}
  set_masked() {}
  set_selected_range() {}
}
class FakeScrollHandle {
  static new() { return new FakeScrollHandle(); }
  scroll_to_item(index, align) { scrollCalls.push({ kind: "item", index, align }); }
  scroll_to_bottom() { scrollCalls.push({ kind: "bottom" }); }
  release() {}
}

const readCounts = {};
const bump = (k) => { readCounts[k] = (readCounts[k] ?? 0) + 1; };
const resetReadCounts = () => {
  for (const k of Object.keys(readCounts)) delete readCounts[k];
  nodesById = new Map();
  elementCount = 0;
};

const defaultLayout = () => ({
  id: "root",
  children: [
    { id: "sidebar", size: { px: 260 } },
    {
      id: "panel",
      children: [
        {
          id: "panel-body",
          active: "tasks",
          children: [
            {
              id: "tasks",
              children: [
                { id: "tasks-list" },
                {
                  id: "tasks-thread",
                  children: [
                    {
                      id: "tasks-thread-body",
                      active: "tasks-thread-changes",
                      children: [
                        { id: "tasks-thread-files" },
                        { id: "tasks-thread-changes" },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  ],
});

let state = {
  agents: [],
  terminals: [],
  panes: [],
  spaces: [],
  machines: [],
  layout: defaultLayout(),
  shared: {},
  props: {},
  settings: { dark: true, zoom: 1, font_family: "JetBrains Mono" },
  focused: { space: "sp-0", tab: "tb-0", pane: "p-0" },
  window: { active: true, platform: "linux", buttons: false },
};

const fakeCx = {
  notify() {},
  stop_propagation() {},
  spawn() {},
  focus_handle: () => ({ focus() {} }),
  bind_keys() {},
  timer: { after(ms, fn) { timers.push({ ms, fn }); }, every() {} },
};

const bestOf = (n, fn) => Math.min(...Array.from({ length: n }, () => {
  const t0 = performance.now();
  fn();
  return performance.now() - t0;
}));

let Artifacts, Chat, Conversation, Jump, Spaces, Tabs, Changes, Files;

beforeAll(async () => {
  if (!globalThis.localStorage) {
    globalThis.localStorage = {
      _m: new Map(),
      getItem(k) { return this._m.get(k) ?? null; },
      setItem(k, v) { this._m.set(k, String(v)); },
    };
  }

  mock.module("gpui-kit", () => ({
    View: FakeView,
    div: () => makeEl(),
    svg: () => makeEl(),
    image: () => makeEl(),
  }));

  mock.module("gpui-base", () => ({
    v_flex: () => makeEl(),
    h_flex: () => makeEl(),
    InputState: FakeInputState,
    Input: { new: () => makeEl() },
    TextareaState: FakeInputState,
    Textarea: { new: () => makeEl() },
    EditorState: FakeInputState,
    Editor: { new: () => makeEl() },
    VirtualListScrollHandle: FakeScrollHandle,
    v_virtual_list: (_id, len, _sizes, keyFn, renderRange) => {
      const start = vlistRange ? Math.max(0, Math.min(len, vlistRange.start)) : 0;
      const end = vlistRange ? Math.max(start, Math.min(len, vlistRange.end)) : Math.min(len, 12);
      for (let i = start; i < end; i++) keyFn(i);
      if (end > start) renderRange({ start, end });
      return makeEl();
    },
    Scrollbar: { vertical: () => makeEl() },
    Popup: { new: () => makeEl() },
    TextView: { markdown: (id) => { textViewIds.push(id); return makeEl(); } },
  }));

  mock.module("herdr", () => ({
    agents: () => { bump("agents"); return state.agents; },
    terminals: () => { bump("terminals"); return state.terminals; },
    panes: () => { bump("panes"); return state.panes; },
    spaces: () => { bump("spaces"); return state.spaces; },
    machines: () => { bump("machines"); return state.machines; },
    layout: () => { bump("layout"); return state.layout; },
    layouts: () => ["shepherdr"],
    shared: (k) => { bump("shared"); return state.shared[k]; },
    setShared: (k, v) => { state.shared[k] = v; },
    settings: () => { bump("settings"); return state.settings; },
    home: () => { bump("home"); return "/work"; },
    appHome: () => { bump("appHome"); return "/work/herdr-app"; },
    props: () => state.props,
    focused: () => { bump("focused"); return state.focused; },
    window: () => { bump("window"); return state.window; },
    theme: () => ({
      background: "#111", surface: "#222", border: "#333", foreground: "#eee",
      muted: "#999", dim: "#777", hover: "#2a2a2a", selected: "#333",
      accent: "#48f", accent_foreground: "#fff", input: "#333", popover: "#181818",
      chrome: "#161616", raised: "#252525", solid: "#eee", solid_foreground: "#111",
      blocked: "#f55", working: "#fa0", done: "#4c8", ansi1: "#e55", ansi2: "#4c8",
      ansi3: "#fa0", ansi4: "#48f", ansi5: "#a6f", ansi6: "#2aa",
    }),
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    readTextFile: async () => null,
    writeTextFile: async () => {},
    watchFolder: () => new Promise(() => {}),
    run: () => {},
    notify: () => {},
    playSound: () => {},
    nextCommand: () => new Promise(() => {}),
    openOverlay: () => {},
    closeOverlay: () => {},
    keys: () => [],
    commands: () => [],
    knownAgents: async () => [],
    updates: () => ({ app: { ready: false } }),
    placement: () => ({ hovered: false }),
  }));

  ({ default: Artifacts } = await import("../mods/artifacts/main.js"));
  ({ default: Chat } = await import("../mods/chat/main.js"));
  ({ Conversation } = await import("../core/chat-log.js"));
  ({ default: Jump } = await import("../mods/jump/main.js"));
  ({ default: Spaces } = await import("../mods/spaces-chat/main.js"));
  ({ default: Tabs } = await import("../mods/tabs-tasks/main.js"));
  ({ default: Changes } = await import("../mods/task-changes/main.js"));
  ({ default: Files } = await import("../mods/task-files/main.js"));
});

afterEach(() => {
  state = {
    agents: [],
    terminals: [],
    panes: [],
    spaces: [],
    machines: [],
    layout: defaultLayout(),
    shared: {},
    props: {},
    settings: { dark: true, zoom: 1, font_family: "JetBrains Mono" },
    focused: { space: "sp-0", tab: "tb-0", pane: "p-0" },
    window: { active: true, platform: "linux", buttons: false },
  };
  resetReadCounts();
  scrollCalls = [];
  timers = [];
  vlistRange = null;
});

describe("Artifacts panel render budget (1,200+ items)", () => {
  test("indexes publisher lookup once per render, caps All mode with Show more, and stays under 50ms", () => {
    state.spaces = [{ id: "sp-0", active: true, folder: "/work/general", tabs: [{ id: "tb-0" }] }];
    state.panes = [{ pane: "p-0", tab: "tb-0", terminal: "t0", cwd: "/work/general", focused: true, mod: "chat" }];
    state.agents = Array.from({ length: 80 }, (_, i) => ({
      address: `t${i}`,
      status: "working",
      program: { name: i % 2 ? "Claude Code" : "Antigravity" },
    }));
    // Spy on state.agents.find to prove detail() / found() never linearly scan agents() during render.
    let agentFindCalls = 0;
    const origFind = state.agents.find.bind(state.agents);
    state.agents.find = (...args) => { agentFindCalls++; return origFind(...args); };
    state.shared = { "artifacts.view": { mod: "art-item-0" } };

    const panel = new Artifacts();
    panel.ctx = { space: "sp-0", machine: null, cwd: "/work/general" };
    panel.whereKey = JSON.stringify(panel.ctx);
    panel.store = { folder: "/work/general", name: "general", path: "/work/.herdr/artifacts/general.json", machine: null };
    panel.all = true;
    panel.error = null;
    panel.opening = null;
    panel.frame = null;
    panel.pageLimit = null;
    panel.lastQuery = "";
    panel.query = FakeInputState.new("");
    panel.listFocus = { focus() {} };
    panel.items = Array.from({ length: 1200 }, (_, i) => ({
      id: `item-${i}`,
      title: `Proof Report ${i}`,
      version: (i % 5) + 1,
      publisher: `t${i % 80}`,
      at: Date.now() - i * 60000,
      folder: `/work/proj-${i % 30}`,
      task: `GENE-${i}`,
    }));

    let rowCalls = 0;
    let frameSeenInRow = false;
    let sampleDetail = "";
    const origRow = panel.row.bind(panel);
    panel.row = (a, t) => {
      rowCalls++;
      if (panel.frame?.agentNames instanceof Map) frameSeenInRow = true;
      if (rowCalls === 2) sampleDetail = panel.detail(a);
      return origRow(a, t);
    };

    // Warm up then measure a single render in All mode.
    panel.render(fakeCx);
    resetReadCounts();
    rowCalls = 0;
    agentFindCalls = 0;
    frameSeenInRow = false;

    panel.render(fakeCx);

    expect(frameSeenInRow).toBe(true);
    expect(panel.frame).toBeNull();
    expect(sampleDetail).toContain("Claude Code");
    expect(agentFindCalls).toBe(0);
    expect(readCounts.agents).toBe(1);
    expect(readCounts.spaces).toBe(1);
    expect(readCounts.panes).toBe(1);
    expect(readCounts.shared).toBe(1);
    expect(readCounts.home).toBe(1);
    // Capped at ALL_ROWS_SHOWN = 20 with Show more button.
    expect(rowCalls).toBe(20);
    const more = nodesById.get("art-more");
    expect(more).toBeDefined();
    expect(more.texts[0]).toBe("Show 20 more (1180 left)");
    expect(bestOf(5, () => panel.render(fakeCx))).toBeLessThan(50);

    // Clicking "Show more" incrementally grows by 20 rows.
    more.onClick({}, fakeCx);
    rowCalls = 0;
    panel.render(fakeCx);
    expect(rowCalls).toBe(40);

    // Searching still finds items past the cap (item #1155) and resets the page limit.
    panel.query.set_value("1155");
    resetReadCounts();
    rowCalls = 0;
    agentFindCalls = 0;
    panel.render(fakeCx);
    expect(rowCalls).toBe(1);
    expect(agentFindCalls).toBe(0);
    expect(readCounts.agents).toBe(1);
    expect(readCounts.home).toBe(1);
    expect(readCounts.shared).toBe(1);
    expect(panel.pageLimit).toBeNull();
    expect(nodesById.get("art-less")).toBeUndefined();

    // Shrinking items <= baseCap while expanded also hides "Show less".
    panel.query.set_value("");
    panel.pageLimit = 40;
    const allItems = panel.items;
    panel.items = allItems.slice(0, 10);
    resetReadCounts();
    panel.render(fakeCx);
    expect(nodesById.get("art-less")).toBeUndefined();
    panel.items = allItems;
    panel.pageLimit = null;

    // Broad search matching > 20 items stays capped and fast.
    panel.query.set_value("proof");
    resetReadCounts();
    rowCalls = 0;
    panel.render(fakeCx);
    expect(rowCalls).toBe(20);
    expect(bestOf(5, () => panel.render(fakeCx))).toBeLessThan(50);
  });
});

describe("Jump switcher render budget (1,000 tasks + 1,000 artifacts)", () => {
  test("reads host lists once per render with O(1) indexed lookups and stays under 50ms", () => {
    state.machines = [{ name: "vm1", layout: "ready" }];
    state.spaces = Array.from({ length: 60 }, (_, i) => ({
      id: i < 30 ? `sp-${i}` : `vm1/sp-${i}`,
      machine: i < 30 ? null : "vm1",
      name: `Space ${i}`,
      named: true,
      folder: `/work/proj-${i}`,
      active: i === 0,
      tabs: [{ id: `tb-${i}`, changed_at: Date.now() - i * 1000 }],
    }));
    state.agents = Array.from({ length: 80 }, (_, i) => ({
      address: `t-${i}`, status: i % 3 === 0 ? "working" : "idle", program: { name: "Claude Code" },
    }));
    state.terminals = Array.from({ length: 100 }, (_, i) => ({
      address: `t-${i}`, state: "live", status: i % 3 === 0 ? "working" : "idle",
      labels: { "herdr.task": `proj-${i % 10}#${i + 1}`, "herdr.role": "worker" },
      program: { key: "claude", name: "Claude Code" },
    }));
    state.shared = { "spaces-chat": { icons: {} } };

    let spaceFindCalls = 0;
    const origSpaceFind = state.spaces.find.bind(state.spaces);
    state.spaces.find = (...args) => { spaceFindCalls++; return origSpaceFind(...args); };

    const panel = new Jump();
    panel.openedAt = Date.now();
    panel.lists = new Map([["", Array.from({ length: 10 }, (_, li) => ({
      folder: `/work/proj-${li}`, name: `proj-${li}`, slug: `proj-${li}`, prefix: `P${li}`, machine: null,
      tasks: Array.from({ length: 100 }, (_, ti) => ({
        id: ti + 1,
        state: ti < 25 ? "running" : ti < 40 ? "ready" : "todo",
        title: `Task ${li}-${ti}`,
        started: Date.now() - ti * 1000,
      })),
    }))]]);
    panel.arts = new Map([["", Array.from({ length: 1000 }, (_, i) => ({
      id: `a-${i}`, title: `Artifact ${i}`, version: 2, machine: null,
      folder: `/work/proj-${i % 60}`, regFolder: `/work/proj-${i % 60}`, regName: `proj-${i % 60}`,
      at: Date.now() - i * 1000, task: `P0-${i}`,
    }))]]);
    panel.repos = new Map();
    panel.loading = new Set();
    panel.more = new Set();
    panel.sel = null;
    panel.input = FakeInputState.new("");
    panel.scroll = FakeScrollHandle.new();

    // Warm up, then check idle render invariants.
    panel.render(fakeCx);
    resetReadCounts();
    spaceFindCalls = 0;

    panel.render(fakeCx);

    expect(spaceFindCalls).toBe(0);
    expect(readCounts.spaces).toBe(1);
    expect(readCounts.machines).toBe(1);
    expect(readCounts.home).toBe(1);
    expect(readCounts.agents).toBeLessThanOrEqual(1);
    expect(readCounts.terminals).toBeLessThanOrEqual(1);
    expect(bestOf(5, () => panel.render(fakeCx))).toBeLessThan(50);

    // Search render invariants and correctness.
    panel.input.set_value("task 5");
    resetReadCounts();
    spaceFindCalls = 0;
    const rows = panel.rows("task 5");
    expect(rows.some((r) => r.kind === "head" && r.label === "Tasks" && r.count > 0)).toBe(true);
    expect(rows.some((r) => r.kind === "task" && r.sub.includes("Space 5"))).toBe(true);
    expect(spaceFindCalls).toBe(0);
    expect(readCounts.home).toBe(1);
    expect(bestOf(5, () => panel.render(fakeCx))).toBeLessThan(50);
  });
});

describe("Spaces sidebar render budget (1,000 spaces + 100 inbox items)", () => {
  test("computes tab counts and sidebar state once per render instead of per row", () => {
    state.machines = [{ name: "vm1", layout: "ready" }];
    state.spaces = Array.from({ length: 1000 }, (_, i) => ({
      id: `sp-${i}`, machine: null, name: `Space ${i}`, folder: `/work/proj-${i}`,
      active: i === 0, named: true,
      tabs: [{ id: `tb-${i}`, name: "Coordinator", status: "idle" }],
    }));
    state.panes = Array.from({ length: 1000 }, (_, i) => ({
      pane: `p-${i}`, tab: `tb-${i}`, mod: "chat", cwd: `/work/proj-${i}`,
    }));
    state.terminals = Array.from({ length: 200 }, (_, i) => ({
      address: `t-${i}`, state: "live", status: i < 40 ? "blocked" : "idle",
      turn: 2,
      labels: { "herdr.chat": `p-${i}`, "herdr.role": "coordinator", "herdr.coordinator.space": `sp-${i}` },
    }));
    state.shared = {
      "spaces-chat": { sections: [], icons: { "sp-0": "🚀" }, pinned: [], machines: {} },
      "space.colors": Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`sp-${i}`, "ansi6"])),
      "notify": { everywhere: "All", spaces: {}, machines: {} },
      "inbox.asks": [],
      "inbox.tasks": Array.from({ length: 100 }, (_, i) => ({
        kind: i % 2 === 0 ? "merge" : "waiting", machine: null, folder: `/work/proj-${i}`,
        ref: `T-${i}`, title: `Task ${i}`, tab: `tb-${i}`, space: `sp-${i}`,
      })),
      "inbox.provider": [],
      "inbox.autos": [],
      "chat.seen": {},
    };

    const panel = new Spaces();
    panel.git = {};
    panel.checked = {};
    panel.unsure = new Set();
    panel.pending = new Set();
    panel.busy = {};
    panel.ready = {};
    panel.at = {};
    panel.watching = new Set();
    panel.shown = new Set(state.spaces.map((s) => s.id));
    panel.born = {};
    panel.pressed = null;
    panel.over = null;
    panel.peek = null;
    panel.unread = new Set();
    panel.machines = [];
    panel.folded = new Set();
    panel.openOffline = new Set();
    panel.machinesRead = true;

    // Warm up then assert O(1) native calls per render.
    panel.render(fakeCx);
    resetReadCounts();

    panel.render(fakeCx);

    expect(panel.frame).toBeNull();
    expect(readCounts.spaces).toBe(1);
    expect(readCounts.panes).toBe(1);
    expect(readCounts.terminals).toBe(1);
    expect(readCounts.machines).toBe(1);
    expect(readCounts.home).toBe(1);
    expect(readCounts.settings).toBe(1);
    expect(readCounts.shared).toBeLessThanOrEqual(25);
    // Unread coordinators computed accurately (199 non-onscreen coordinators).
    expect(panel.unread.size).toBeGreaterThan(150);
    expect(bestOf(5, () => panel.render(fakeCx))).toBeLessThan(50);
  });
});

describe("Tabs bar render budget (1,000 tabs + 1,000 panes)", () => {
  test("reads panes and layout once per render and pins coordinator tab first", () => {
    state.spaces = [{
      id: "sp-0", machine: null, name: "BigSpace", folder: "/work/big", active: true,
      tabs: Array.from({ length: 1000 }, (_, i) => ({
        id: `tb-${i}`, name: `Tab ${i}`, active: i === 0, status: "idle",
      })),
    }];
    state.panes = Array.from({ length: 1000 }, (_, i) => ({
      pane: `p-${i}`, tab: `tb-${i}`, mod: i === 500 ? "chat" : null, terminal: i !== 500 ? `t-${i}` : null,
      program: { name: "Claude Code", agent: true, icon: "x.svg", tint: true },
    }));
    state.terminals = Array.from({ length: 200 }, (_, i) => ({
      address: `t-${i}`, state: "live", status: i < 20 ? "blocked" : "idle",
      labels: i === 0 ? { "herdr.chat": "p-500", "herdr.role": "coordinator" } : { "herdr.tab": `tb-${i}` },
    }));
    state.shared = {
      "coordinator.slots": {},
      "inbox.asks": [],
      "inbox.tasks": Array.from({ length: 100 }, (_, i) => ({
        kind: i % 2 === 0 ? "merge" : "waiting", machine: null, folder: "/work/big",
        ref: `T-${i}`, title: `Task ${i}`, tab: `tb-${i}`, space: "sp-0",
      })),
      "inbox.provider": [],
      "inbox.autos": [],
      "workspace.panels": ["files", "changes"],
    };

    const panel = new Tabs();
    panel.pressed = null;
    panel.panels = {};
    panel.space = "sp-0";
    panel.width = 1200;

    // Warm up then assert O(1) native calls per render.
    panel.render(fakeCx);
    resetReadCounts();

    panel.render(fakeCx);

    expect(readCounts.panes).toBe(1);
    expect(readCounts.terminals).toBe(1);
    expect(readCounts.spaces).toBe(1);
    expect(readCounts.layout).toBe(1);
    expect(readCounts.settings).toBeLessThanOrEqual(2);
    expect(readCounts.shared).toBeLessThanOrEqual(20);
    // Coordinator tab (tb-500) was rendered first in order.
    const tabIds = [...nodesById.keys()].filter((k) => k.startsWith("tab-tb-"));
    expect(tabIds[0]).toBe("tab-tb-500");
    expect(bestOf(5, () => panel.render(fakeCx))).toBeLessThan(50);
  });
});

describe("Tabs bar Needs you count", () => {
  // Ben's layout still has the retired Inbox panel; the Tasks button counts every waiting card anyway.
  test("the Tasks button counts 3 waiting cards from 2 agents beside an Inbox panel", () => {
    state.layout = { ...defaultLayout(), children: [...defaultLayout().children, { id: "inbox", type: "block", content: { mod: "inbox" } }] };
    state.spaces = [{ id: "sp-0", machine: null, name: "Space", folder: "/work/s", active: true, tabs: [{ id: "tb-0", name: "Tab", active: true, status: "idle" }] }];
    state.panes = [];
    state.terminals = [];
    state.shared = {
      "coordinator.slots": {},
      "inbox.asks": [
        { id: "tw1.1797480000.101", terminal: "tw1" }, { id: "tw1.1797480060.102", terminal: "tw1" }, { id: "tc2.1797480120.103", terminal: "tc2" },
      ],
      "inbox.tasks": [], "inbox.provider": [], "inbox.autos": [], "workspace.panels": ["files", "changes"],
    };
    const panel = new Tabs();
    Object.assign(panel, { pressed: null, panels: {}, space: "sp-0", width: 1200 });
    panel.render(fakeCx);
    expect(collectTexts(nodesById.get("panel-tasks"))).toContain("3");
    state.layout = defaultLayout();
  });
});

describe("Task Changes panel render budget (1,000 changed files)", () => {
  test("reads settings once per render, caps file rows with Show more, and stays under 50ms", () => {
    state.shared = {
      "tasks.thread.where": { folder: "/work/big", machine: null, base: "main", start: "abc", terminal: "t-1" },
    };

    const panel = new Changes();
    panel.files = Array.from({ length: 1000 }, (_, i) => ({
      path: `src/dir-${i % 20}/file-${i}.js`,
      status: ["M", "A", "D", "U"][i % 4],
      add: (i % 50) + 1,
      del: i % 20,
    }));
    panel.rows = [];
    panel.diffWidth = 300;
    panel.filesLimit = null;
    panel.root = "/work/big";
    panel.vs = { rev: "abc", label: "main" };
    panel.context = JSON.stringify({ cwd: "/work/big", on: null, base: "main", start: "abc", task: "t-1" });
    panel.stale = false;

    panel.render(fakeCx);
    resetReadCounts();

    panel.render(fakeCx);

    expect(readCounts.settings).toBeLessThanOrEqual(2);
    const renderedFiles = [...nodesById.keys()].filter((k) => k.startsWith("change-src/"));
    expect(renderedFiles.length).toBe(50);
    const more = nodesById.get("changes-more");
    expect(more).toBeDefined();
    expect(more.texts[0]).toBe("Show 50 more (950 left)");
    expect(bestOf(5, () => panel.render(fakeCx))).toBeLessThan(50);

    // Incremental paging grows by 50.
    more.onClick({}, fakeCx);
    resetReadCounts();
    panel.render(fakeCx);
    const afterMore = [...nodesById.keys()].filter((k) => k.startsWith("change-src/"));
    expect(afterMore.length).toBe(100);
  });
});

describe("Task Files panel render budget (1,505 expanded entries)", () => {
  test("caps expanded tree rows with Show more and stays under 50ms", () => {
    state.shared = {
      "tasks.thread.where": { folder: "/work/big", machine: null, terminal: "t-1" },
    };

    const panel = new Files();
    panel.saved = new Map();
    panel.entries = new Map();
    panel.folders = new Set(["dir-0", "dir-1", "dir-2", "dir-3", "dir-4"]);
    panel.pending = new Set();
    panel.marks = {};
    panel.rowsLimit = null;
    panel.root = "/work/big";
    panel.on = null;
    panel.context = { key: JSON.stringify({ cwd: "/work/big", on: null, task: "t-1" }), cwd: "/work/big", on: null };
    panel.stale = false;
    panel.entries.set("", [
      ...Array.from({ length: 5 }, (_, d) => ({ name: `dir-${d}`, dir: true })),
      ...Array.from({ length: 250 }, (_, i) => ({ name: `root-${i}.js`, dir: false })),
    ]);
    for (let d = 0; d < 5; d++) {
      panel.entries.set(`dir-${d}`, Array.from({ length: 250 }, (_, i) => ({ name: `file-${i}.js`, dir: false })));
    }

    panel.render(fakeCx);
    resetReadCounts();

    panel.render(fakeCx);

    expect(readCounts.home).toBeLessThanOrEqual(1);
    const renderedRows = [...nodesById.keys()].filter((k) => k.startsWith("file-"));
    expect(renderedRows.length).toBe(100);
    const more = nodesById.get("files-more");
    expect(more).toBeDefined();
    expect(more.texts[0]).toBe("Show 100 more (1405 left)");
    expect(bestOf(5, () => panel.render(fakeCx))).toBeLessThan(50);

    // Incremental paging grows by 100.
    more.onClick({}, fakeCx);
    resetReadCounts();
    panel.render(fakeCx);
    const afterMore = [...nodesById.keys()].filter((k) => k.startsWith("file-"));
    expect(afterMore.length).toBe(200);
  });
});

describe("Chat panel render budget (1,000 messages + 1,000 spaceTasks)", () => {
  test("computes workerTasks once per render, avoids per-message terminal scans, memoizes rows/keys/sizes, and stays under 50ms", () => {
    state.props = { terminal: "t0", role: "coordinator" };
    state.spaces = [{ id: "sp-0", active: true, folder: "/work/general", tabs: [{ id: "tb-0" }] }];
    state.panes = Array.from({ length: 60 }, (_, i) => ({
      pane: `p-${i}`, tab: i === 0 ? "tb-0" : `tb-${i}`, mod: "chat", terminal: null,
    }));
    state.terminals = Array.from({ length: 100 }, (_, i) => ({
      address: `t${i}`,
      name: i === 0 ? "coordinator" : i === 11 ? "reviewer" : `gene-${i}-worker`,
      state: "live",
      status: i % 3 === 0 ? "working" : "idle",
      turn: i,
      labels: i === 0
        ? { "herdr.chat": "p-0", "herdr.role": "coordinator", "herdr.coordinator.space": "sp-0" }
        : { "herdr.task": `general#${i}`, "herdr.role": i === 11 ? "reviewer" : "worker" },
    }));
    let termFindCalls = 0;
    const origTermFind = state.terminals.find.bind(state.terminals);
    state.terminals.find = (...args) => { termFindCalls++; return origTermFind(...args); };
    state.agents = Array.from({ length: 80 }, (_, i) => ({
      address: `t${i}`, status: i % 3 === 0 ? "working" : "idle", program: { name: "Claude Code" },
    }));

    const baseTime = Date.now() - 86400000 * 3;
    const items = [];
    for (let i = 0; i < 1000; i++) {
      const at = baseTime + i * 240000;
      const mod = i % 10;
      if (mod < 3) {
        const w = (i % 60) + 1;
        items.push({
          id: `m-${i}`, kind: "user", at,
          from: `t${w} gene-${w}-task`,
          text: `From GENE-${w}: Finished step ${i} and verified proof output.`,
        });
      } else if (mod < 6) {
        const body = Array.from({ length: i % 3 === 0 ? 55 : 8 }, (_, l) =>
          `Line ${l}: Checked proof item ${i} across mods.`
        ).join("\n");
        items.push({
          id: `m-${i}`, kind: "agent", at,
          text: `${body}\n\n\`\`\`js\nconst step = ${i};\n\`\`\`\n\nSummary for GENE-${(i % 40) + 1}.`,
        });
      } else if (mod < 8) {
        items.push({
          id: `m-${i}`, kind: "user", at,
          text: `Please check GENE-${(i % 40) + 1} and review #${i}.`,
        });
      } else if (mod === 8) {
        items.push({
          id: `m-${i}`, kind: "tools", at,
          steps: [{ id: `s-${i}`, name: "Bash", label: `Run check ${i}` }],
        });
      } else {
        const ref = `GENE-${(i % 80) + 1}`;
        items.push({
          id: `m-${i}`, kind: "news", at, ref,
          event: i % 20 === 9 ? "ready" : "started",
          text: `${ref} is ready: Fix ${i} · Done`,
        });
      }
    }

    const spaceTasks = Array.from({ length: 1000 }, (_, i) => ({
      id: i + 1,
      ref: `GENE-${i + 1}`,
      title: `Task ${i + 1}`,
      space: i < 500 ? "sp-0" : "sp-other",
      status: i < 20 ? "running" : i < 40 ? "ready" : "done",
      started: baseTime + i * 1000,
      ready_at: i < 40 ? baseTime + i * 1000 + 50000 : undefined,
      live: i < 60 ? [{ address: `t${i + 1}`, role: "worker" }] : [],
    }));

    const panel = new Chat();
    panel.init({ terminal: "t0", role: "coordinator" }, fakeCx);
    panel.phase = "ready";
    panel.kind = "claude";
    panel.start = 0;
    panel.folder = "/work/general";
    panel.t = state.terminals[0];
    panel.tasks = spaceTasks.slice(0, 100);
    panel.spaceTasks = spaceTasks;
    panel.conv = { items, reactions: new Map(), queued: () => [] };
    panel.width = 760;
    panel.height = 800;
    panel.listH = 700;

    // Warm up JIT with a tiny conversation first so the 250ms render-frame stale guard
    // measures real cold work rather than first-run JS compilation overhead.
    panel.conv = { items: items.slice(0, 2), reactions: new Map(), queued: () => [] };
    panel.render(fakeCx);
    panel.rowsMemo = null;
    panel.conv = { items, reactions: new Map(), queued: () => [] };

    let workerTasksCalls = 0;
    const origWT = panel.workerTasks.bind(panel);
    panel.workerTasks = (...args) => { workerTasksCalls++; return origWT(...args); };

    // Cold render (first build of all 1,000 messages) must still avoid O(N*M) scans.
    resetReadCounts();
    termFindCalls = 0;
    workerTasksCalls = 0;
    panel.render(fakeCx);

    expect(workerTasksCalls).toBe(1);
    expect(termFindCalls).toBeLessThanOrEqual(1);
    expect(readCounts.terminals).toBeLessThanOrEqual(2);
    expect(readCounts.panes).toBeLessThanOrEqual(1);
    expect(readCounts.agents).toBeLessThanOrEqual(1);
    expect(readCounts.shared).toBeLessThan(45);

    // Verify sender labels and fold behavior are preserved accurately.
    const builtRows = panel.rowsMemo.rows;
    const firstWorkerBrief = builtRows.find((r) => r.kind === "brief" && r.id === "m-0");
    const reviewerBrief = builtRows.find((r) => r.kind === "brief" && r.id === "m-10");
    expect(firstWorkerBrief?.label).toBe("Message from GENE-1");
    expect(reviewerBrief?.label).toBe("Message from Reviewer");
    const firstFold = builtRows.find((r) => r.kind === "fold");
    expect(firstFold).toBeDefined();
    expect(firstFold.open).toBe(false);
    panel.toggleFold(firstFold, builtRows);
    panel.render(fakeCx);
    expect(panel.rowsMemo.rows.find((r) => r.id === firstFold.id)?.open).toBe(true);

    // Hover redraw (warm path): reuses memoized rows/keys/sizes with 0 items rebuilt.
    resetReadCounts();
    termFindCalls = 0;
    workerTasksCalls = 0;
    panel.hoverBand = 5;
    panel.render(fakeCx);
    expect(workerTasksCalls).toBe(1);
    expect(termFindCalls).toBeLessThanOrEqual(1);
    expect(panel.rowsMemo.itemsProcessed).toBe(0);
    expect(bestOf(5, () => {
      panel.hoverBand = (panel.hoverBand ?? 0) + 1;
      panel.render(fakeCx);
    })).toBeLessThan(50);

    // Appending a new message uses tail-incremental prefix reuse (only 2 items rebuilt)
    // and produces output byte-for-byte identical to a full rebuild.
    items.push({ id: "m-new-1000", kind: "agent", at: Date.now(), text: "Fresh streaming reply." });
    panel.rowsVer = (panel.rowsVer ?? 0) + 1;
    resetReadCounts();
    termFindCalls = 0;
    workerTasksCalls = 0;
    panel.render(fakeCx);
    expect(workerTasksCalls).toBe(1);
    expect(termFindCalls).toBeLessThanOrEqual(1);
    expect(panel.rowsMemo.itemsProcessed).toBe(2);
    expect(panel.rowsMemo.reusedLen).toBeGreaterThan(3000);
    expect(panel.rowsMemo.rows.some((r) => r.id === "m-new-1000")).toBe(true);
    const incrementalSnapshot = JSON.stringify(panel.rowsMemo.rows);

    // Streaming chunk on the last item rebuilds only 1 item.
    items[items.length - 1].text += " More streamed words.";
    panel.rowsVer = (panel.rowsVer ?? 0) + 1;
    panel.render(fakeCx);
    expect(panel.rowsMemo.itemsProcessed).toBe(1);
    expect(panel.rowsMemo.reusedLen).toBeGreaterThan(3000);
    const streamedIncremental = JSON.stringify(panel.rowsMemo.rows);

    // Full rebuild matches tail-incremental output exactly.
    panel.rowsMemo = null;
    panel.render(fakeCx);
    expect(JSON.stringify(panel.rowsMemo.rows)).toBe(streamedIncremental);
    expect(incrementalSnapshot).not.toBe(streamedIncremental);

    // Incremental append stays well under 50ms even across repeated appends.
    let seq = 1;
    expect(bestOf(5, () => {
      items.push({ id: `m-seq-${seq}`, kind: "agent", at: Date.now(), text: `Reply ${seq++}` });
      panel.rowsVer = (panel.rowsVer ?? 0) + 1;
      panel.render(fakeCx);
    })).toBeLessThan(50);

    // Terminal rename invalidates rowsMemo via termSig() so sender labels never go stale.
    state.terminals[11] = {
      ...state.terminals[11],
      name: "gene-11-worker",
      labels: { "herdr.task": "general#11", "herdr.role": "worker" },
    };
    panel.render(fakeCx);
    const updatedBrief = panel.rowsMemo.rows.find((r) => r.kind === "brief" && r.id === "m-10");
    expect(updatedBrief?.label).toBe("Message from GENE-11");

    // Find mode renders accurately and stays under 50ms.
    panel.finding = true;
    panel.findBox.set_value("proof");
    expect(bestOf(5, () => panel.render(fakeCx))).toBeLessThan(50);
  });

  test("plain non-coordinator chat reuses rows incrementally and invalidates when an older ask closes in place", () => {
    state.props = { terminal: "t5" };
    state.spaces = [{ id: "sp-0", active: true, folder: "/work/general", tabs: [{ id: "tb-0" }] }];
    state.panes = [{ pane: "p-5", tab: "tb-0", mod: "chat", terminal: null }];
    state.terminals = [{
      address: "t5", name: "worker-5", state: "live", status: "idle", turn: 1,
      labels: { "herdr.chat": "p-5" },
    }];
    state.agents = [{ address: "t5", status: "idle", program: { name: "Claude Code" } }];

    const conv = new Conversation("claude");
    const t0 = new Date(Date.now() - 60000).toISOString();
    const mkLine = (obj) => ({ kind: "L", off: 0, data: JSON.stringify(obj) });
    // Feed an earlier AskUserQuestion followed by another message so the ask sits inside the cached prefix.
    conv.feed([
      mkLine({ type: "user", timestamp: t0, message: { content: "Start working." } }),
      mkLine({
        type: "assistant", timestamp: t0,
        message: { content: [{ type: "tool_use", id: "ask-1", name: "AskUserQuestion", input: { questions: [{ question: "Proceed?" }] } }] },
      }),
      mkLine({ type: "assistant", timestamp: t0, message: { content: [{ type: "text", text: "Waiting on your answer." }] } }),
      mkLine({ type: "user", timestamp: t0, message: { content: "Follow-up note 1." } }),
      mkLine({ type: "assistant", timestamp: t0, message: { content: [{ type: "text", text: "Noted 1." }] } }),
    ]);

    const panel = new Chat();
    panel.init({ terminal: "t5" }, fakeCx);
    panel.phase = "ready";
    panel.kind = "claude";
    panel.start = 0;
    panel.folder = "/work/general";
    panel.t = state.terminals[0];
    panel.conv = conv;
    panel.width = 760;
    panel.height = 800;
    panel.listH = 700;

    // Initial render builds all items.
    panel.render(fakeCx);
    const askBefore = panel.rowsMemo.rows.find((r) => r.kind === "ask");
    expect(askBefore).toBeDefined();
    expect(askBefore.closed).toBeUndefined();
    const keyBefore = panel.keysMemo.keys[panel.rowsMemo.rows.indexOf(askBefore)];

    // Hover redraw in a plain (non-coordinator) chat hits full rowsMemo cache (0 items rebuilt).
    panel.hoverBand = 3;
    panel.render(fakeCx);
    expect(panel.rowsMemo.itemsProcessed).toBe(0);

    // Consecutive assistant chunk merges onto the last item: reuses the prefix (only 1 item rebuilt).
    conv.feed([mkLine({ type: "assistant", timestamp: new Date().toISOString(), message: { content: [{ type: "text", text: "Plain streamed chunk." }] } })]);
    panel.rowsVer = (panel.rowsVer ?? 0) + 1;
    panel.render(fakeCx);
    expect(panel.rowsMemo.itemsProcessed).toBe(1);
    expect(panel.rowsMemo.reusedLen).toBeGreaterThan(0);

    // Appending a new user message in a plain chat also reuses the prefix (only 2 items rebuilt).
    conv.feed([mkLine({ type: "user", timestamp: new Date().toISOString(), message: { content: "Plain append." } })]);
    panel.rowsVer = (panel.rowsVer ?? 0) + 1;
    panel.render(fakeCx);
    expect(panel.rowsMemo.itemsProcessed).toBe(2);
    expect(panel.rowsMemo.reusedLen).toBeGreaterThan(0);

    // Answering the older question mutates it in place (`ask.closed = "answered"`) and bumps conv.editGen;
    // rowsMemo + keysMemo must invalidate so the ask row updates immediately.
    const genBefore = conv.editGen;
    conv.feed([
      mkLine({
        type: "user", timestamp: new Date().toISOString(),
        toolUseResult: { questions: [{ question: "Proceed?" }], answers: { "Proceed?": "Yes" } },
        message: { content: [{ type: "tool_result", tool_use_id: "ask-1", content: "Answered: Yes" }] },
      }),
    ]);
    expect(conv.editGen).toBeGreaterThan(genBefore);
    panel.rowsVer = (panel.rowsVer ?? 0) + 1;
    panel.render(fakeCx);
    const askAfter = panel.rowsMemo.rows.find((r) => r.kind === "ask");
    expect(askAfter?.closed).toBe("answered");
    const keyAfter = panel.keysMemo.keys[panel.rowsMemo.rows.indexOf(askAfter)];
    expect(keyAfter).not.toBe(keyBefore);
  });
});

describe("Chat pinned user-message bar (GENE-52)", () => {
  const makeChat = (items) => {
    state.props = { terminal: "t0" };
    state.spaces = [{ id: "sp-0", active: true, folder: "/work/general", tabs: [{ id: "tb-0" }] }];
    state.panes = [{ pane: "p-0", tab: "tb-0", mod: "chat", terminal: null }];
    state.terminals = [
      { address: "t0", name: "coord-0", state: "live", status: "idle", turn: 1, labels: { "herdr.chat": "p-0", "herdr.role": "coordinator", "herdr.coordinator.space": "sp-0" } },
      { address: "t1", name: "reviewer", state: "live", status: "idle", labels: { "herdr.role": "reviewer" } },
    ];
    state.agents = [{ address: "t0", status: "idle", program: { name: "Claude Code" } }];
    const panel = new Chat();
    panel.init({ terminal: "t0", role: "coordinator" }, fakeCx);
    panel.phase = "ready";
    panel.kind = "claude";
    panel.start = 0;
    panel.folder = "/work/general";
    panel.t = state.terminals[0];
    panel.conv = { items, reactions: new Map(), queued: () => [] };
    panel.width = 760;
    panel.height = 800;
    panel.listH = 700;
    return panel;
  };

  test("chooses the right user message, hides at the bottom and when on screen, and clicks scroll + highlight", () => {
    const t0 = Date.now() - 600_000;
    const items = [
      { id: "brief-0", kind: "user", at: t0, from: "t1 reviewer", text: "Review note from another agent" },
      { id: "u-1", kind: "user", at: t0 + 1000, text: "First prompt from Ben\nwith a second line" },
      { id: "a-1", kind: "agent", at: t0 + 2000, text: "First answer.\n\n```js\nconst x = 1;\n```\n\nMore details after code." },
      { id: "brief-1", kind: "user", at: t0 + 3000, from: "t1 reviewer", text: "Another agent chime-in" },
      { id: "u-2", kind: "user", at: t0 + 4000, text: "Second prompt from Ben" },
      { id: "a-2", kind: "agent", at: t0 + 5000, text: "Second answer.\n\n```ts\nconst y = 2;\n```\n\nClosing explanation." },
    ];
    const panel = makeChat(items);
    panel.render(fakeCx);
    const rows = panel.rowsMemo.rows;
    const u1Idx = rows.findIndex((r) => r.id === "u-1");
    const a1LastIdx = rows.findIndex((r) => r.id === "a-1:2");
    const brief1Idx = rows.findIndex((r) => r.id === "brief-1");
    const u2Idx = rows.findIndex((r) => r.id === "u-2");
    const a2LastIdx = rows.findIndex((r) => r.id === "a-2:2");

    // 1. At the bottom (pinned = true): bar is hidden.
    panel.pinned = true;
    panel.range = { start: a2LastIdx, end: rows.length };
    vlistRange = { ...panel.range };
    resetReadCounts();
    panel.render(fakeCx);
    expect(nodesById.get("chat-pinned-user")).toBeUndefined();

    // 2. Scrolled up into a-1: bar shows u-1 collapsed to one line.
    panel.pinned = false;
    panel.range = { start: a1LastIdx, end: Math.min(rows.length, a1LastIdx + 5) };
    vlistRange = { ...panel.range };
    resetReadCounts();
    panel.render(fakeCx);
    const bar1 = nodesById.get("chat-pinned-user");
    expect(bar1).toBeDefined();
    expect(collectTexts(bar1)).toContain("First prompt from Ben with a second line");

    // 3. Scrolled onto another agent's message (brief-1): still shows u-1, never the agent/brief.
    panel.range = { start: brief1Idx, end: Math.min(rows.length, brief1Idx + 4) };
    vlistRange = { ...panel.range };
    resetReadCounts();
    panel.render(fakeCx);
    expect(collectTexts(nodesById.get("chat-pinned-user"))).toContain("First prompt from Ben with a second line");

    // 4. Scrolled so u-2 is on screen: bar hides.
    panel.range = { start: u2Idx, end: Math.min(rows.length, u2Idx + 4) };
    vlistRange = { ...panel.range };
    resetReadCounts();
    panel.render(fakeCx);
    expect(nodesById.get("chat-pinned-user")).toBeUndefined();

    // 5. Scrolled past u-2 into a-2: bar updates to u-2.
    panel.range = { start: a2LastIdx, end: rows.length };
    vlistRange = { ...panel.range };
    resetReadCounts();
    panel.render(fakeCx);
    const bar2 = nodesById.get("chat-pinned-user");
    expect(bar2).toBeDefined();
    expect(collectTexts(bar2)).toContain("Second prompt from Ben");

    // 6. Clicking the bar scrolls to u-2 at the top and flashes it briefly.
    scrollCalls = [];
    timers = [];
    bar2.onClick({}, fakeCx);
    expect(scrollCalls).toContainEqual({ kind: "item", index: u2Idx, align: "top" });
    expect(panel.flash).toEqual({ id: "u-2", on: true });
    expect(panel.anchor?.id).toBe("u-2");
    expect(panel.anchor?.jump).toBe(true);
    const fadeTimer = timers.find((t) => t.ms === 80);
    const clearTimer = timers.find((t) => t.ms === 1400);
    expect(fadeTimer).toBeDefined();
    expect(clearTimer).toBeDefined();
    fadeTimer.fn(fakeCx);
    expect(panel.flash).toEqual({ id: "u-2", on: false });
    clearTimer.fn(fakeCx);
    expect(panel.flash).toBeNull();

    // 7. Once the jump lands on u-2, the bar hides.
    panel.range = { start: u2Idx, end: Math.min(rows.length, u2Idx + 5) };
    vlistRange = { ...panel.range };
    resetReadCounts();
    panel.render(fakeCx);
    expect(nodesById.get("chat-pinned-user")).toBeUndefined();

    // 8. When virtual list range changes during scroll, one sync redraw is scheduled.
    timers = [];
    panel.pinnedSync = false;
    vlistRange = { start: a2LastIdx, end: rows.length };
    panel.render(fakeCx);
    const syncTimer = timers.find((t) => t.ms === 0);
    expect(syncTimer).toBeDefined();
    syncTimer.fn(fakeCx);
    expect(panel.pinnedSync).toBe(false);

    // 9. Dragging scrollbar up off the bottom (without wheel) unpins, and dragging back down re-pins.
    panel.pinned = true;
    panel.stick = false;
    panel.pinnedSync = false;
    panel.anchor = null;
    vlistRange = { start: a2LastIdx, end: rows.length };
    panel.render(fakeCx);
    expect(panel.pinned).toBe(true);
    vlistRange = { start: a1LastIdx, end: a1LastIdx + 4 };
    panel.render(fakeCx);
    expect(panel.pinned).toBe(false);
    vlistRange = { start: a2LastIdx, end: rows.length };
    panel.render(fakeCx);
    expect(panel.pinned).toBe(true);

    // 10. Stale row index passed to jumpToRow resolves by id, and scrollbar drag after landing clears jump anchor.
    scrollCalls = [];
    panel.jumpToRow(0, "u-2", fakeCx);
    expect(scrollCalls).toContainEqual({ kind: "item", index: u2Idx, align: "top" });
    expect(panel.anchor?.jump).toBe(true);
    vlistRange = { start: u2Idx, end: u2Idx + 4 };
    panel.render(fakeCx);
    expect(panel.anchor?.jump).toBe(true);
    vlistRange = { start: u2Idx + 2, end: u2Idx + 6 };
    panel.render(fakeCx);
    expect(panel.anchor).toBeNull();
  });

  test("render-budget test: 2,400 messages stays under 50ms with zero per-scroll re-indexing", () => {
    const baseTime = Date.now() - 2_400 * 60_000;
    const items = [];
    for (let i = 0; i < 1200; i++) {
      items.push({
        id: `u-${i}`,
        kind: "user",
        at: baseTime + i * 2000,
        text: `Question ${i}: please check module ${i % 40} and report findings.`,
      });
      items.push({
        id: `a-${i}`,
        kind: "agent",
        at: baseTime + i * 2000 + 1000,
        text: `Answer ${i}: checked module ${i % 40}, everything looks healthy and verified.`,
      });
    }
    expect(items.length).toBe(2400);

    const panel = makeChat(items);
    // Warm up JIT with a small slice first.
    panel.conv = { items: items.slice(0, 4), reactions: new Map(), queued: () => [] };
    panel.render(fakeCx);
    panel.rowsMemo = null;
    panel.userIdxMemo = null;
    panel.conv = { items, reactions: new Map(), queued: () => [] };

    // Cold render builds rows + user index once.
    panel.render(fakeCx);
    expect(panel.rowsMemo.rows.length).toBeGreaterThan(6000);
    expect(panel.userIdxMemo.index.length).toBe(1200);

    // Scrolling through 20 different positions while scrolled up reuses the exact same index
    // reference (no full-conversation scan per scroll) and stays well under the 50ms budget.
    panel.pinned = false;
    const savedIndex = panel.userIdxMemo.index;
    const totalRows = panel.rowsMemo.rows.length;
    const midRow = panel.rowsMemo.rows.findIndex((r) => r.id === "a-600");
    expect(midRow).toBeGreaterThan(2000);

    panel.range = { start: midRow, end: Math.min(totalRows, midRow + 12) };
    vlistRange = { ...panel.range };
    resetReadCounts();
    panel.render(fakeCx);
    expect(panel.userIdxMemo.index).toBe(savedIndex);
    expect(collectTexts(nodesById.get("chat-pinned-user"))).toContain(
      "Question 600: please check module 0 and report findings.",
    );

    let step = 0;
    const scrollMs = bestOf(5, () => {
      const target = Math.min(totalRows - 15, 300 + (step++ % 20) * 250);
      panel.range = { start: target, end: target + 12 };
      vlistRange = { ...panel.range };
      panel.render(fakeCx);
    });
    expect(panel.userIdxMemo.index).toBe(savedIndex);
    expect(scrollMs).toBeLessThan(50);

    // Appending a new turn incrementally extends userIdxMemo from the reused prefix under 50ms.
    let seq = 1200;
    const appendMs = bestOf(5, () => {
      items.push({ id: `u-${seq}`, kind: "user", at: Date.now(), text: `Appended prompt ${seq}` });
      items.push({ id: `a-${seq}`, kind: "agent", at: Date.now() + 1, text: `Appended reply ${seq}` });
      seq++;
      panel.rowsVer = (panel.rowsVer ?? 0) + 1;
      panel.render(fakeCx);
    });
    expect(panel.userIdxMemo.index.length).toBe(seq);
    expect(appendMs).toBeLessThan(50);
  });
});

describe("Chat waiting question card (GENE-201)", () => {
  // A TextView inside a card strip blanks the desktop chat list while the card waits
  // (seen live on :0 and the Mac), so card strips draw plain text there.
  test("draws a waiting card with no TextView in its strips", () => {
    state.props = { terminal: "t0" };
    state.spaces = [{ id: "sp-0", active: true, folder: "/work/general", tabs: [{ id: "tb-0" }] }];
    state.panes = [{ pane: "p-0", tab: "tb-0", mod: "chat", terminal: null }];
    state.terminals = [{ address: "t0", name: "worker", state: "live", status: "idle", turn: 1, labels: { "herdr.chat": "p-0" } }];
    state.agents = [{ address: "t0", status: "idle", program: { name: "Claude Code" } }];
    const panel = new Chat();
    panel.init({ terminal: "t0" }, fakeCx);
    panel.phase = "ready";
    panel.kind = "claude";
    panel.start = 0;
    panel.folder = "/work/general";
    panel.t = state.terminals[0];
    const t0 = Date.now() - 60_000;
    panel.conv = { items: [
      { id: "u-1", kind: "user", at: t0, text: "Ask me something." },
      { id: "a-1", kind: "agent", at: t0 + 1000, text: "Asking now." },
    ], reactions: new Map(), queued: () => [] };
    panel.width = 760;
    panel.height = 800;
    panel.listH = 700;
    const id = `t0.${Math.floor(t0 / 1000) + 2}.4242`;
    const req = { hook_event_name: "PermissionRequest", tool_name: "AskUserQuestion", tool_input: { questions: [{
      question: "Does this card draw?", header: "Check", multiSelect: false,
      options: [{ label: "Yes", description: "It shows." }, { label: "No", description: "It is blank." }],
    }] } };
    panel.asks = [{ id, req, words: words(req) }];

    textViewIds = [];
    panel.render(fakeCx);

    expect(panel.rowsMemo.rows.some((r) => r.kind === "cardstrip")).toBe(true);
    expect(textViewIds.length).toBeGreaterThan(0);
    expect(textViewIds.filter((x) => x.includes("cs:card:"))).toEqual([]);
  });
});

describe("Chat question card clicks (GENE-209)", () => {
  // The chat reuses its rows while every card strip's fingerprint matches. A pick must change the
  // fingerprint, or the click is kept but never drawn and Submit keeps its dead, disabled copy.
  const cardPanel = (multiSelect) => {
    state.props = { terminal: "t0" };
    state.spaces = [{ id: "sp-0", active: true, folder: "/work/general", tabs: [{ id: "tb-0" }] }];
    state.panes = [{ pane: "p-0", tab: "tb-0", mod: "chat", terminal: null }];
    state.terminals = [{ address: "t0", name: "worker", state: "live", status: "idle", turn: 1, labels: { "herdr.chat": "p-0" } }];
    state.agents = [{ address: "t0", status: "idle", program: { name: "Claude Code" } }];
    const panel = new Chat();
    panel.init({ terminal: "t0" }, fakeCx);
    Object.assign(panel, { phase: "ready", kind: "claude", start: 0, folder: "/work/general", t: state.terminals[0], width: 760, height: 800, listH: 700 });
    const t0 = Date.now() - 60_000;
    panel.conv = { items: [{ id: "u-1", kind: "user", at: t0, text: "Ask me something." }], reactions: new Map(), queued: () => [] };
    const req = { hook_event_name: "PermissionRequest", tool_name: "AskUserQuestion", tool_input: { questions: [{
      question: "Which ones?", header: "Pick", multiSelect,
      options: [{ label: "Red" }, { label: "Green" }, { label: "Blue" }],
    }] } };
    const ask = { id: `t0.${Math.floor(t0 / 1000) + 2}.4243`, req, words: words(req) };
    panel.asks = [ask];
    const sent = [];
    panel.reply = (_a, text) => { sent.push(JSON.parse(text)); };
    vlistRange = { start: 0, end: 100 };
    panel.render(fakeCx);
    // A press on a strip, as the list reports it: where it landed, then the row's key. Options take the whole
    // row; Submit sits at the card's right, inside its padding.
    const click = (pred) => {
      const rows = panel.rowsMemo.rows;
      const row = rows.find((r) => r.kind === "cardstrip" && pred(r.s));
      expect(row).toBeTruthy();
      panel.press = { x: row.s.kind === "controls" ? panel.edges().right - 20 : 300, y: 0, at: Date.now() };
      panel.clickRow(row.id, rows, fakeCx);
      panel.render(fakeCx);
    };
    const drawn = () => panel.rowsMemo.rows.filter((r) => r.kind === "cardstrip").map((r) => r.s);
    const picked = () => drawn().filter((s) => s.kind === "option" && s.on).map((s) => s.label);
    const submit = () => drawn().find((s) => s.key === "submit").ctls[0];
    return { panel, click, picked, submit, sent, opt: (label) => (s) => s.kind === "option" && s.label === label };
  };

  test("a single-select pick is drawn at once and Submit sends it", () => {
    const c = cardPanel(false);
    c.click(c.opt("Green"));
    expect(c.picked()).toEqual(["Green"]);
    expect(c.submit().disabled).toBe(false);
    c.click((s) => s.key === "submit");
    expect(c.sent.map((d) => d.hookSpecificOutput.decision.updatedInput.answers)).toEqual([{ "Which ones?": "Green" }]);
  });

  test("a multi-select card takes several picks, draws each, and submits them all", () => {
    const c = cardPanel(true);
    c.click(c.opt("Red"));
    expect(c.picked()).toEqual(["Red"]);
    c.click(c.opt("Blue"));
    expect(c.picked()).toEqual(["Red", "Blue"]);
    c.click(c.opt("Red"));
    c.click(c.opt("Green"));
    expect(c.picked()).toEqual(["Green", "Blue"]);
    c.click((s) => s.key === "submit");
    expect(c.sent.map((d) => d.hookSpecificOutput.decision.updatedInput.answers)).toEqual([{ "Which ones?": "Green, Blue" }]);
  });
});

describe("Needs you opens the window's chat at its card (GENE-203)", () => {
  // A chat with its agent's question far above the newest message, as Needs you finds it.
  const makeChat = () => {
    const t0 = Math.floor(Date.now() / 1000) - 3600;
    state.props = { terminal: "t0" };
    state.spaces = [{ id: "sp-0", active: true, folder: "/work/general", tabs: [{ id: "tb-0" }] }];
    state.panes = [{ pane: "p-0", tab: "tb-0", mod: "chat", terminal: null }];
    state.terminals = [{ address: "t0", name: "coord-0", state: "live", status: "done", turn: 1, labels: { "herdr.chat": "p-0", "herdr.role": "coordinator", "herdr.coordinator.space": "sp-0" } }];
    state.agents = [{ address: "t0", status: "done", program: { name: "Claude Code" } }];
    const ask = `t0.${t0 + 10}.101`;
    const items = [{ id: "u-0", kind: "user", at: t0 * 1000, text: "Start" }];
    for (let i = 1; i <= 30; i++) items.push({ id: `a-${i}`, kind: "agent", at: (t0 + 20 + i) * 1000, text: `TEST answer ${i}` });
    const panel = new Chat();
    panel.init({ terminal: "t0", role: "coordinator" }, fakeCx);
    Object.assign(panel, { phase: "ready", kind: "claude", start: 0, folder: "/work/general", t: state.terminals[0],
      conv: { items, reactions: new Map(), queued: () => [] }, width: 760, height: 800, listH: 700 });
    panel.asks = [{ id: ask, terminal: "t0", words: { kind: "questions", questions: [{ text: "TEST Which colour?", options: [{ name: "Red" }, { name: "Blue" }] }] } }];
    return { panel, ask };
  };

  test("its card's first row is scrolled into the middle and every row of the card lights up", () => {
    const { panel, ask } = makeChat();
    state.shared["chat.jumpreq"] = { terminal: "t0", ask, at: Date.now() };
    scrollCalls = [];
    timers = [];
    panel.render(fakeCx);
    const rows = panel.rowsMemo.rows;
    const first = rows.findIndex((r) => r.kind === "cardstrip" && r.first);
    // the card sits far above the newest message
    expect(first).toBeGreaterThan(0);
    expect(rows.length - first).toBeGreaterThan(20);
    for (const t of timers.filter((t) => t.ms === 0)) t.fn(fakeCx);
    expect(scrollCalls).toContainEqual({ kind: "item", index: first, align: "center" });
    expect(panel.pinned).toBe(false);
    expect(panel.anchor?.id).toBe(rows[first].id);
    // a row measured afterwards re-aims at the card in the middle too: "top" is the near edge,
    // the bottom for a card below the view
    scrollCalls = [];
    panel.reanchor = true;
    panel.follow_bottom(rows);
    expect(scrollCalls).toEqual([{ kind: "item", index: first, align: "center" }]);
    expect(panel.flash).toEqual({ id: `cs:card:${ask}`, on: true });
    const lit = rows.filter((r) => r.id === panel.flash.id || String(r.id).startsWith(`${panel.flash.id}:`));
    expect(lit.length).toBe(rows.filter((r) => r.kind === "cardstrip").length);
    // taken once: the next render, with the card landed mid-view, leaves the scroll alone
    scrollCalls = [];
    timers = [];
    vlistRange = { start: first - 5, end: first + 5 };
    panel.render(fakeCx);
    for (const t of timers.filter((t) => t.ms === 0)) t.fn(fakeCx);
    expect(scrollCalls.filter((c) => c.kind === "item")).toEqual([]);
    expect(panel.anchor?.jump).toBe(true);
    // a scrollbar drag then lets go of the card
    vlistRange = { start: first - 3, end: first + 7 };
    panel.render(fakeCx);
    expect(panel.anchor).toBeNull();
    vlistRange = null;
  });

  test("a chat that opens before its card is read waits for the card, then goes to it", () => {
    const { panel, ask } = makeChat();
    const card = panel.asks;
    panel.asks = [];
    state.shared["chat.jumpreq"] = { terminal: "t0", ask, at: Date.now() };
    scrollCalls = [];
    timers = [];
    panel.render(fakeCx);
    for (const t of timers.filter((t) => t.ms === 0)) t.fn(fakeCx);
    expect(scrollCalls.filter((c) => c.kind === "item")).toEqual([]);
    // it looks again shortly
    expect(timers.some((t) => t.ms === 250)).toBe(true);
    panel.asks = card;
    panel.rowsVer = (panel.rowsVer ?? 0) + 1;
    timers = [];
    panel.render(fakeCx);
    for (const t of timers.filter((t) => t.ms === 0)) t.fn(fakeCx);
    const first = panel.rowsMemo.rows.findIndex((r) => r.kind === "cardstrip" && r.first);
    expect(scrollCalls).toContainEqual({ kind: "item", index: first, align: "center" });
  });

  test("another agent's card, or an old request, moves nothing", () => {
    const { panel, ask } = makeChat();
    for (const req of [{ terminal: "t9", ask, at: Date.now() }, { terminal: "t0", ask, at: Date.now() - 60_000 }]) {
      state.shared["chat.jumpreq"] = req;
      scrollCalls = [];
      timers = [];
      panel.render(fakeCx);
      for (const t of timers.filter((t) => t.ms === 0)) t.fn(fakeCx);
      expect(scrollCalls.filter((c) => c.kind === "item")).toEqual([]);
      expect(panel.flash ?? null).toBeNull();
    }
  });
});
