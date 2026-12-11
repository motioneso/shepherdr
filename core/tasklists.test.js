import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ListsStore, READ_CHUNK } from "./tasklists.js";

// A throwaway ~/.herdr/tasks shaped like Moss's: one big list that reads first, a smaller one after.
function fixtureHome() {
  const home = mkdtempSync(join(tmpdir(), "lists-"));
  const dir = join(home, ".herdr", "tasks");
  mkdirSync(dir, { recursive: true });
  const tasks = (n) => Array.from({ length: n }, (_, i) => ({ id: i + 1, title: `task ${i + 1} ${"x".repeat(400)}`, state: "done" }));
  writeFileSync(join(dir, "Jarv1s.json"), JSON.stringify({ folder: "/srv/x/Jarv1s", tasks: tasks(2000) }));
  writeFileSync(join(dir, "general.json"), JSON.stringify({ folder: "/srv/x/general", tasks: tasks(20) }));
  return home;
}

// What exec resolves for the panel's real read script run by a real shell.
const shellExec = (home) => (cmd, args) => new Promise((resolve, reject) =>
  execFile(cmd, args, { env: { ...process.env, HOME: home }, maxBuffer: 64e6 }, (err, stdout, stderr) => (err && !stdout ? reject(err) : resolve({ code: 0, stdout, stderr }))));

const build = (d) => ({ ...d, machine: "mac" });
const folders = (store) => (store.byMachine.get("mac") ?? []).map((l) => l.folder).sort();
const FULL = ["/srv/x/Jarv1s", "/srv/x/general"];

test("a read cut short (timeout, dropped line) keeps the lists already shown", async () => {
  const home = fixtureHome();
  const real = shellExec(home);
  let cut = false;
  const exec = async (...a) => { const r = await real(...a); return cut ? { ...r, stdout: r.stdout.slice(0, Math.floor(r.stdout.length / 3)) } : r; };
  const store = new ListsStore(exec);
  await store.load("mac", build);
  expect(folders(store)).toEqual(FULL);
  cut = true;
  await store.load("mac", build);
  expect(folders(store)).toEqual(FULL);
});

test("a read that fails with nothing printed keeps the lists already shown", async () => {
  const home = fixtureHome();
  const real = shellExec(home);
  let fail = false;
  const exec = async (...a) => (fail ? { code: 1, stdout: "", stderr: "line lost" } : real(...a));
  const store = new ListsStore(exec);
  await store.load("mac", build);
  fail = true;
  await store.load("mac", build);
  expect(folders(store)).toEqual(FULL);
});

test("a read that rejects keeps the lists already shown", async () => {
  const home = fixtureHome();
  const real = shellExec(home);
  let fail = false;
  const exec = async (...a) => { if (fail) throw new Error("machine unreachable"); return real(...a); };
  const store = new ListsStore(exec);
  await store.load("mac", build);
  fail = true;
  const r = await store.load("mac", build);
  expect(r.error).toBe("machine unreachable");
  expect(folders(store)).toEqual(FULL);
});

test("a read that never finishes does not block the reads after it", async () => {
  const home = fixtureHome();
  const real = shellExec(home);
  let clock = 1_000_000;
  let hang = true;
  const exec = (...a) => (hang ? new Promise(() => {}) : real(...a));
  const store = new ListsStore(exec, { now: () => clock });
  store.load("mac", build);                 // the line dies: this never settles
  clock += 10_000;
  await store.load("mac", build);           // the next 10 s tick, still waiting
  expect(folders(store)).toEqual([]);
  clock += 5 * 60_000;                      // minutes later, the line is back
  hang = false;
  await store.load("mac", build);
  expect(folders(store)).toEqual(FULL);
});

test("a read that finishes late does not replace a newer one", async () => {
  const home = fixtureHome();
  const real = shellExec(home);
  let clock = 1_000_000;
  let release;
  let first = true;
  const exec = (...a) => {
    if (first) { first = false; return new Promise((res) => { release = () => res({ code: 0, stdout: "", stderr: "" }); }); }
    return real(...a);
  };
  const store = new ListsStore(exec, { now: () => clock });
  store.load("mac", build);
  clock += 5 * 60_000;
  await store.load("mac", build);
  expect(folders(store)).toEqual(FULL);
  release();
  await new Promise((r) => setTimeout(r, 20));
  expect(folders(store)).toEqual(FULL);
});

test("a request during a read asks for one more read, and a fresh read reports busy", async () => {
  const home = fixtureHome();
  const real = shellExec(home);
  let release;
  const gate = new Promise((r) => { release = r; });
  const exec = async (...a) => { await gate; return real(...a); };
  const store = new ListsStore(exec);
  const first = store.load("mac", build);
  const second = await store.load("mac", build);
  expect(second.busy).toBe(true);
  release();
  expect((await first).again).toBe(true);
  expect(folders(store)).toEqual(FULL);
});

test("a first read cut short leaves the machine without lists and says why", async () => {
  const store = new ListsStore(async () => ({ code: 0, stdout: "Jarv1s.json\n{\"folder\":\"/x\",\"tas", stderr: "" }));
  const r = await store.load("mac", build);
  expect(r.error).toBe("the read was cut short");
  expect(store.byMachine.has("mac")).toBe(false);
});

test("a machine dropped while it is read does not get its lists back", async () => {
  const home = fixtureHome();
  const real = shellExec(home);
  let release;
  const gate = new Promise((r) => { release = r; });
  const store = new ListsStore(async (...a) => { await gate; return real(...a); });
  const pending = store.load("mac", build);
  store.drop("mac");
  release();
  await pending;
  expect(store.byMachine.has("mac")).toBe(false);
});

test("a read ending in blank space after the end line still counts as complete", async () => {
  const home = fixtureHome();
  const real = shellExec(home);
  const store = new ListsStore(async (...a) => { const r = await real(...a); return { ...r, stdout: `${r.stdout}\n \n` }; });
  await store.load("mac", build);
  expect(folders(store)).toEqual(FULL);
});

test("total files larger than the per-exec cap are split into safe batches and chunks", async () => {
  const home = fixtureHome();
  const dir = join(home, ".herdr", "tasks");
  // Add a non-task dotfile and a hidden-folder task list with multi-byte UTF-8 across chunk boundaries.
  writeFileSync(join(dir, ".news.json"), JSON.stringify({ items: [1, 2, 3] }));
  const utf8Tasks = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, title: `任务 🚀 ${i} ${"é".repeat(50)}`, state: "todo" }));
  writeFileSync(join(dir, ".config-app.json"), JSON.stringify({ folder: "/srv/x/.config/app", tasks: utf8Tasks }));

  const real = shellExec(home);
  const CAP = 120_000;
  let calls = 0;
  let maxOut = 0;
  const cappedExec = async (...a) => {
    calls++;
    const r = await real(...a);
    maxOut = Math.max(maxOut, r.stdout.length);
    if (r.stdout.length > CAP) throw new Error(`exceeded simulated cap (${r.stdout.length} > ${CAP})`);
    return r;
  };

  // Jarv1s.json is ~900 KB, well above CAP; batchBytes=40KB and chunkBytes=40KB keep every call < CAP.
  const store = new ListsStore(cappedExec, { batchBytes: 40_000, chunkBytes: 40_000 });
  const r1 = await store.load("mac", build);
  expect(r1.error).toBe(null);
  expect(r1.changed).toBe(true);
  expect(maxOut).toBeLessThanOrEqual(CAP);
  expect(folders(store)).toEqual(["/srv/x/.config/app", "/srv/x/Jarv1s", "/srv/x/general"]);
  const dotList = store.byMachine.get("mac").find((l) => l.folder === "/srv/x/.config/app");
  expect(dotList.tasks[0].title).toBe(utf8Tasks[0].title);
  expect(dotList.tasks[39].title).toBe(utf8Tasks[39].title);

  // Second poll with nothing changed: only 1 LIST_FILES call, no file re-reads.
  const callsAfterFirst = calls;
  const r2 = await store.load("mac", build);
  expect(r2).toEqual({ again: false, error: null, changed: false });
  expect(calls - callsAfterFirst).toBe(1);

  // Atomic replace of general.json: only 1 LIST_FILES + 1 batch read (2 calls total).
  const tmp = join(dir, "general.json.tmp");
  writeFileSync(tmp, JSON.stringify({ folder: "/srv/x/general", tasks: [{ id: 99, title: "updated", state: "ready" }] }));
  renameSync(tmp, join(dir, "general.json"));
  const callsBeforeUpdate = calls;
  const r3 = await store.load("mac", build);
  expect(r3).toEqual({ again: false, error: null, changed: true });
  expect(calls - callsBeforeUpdate).toBe(2);
  expect(store.byMachine.get("mac").find((l) => l.folder === "/srv/x/general").tasks[0].id).toBe(99);

  // Deleting a file removes its list without re-reading the remaining files.
  unlinkSync(join(dir, ".config-app.json"));
  const callsBeforeDelete = calls;
  const r4 = await store.load("mac", build);
  expect(r4).toEqual({ again: false, error: null, changed: true });
  expect(calls - callsBeforeDelete).toBe(1);
  expect(folders(store)).toEqual(FULL);
});

test("chunked read handles multi-byte UTF-8 characters split across an exact byte boundary", async () => {
  const home = mkdtempSync(join(tmpdir(), "lists-utf8-"));
  const dir = join(home, ".herdr", "tasks");
  mkdirSync(dir, { recursive: true });
  // 4-byte emoji repeated so every small chunk boundary slices mid-character.
  const title = "🔥🎉🚀✨".repeat(200);
  writeFileSync(join(dir, "emoji.json"), JSON.stringify({ folder: "/srv/emoji", tasks: [{ id: 1, title, state: "todo" }] }));
  const lists = await readTaskLists(shellExec(home), "mac", { batchBytes: 100, chunkBytes: 101 });
  expect(lists.length).toBe(1);
  expect(lists[0].tasks[0].title).toBe(title);
});

test("a truncated chunk keeps the lists already shown", async () => {
  const home = fixtureHome();
  const real = shellExec(home);
  let cutChunk = false;
  const exec = async (...a) => {
    const r = await real(...a);
    if (cutChunk && a[1][1] === READ_CHUNK) return { ...r, stdout: r.stdout.slice(0, 100) };
    return r;
  };
  const store = new ListsStore(exec, { batchBytes: 100_000, chunkBytes: 100_000 });
  await store.load("mac", build);
  expect(folders(store)).toEqual(FULL);
  // Modify Jarv1s.json so the next load must chunk-read it, then cut the chunk.
  const dir = join(home, ".herdr", "tasks");
  const tmp = join(dir, "Jarv1s.json.tmp");
  const tasks = Array.from({ length: 500 }, (_, i) => ({ id: i + 1, title: `task ${i + 1} ${"y".repeat(400)}`, state: "done" }));
  writeFileSync(tmp, JSON.stringify({ folder: "/srv/x/Jarv1s", tasks }));
  renameSync(tmp, join(dir, "Jarv1s.json"));
  cutChunk = true;
  const r = await store.load("mac", build);
  expect(r.error).toBe("the read was cut short");
  expect(folders(store)).toEqual(FULL);
});

test("a large corrupt JSON file is skipped without blocking valid task lists", async () => {
  const home = mkdtempSync(join(tmpdir(), "lists-corrupt-"));
  const dir = join(home, ".herdr", "tasks");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "broken.json"), "{not valid json " + "x".repeat(500));
  writeFileSync(join(dir, "good.json"), JSON.stringify({ folder: "/srv/good", tasks: [{ id: 1, title: "ok", state: "todo" }] }));
  const lists = await readTaskLists(shellExec(home), "mac", { batchBytes: 100, chunkBytes: 100 });
  expect(lists.map((l) => l.folder)).toEqual(["/srv/good"]);
});

test("a large file replaced mid-chunk fails the read cleanly and preserves previous lists", async () => {
  const home = fixtureHome();
  const dir = join(home, ".herdr", "tasks");
  const real = shellExec(home);
  let mutateOnSecondChunk = false;
  let chunkCalls = 0;
  const exec = async (...a) => {
    if (mutateOnSecondChunk && a[1][1] === READ_CHUNK) {
      chunkCalls++;
      if (chunkCalls === 2) {
        const tmp = join(dir, "Jarv1s.json.tmp");
        writeFileSync(tmp, JSON.stringify({ folder: "/srv/x/Jarv1s", tasks: [{ id: 1, title: "replaced", state: "todo" }] }));
        renameSync(tmp, join(dir, "Jarv1s.json"));
      }
    }
    return real(...a);
  };
  const store = new ListsStore(exec, { batchBytes: 100_000, chunkBytes: 100_000 });
  await store.load("mac", build);
  expect(folders(store)).toEqual(FULL);

  // Trigger a fresh chunked read of Jarv1s.json and replace it between chunk 1 and chunk 2.
  const tmp = join(dir, "Jarv1s.json.tmp");
  const tasks = Array.from({ length: 500 }, (_, i) => ({ id: i + 1, title: `v2 ${i} ${"z".repeat(400)}`, state: "done" }));
  writeFileSync(tmp, JSON.stringify({ folder: "/srv/x/Jarv1s", tasks }));
  renameSync(tmp, join(dir, "Jarv1s.json"));
  mutateOnSecondChunk = true;
  const r = await store.load("mac", build);
  expect(r.error).toBe("file changed during read");
  expect(folders(store)).toEqual(FULL);
});

test("drop() mid-chunk cancels remaining chunk exec calls", async () => {
  const home = fixtureHome();
  const real = shellExec(home);
  let chunkCalls = 0;
  const store = new ListsStore(async (...a) => {
    const r = await real(...a);
    if (a[1][1] === READ_CHUNK) {
      chunkCalls++;
      if (chunkCalls === 1) store.drop("mac");
    }
    return r;
  }, { batchBytes: 100_000, chunkBytes: 100_000 });
  const r = await store.load("mac", build);
  expect(r.busy).toBe(true);
  expect(chunkCalls).toBe(1);
  expect(store.byMachine.has("mac")).toBe(false);
});

async function readTaskLists(exec, machine = null, opts = {}) {
  const store = new ListsStore(exec, opts);
  const r = await store.load(machine, (d) => d);
  if (r.error !== null) throw new Error(r.error);
  return store.byMachine.get(machine ?? "") ?? [];
}

test("a failing large file does not hide another folder and recovers next poll", async () => {
  const home = fixtureHome();
  const real = shellExec(home);
  let fail = true;
  const store = new ListsStore(async (cmd, args) => {
    if (fail && args[1] === READ_CHUNK) throw new Error("file changed during read");
    return real(cmd, args);
  }, { batchBytes: 100_000, chunkBytes: 100_000 });

  await store.load("mac", build);
  expect(folders(store)).toEqual(["/srv/x/general"]);
  fail = false;
  await store.load("mac", build);
  expect(folders(store)).toEqual(FULL);
});
