import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// a throwaway app home: never the real data/chat-asks
const home = mkdtempSync(join(tmpdir(), "shep-asks-"));
process.env.HERDR_APP_HOME = home;
const dir = join(home, "data", "chat-asks");
for (const d of ["req", "ans", "end", "open"]) mkdirSync(join(dir, d), { recursive: true });
const { Asks } = await import("./asks.ts");
const { Compat } = await import("./compat.ts");

// a waiting hook's pid (the id's last part): this test's own, so it counts as alive
const P = process.pid;
const put = (id: string, req: unknown) => writeFileSync(join(dir, "req", `${id}.json`), JSON.stringify(req));

test("a permission becomes a card, and Allow answers the hook as the window's card does", () => {
  put(`t5.100.${P}`, { tool_name: "Bash", tool_input: { command: "npm test", description: "Run the tests" }, cwd: "/x" });
  const asks = new Asks();
  asks.start();
  expect(asks.of("t5").length).toBe(1);
  const q = new Compat().question(asks.of("t5")[0], "p:sp1");
  expect(q).toMatchObject({ title: "Run: npm test", kind: "Question", choices: [{ label: "Allow" }, { label: "Deny" }] });
  asks.answer(`t5.100.${P}`, { choice: 0 });
  expect(JSON.parse(readFileSync(join(dir, "ans", `t5.100.${P}.json`), "utf8")).hookSpecificOutput.decision.behavior).toBe("allow");
  expect(readFileSync(join(dir, "end", `t5.100.${P}`), "utf8")).toBe("Allowed on the web\n");
  expect(asks.of("t5").length).toBe(0);
});

test("a question's pick goes back as its answer; a plan sent back says why", async () => {
  put(`t6.100.${P}`, { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Which color?", header: "Color", options: [{ label: "Red (Recommended)" }, { label: "Blue" }] }] } });
  put(`t7.100.${P}`, { tool_name: "ExitPlanMode", tool_input: { plan: "1. Do it" } });
  const asks = new Asks();
  asks.start();
  const q = new Compat().question(asks.of("t6")[0], "x/worker");
  expect(q.choices.map((c) => c.label)).toEqual(["Red", "Blue"]);
  asks.answer(`t6.100.${P}`, { choice: 1 });
  const a = JSON.parse(readFileSync(join(dir, "ans", `t6.100.${P}.json`), "utf8"));
  expect(a.hookSpecificOutput.decision.updatedInput.answers).toEqual({ "Which color?": "Blue" });
  asks.answer(`t7.100.${P}`, { choice: 1 });
  const p = JSON.parse(readFileSync(join(dir, "ans", `t7.100.${P}.json`), "utf8"));
  expect(p.hookSpecificOutput.decision).toMatchObject({ behavior: "deny" });
  await expect(asks.answer(`t7.100.${P}`, { choice: 0 })).rejects.toThrow();
  expect(existsSync(join(dir, "end", `t7.100.${P}`))).toBe(true);
});

test("several questions: one card with a part for each, answered all at once in order", async () => {
  put(`t9.100.${P}`, { tool_name: "AskUserQuestion", tool_input: { questions: [
    { question: "Which color?", header: "Color", options: [{ label: "Red (Recommended)" }, { label: "Blue" }] },
    { question: "Which sizes?", header: "Size", multiSelect: true, options: [{ label: "S" }, { label: "M" }] }] } });
  const asks = new Asks();
  asks.start();
  const q = new Compat().question(asks.of("t9")[0], "p:sp1");
  expect(q).toMatchObject({ title: "2 questions", parts: [{ title: "Which color?", header: "Color", choices: [{ label: "Red", recommended: true }, { label: "Blue" }] }, { title: "Which sizes?", multi: true }] });
  await expect(asks.answer(`t9.100.${P}`, { answers: ["Red"] })).rejects.toThrow();
  asks.answer(`t9.100.${P}`, { answers: ["Red", "S, M"] });
  const out = JSON.parse(readFileSync(join(dir, "ans", `t9.100.${P}.json`), "utf8")).hookSpecificOutput.decision;
  expect(out.updatedInput.answers).toEqual({ "Which color?": "Red", "Which sizes?": "S, M" });
});

// The web served from another machine than the agent's: its asks wait in its own machine's data/chat-asks, read and
// answered through herdr-core's link (machine.exec there; here a sh on a second throwaway home).
test("another machine's ask: a card here, answered there", async () => {
  const there = mkdtempSync(join(tmpdir(), "shep-asks-m3-"));
  const td = join(there, "data", "chat-asks");
  for (const d of ["req", "ans", "end"]) mkdirSync(join(td, d), { recursive: true });
  writeFileSync(join(td, "req", `t12.1700000000.${P}.json`), JSON.stringify({ tool_name: "Bash", tool_input: { command: "npm\ttest", description: "Run\nthe tests" } }));
  const calls: any[] = [];
  const hub: any = {
    async call(method: string, p: any) {
      calls.push({ method, ...p });
      const r = Bun.spawnSync(p.argv, { env: { ...process.env, HERDR_APP_HOME: there }, stdin: p.input ? Buffer.from(p.input, "base64") : "ignore" });
      return { code: r.exitCode, stdout: Buffer.from(r.stdout).toString("base64") };
    },
  };
  const asks = new Asks();
  asks.remote(hub, () => ["m3/t12"]);
  await (asks as any).poll();
  const [a] = asks.of("m3/t12");
  expect(a).toMatchObject({ id: `m3/t12.1700000000.${P}`, machine: "m3", local: `t12.1700000000.${P}` });
  expect(a.req.tool_input.command).toBe("npm\ttest");
  expect(calls[0]).toMatchObject({ method: "machine.exec", on: "m3" });
  // what is open here stays across a read of this machine's own
  (asks as any).read();
  expect(asks.of("m3/t12").length).toBe(1);
  await asks.answer(a.id, { choice: 0 });
  expect(JSON.parse(readFileSync(join(td, "ans", `t12.1700000000.${P}.json`), "utf8")).hookSpecificOutput.decision.behavior).toBe("allow");
  expect(readFileSync(join(td, "end", `t12.1700000000.${P}`), "utf8")).toBe("Allowed on the web\n");
  expect(asks.of("m3/t12").length).toBe(0);
  expect(asks.endsOf("m3/t12")[0]).toMatchObject({ how: "Allowed on the web" });
});

test("another machine's ask answered there first: it closes here with how", async () => {
  const there = mkdtempSync(join(tmpdir(), "shep-asks-m4-"));
  const td = join(there, "data", "chat-asks");
  for (const d of ["req", "ans", "end"]) mkdirSync(join(td, d), { recursive: true });
  writeFileSync(join(td, "req", `t13.1700000000.${P}.json`), JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } }));
  const hub: any = { async call(_m: string, p: any) {
    const r = Bun.spawnSync(p.argv, { env: { ...process.env, HERDR_APP_HOME: there }, stdin: "ignore" });
    return { code: r.exitCode, stdout: Buffer.from(r.stdout).toString("base64") };
  } };
  const asks = new Asks();
  asks.remote(hub, () => ["m4/t13"]);
  await (asks as any).poll();
  expect(asks.of("m4/t13").length).toBe(1);
  writeFileSync(join(td, "end", `t13.1700000000.${P}`), "Answered in the terminal\n");
  rmSync(join(td, "req", `t13.1700000000.${P}.json`));
  await (asks as any).poll();
  expect(asks.of("m4/t13").length).toBe(0);
  expect(asks.endsOf("m4/t13")[0]).toMatchObject({ how: "Answered in the terminal" });
  // once answered there, a card here says so
  writeFileSync(join(td, "req", "t13.1700000001.9.json"), JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } }));
  await (asks as any).poll();
  rmSync(join(td, "req", "t13.1700000001.9.json"));
  await expect(asks.answer("m4/t13.1700000001.9", { choice: 0 })).rejects.toThrow("already answered");
});

test("an agent asking with a card needs you once: its card, not a second need for its waiting too", () => {
  put(`t21.100.${P}`, { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Can I take the window?", header: "Go", options: [{ label: "Yes" }, { label: "No" }] }] } });
  const asks = new Asks();
  asks.start();
  const c = new Compat() as any;
  c.asks = asks;
  const row = { section: "needs", worker: "t21", ref: "SHEP-17", machine: "m3", folder: "/x", slug: "x", id: 17, title: "Reactions", sub: "Question for you" };
  const snap = c.snapshot({ host: "mini", user: "me", machines: [], spaces: [], sections: [], rows: [row, { ...row, worker: "t22", ref: "SHEP-18", id: 18 }] });
  // SHEP-17's card is its one need; SHEP-18 waits with no card
  expect(snap.needs.map((n: any) => [n.chat, n.id === "attention"])).toEqual([["m3:SHEP-18/worker", true], ["m3:SHEP-17/worker", false]]);
});

test("the card's x closes the ask with a note and answers nothing, for a permission and for questions", async () => {
  put(`t8.100.${P}`, { tool_name: "Bash", tool_input: { command: "rm -rf x" }, cwd: "/x" });
  put(`t8.101.${P}`, { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Which color?", header: "Color", options: [{ label: "Red" }, { label: "Blue" }] }] } });
  const asks = new Asks();
  asks.start();
  for (const id of [`t8.100.${P}`, `t8.101.${P}`]) {
    await asks.answer(id, { dismiss: true });
    const out = JSON.parse(readFileSync(join(dir, "ans", `${id}.json`), "utf8")).hookSpecificOutput.decision;
    expect(out.behavior).toBe("deny");
    expect(out.message).toBe("Question closed.");
    expect(out.updatedInput).toBeUndefined();
    expect(readFileSync(join(dir, "end", id), "utf8")).toBe("Dismissed on the web\n");
  }
  expect(asks.of("t8").length).toBe(0);
});

test("a late answer sends nothing: the hook stopped waiting (answered in the terminal, timed out) since the last look", async () => {
  // a pid that has ended: a hook gone without taking its request with it yet
  const dead = Bun.spawnSync(["true"]).pid;
  put(`t30.100.${dead}`, { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Which fruit?", header: "Fruit", options: [{ label: "Apple" }, { label: "Pear" }] }] } });
  const asks = new Asks();
  asks.start();
  expect(asks.of("t30").length).toBe(1);
  await expect(asks.answer(`t30.100.${dead}`, { choice: 0 })).rejects.toThrow("nothing was sent");
  expect(existsSync(join(dir, "ans", `t30.100.${dead}.json`))).toBe(false);
  expect(existsSync(join(dir, "end", `t30.100.${dead}`))).toBe(false);
  expect(asks.of("t30").length).toBe(0);
  // already answered elsewhere (its answer is there): nothing more is written over it
  put(`t31.100.${P}`, { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Which fruit?", header: "Fruit", options: [{ label: "Apple" }] }] } });
  const again = new Asks();
  again.start();
  writeFileSync(join(dir, "ans", `t31.100.${P}.json`), "first");
  await expect(again.answer(`t31.100.${P}`, { choice: 0 })).rejects.toThrow("nothing was sent");
  expect(readFileSync(join(dir, "ans", `t31.100.${P}.json`), "utf8")).toBe("first");
});

test("three waiting questions each replace their own log line with an answerable card, and answered ones stay in place", async () => {
  const mkReq = (question: string, header: string, opts: string[]) => ({
    tool_name: "AskUserQuestion",
    tool_input: { questions: [{ question, header, options: opts.map((label) => ({ label })) }] },
  });
  put(`t40.1700000100.${P}`, mkReq("Merge branch one?", "One", ["Merge", "Hold"]));
  put(`t40.1700000200.${P}`, mkReq("Merge branch two?", "Two", ["Ship", "Wait"]));
  put(`t40.1700000300.${P}`, mkReq("Run phone test?", "Phone", ["Now", "Later"]));
  const asks = new Asks();
  asks.start();
  const c = new Compat() as any;
  c.asks = asks;
  c.chats.set("p:sp1", "t40");
  const conv = {
    items: [
      { kind: "ask", id: "q0", text: "Older already answered?", closed: "parked", at: 1700000050_000 },
      { kind: "agent", id: "a0", text: "Moving on.", at: 1700000060_000 },
      { kind: "ask", id: "q1", text: "Merge branch one?", closed: "parked", at: 1700000100_000 },
      { kind: "agent", id: "a1", text: "Next update.", at: 1700000150_000 },
      { kind: "ask", id: "q2", text: "Merge branch two?", closed: "parked", at: 1700000200_000 },
      { kind: "agent", id: "a2", text: "Another update.", at: 1700000250_000 },
      { kind: "ask", id: "q3", text: "Run phone test?", closed: "parked", at: 1700000300_000 },
    ],
  };
  const chat = c.chat("p:sp1", { conv, start: 0, addr: "t40", kind: "claude" }, { state: "live", status: { state: "done" } });
  const cards = chat.messages.filter((m: any) => m.question);
  const asked = chat.messages.filter((m: any) => m.asked);
  expect(cards.map((m: any) => [m.question.title, m.question.choices.map((x: any) => x.label), m.at])).toEqual([
    ["Merge branch one?", ["Merge", "Hold"], 1700000100_000],
    ["Merge branch two?", ["Ship", "Wait"], 1700000200_000],
    ["Run phone test?", ["Now", "Later"], 1700000300_000],
  ]);
  // Only the already-answered question stays as an "Asked you" box, and it keeps its real timestamp (not 0).
  expect(asked.map((m: any) => [m.text, m.asked, m.at])).toEqual([
    ["Older already answered?", "parked", 1700000050_000],
  ]);

  // Answering the middle question closes only that card; the other two stay answerable.
  await asks.answer(`t40.1700000200.${P}`, { choice: 0 });
  const after = c.chat("p:sp1", { conv, start: 0, addr: "t40", kind: "claude" }, { state: "live", status: { state: "done" } });
  expect(after.messages.filter((m: any) => m.question).map((m: any) => m.question.title)).toEqual([
    "Merge branch one?",
    "Run phone test?",
  ]);
  expect(after.messages.filter((m: any) => m.asked).map((m: any) => m.text)).toEqual([
    "Older already answered?",
    "Merge branch two?",
  ]);
});

test("a coordinator chat shows all waiting questions of a task worker, and Needs you lists tab asks with their place", () => {
  const mkReq = (question: string) => ({
    tool_name: "AskUserQuestion",
    tool_input: { questions: [{ question, header: question, options: [{ label: "Yes" }, { label: "No" }] }] },
  });
  put(`t41.1700000100.${P}`, mkReq("Worker question 1?"));
  put(`t41.1700000200.${P}`, mkReq("Worker question 2?"));
  put(`t42.1700000300.${P}`, mkReq("Tab question?"));
  const asks = new Asks();
  asks.start();
  const c = new Compat() as any;
  c.asks = asks;
  const snap = c.snapshot({
    host: "srv",
    user: "me",
    machines: [],
    spaces: [{
      id: "sp1", name: "general", folder: "/g", assistant: "t40c", assistantStatus: "done",
      tabs: [{ id: "tb1", name: "Throwaway", terminals: ["t42"] }],
    }],
    sections: [],
    rows: [{ section: "working", space: "sp1", worker: "t41", ref: "GENE-189", folder: "/g", slug: "g", id: 189, title: "Fix cards" }],
  });
  const tabNeed = snap.needs.find((n: any) => n.chat === "t:t42");
  expect(tabNeed?.place).toBe("sp1");
  expect(snap.needs.filter((n: any) => n.task === "GENE-189").length).toBe(2);

  const coordChat = c.chat("p:sp1", { conv: { items: [] }, start: 0, addr: "t40c", kind: "claude" }, { state: "live", status: { state: "done" } });
  expect(coordChat.messages.filter((m: any) => m.question).map((m: any) => m.question.title)).toEqual([
    "Worker question 1?",
    "Worker question 2?",
  ]);
});
