import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ACCEPT, words, readable, whereNow, commitsLine, filesLine, moreLine, proofTitle, readCard, readEvidence, actable, needsRetry, SNAPSHOT_WAIT, EVIDENCE_WAIT } from "./accept.js";

const root = join(import.meta.dir, "..");
const read = (p) => readFileSync(join(root, p), "utf8");

test("a long old summary keeps its first sentence; the whole goes under Details", () => {
  const long = `Fixed the login. ${"More words here. ".repeat(12)}`;
  const w = words({ summary: long });
  expect(w.summary).toBe("Fixed the login. More words here. More words here. More words here. More words here. More words here. More words here. More words here. More words here.");
  expect(w.details).toBe(long.trim());
  expect(words({ summary: "Short.", details: "x" })).toEqual({ summary: "Short.", details: "x" });
});

test("plain details become bullets, clear paths as code; markdown stays", () => {
  expect(readable("Changed web/src/App.tsx. The tests pass now; all good")).toBe("- Changed `web/src/App.tsx`\n- The tests pass now; all good");
  expect(readable("- one\n- two")).toBe("- one\n- two");
});

test("the card's words", () => {
  expect(ACCEPT.title("HERD-4")).toBe("Accept HERD-4?");
  expect(whereNow({ state: "done", accepted_at: 1 })).toBe("Already accepted.");
  expect(whereNow({ state: "done" })).toBe("Already done.");
  expect(whereNow({ state: "work", status_text: "Working" })).toBe("Not ready right now: it's in Working.");
  expect([commitsLine(1), filesLine(3), moreLine(2)]).toEqual(["1 commit", "3 files changed", "And 2 more"]);
  expect(proofTitle("HERD-4: Login works")).toBe("Login works");
  expect(ACCEPT.fullScreen).toBe("Full screen");
});

test("the window's card and the web's read their words from here, not their own", () => {
  const mod = read("mods/accept-card/main.js"), web = read("web/src/screens/Accept.tsx");
  expect(mod).toContain('from "./core/accept.js"');
  expect(web).toContain("@core/accept.js");
  expect(mod).toContain("ACCEPT.fullScreen");
  expect(web).toContain("ACCEPT.fullScreen");
  for (const w of ["Reading the task", "No summary.", "No proof artifact.", "Already accepted.", "Not ready right now", "Full screen"]) {
    expect(mod).not.toContain(w);
    expect(web).not.toContain(w);
  }
});

test("Herdr Accept card, proof modal and pane viewer expose full screen safely", () => {
  const card = read("mods/accept-card/main.js");
  const bar = read("mods/chat-image/artifact-bar.js");
  const view = read("lib/artview.js");
  expect(card).toContain('id("open-proof-full")');
  expect(card).toContain("this.openProof(cx, true)");
  expect(card).toContain("fromAccept: true");
  expect(bar).toContain("Boolean(a.modal || a.area)");
  expect(bar).toContain('textBtn("full-screen"');
  expect(bar).toContain("area: null");
  expect(bar).toContain("fromAccept: Boolean(a.fromAccept || a.modal)");
  expect(bar).toContain("nums.length ? Math.max(...nums) : null");
  expect(bar).toContain("...(Number.isFinite(shown) ? { version: shown } : {})");
  expect(bar).toContain("!a.modal && !a.fromAccept && hasSidebarView()");
  expect(view).toContain("...(a.fromAccept ? { fromAccept: true } : {})");
  expect(view).toContain("{ width: 1, height: 1 }");
});

test("the window's accept card orders summary, comment box, Proof, Changes, Checks", () => {
  const card = read("mods/accept-card/main.js");
  const body = card.slice(card.indexOf("      : v_flex().w_full().gap(16).pb(4)"), card.indexOf('return v_flex().id("accept-card")'));
  const at = (s) => body.indexOf(s);
  expect(at("this.evidence?.tldr")).toBeGreaterThan(-1);
  expect(at("commentSection")).toBeGreaterThan(at("this.evidence?.tldr"));
  expect(at("evidenceSections")).toBeGreaterThan(at("commentSection"));
  const parts = card.slice(card.indexOf("  evidenceSections(t) {"), card.indexOf("  // One small section"));
  const order = (s) => parts.lastIndexOf(s);
  expect(order("ACCEPT.changes")).toBeGreaterThan(order("ACCEPT.proof"));
  expect(order("ACCEPT.checks")).toBeGreaterThan(order("ACCEPT.changes"));
  expect(card.slice(card.indexOf('id("accept-body")'))).not.toContain("commentSection(");
});

test("the window's accept card never waits on the evidence to let Accept and Reject work", () => {
  const card = read("mods/accept-card/main.js");
  // The footer's buttons follow ready(), which does not read the evidence.
  expect(card.slice(card.indexOf("  ready() {"), card.indexOf("  ready() {") + 120)).not.toContain("evidence");
  expect(card).toContain("readCard(p.ref, call, on)");
  expect(card).not.toContain('"--evidence"]');
});

// ---- reading a card: the slow part never holds the rest -----------------------------------------------------------

const task = { ref: "RG-1", state: "ready", title: "T", summary: "Done." };
const later = (ms, v, fail) => new Promise((res, rej) => setTimeout(() => (fail ? rej(new Error(v)) : res(v)), ms));

test("the task shows before slow evidence arrives, and the evidence fills in later", async () => {
  const seen = [];
  const call = (args) => (args.includes("--evidence") ? later(60, { ...task, evidence: { slow: [], commits: { count: 2, list: [] } } }) : later(0, task));
  const done = readCard("RG-1", call, (p) => seen.push(Object.keys(p)[0]));
  await later(20);
  expect(seen).toEqual(["task"]);
  await done;
  expect(seen).toEqual(["task", "task", "evidence"]);
});

test("evidence that never comes in time leaves the task readable, with an error to retry", async () => {
  const seen = {};
  const call = (args) => (args.includes("--evidence") ? later(5, "herdr.exec: took longer than 30 s and was stopped", true) : later(0, task));
  await readCard("RG-1", call, (p) => Object.assign(seen, p));
  expect(seen.task.state).toBe("ready");
  expect(seen.evidence).toBeUndefined();
  expect(seen.evidenceError).toContain("took longer than 30 s");
  expect(needsRetry(null, seen.evidenceError)).toBe(true);
  expect(actable(seen.task, true)).toBe(true);
});

test("when even the first look fails, Accept and Reject are still offered once it has ended", async () => {
  const seen = {};
  const call = () => later(0, "hc took longer than 30 s", true);
  await readCard("RG-1", call, (p) => Object.assign(seen, p));
  expect(seen.taskError).toContain("took longer");
  expect(seen.evidenceError).toContain("took longer");
  expect(actable(null, false)).toBe(false);
  expect(actable(null, true)).toBe(true);
  expect(actable({ state: "done" }, true)).toBe(false);
});

test("the first look and the evidence are asked side by side, the evidence given more time", async () => {
  const asked = [];
  await readCard("RG-1", (args, wait) => { asked.push([args.join(" "), wait]); return Promise.resolve(task); }, () => {});
  expect(asked).toEqual([["show RG-1 --snapshot", SNAPSHOT_WAIT], ["show RG-1 --snapshot --evidence", EVIDENCE_WAIT]]);
  expect(EVIDENCE_WAIT).toBeGreaterThan(30000);
});

test("a retry reads the evidence only, and a slow Git answer asks for one", async () => {
  const asked = [];
  const got = {};
  await readEvidence("RG-1", (args) => { asked.push(args.join(" ")); return Promise.resolve({ ...task, evidence: { slow: ["changes"] } }); }, (p) => Object.assign(got, p));
  expect(asked).toEqual(["show RG-1 --snapshot --evidence"]);
  expect(needsRetry(got.evidence, null)).toBe(true);
  expect(needsRetry({ slow: [] }, null)).toBe(false);
  expect(needsRetry(undefined, null)).toBe(false);
});

test("a herdr-task without --snapshot is asked again the old way, so the card still reads", async () => {
  const asked = [];
  const call = (args) => {
    asked.push(args.join(" "));
    return args.includes("--snapshot") ? Promise.reject(new Error("herdr-task: error: unrecognized arguments: --snapshot")) : Promise.resolve({ ...task, evidence: { slow: [] } });
  };
  const seen = {};
  await readCard("RG-1", call, (p) => Object.assign(seen, p));
  expect(seen.task.state).toBe("ready");
  expect(seen.evidence).toEqual({ slow: [] });
  expect(seen.taskError).toBeUndefined();
  expect(asked).toContain("show RG-1");
  expect(asked).toContain("show RG-1 --evidence");
});
