import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act } from "./actions.ts";

// a stand-in herdr-task on PATH: it logs its arguments (one JSON line each) and answers from FAKE_OUT
const dir = mkdtempSync(join(tmpdir(), "shep-task-actions-"));
const log = join(dir, "calls.log");
const was = process.env.PATH;

beforeAll(() => {
  writeFileSync(join(dir, "herdr-task"), `#!/bin/sh\nprintf '%s\\n' "$(python3 -c 'import json,sys;print(json.dumps(sys.argv[1:]))' "$@")" >> "${log}"\nif [ -f "${dir}/fail" ]; then echo '{"error":"Nope, it is gone."}'; exit 1; fi\ncat "${dir}/out" 2>/dev/null || echo '{}'\n`);
  chmodSync(join(dir, "herdr-task"), 0o755);
  process.env.PATH = `${dir}:${was}`;
});
afterAll(() => { process.env.PATH = was; });

const compat: any = {
  taskOf: (id: string) => id === "GENE-1" ? { ref: "GENE-1", folder: "/work/app", machine: null } : id === "VM-2" ? { ref: "VM-2", folder: "/srv/app", machine: "vm-b" } : null,
  spaceOf: (id: string) => id === "sp1" ? { id, folder: "/work/app", machine: null } : null,
};
const calls = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
const last = () => calls().at(-1)!;

test("a comment goes to the task as typed, after a double dash", async () => {
  await act({} as any, { type: "task-comment", task: "GENE-1", text: "  -x please  look  " }, compat);
  expect(last()).toEqual(["comment", "--folder", "/work/app", "--json", "--", "GENE-1", "-x please  look"]);
});

test("an empty comment is refused before anything runs", async () => {
  const n = calls().length;
  await expect(act({} as any, { type: "task-comment", task: "GENE-1", text: "  " }, compat)).rejects.toThrow("Write something");
  expect(calls().length).toBe(n);
});

test("a reject with no reason still rejects", async () => {
  await act({} as any, { type: "task-reject", task: "GENE-1" }, compat);
  expect(last()).toEqual(["reject", "--folder", "/work/app", "--json", "--", "GENE-1"]);
  await act({} as any, { type: "task-reject", task: "GENE-1", text: "tests fail" }, compat);
  expect(last().slice(-2)).toEqual(["GENE-1", "tests fail"]);
});

test("accept carries an optional comment", async () => {
  await act({} as any, { type: "accept", task: "GENE-1" }, compat);
  expect(last()).toEqual(["accept", "GENE-1", "--folder", "/work/app", "--json"]);
  await act({} as any, { type: "accept", task: "GENE-1", comment: "nice" }, compat);
  expect(last().slice(0, 3)).toEqual(["accept", "--comment=nice", "GENE-1"]);
});

test("another machine's task goes through --on", async () => {
  await act({} as any, { type: "task-note", task: "VM-2", text: "waiting on infra" }, compat);
  expect(last().slice(0, 4)).toEqual(["--on", "vm-b", "note", "--folder"]);
});

test("hold, take off hold and move", async () => {
  await act({} as any, { type: "task-hold", task: "GENE-1", on: true }, compat);
  expect(last()[0]).toBe("hold");
  await act({} as any, { type: "task-hold", task: "GENE-1", on: false }, compat);
  expect(last()[0]).toBe("unhold");
  await act({} as any, { type: "task-move", task: "GENE-1", to: "first" }, compat);
  expect(last().slice(0, 2)).toEqual(["order", "--first"]);
  await act({} as any, { type: "task-move", task: "GENE-1", to: 3 }, compat);
  expect(last().slice(-2)).toEqual(["GENE-1", "3"]);
  await expect(act({} as any, { type: "task-move", task: "GENE-1", to: 0 }, compat)).rejects.toThrow("Move it");
});

test("edit sets the description; an empty one is refused", async () => {
  await act({} as any, { type: "task-edit", task: "GENE-1", text: "New words" }, compat);
  expect(last().slice(0, 2)).toEqual(["edit", "--prompt=New words"]);
  await expect(act({} as any, { type: "task-edit", task: "GENE-1", text: "" }, compat)).rejects.toThrow("description");
});

test("show returns the description and the notes", async () => {
  writeFileSync(join(dir, "out"), JSON.stringify({ title: "T", prompt: "P", state: "ready", on_hold: 1, notes: [{ at: 5, by: "person", text: "hi" }] }));
  expect(await act({} as any, { type: "task-show", task: "GENE-1" }, compat)).toEqual({ title: "T", prompt: "P", state: "ready", held: true, holdWhy: null, notes: [{ at: 5, by: "person", text: "hi" }] });
  writeFileSync(join(dir, "out"), "{}");
});

test("add runs in the space's folder with its title and words", async () => {
  await act({} as any, { type: "task-add", place: "sp1", title: "Do it", prompt: "Because" }, compat);
  expect(last()).toEqual(["add", "--here", "--prompt=Because", "--space=sp1", "--folder", "/work/app", "--json", "--", "Do it"]);
  await expect(act({} as any, { type: "task-add", place: "sp1", title: " " }, compat)).rejects.toThrow("title");
  await expect(act({} as any, { type: "task-add", place: "zz", title: "x" }, compat)).rejects.toThrow("space");
});

test("a task that is gone, or a refusal, comes back in words", async () => {
  await expect(act({} as any, { type: "task-hold", task: "NOPE-9" }, compat)).rejects.toThrow("isn't here");
  writeFileSync(join(dir, "fail"), "1");
  await expect(act({} as any, { type: "task-hold", task: "GENE-1" }, compat)).rejects.toThrow("Nope, it is gone.");
  chmodSync(join(dir, "fail"), 0o644);
  require("node:fs").rmSync(join(dir, "fail"));
});
