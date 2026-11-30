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
  });
});
