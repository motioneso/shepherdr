// QUESTION, as the window's shell snippets use it (lib/inbox.js, mods/chat/main.js): passed to grep as an argument,
// it finds a question's request file and nothing else.
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QUESTION } from "./asks.js";

const dir = mkdtempSync(join(tmpdir(), "shep-question-"));
const grep = (body) => {
  const f = join(dir, "req.json");
  writeFileSync(f, body);
  return Bun.spawnSync(["sh", "-c", 'grep -q -- "$1" "$2"', "x", QUESTION, f]).exitCode === 0;
};

test("finds a question's request, as Claude writes it and spaced", () => {
  expect(grep(JSON.stringify({ tool_name: "AskUserQuestion", tool_input: { questions: [] } }))).toBe(true);
  expect(grep('{ "tool_name" : "AskUserQuestion" }')).toBe(true);
});

test("not a permission, even one whose input quotes a question's request", () => {
  expect(grep(JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } }))).toBe(false);
  expect(grep(JSON.stringify({ tool_name: "Bash", tool_input: { command: 'echo \'{"tool_name":"AskUserQuestion"}\'' } }))).toBe(false);
});

test("the window's snippets pass it to grep as an argument, never inside their quotes", () => {
  for (const f of ["../lib/inbox.js", "../mods/chat/main.js"]) {
    const src = readFileSync(join(import.meta.dir, f), "utf8");
    expect(src).not.toContain("AskUserQuestion\\\"");
    expect(src).toMatch(/grep -q -- "\$\d" "\$f"/);
    expect(src).toContain("QUESTION]");
  }
});
