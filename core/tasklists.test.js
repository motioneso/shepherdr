import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ListsStore } from "./tasklists.js";

// A throwaway ~/.herdr/tasks shaped like Moss's: one big list that reads first, a smaller one after.
function fixtureHome() {
  const home = mkdtempSync(join(tmpdir(), "lists-"));
  const dir = join(home, ".herdr", "tasks");
  mkdirSync(dir, { recursive: true });
  const tasks = (n) => Array.from({ length: n }, (_, i) => ({ id: i + 1, title: `task ${i + 1} ${"x".repeat(400)}`, state: "done" }));
  writeFileSync(join(dir, "Jarv1s.json"), JSON.stringify({ folder: "/home/x/Jarv1s", tasks: tasks(2000) }));
  writeFileSync(join(dir, "general.json"), JSON.stringify({ folder: "/home/x/general", tasks: tasks(20) }));
  return home;
}

// What exec resolves for the panel's real read script run by a real shell.
const shellExec = (home) => (cmd, args) => new Promise((resolve, reject) =>
  execFile(cmd, args, { env: { ...process.env, HOME: home }, maxBuffer: 64e6 }, (err, stdout, stderr) => (err && !stdout ? reject(err) : resolve({ code: 0, stdout, stderr }))));

const build = (d) => ({ ...d, machine: "mac" });
const folders = (store) => (store.byMachine.get("mac") ?? []).map((l) => l.folder).sort();
const FULL = ["/home/x/Jarv1s", "/home/x/general"];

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
