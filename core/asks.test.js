// QUESTION, as the window's shell snippets use it (lib/inbox.js, mods/chat/main.js): passed to grep as an argument,
// it finds a question's request file and nothing else.
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QUESTION, words, askText, matchQuestionItems, dismissed, howAnswered } from "./asks.js";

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

const qAsk = (id, question, at) => {
  const req = {
    tool_name: "AskUserQuestion",
    tool_input: {
      questions: Array.isArray(question)
        ? question.map((q) => ({ question: q, options: [{ label: "Yes" }, { label: "No" }] }))
        : [{ question, options: [{ label: "Yes" }, { label: "No" }] }],
    },
  };
  return { id, at, req, words: words(req) };
};

test("matchQuestionItems pairs each waiting question to its own log line and leaves answered ones alone", () => {
  const items = [
    { kind: "ask", id: "q1", text: "Already answered earlier?", closed: "parked", at: 1000 },
    { kind: "agent", id: "a1", text: "Working on more things.", at: 1500 },
    { kind: "ask", id: "q2", text: "Merge branch A?", closed: "parked", at: 2000 },
    { kind: "ask", id: "q3", text: "Merge branch B?", closed: "parked", at: 3000 },
    { kind: "ask", id: "q4", text: "Answered in the middle?", closed: "parked", at: 3500 },
    { kind: "ask", id: "q5", text: "Run phone test?", closed: "parked", at: 4000 },
    { kind: "ask", id: "q6", text: "Ship HA fix?", closed: "parked", at: 5000 },
  ];
  const cards = [
    qAsk("t1.2.1", "Merge branch A?", 2050),
    qAsk("t1.3.2", "Merge branch B?", 3050),
    qAsk("t1.4.3", "Run phone test?", 4050),
    qAsk("t1.5.4", "Ship HA fix?", 5050),
  ];
  const matched = matchQuestionItems(items, cards.map((c) => ({ card: c, text: askText(c), at: c.at })));
  expect([...matched.entries()].map(([i, c]) => [i, c.id])).toEqual([
    [6, "t1.5.4"],
    [5, "t1.4.3"],
    [3, "t1.3.2"],
    [2, "t1.2.1"],
  ]);
  expect(matched.has(0)).toBe(false);
  expect(matched.has(4)).toBe(false);
});

test("matchQuestionItems prefers the newer item when the same question text was asked twice", () => {
  const items = [
    { kind: "ask", id: "q1", text: "Ship it?", closed: "parked", at: 1000 },
    { kind: "ask", id: "q2", text: "Ship it?", closed: "parked", at: 5000 },
  ];
  const newer = qAsk("t1.5.2", "Ship it?", 5020);
  const one = matchQuestionItems(items, [{ card: newer, text: askText(newer), at: newer.at }]);
  expect([...one.entries()].map(([i, c]) => [i, c.id])).toEqual([[1, "t1.5.2"]]);

  const older = qAsk("t1.1.1", "Ship it?", 1020);
  const both = matchQuestionItems(items, [
    { card: older, text: askText(older), at: older.at },
    { card: newer, text: askText(newer), at: newer.at },
  ]);
  expect([...both.entries()].map(([i, c]) => [i, c.id])).toEqual([[1, "t1.5.2"], [0, "t1.1.1"]]);
});

test("matchQuestionItems matches multi-question calls and never overwrites unrelated lines", () => {
  const items = [
    { kind: "ask", id: "q1", text: "Unrelated answered question?", closed: "parked", at: 1000 },
    { kind: "ask", id: "q2", text: "First part?\n\nSecond part?", closed: "parked", at: 2000 },
  ];
  const multi = qAsk("t1.2.1", ["First part?", "Second part?"], 2010);
  const offPage = qAsk("t1.0.9", "Asked before the loaded page?", 500);
  const matched = matchQuestionItems(items, [
    { card: multi, text: askText(multi), at: multi.at },
    { card: offPage, text: askText(offPage), at: offPage.at },
  ]);
  expect([...matched.entries()].map(([i, c]) => [i, c.id])).toEqual([[1, "t1.2.1"]]);
  expect(matched.has(0)).toBe(false);
});

test("matchQuestionItems matches log lines that append bullet options under the question", () => {
  const items = [
    { kind: "ask", id: "q1", text: "Pick a branch?\n- Main\n- Dev", closed: null, at: 2000 },
  ];
  const card = qAsk("t1.2.1", "Pick a branch?", 2005);
  const matched = matchQuestionItems(items, [{ card, text: askText(card), at: card.at }]);
  expect([...matched.entries()].map(([i, c]) => [i, c.id])).toEqual([[0, "t1.2.1"]]);
});

test("the x on a card answers with a short 'Question closed.' deny, still shown as dismissed", () => {
  const d = JSON.parse(dismissed()).hookSpecificOutput.decision;
  expect(d).toEqual({ behavior: "deny", message: "Question closed." });
  expect(howAnswered({ words: { kind: "questions" } }, dismissed(), "on the web")).toBe("Dismissed on the web");
});
