import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { place, questionAnswered, BG_BUSY_MS, BG_HIDE_MS, queueReason, reportOf, estimated, order, ago, autoPrefix, refOf, taskKey, listKey, inSpace, ownerOf, spaceIdsOf, extrasOf, spaceCtxFor, spaceOfList, tasksCheck, scopeLists, scopeLabel, matches, busyAgain, secondLine, WORKING_AGAIN } from "./tasks.js";
import { REASONS, fit } from "./needs.js";

const NOW = 1_800_000_000_000;
const list = (tasks, more = {}) => ({ slug: "dev-x", prefix: "X", folder: "/f", machine: null, tasks, ...more });
// A task here has a running Coordinator unless it says assistant: false (what the news pass stamps).
const at = (t, live = [], loaded = true) => { const task = { assistant: true, ...t }; return place(list([task]), task, { live, loaded, now: NOW }); };

describe("a task's status (as herdr-task's task_status)", () => {
  test("restart pause wins over state, attention and a blocked agent", () => {
    for (const state of ["running", "ready", "queued", "done"]) {
      const p = at({ id: 1, state, restart_paused: "r1", attention: "Checks failing" }, [{ address: "t1", status: "blocked" }]);
      expect(p).toMatchObject({ section: "queued", needs: null, why: "Paused for a box restart" });
      expect(secondLine(p, null, "Starts soon")).toBe("Paused for a box restart");
    }
    expect(REASONS.paused).toBe("Paused for a box restart");
  });
  test("a held task sits in its own section, whatever its agent does", () => {
    for (const live of [[], [{ address: "t1", status: "blocked" }], [{ address: "t1", status: "idle" }]]) {
      expect(at({ id: 1, state: "running", on_hold: NOW, restart_paused: "r1", attention: "Checks failing" }, live))
        .toMatchObject({ section: "hold", needs: null, why: "On hold" });
    }
    expect(at({ id: 1, state: "done", on_hold: NOW }).section).toBe("done");
    expect(REASONS.hold).toBe("On hold");
  });
  test("the hold marker shows the reason it was given", () => {
    expect(at({ id: 1, state: "running", on_hold: NOW, hold_why: "Waiting on the terrain fix" }, []))
      .toMatchObject({ section: "hold", why: "On hold: Waiting on the terrain fix" });
  });
  test("todo, queued and done come from the record", () => {
    for (const s of ["todo", "queued", "done"]) expect(at({ id: 1, state: s }).section).toBe(s);
  });
  test("an agent asking makes it need you, with herdr-task's words when it has them", () => {
    expect(at({ id: 1, state: "running" }, [{ address: "t1", status: "blocked" }])).toMatchObject({ section: "needs", needs: "asks", why: REASONS.question });
    expect(at({ id: 1, state: "running", waits: "Pick a colour" }, [{ address: "t1", status: "blocked" }]).why).toBe("Pick a colour");
  });
  test("working while its agent works, or while just started", () => {
    expect(at({ id: 1, state: "running" }, [{ address: "t1", status: "working" }]).section).toBe("working");
    expect(at({ id: 1, state: "running", started: NOW - 10_000 }).section).toBe("working");
  });
  test("an idle live agent, or none at all, goes to the Coordinator; with no Coordinator it needs you", () => {
    expect(at({ id: 1, state: "running", started: NOW - 600_000 }, [{ address: "t1", status: "idle" }])).toMatchObject({ section: "working", needs: null, aside: "idle" });
    expect(at({ id: 1, state: "running", started: NOW - 600_000 })).toMatchObject({ section: "working", needs: null, aside: "stopped" });
    expect(at({ id: 1, state: "running", started: NOW - 600_000, assistant: false }, [{ address: "t1", status: "idle" }])).toMatchObject({ section: "needs", needs: "reply" });
    expect(at({ id: 1, state: "running", started: NOW - 600_000, assistant: false })).toMatchObject({ section: "needs", needs: "stopped" });
  });
  test("a machine still loading gives no verdict", () => {
    expect(at({ id: 1, state: "running", started: NOW - 600_000 }, [], false).section).toBe("working");
  });
  test("ready, and merging once asked or merging by itself", () => {
    expect(at({ id: 1, state: "ready" }).section).toBe("ready");
    expect(at({ id: 1, state: "ready", merge_requested: true }, [{ address: "t1", status: "working" }]).section).toBe("merging");
    expect(at({ id: 1, state: "ready", auto_merge: true, pr: { number: 3 } })).toMatchObject({ section: "merging", why: "Merges once its checks pass" });
  });
  test("attention and provider retries", () => {
    expect(at({ id: 1, state: "running", attention: "Checks failed" })).toMatchObject({ section: "working", aside: "attention", why: "Checks failed" });
    expect(at({ id: 1, state: "running", attention: "Checks failed", assistant: false })).toMatchObject({ section: "needs", needs: "attention", why: "Checks failed" });
    const retry = { address: "t1", reason: "Provider overloaded", due: NOW + 90_000 };
    expect(at({ id: 1, state: "running", retry }, [{ address: "t1", status: "idle" }])).toMatchObject({ section: "working", why: "Provider overloaded · Retry in 2m" });
    expect(at({ id: 1, state: "running", retry: { ...retry, over: true } }, [{ address: "t1", status: "idle" }])).toMatchObject({ section: "working", aside: "provider" });
  });
});

test("why a queued task waits", () => {
  const l = list([{ id: 1, state: "running" }, { id: 2, state: "queued", after: [1] }, { id: 3, state: "queued" }], { config: { max_running: 1 } });
  expect(queueReason(l, l.tasks[1], 1)).toBe("after X-1");
  expect(queueReason(l, l.tasks[2], 1)).toBe("Waits: 1 task is running here");
  expect(queueReason(l, { id: 4, state: "queued", held: "vm-a's memory is 92% full" }, 0)).toBe("Waits: vm-a's memory is 92% full");
  expect(queueReason(l, { id: 4, state: "queued" }, 0)).toBe("Starts soon");
  expect(queueReason(l, { id: 4, state: "running", restart_paused: "r1" }, 0)).toBe("Paused for a box restart");
  // Pre-indexed _byId avoids rebuilding Map(list.tasks) per queued row
  const indexed = { ...l, _byId: new Map(l.tasks.map((x) => [x.id, x])) };
  expect(queueReason(indexed, l.tasks[1], 1)).toBe("after X-1");
});

test("what the agent last said, with minutes from its very first estimate", () => {
  const task = (progress) => ({ id: 1, state: "running", progress });
  expect(reportOf(task({ text: "Starting", done: 0, left: 600_000, at: NOW }), "working", null, NOW)).toEqual({ text: "Starting", done: 0, left: 10, paused: false });
  expect(reportOf(task({ text: "Writing tests", done: 40, left: 600_000, at: NOW }), "working", null, NOW).left).toBe(10);
  expect(reportOf(task({ text: "Writing tests", done: 40, at: NOW }), "working", null, NOW).left).toBeNull();
  expect(reportOf(task({ text: "x" }), "ready", null, NOW)).toBeNull();
  expect(reportOf(task(null), "working", { pct: 30, msg: "own words" }, NOW)).toMatchObject({ text: "own words", done: 30 });
  expect(estimated({ left: 1 })).toBe(true);
  expect(estimated({ done: 50 })).toBe(false);
});

test("order, words and keys", () => {
  const rows = [{ task: { id: 2, done_at: 5 } }, { task: { id: 1, done_at: 9 } }];
  expect([...rows].sort(order("done")).map((r) => r.task.id)).toEqual([1, 2]);
  expect([...rows].sort(order("todo")).map((r) => r.task.id)).toEqual([1, 2]);
  const todo = (id, o) => ({ task: { id, ...(o === undefined ? {} : { order: o }) } });
  // Ordered tasks first, by order; the rest after them in the order added.
  expect([todo(1), todo(2, 2), todo(3), todo(4, 1)].sort(order("todo")).map((r) => r.task.id)).toEqual([4, 2, 1, 3]);
  expect([todo(2), todo(1)].sort(order("todo")).map((r) => r.task.id)).toEqual([1, 2]);
  expect(ago(NOW - 3 * 60_000, true, NOW)).toBe("3m ago");
  expect(ago(NOW, true, NOW)).toBe("just now");
  expect(autoPrefix("/x/herdr-app-ttt")).toBe("HAT");
  expect(autoPrefix("/x/shepherdr")).toBe("SHEP");
  expect(refOf({ prefix: "SHEP" }, { id: 7 })).toBe("SHEP-7");
  expect(taskKey({ machine: null, folder: "/f" }, { id: 7 })).toBe(":/f#7");
  expect(matches("ship web", "SHEP-7", "Ship the Web client")).toBe(true);
  expect(fit("one two three four five six seven eight nine ten eleven")).toBe("one two three four five six seven eight…");
});

// The same cases herdr-task's busy_again() passes (test/test_herdr_task.py).
const back = JSON.parse(readFileSync(new URL("./back-to-work.cases.json", import.meta.url), "utf8"));

describe("a Ready task back at work (as herdr-task's busy_again)", () => {
  for (const c of back.cases) test(c.name, () => expect(busyAgain(c.task, c.live, back.now)).toBe(c.expect));
  test("it shows Working, saying so, with no Ready line", () => {
    const task = { id: 7, state: "ready", ready_at: back.now - 600_000, ready_turns: { t1: 5 } };
    const p = place(list([task]), task, { live: [{ address: "t1", status: "working", turn: 5 }], now: back.now });
    expect(p).toMatchObject({ section: "working", why: WORKING_AGAIN });
    expect(secondLine(p, null, null, back.now)).toBe(WORKING_AGAIN);
  });
  test("still Ready while it ends the turn it said ready in, or once idle", () => {
    const task = { id: 7, state: "ready", ready_at: back.now - 5_000, ready_turns: { t1: 5 } };
    expect(place(list([task]), task, { live: [{ address: "t1", status: "working", turn: 4 }], now: back.now }).section).toBe("ready");
    expect(place(list([task]), task, { live: [{ address: "t1", status: "idle", turn: 5 }], now: back.now }).section).toBe("ready");
  });
  test("another machine's window names the agent with its machine and keeps the same turns", () => {
    const task = { id: 7, state: "ready", ready_at: back.now - 600_000, ready_turns: { t3rr: 1 } };
    const at = (address, turn, status = "working") => place(list([task], { machine: "xbmx-1" }), task, { live: [{ address, status, turn }], now: back.now }).section;
    // Same turn as ready, still working in a background shell: Ready, with or without the machine in front.
    expect(at("t3rr", 0)).toBe("ready");
    expect(at("xbmx-1/t3rr", 0)).toBe("ready");
    // A later turn is new work either way.
    expect(at("t3rr", 1)).toBe("working");
    expect(at("xbmx-1/t3rr", 1)).toBe("working");
    expect(at("xbmx-1/t3rr", 0, "idle")).toBe("ready");
  });
  test("asking the person while back at work needs them", () => {
    const task = { id: 7, state: "ready", ready_at: back.now - 600_000, ready_turns: { t1: 5 } };
    expect(place(list([task]), task, { live: [{ address: "t1", status: "blocked", turn: 5 }], now: back.now }).section).toBe("needs");
  });
});

// The same cases herdr-task's status_aside() passes (test/test_herdr_task.py).
const statusCases = JSON.parse(readFileSync(new URL("./task-status.cases.json", import.meta.url), "utf8"));

describe("shared task-status cases", () => {
  for (const c of statusCases.cases) {
    test(c.name, () => {
      const live = c.live.map(({ status_ms, ...a }) => ({ ...a, statusMs: status_ms }));
      const p = place(list([c.task]), c.task, { live, now: statusCases.now });
      expect({ section: p.section, needs: p.needs, aside: p.aside }).toEqual(c.expect);
    });
  }
  test("a question is answered once a worker is on a later turn; a reviewer's turn does not count", () => {
    const task = { question: { text: "?", at: 1, turns: { t1: 3 } } };
    expect(questionAnswered(task, [{ address: "t1", status: "working", turn: 3, role: "worker" }])).toBe(true);
    expect(questionAnswered(task, [{ address: "t1", status: "idle", turn: 3, role: "worker" }])).toBe(false);
    expect(questionAnswered(task, [{ address: "t1", status: "idle", turn: 4, role: "worker" }])).toBe(true);
    expect(questionAnswered(task, [{ address: "t1", status: "working", turn: 2, role: "worker" }])).toBe(false);
    expect(questionAnswered(task, [{ address: "xbmx-1/t1", status: "working", turn: 3, role: "worker" }])).toBe(true);
    expect(questionAnswered(task, [{ address: "xbmx-1/t1", status: "working", turn: 2, role: "worker" }])).toBe(false);
    expect(questionAnswered(task, [{ address: "xbmx-1/t1", status: "idle", turn: 3, role: "worker" }])).toBe(false);
    expect(questionAnswered(task, [{ address: "t9", status: "working", turn: 0, role: "reviewer" }])).toBe(false);
    expect(BG_BUSY_MS).toBe(150_000);
    expect(BG_HIDE_MS).toBe(20 * 60_000);
  });
  test("a flagged question shows its own words, else the standard reason", () => {
    const live = [{ address: "t1", status: "idle", turn: 3 }];
    const t = (text) => ({ id: 1, state: "running", started: 0, question: { text, at: 1, turns: { t1: 3 } } });
    expect(place(list([t("Ship to prod?")]), t("Ship to prod?"), { live, now: NOW }).why).toBe("Ship to prod?");
    expect(place(list([t("")]), t(""), { live, now: NOW }).why).toBe(REASONS.flagged);
  });
  test("warm_handoff_pending does not mark a ready task working-again or answer a flagged question", () => {
    const live = [{ address: "t1", status: "working", turn: 5, role: "worker" }];
    const readyTask = { id: 1, state: "ready", ready_at: NOW - 600_000, ready_turns: { t1: 5 }, warm_handoff_pending: { at: NOW - 10_000 } };
    expect(place(list([readyTask]), readyTask, { live, now: NOW }).section).toBe("ready");
    const askTask = { id: 2, state: "running", started: 0, question: { text: "Deploy?", at: 1, turns: { t1: 5 } }, warm_handoff_pending: { at: NOW - 10_000 } };
    expect(questionAnswered(askTask, live, NOW)).toBe(false);
    expect(place(list([askTask]), askTask, { live, now: NOW }).section).toBe("needs");
    const idleRunTask = { id: 3, state: "running", started: 0, assistant: false, warm_handoff_pending: { at: NOW - 10_000 } };
    expect(place(list([idleRunTask]), idleRunTask, { live, now: NOW }).section).toBe("needs");
  });
});

describe("Tasks All-spaces toggle and space scoping", () => {
  const gen = { slug: "general", folder: "/work/general", machine: null, prefix: "GENE", tasks: [] };
  const ranger = { slug: "ranger", folder: "/work/ranger", machine: null, prefix: "RANG", tasks: [] };
  const rangerGame = { slug: "ranger-game", folder: "/projects/ranger-game", machine: null, prefix: "RG", tasks: [] };
  const macGen = { slug: "general", folder: "/work/general", machine: "laptop", prefix: "GENE", tasks: [] };
  const all = [gen, ranger, rangerGame, macGen];
  const extras = { Ranger: ["/projects/ranger-game"] };

  test("listKey distinguishes identical folder paths across machines", () => {
    expect(listKey(gen)).toBe(":/work/general");
    expect(listKey(macGen)).toBe("laptop:/work/general");
  });

  test("inSpace matches active folder, configured extraFolders, and same machine only", () => {
    const activeGen = { name: "General", folder: "/work/general", machine: null };
    const activeRanger = { name: "Ranger", folder: "/work/ranger", machine: null };
    expect(inSpace(gen, activeGen, extras)).toBe(true);
    expect(inSpace(macGen, activeGen, extras)).toBe(false);
    expect(inSpace(ranger, activeGen, extras)).toBe(false);
    expect(inSpace(ranger, activeRanger, extras)).toBe(true);
    expect(inSpace(rangerGame, activeRanger, extras)).toBe(true);
  });

  test("inSpace includes folders inside the space folder, but not another space's, home's, or lookalikes", () => {
    const space = { name: "app-research", folder: "/media/ben/Downloads/app-research", machine: null };
    const sub = { folder: "/media/ben/Downloads/app-research/uad", machine: null };
    const deep = { folder: "/media/ben/Downloads/app-research/uad/x", machine: null };
    expect(inSpace(sub, space, null, {})).toBe(true);
    expect(inSpace(deep, space, null, {})).toBe(true);
    expect(inSpace({ folder: "/media/ben/Downloads/app-research-old", machine: null }, space, null, {})).toBe(false);
    expect(inSpace({ ...sub, machine: "laptop" }, space, null, {})).toBe(false);
    // a nested space owns its own folder
    const others = [{ folder: sub.folder, machine: null }];
    expect(inSpace(sub, space, null, { others })).toBe(false);
    expect(inSpace(deep, space, null, { others })).toBe(false);
    // a space at home owns no subfolders
    const home = { name: "Home", folder: "~/user", machine: null };
    expect(inSpace({ folder: "~/user/Jarv1s", machine: null }, home, null, { home: "~/user" })).toBe(false);
    expect(inSpace({ folder: "~/user", machine: null }, home, null, { home: "~/user" })).toBe(true);
    expect(inSpace(sub, space, null, { home: "~/user", others: [] })).toBe(true);
  });

  // GENE-206: the Ranger space was renamed "ranger" and moved folder; its list's tasks name two dead space ids
  // besides the live one. Neither the name-keyed extra folders nor the one-owner rule matched it.
  test("a renamed, moved space keeps its list: extra folders match any case, dead space ids are ignored", () => {
    const rangerSpace = { id: "spf30d", name: "ranger", folder: "/projects/ranger-terrain-grass", machine: null };
    const genSpace = { id: "sp890", name: "general", folder: "/work/general", machine: null };
    const spaces = [rangerSpace, genSpace];
    const game = { folder: "/projects/ranger-game", machine: null, tasks: [{ space: "spranger" }, { space: "spf0ec" }, { space: "spf30d" }, {}] };
    const list = { ...game, spaceIds: spaceIdsOf(game.tasks) };
    expect(inSpace(list, rangerSpace, extras, spaceCtxFor(spaces, rangerSpace))).toBe(true);
    expect(inSpace(list, rangerSpace, null, spaceCtxFor(spaces, rangerSpace))).toBe(true);
    expect(inSpace(list, genSpace, null, spaceCtxFor(spaces, genSpace))).toBe(false);
    expect(extrasOf({ Ranger: ["/a"] }, "ranger")).toEqual(["/a"]);
    expect(extrasOf({ Ranger: ["/a"], ranger: ["/b"] }, "RANGER")).toEqual(["/a", "/b"]);
    expect(extrasOf(null, "ranger")).toEqual([]);
    expect(ownerOf(game.tasks, new Set(["spf30d", "sp890"]))).toBe("spf30d");
    expect(ownerOf(game.tasks)).toBe(null);
    expect(ownerOf([{ space: "spf30d" }, { space: "sp890" }], new Set(["spf30d", "sp890"]))).toBe(null);
    expect(spaceOfList(list, spaces, extras)).toBe("spf30d");
    expect(spaceOfList({ folder: "/work/general", machine: null, spaceIds: [] }, spaces, extras)).toBe("sp890");
    expect(spaceOfList({ folder: "/nowhere", machine: null, spaceIds: ["spdead"] }, spaces, extras)).toBe(null);
  });

  // Ben renames spaces. An entry keyed by the space id survives any rename; one keyed by name survives the
  // space being made again under that name. Here no task names the live id, so only the extras can match.
  test("extra folders keyed by space id survive a full rename", () => {
    const byId = { "spf30d": ["/projects/ranger-game"], Ranger: ["/projects/ranger-game"] };
    const renamed = { id: "spf30d", name: "game", folder: "/projects/ranger-terrain-grass", machine: null };
    const remade = { id: "spnew1", name: "ranger", folder: "/projects/ranger-terrain-grass", machine: null };
    const other = { id: "sp890", name: "general", folder: "/work/general", machine: null };
    const list = { folder: "/projects/ranger-game", machine: null, spaceIds: ["spgone"] };
    for (const s of [renamed, remade]) expect(inSpace(list, s, byId, spaceCtxFor([s, other], s))).toBe(true);
    expect(inSpace(list, other, byId, spaceCtxFor([renamed, other], other))).toBe(false);
    expect(extrasOf(byId, renamed)).toEqual(["/projects/ranger-game"]);
    expect(extrasOf(byId, { id: "machine/spf30d", name: "x" })).toEqual(["/projects/ranger-game"]);
    expect(extrasOf(byId, { id: "spf30d", name: "Ranger" })).toEqual(["/projects/ranger-game"]);
    expect(extrasOf(byId, { id: null, name: "" })).toEqual([]);
  });

  test("tasksCheck: each space's panel count matches the web app's, and names the tasks that differ", () => {
    const rangerSpace = { id: "spf30d", name: "ranger", folder: "/projects/ranger-terrain-grass", machine: null };
    const genSpace = { id: "sp890", name: "general", folder: "/work/general", machine: null };
    const spaces = [rangerSpace, genSpace];
    const game = { folder: "/projects/ranger-game", prefix: "RG", tasks: [{ id: 1, space: "spranger" }, { id: 2, space: "spf30d" }, { id: 3 }] };
    const gen = { folder: "/work/general", prefix: "GENE", tasks: [{ id: 1, space: "sp890" }, { id: 2 }] };
    const ok = tasksCheck(spaces, [game, gen], extras, "/u");
    expect(ok.mismatches).toEqual([]);
    expect(ok.spaces.map((s) => [s.name, s.panel, s.web])).toEqual([["ranger", 3, 3], ["general", 2, 2]]);
    // a task started in ranger but kept in general's list: the web app puts it in ranger, the panel in general
    const odd = { ...gen, tasks: [...gen.tasks, { id: 3, space: "spf30d" }] };
    const bad = tasksCheck(spaces, [game, odd], extras, "/u");
    expect(bad.mismatches.map((m) => [m.name, m.onlyPanel, m.onlyWeb])).toEqual([["ranger", [], ["GENE-3"]], ["general", ["GENE-3"], []]]);
  });

  test("a list whose tasks all name the space shows there, wherever its folder is", () => {
    const ha = { id: "sp0c5", name: "Home Assistant", folder: "/work/homeass", machine: null };
    const work = { folder: "/mnt/unity-nvme2/work/home-assistant/blinds-research", machine: null, owner: ownerOf([{ space: "sp0c5" }, {}]) };
    expect(inSpace(work, ha, null, { home: "~/user", others: [] })).toBe(true);
    expect(inSpace({ ...work, machine: "laptop" }, ha, null, {})).toBe(false);
    expect(inSpace(work, { ...ha, id: "sp999" }, null, {})).toBe(false);
    expect(inSpace(work, { ...ha, id: "laptop/sp0c5", machine: null }, null, {})).toBe(true);
    expect(ownerOf([{ space: "sp1" }, { space: "sp2" }])).toBe(null);
    expect(ownerOf([{}, {}])).toBe(null);
    expect(ownerOf([{ space: "laptop/sp1" }, { space: "sp1" }])).toBe("sp1");
  });

  test("scopeLists shows current space when All is off, all spaces when on, and narrows to picked spaces", () => {
    const activeGen = { name: "General", folder: "/work/general", machine: null };
    expect(scopeLists(all, { allSpaces: false, activeSpace: activeGen, extraFolders: extras })).toEqual([gen]);
    expect(scopeLists(all, { allSpaces: true, activeSpace: activeGen, extraFolders: extras })).toEqual(all);
    // Narrow to two picked spaces in All mode
    const picked = new Set([listKey(ranger), listKey(macGen)]);
    expect(scopeLists(all, { allSpaces: true, activeSpace: activeGen, extraFolders: extras, selectedSpaces: picked })).toEqual([ranger, macGen]);
    // Stale selection (no matching list) falls back to all spaces rather than blanking the panel
    expect(scopeLists(all, { allSpaces: true, activeSpace: activeGen, extraFolders: extras, selectedSpaces: new Set([":/gone"]) })).toEqual(all);
    // Selected spaces are ignored while All is off
    expect(scopeLists(all, { allSpaces: false, activeSpace: activeGen, extraFolders: extras, selectedSpaces: picked })).toEqual([gen]);
  });

  test("scopeLabel formats header subtitle cleanly for both modes", () => {
    expect(scopeLabel({ allSpaces: false, activeSpaceName: "General" })).toBe("General");
    expect(scopeLabel({ allSpaces: true, activeSpaceName: "General", selectedNames: [] })).toBe("All spaces");
    expect(scopeLabel({ allSpaces: true, activeSpaceName: "General", selectedNames: ["Ranger"] })).toBe("Ranger");
    expect(scopeLabel({ allSpaces: true, activeSpaceName: "General", selectedNames: ["General", "Ranger"] })).toBe("2 spaces");
  });
});
