// herdr.chat labels written by another machine's window: the rule (core/chat-label.js), its loader
// (lib/own-pane.js) and every shared reader of the label, with each herdr call faked. The server is
// "xbmx-1" to the Mac; the Mac is "abl10". The Mac started the server's Coordinator t29h, so its label
// reads "xbmx-1/pecc" while the chat pane here is "pecc".
import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { localPane, selfNames } from "./chat-label.js";

const load = (file, deps, names) => {
  const source = readFileSync(new URL(`../lib/${file}`, import.meta.url), "utf8")
    .replace(/^(import|export) (\* as \w+ |\{[^}]*\} )?from "[^"]*";\n/gm, "")
    .replace(/^import[\s\S]*?;\n/gm, "").replace(/^export /gm, "");
  return new Function(...Object.keys(deps), `${source}\nreturn { ${names.join(", ")} };`)(...Object.values(deps));
};

// lib/own-pane.js with the two files' text and this window's machines.
function ownPane({ settings = null, hold = '{"machine":"xbmx-1"}', remotes = [], panes = [] } = {}) {
  const files = { "/h/.herdr/shepherdr.json": settings, "/h/.herdr/machine-hold.json": hold };
  return load("own-pane.js", {
    home: () => "/h", panes: () => panes.map((pane) => ({ pane })), machines: () => remotes.map((name) => ({ name })), localPane, selfNames,
    readTextFile: async (f) => { if (files[f] == null) throw new Error("no file"); return files[f]; },
  }, ["paneOf", "loadSelf", "learnSelf", "selfNow"]);
}

describe("the rule", () => {
  test("drops this computer's own name", () => {
    expect(localPane("xbmx-1/pecc", ["xbmx-1"])).toBe("pecc");
  });
  test("keeps another machine's name and any name it doesn't know", () => {
    expect(localPane("abl10/pecc", ["xbmx-1"])).toBe("abl10/pecc");
    expect(localPane("mystery/pecc", [])).toBe("mystery/pecc");
  });
  test("keeps a name this window also has as a machine", () => {
    expect(localPane("xbmx-1/pecc", ["xbmx-1"], ["xbmx-1"])).toBe("xbmx-1/pecc");
  });
  test("passes a plain pane id and nothing through", () => {
    expect(localPane("pecc", ["xbmx-1"])).toBe("pecc");
    expect(localPane(null, ["xbmx-1"])).toBe(null);
  });
  test("learns this computer's names from the settings and hold files", () => {
    expect(selfNames('{"here":"abl10"}', '{"machine":"xbmx-1","limits":{}}')).toEqual(["abl10", "xbmx-1"]);
    expect(selfNames('{"everywhere":{}}', '{"machine":null}')).toEqual([]);
    expect(selfNames(null, "not json")).toEqual([]);
    expect(selfNames(null, '{"machine":"a/b"}')).toEqual([]);
  });
});

describe("the loader", () => {
  test("drops the name from the hold file once it is read", async () => {
    const o = ownPane();
    await o.loadSelf();
    expect(o.paneOf("xbmx-1/pecc")).toBe("pecc");
    expect(o.paneOf("abl10/pecc")).toBe("abl10/pecc");
  });
  test("drops nothing while the files are missing", async () => {
    const o = ownPane({ hold: null });
    await o.loadSelf();
    expect(o.paneOf("xbmx-1/pecc")).toBe("xbmx-1/pecc");
  });
  test("uses a name a chat proved local", async () => {
    const o = ownPane({ hold: null });
    await o.loadSelf();
    o.learnSelf("xbmx-1");
    expect(o.paneOf("xbmx-1/pecc")).toBe("pecc");
  });
  test("keeps a name this window has as a machine", async () => {
    const o = ownPane({ remotes: ["xbmx-1"] });
    await o.loadSelf();
    expect(o.paneOf("xbmx-1/pecc")).toBe("xbmx-1/pecc");
  });
  test("a plain label on another machine's terminal names that machine's pane", async () => {
    const o = ownPane({ hold: null, remotes: ["xbmx-1"] });
    await o.loadSelf();
    expect(o.paneOf("pecc", "xbmx-1/t29h")).toBe("xbmx-1/pecc");
    expect(o.paneOf("pecc", "t14")).toBe("pecc");
    expect(o.paneOf("pecc")).toBe("pecc");
    expect(o.paneOf("abl10/pecc", "xbmx-1/t29h")).toBe("abl10/pecc");
    expect(o.paneOf(null, "xbmx-1/t29h")).toBe(null);
  });
  test("a plain label naming a pane this window has stays its own", async () => {
    const o = ownPane({ hold: null, remotes: ["xbmx-1"], panes: ["pmine"] });
    await o.loadSelf();
    expect(o.paneOf("pmine", "xbmx-1/t29h")).toBe("pmine");
    expect(o.paneOf("pecc", "xbmx-1/t29h")).toBe("xbmx-1/pecc");
  });
});

// One window's state for the readers: the Coordinator chat pane "pecc" in tab "ttab" of space "sgen".
async function server(label) {
  const o = ownPane();
  await o.loadSelf();
  const terminals = [{ address: "t29h", state: "live", status: "idle", labels: { "herdr.chat": label, "herdr.role": "coordinator", "herdr.space": "sgen" } }];
  const panes = [{ pane: "pecc", mod: "chat", tab: "ttab" }];
  const spaces = [{ id: "sgen", name: "general", machine: "", tabs: [{ id: "ttab", index: 0, name: "Chat" }] }];
  return {
    paneOf: o.paneOf, terminals: () => terminals, panes: () => panes, spaces: () => spaces, allSpaces: () => spaces,
    focused: () => ({ tab: "ttab", pane: null }), window: () => ({ active: true }), shared: () => null,
    machines: () => [], home: () => "/h", T: terminals[0], P: panes,
  };
}
const stubs = (names) => Object.fromEntries(names.map((n) => [n, () => null]));

describe("each reader finds the chat pane behind a label from the Mac", () => {
  for (const [label, found] of [["xbmx-1/pecc", true], ["abl10/pecc", false]]) {
    const what = found ? "finds it for this computer's own name" : "doesn't for the Mac's name";

    test(`unread: on screen ${what}`, async () => {
      const w = await server(label);
      const { onScreen } = load("unread.js", { ...stubs(["hc", "muted", "isUnread", "assistantIn"]), READ: "herdr.chat.read", ...w }, ["onScreen"]);
      expect(onScreen(w.T, w.P)).toBe(found);
    });

    test(`inbox: the chat showing a terminal ${what}`, async () => {
      const w = await server(label);
      const { chatOf } = load("inbox.js", { ...stubs(["exec", "appHome", "setShared", "watchFolder", "readTextFile", "writeTextFile", "playSound", "settings", "run", "layout", "agents", "notifies", "spaceOfTerminal", "toast", "whoOf", "fit", "reqReason", "reportReason", "needKind"]), LINE_MAX: 160, REASONS: {}, ...w }, ["chatOf"]);
      expect(chatOf("t29h")).toBe(found ? "pecc" : null);
    });

    test(`coordinator: a tab's and a space's Coordinator ${what}`, async () => {
      const w = await server(label);
      const c = load("coordinator.js", { ...stubs(["appExec", "appHome", "exec", "hc", "run", "openOverlay", "setShared", "readTextFile", "logSpace", "toast", "plainError"]), ...w }, ["coordinatorIn", "runningAssistant", "folderOf"]);
      expect(c.coordinatorIn("ttab")?.address ?? null).toBe(found ? "t29h" : null);
      // Shown in its chat here, a new tab doesn't take it over.
      expect(c.runningAssistant({ id: "sgen", machine: "" })?.address ?? null).toBe(found ? null : "t29h");
    });

    test(`parked: the agents behind chats ${what}`, async () => {
      const w = await server(label);
      const { chatAgents } = load("parked.js", { ...stubs(["exec", "hc", "appHome", "notify"]), ...w }, ["chatAgents"]);
      expect(chatAgents().map((a) => a.pane)).toEqual(found ? ["pecc"] : []);
    });

    test(`secrets: the space an agent works in ${what}`, async () => {
      const w = await server(label);
      w.T.labels = { "herdr.chat": label };
      const { placeOf } = load("secrets.js", { ...stubs(["appHome", "exec", "hc", "readTextFile", "writeTextFile", "serviceRuns", "asksIn", "keptLine", "declinedLine"]), NAME: /x/, ASK: {}, ...w }, ["placeOf"]);
      expect(placeOf("t29h").space).toBe(found ? "sgen" : null);
    });
  }
});

describe("labels on another machine's terminals", () => {
  test("secrets: a Mac agent whose chat is a pane here works in that pane's space", async () => {
    const w = await server("xbmx-1/pecc");
    w.T.address = "abl10/t5";
    w.T.labels = { "herdr.chat": "xbmx-1/pecc" };
    const { placeOf } = load("secrets.js", { ...stubs(["appHome", "exec", "hc", "readTextFile", "writeTextFile", "serviceRuns", "asksIn", "keptLine", "declinedLine"]), NAME: /x/, ASK: {}, ...w }, ["placeOf"]);
    expect(placeOf("abl10/t5")).toEqual({ machine: "abl10", space: "sgen" });
  });
  test("the Terminal/Chat switch and the Tasks panel read the label through the helper", () => {
    const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    const sw = read("mods/pane-chat/main.js");
    expect(sw.match(/paneOf\(/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(read("mods/tasks/main.js")).toContain('m && !chat.includes("/") ? `${m}/${chat}` : paneOf(chat)');
  });
});
