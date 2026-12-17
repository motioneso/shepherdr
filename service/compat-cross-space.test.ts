import { describe, expect, test } from "bun:test";
import { Compat } from "./compat.ts";

describe("Compat cross-space task disambiguation", () => {
  test("two spaces with identical task refs (GENE-1) get unique ids and route actions to their own folder", () => {
    const compat = new Compat();
    const snap = compat.snapshot({
      host: "server",
      user: "Ben",
      machines: [{ name: "server", here: true, state: "connected" }],
      spaces: [
        { id: "sp-a", name: "alpha-general", folder: "/tmp/alpha/general", machine: null, assistant: null, assistantStatus: "idle", tabs: [] },
        { id: "sp-b", name: "beta-general", folder: "/tmp/beta/general", machine: null, assistant: null, assistantStatus: "idle", tabs: [] },
      ],
      sections: [],
      rows: [
        {
          id: 1, ref: "GENE-1", slug: "alpha-general", folder: "/tmp/alpha/general", machine: null,
          key: ":/tmp/alpha/general#1", title: "Alpha task", section: "ready", list: "alpha-general", space: "sp-a",
        },
        {
          id: 1, ref: "GENE-1", slug: "beta-general", folder: "/tmp/beta/general", machine: null,
          key: ":/tmp/beta/general#1", title: "Beta task", section: "ready", list: "beta-general", space: "sp-b",
        },
        {
          id: 2, ref: "UNIQ-2", slug: "beta-general", folder: "/tmp/beta/general", machine: null,
          key: ":/tmp/beta/general#2", title: "Unique task", section: "todo", list: "beta-general", space: "sp-b",
        },
      ],
    });

    expect(snap.tasks).toHaveLength(3);
    const alpha = snap.tasks.find((t) => t.name === "Alpha task")!;
    const beta = snap.tasks.find((t) => t.name === "Beta task")!;
    const uniq = snap.tasks.find((t) => t.name === "Unique task")!;

    // Unique refs stay bare ("UNIQ-2"); colliding refs are disambiguated by slug while keeping ":GENE-1" at the end
    expect(uniq.id).toBe("UNIQ-2");
    expect(alpha.id).toBe("alpha-general:GENE-1");
    expect(beta.id).toBe("beta-general:GENE-1");
    expect(alpha.id).not.toBe(beta.id);

    // Every task lookup routes strictly to its own space's folder and pin key
    expect(compat.taskOf(alpha.id)).toMatchObject({ ref: "GENE-1", folder: "/tmp/alpha/general", pin: ":/tmp/alpha/general#1" });
    expect(compat.taskOf(beta.id)).toMatchObject({ ref: "GENE-1", folder: "/tmp/beta/general", pin: ":/tmp/beta/general#1" });
    expect(compat.taskOf(uniq.id)).toMatchObject({ ref: "UNIQ-2", folder: "/tmp/beta/general", pin: ":/tmp/beta/general#2" });

    // tasksFor() on a disambiguated worker chat resolves strictly to that space's tasks
    expect(compat.tasksFor(`${alpha.id}/worker`).map((r) => r.title)).toEqual(["Alpha task"]);
    expect(compat.tasksFor(`${beta.id}/worker`).map((r) => r.title)).toEqual(["Beta task", "Unique task"]);
  });

  test("automationsBySpace resolves colliding last_task to its own disambiguated id and honours extraFolders", () => {
    const compat = new Compat();
    compat.shared = {
      value: (k: string) => (k === "tasks.extraFolders" ? { "alpha-general": ["/tmp/alpha/extra"] } : null),
      set: async () => {},
    };
    const snap = compat.snapshot({
      host: "server",
      user: "Ben",
      machines: [{ name: "server", here: true, state: "connected" }],
      spaces: [
        { id: "sp-a", name: "alpha-general", folder: "/tmp/alpha/general", machine: null, assistant: null, assistantStatus: "idle", tabs: [] },
        { id: "sp-b", name: "beta-general", folder: "/tmp/beta/general", machine: null, assistant: null, assistantStatus: "idle", tabs: [] },
      ],
      sections: [],
      rows: [
        {
          id: 1, ref: "GENE-1", slug: "alpha-general", folder: "/tmp/alpha/general", machine: null,
          key: ":/tmp/alpha/general#1", title: "Alpha task", section: "ready", list: "alpha-general", space: "sp-a",
        },
        {
          id: 1, ref: "GENE-1", slug: "beta-general", folder: "/tmp/beta/general", machine: null,
          key: ":/tmp/beta/general#1", title: "Beta task", section: "ready", list: "beta-general", space: "sp-b",
        },
      ],
      automations: [
        { id: "auto-a", title: "Alpha nightly", folder: "/tmp/alpha/general", machine: null, last_task: "GENE-1", when: "every day" },
        { id: "auto-b", title: "Beta nightly", folder: "/tmp/beta/general", machine: null, last_task: "GENE-1", when: "every day" },
        { id: "auto-extra", title: "Alpha extra-folder job", folder: "/tmp/alpha/extra", machine: null, when: "every hour" },
      ],
    });

    expect(snap.automations!["sp-a"].map((a: any) => ({ name: a.name, task: a.task }))).toEqual([
      { name: "Alpha nightly", task: "alpha-general:GENE-1" },
      { name: "Alpha extra-folder job", task: undefined },
    ]);
    expect(snap.automations!["sp-b"].map((a: any) => ({ name: a.name, task: a.task }))).toEqual([
      { name: "Beta nightly", task: "beta-general:GENE-1" },
    ]);
  });

  test("Coordinator chat worker ask card points by.chat to the disambiguated colliding task id", async () => {
    const compat = new Compat();
    const betaAsk = {
      id: "ask-1",
      at: 1000,
      words: { kind: "questions", questions: [{ text: "Proceed?", multi: false, options: [{ name: "Yes" }] }] },
    };
    compat.asks = {
      open: new Map(),
      of: (addr: string) => (addr === "w-beta" ? [betaAsk] : []),
      endsOf: () => [],
    } as any;
    compat.snapshot({
      host: "server",
      user: "Ben",
      machines: [{ name: "server", here: true, state: "connected" }],
      spaces: [
        { id: "sp-a", name: "alpha-general", folder: "/tmp/alpha/general", machine: null, assistant: "coord-a", assistantStatus: "idle", tabs: [] },
        { id: "sp-b", name: "beta-general", folder: "/tmp/beta/general", machine: null, assistant: "coord-b", assistantStatus: "idle", tabs: [] },
      ],
      sections: [],
      rows: [
        {
          id: 1, ref: "GENE-1", slug: "alpha-general", folder: "/tmp/alpha/general", machine: null,
          key: ":/tmp/alpha/general#1", title: "Alpha task", section: "work", list: "alpha-general", space: "sp-a", worker: "w-alpha",
        },
        {
          id: 1, ref: "GENE-1", slug: "beta-general", folder: "/tmp/beta/general", machine: null,
          key: ":/tmp/beta/general#1", title: "Beta task", section: "work", list: "beta-general", space: "sp-b", worker: "w-beta",
        },
      ],
    });
    const chat = await compat.chat("p:sp-b", {
      conv: {
        items: [
          { id: "u1", kind: "user", at: 900, text: "Check #GENE-1 please" },
        ],
      },
    }, null);
    const userMsg = chat.messages.find((m: any) => m.id === "u1") as any;
    expect(userMsg?.mentions).toEqual([
      { task: "beta-general:GENE-1", ref: "GENE-1", title: "Beta task" },
    ]);
    const askMsg = chat.messages.find((m: any) => m.id === "ask:ask-1") as any;
    expect(askMsg).toBeTruthy();
    expect(askMsg.question.by).toEqual({
      ref: "GENE-1",
      title: "Beta task",
      chat: "beta-general:GENE-1/worker",
    });
  });

  test("a renamed, moved space keeps its list: lowercase name, list in another folder, tasks naming dead spaces", () => {
    const compat = new Compat();
    compat.shared = {
      value: (k: string) => (k === "tasks.extraFolders" ? { Ranger: ["/tmp/r/game"] } : null),
      set: async () => {},
    };
    const row = (id: number, space: string | null) => ({
      id, ref: `RANG-${id}`, slug: "ranger-game", folder: "/tmp/r/game", machine: null,
      key: `:/tmp/r/game#${id}`, title: `Ranger ${id}`, section: "todo", list: "ranger-game", ...(space ? { space } : {}),
    });
    const snap = compat.snapshot({
      host: "server",
      user: "Ben",
      machines: [{ name: "server", here: true, state: "connected" }],
      spaces: [
        { id: "sp-r", name: "ranger", folder: "/tmp/r/terrain", machine: null, assistant: null, assistantStatus: "idle", tabs: [] },
        { id: "sp-g", name: "general", folder: "/tmp/g", machine: null, assistant: null, assistantStatus: "idle", tabs: [] },
      ],
      sections: [],
      rows: [row(1, "sp-r"), row(2, "sp-dead"), row(3, null)],
    });

    expect(snap.tasks.map((t: any) => t.place)).toEqual(["sp-r", "sp-r", "sp-r"]);
  });
});
