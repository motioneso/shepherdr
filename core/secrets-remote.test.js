// lib/secrets.js on a marked machine (a screen whose vault is on the main machine) and on the main
// machine itself. herdr's exec, hc and files are fakes that record every call, so the tests see
// every argument list and every file written, and check the value is in none but the staged file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as core from "./secrets.js";

const source = readFileSync(new URL("../lib/secrets.js", import.meta.url), "utf8")
  .replace(/^import[\s\S]*?;\n/gm, "").replace(/^export /gm, "");
const NAMES = "entries, keep, remove, serveRemote";

const VALUE = "s3cr3t-VALUE-never-shown-7f9e";
const HOME = "/h/screen";
const AGENT = "hub/t42";
const SPACE = "hub/sp855c";

function world({ marked = true, failWith = null, names = [] } = {}) {
  const calls = { exec: [], hc: [], writes: [], removed: [] };
  const files = new Map(marked ? [[`${HOME}/.herdr/secret-remote`, "5f9f\n"]] : []);
  const exec = async (cmd, args = [], opts = {}) => {
    calls.exec.push([cmd, ...args]);
    if (cmd === "rm") { calls.removed.push(args.at(-1)); files.delete(args.at(-1)); return { code: 0, stdout: "", stderr: "" }; }
    if (cmd === "sh" && args[1]?.startsWith("exec 3<")) {
      // The shell opens the staged file, unlinks it, then runs herdr-secret on it.
      const staged = args[3];
      calls.stdin = files.get(staged);
      files.delete(staged);
      calls.removed.push(staged);
      if (failWith) return { code: 1, stdout: "", stderr: `herdr-secret: ${failWith}\n` };
      return { code: 0, stdout: `Kept ${args[6]}.\n`, stderr: "" };
    }
    if (cmd === "sh") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "names") return failWith ? { code: 1, stdout: "", stderr: `herdr-secret: ${failWith}` } : { code: 0, stdout: JSON.stringify(names), stderr: "" };
    if (args[0] === "rm") return { code: 0, stdout: "Removed.", stderr: "" };
    if (args[0] === "init") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "serve") return { code: 0, stdout: "", stderr: "" };
    throw new Error(`unexpected exec ${cmd} ${args.join(" ")}`);
  };
  const hc = async (args) => { calls.hc.push(args); return { code: 0, stdout: "", stderr: "" }; };
  const readTextFile = async (p) => (files.has(p) ? files.get(p) : null);
  const writeTextFile = async (p, text, expected) => { calls.writes.push([p, text]); files.set(p, text); return null; };
  const terminals = () => [{ address: AGENT, state: "live", labels: { "herdr.space": "sp855c", "herdr.secret.ask.TOKEN": "for CAD", "herdr.secret.want": "ab".repeat(16) + ":list" } }];
  const deps = {
    appHome: () => `${HOME}/.config/herdr-app`, home: () => HOME, exec, hc, readTextFile, writeTextFile,
    terminals, spaces: () => [{ id: SPACE, name: "CAD", tabs: [] }], panes: () => [], serviceRuns: () => false,
    paneOf: (label) => label,
    sendAsPerson: async (_exec, addr, text) => { calls.hc.push(["send", addr, text]); return { code: 0, stdout: "", stderr: "" }; },
    NAME: core.NAME, ASK: core.ASK, asksIn: core.asksIn, keptLine: core.keptLine, declinedLine: core.declinedLine,
  };
  const api = new Function(...Object.keys(deps), `${source}\nreturn { ${NAMES} };`)(...Object.values(deps));
  return { api, calls, files };
}

// No argument list, hc call or file other than the staged one ever holds the value.
function hidden(calls, staged = []) {
  for (const c of [...calls.exec, ...calls.hc]) assert.ok(!c.some((a) => String(a).includes(VALUE)), `value in argv: ${c.slice(0, 3)}`);
  for (const [p, text] of calls.writes) if (text.includes(VALUE)) assert.ok(staged.includes(p), `value written to ${p}`);
}

test("a marked screen keeps the value through herdr-secret, at the card's scope, on stdin", async () => {
  const { api, calls, files } = world();
  await api.keep("TOKEN", { scope: "space", machine: null, space: SPACE }, VALUE);
  const run = calls.exec.find((c) => c[0] === "sh" && c[2]?.startsWith("exec 3<"));
  assert.deepEqual(run.slice(5), [`${HOME}/.config/herdr-app/bin/herdr-secret`, "set", "TOKEN", "--space", SPACE]);
  assert.equal(calls.stdin, `${VALUE}\n`);
  const staged = calls.writes.map(([p]) => p);
  assert.equal(staged.length, 1);
  assert.ok(staged[0].startsWith(`${HOME}/.herdr/secret-drop/`), staged[0]);
  assert.ok(!files.has(staged[0]), "the staged value was left on disk");
  assert.ok(!calls.writes.some(([p]) => p.endsWith("vault.json")), "the screen's own vault was written");
  assert.ok(!calls.exec.some((c) => c[1] === "init"), "the screen's own vault was opened");
  // The waiting agent is told, by name only, after the main machine kept it.
  const told = calls.hc.find((a) => a[0] === "send");
  assert.equal(told[1], AGENT);
  assert.match(told[2], /Kept: TOKEN \(for Space CAD\)/);
  hidden(calls, staged);
});

test("each scope goes to herdr-secret in the screen's own terms", async () => {
  for (const [scope, flags] of [
    [{ scope: "everywhere" }, []],
    [{ scope: "machine", machine: null }, ["--machine", ""]],
    [{ scope: "machine", machine: "hub" }, ["--machine", "hub"]],
    [{ scope: "space", space: "spLocal" }, ["--space", "spLocal"]],
  ]) {
    const { api, calls } = world();
    await api.keep("K", scope, VALUE);
    const run = calls.exec.find((c) => c[0] === "sh" && c[2]?.startsWith("exec 3<"));
    assert.deepEqual(run.slice(6), ["set", "K", ...flags]);
    hidden(calls, calls.writes.map(([p]) => p));
  }
});

test("main machine unreachable: keep rejects, nobody is told Kept, nothing stays on the screen", async () => {
  const { api, calls, files } = world({ failWith: "The main machine (hub) didn't do it: machine hub unreachable" });
  await assert.rejects(api.keep("TOKEN", { scope: "space", space: SPACE }, VALUE), /main machine \(hub\).*unreachable/);
  assert.deepEqual(calls.hc, [], "the agent was answered");
  assert.ok(!calls.writes.some(([p]) => p.endsWith("vault.json")));
  for (const [p] of calls.writes) assert.ok(!files.has(p), `left on disk: ${p}`);
  hidden(calls, calls.writes.map(([p]) => p));
});

test("Settings on a marked screen lists and removes the main vault's names", async () => {
  const names = [{ name: "TOKEN", scope: "space", machine: null, space: SPACE, at: 1 }, { name: "bad name", scope: "everywhere" }];
  const { api, calls } = world({ names });
  assert.deepEqual(await api.entries(), [{ name: "TOKEN", scope: "space", machine: null, space: SPACE, at: 1 }]);
  await api.remove("TOKEN", { scope: "space", machine: null, space: SPACE });
  assert.deepEqual(calls.exec.at(-1).slice(1), ["rm", "TOKEN", "--space", SPACE]);
  assert.deepEqual(calls.writes, []);
});

test("Settings on a marked screen shows the failure when the main machine can't be asked", async () => {
  const { api } = world({ failWith: "The main machine (hub) didn't do it: unreachable" });
  await assert.rejects(api.entries(), /unreachable/);
});

test("a marked screen never answers another machine's agents from a vault", async () => {
  const { api, calls } = world();
  api.serveRemote();
  await new Promise((r) => setTimeout(r, 0));
  api.serveRemote();
  assert.ok(!calls.exec.some((c) => c[1] === "serve"));
});

test("the main machine keeps the value in its own vault, as before", async () => {
  const { api, calls } = world({ marked: false });
  await api.keep("TOKEN", { scope: "space", machine: null, space: SPACE }, VALUE);
  const [[p, text]] = calls.writes;
  assert.equal(p, `${HOME}/.herdr/vault.json`);
  const [e] = JSON.parse(text).secrets;
  assert.deepEqual([e.name, e.scope, e.machine, e.space, e.value], ["TOKEN", "space", null, SPACE, VALUE]);
  assert.ok(!calls.exec.some((c) => c.includes("set")), "the main machine forwarded");
  hidden(calls, [p]);
  api.serveRemote();
  assert.ok(calls.exec.some((c) => c[1] === "serve" && c[2] === AGENT), "the main machine stopped serving");
});
