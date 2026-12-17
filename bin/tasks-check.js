// Tasks panel check (shepherdr doctor --tasks): for each of this machine's open spaces, the window's Tasks panel
// must show the same tasks the web app puts in that space (core/tasks.js tasksCheck).
// Prints one JSON object { ok, spaces, mismatches } or { error }. Exit 0: they match, 1: a mismatch, 2: couldn't check.
// Usage: bun bin/tasks-check.js [--spaces file.json] [--lists file.json] [--shared file.json]

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { tasksCheck, EXTRA_FOLDERS } from "../core/tasks.js";

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : null;
};
const json = (file, cmd, args) => JSON.parse(file ? readFileSync(file, "utf8") : execFileSync(cmd, args, { encoding: "utf8", timeout: 30_000, maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }));

// A tool that isn't found means the check can't work at all, unlike a closed window.
const why = (e, tool) => (e?.code === "ENOENT" ? `${tool} is not installed or not on PATH` : String(e?.message ?? e).split("\n")[0]);

function main() {
  let spaces, lists, shared;
  try {
    spaces = (json(arg("--spaces"), "herdr-app", ["ls"]).spaces ?? []).filter((s) => !s.machine);
  } catch (e) {
    return [2, { error: `couldn't read the open spaces (herdr-app ls; is the window open?): ${why(e, "herdr-app")}` }];
  }
  try {
    lists = json(arg("--lists"), "herdr-task", ["list", "--all", "--json"]);
  } catch (e) {
    return [2, { error: `couldn't read the task lists (herdr-task list --all): ${why(e, "herdr-task")}` }];
  }
  try {
    shared = JSON.parse(readFileSync(arg("--shared") ?? join(homedir(), ".config", "herdr-app", "shared.json"), "utf8"));
  } catch {
    shared = {};
  }
  if (!spaces.length) return [2, { error: "no open spaces on this machine" }];
  const r = tasksCheck(spaces, Array.isArray(lists) ? lists : [], shared["tasks.extraFolders"] ?? EXTRA_FOLDERS, homedir());
  return [r.mismatches.length ? 1 : 0, { ok: !r.mismatches.length, ...r }];
}

const [code, out] = main();
console.log(JSON.stringify(out));
process.exit(code);
