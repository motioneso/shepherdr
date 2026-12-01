import { afterEach, describe, expect, mock, test } from "bun:test";

// Lightweight GPUI builder stub so the real mods/tasks/main.js Tasks view can run its full
// render(cx) / draw(cx) pipeline inside Bun tests without a window.
let clicked = null;
let chipText = null;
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
let mockLayout = { id: "root", children: [{ id: "tasks-thread" }, { content: { mod: "inbox" } }] };
let sharedState = {};
let lastOpenedThread = null;
let terminalsReadCount = 0;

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
    clicked({}, { notify() {} });
    expect(sharedState["tasks.groupby"]).toBe("status");
  });
});
