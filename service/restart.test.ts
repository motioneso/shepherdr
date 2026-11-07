import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boxRestart } from "./restart.ts";

// the runner is a fake: no test starts herdr-task or touches a real terminal
const fake = (out = "", code = 0, err = "") => {
  const calls: string[][] = [];
  return { calls, run: async (cmd: string[]) => (calls.push(cmd), { code, stdout: out, stderr: err }) };
};
const empty = () => mkdtempSync(join(tmpdir(), "shep-restart-"));

test("status with no run is an empty object", async () => {
  const f = fake("{}\n");
  expect(await boxRestart("status", { run: f.run, dir: empty() })).toEqual({});
  expect(f.calls).toEqual([["herdr-task", "restart", "status", "--json"]]);
});

test("status passes the run through", async () => {
  const f = fake(JSON.stringify({ id: "r1", phase: "winding-down", stopped: 1, total: 2 }));
  expect(await boxRestart("status", { run: f.run, dir: empty() })).toMatchObject({ id: "r1", stopped: 1, total: 2 });
});

test("start runs herdr-task restart start", async () => {
  const f = fake();
  expect(await boxRestart("start", { run: f.run, dir: empty() })).toEqual({ ok: true });
  expect(f.calls).toEqual([["herdr-task", "restart", "start"]]);
});

test("cancel, force and retry each run their own command", async () => {
  const f = fake();
  for (const v of ["cancel", "force", "retry"] as const) await boxRestart(v, { run: f.run, dir: empty() });
  expect(f.calls.map((c) => c.slice(1))).toEqual([["restart", "cancel"], ["restart", "force"], ["restart", "retry"]]);
});

test("a refusal comes back as the command's own words", async () => {
  const f = fake("", 1, "herdr-task: A restart is already running\n");
  await expect(boxRestart("start", { run: f.run, dir: empty() })).rejects.toThrow("A restart is already running");
});

test("a verb that is not a restart command is refused", async () => {
  const f = fake();
  await expect(boxRestart("daemon", { run: f.run, dir: empty() })).rejects.toThrow();
  expect(f.calls).toEqual([]);
});

test("last gives the newest finished run, and {} with none", async () => {
  const dir = empty();
  expect(await boxRestart("last", { run: fake().run, dir })).toEqual({});
  for (const [id, phase] of [["20261106-100000", "done"], ["20261106-120000", "done"]]) {
    mkdirSync(join(dir, id));
    writeFileSync(join(dir, id, "run.json"), JSON.stringify({ id, phase }));
  }
  expect(await boxRestart("last", { run: fake().run, dir })).toEqual({ id: "20261106-120000", phase: "done" });
});

test("counts only agents, not shells or the automations terminal", async () => {
  const ls = [
    { address: "t1", agent: "claude-code", where: "Ranger / a" }, { address: "t2", agent: "codex", where: "Ranger / b" }, { address: "t3", agent: "opencode", where: "Jarv1s / c" },
    { address: "t4", agent: "shell", where: "Ranger / d" }, { address: "t5", agent: "claude-code", name: "herdr-automations", where: "Jarv1s / e" },
  ];
  const f = fake(JSON.stringify(ls));
  expect(await boxRestart("counts", { run: f.run, dir: empty() })).toEqual({ agents: 3, spaces: 2 });
  expect(f.calls[0].slice(1)).toEqual(["ls", "--json"]);
});

test("counts only this machine's agents and spaces", async () => {
  const f = fake(JSON.stringify({ terminals: [
    { address: "t1", agent: "codex", where: "Local / Worker" },
    { address: "vm-a/t3", agent: "codex", where: "Remote / Worker" },
  ] }));
  expect(await boxRestart("counts", { run: f.run })).toEqual({ agents: 1, spaces: 1 });
});
