import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { READ_LISTS, taskLists } from "../core/tasklists.js";
import { localListsOutput, singleFlight } from "./task-lists.ts";

test("reading the local folder gives what the shell command printed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lists-"));
  writeFileSync(join(dir, "b.json"), JSON.stringify({ folder: "/b", tasks: [{ id: 1 }] }));
  writeFileSync(join(dir, "a.json"), JSON.stringify({ folder: "/a", tasks: [] }));
  writeFileSync(join(dir, ".c.json"), JSON.stringify({ folder: "/c", tasks: [] }));
  writeFileSync(join(dir, ".news.json"), JSON.stringify({ seen: 1 }));
  writeFileSync(join(dir, "notes.txt"), "x");
  mkdirSync(join(dir, "d.json"));
  const mine = await localListsOutput(dir);
  // the shell command reads $HOME/.herdr/tasks: point that at the same files
  const home = mkdtempSync(join(tmpdir(), "home-"));
  mkdirSync(join(home, ".herdr"));
  Bun.spawnSync(["ln", "-s", dir, join(home, ".herdr", "tasks")]);
  const theirs = Bun.spawnSync(["sh", "-c", READ_LISTS], { env: { ...process.env, HOME: home } }).stdout.toString();
  expect(mine).toBe(theirs);
  expect(taskLists(mine).map((l: any) => l.slug)).toEqual(["a", "b", ".c"]);
});

test("a missing folder reads as nothing", async () => {
  expect(await localListsOutput("/nonexistent-gene-62")).toBe("@@herdr-task-end@@\n");
});

test("many requests while a read runs cost one more read, never a crowd", async () => {
  let running = 0, peak = 0, runs = 0;
  const read = singleFlight<string>(async () => { runs++; running++; peak = Math.max(peak, running); await Bun.sleep(20); running--; });
  await Promise.all(Array.from({ length: 30 }, () => read("m")));
  expect(peak).toBe(1);
  expect(runs).toBe(2);
});

test("different machines read side by side", async () => {
  let running = 0, peak = 0;
  const read = singleFlight<string>(async () => { running++; peak = Math.max(peak, running); await Bun.sleep(20); running--; });
  await Promise.all([read("a"), read("b")]);
  expect(peak).toBe(2);
});
