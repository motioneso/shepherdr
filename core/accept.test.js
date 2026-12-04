import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ACCEPT, words, readable, whereNow, commitsLine, filesLine, moreLine, proofTitle } from "./accept.js";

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
  const body = card.slice(card.indexOf("const body = !x"), card.indexOf('return v_flex().id("accept-card")'));
  const at = (s) => body.indexOf(s);
  expect(at("e.tldr")).toBeGreaterThan(-1);
  expect(at("commentSection")).toBeGreaterThan(at("e.tldr"));
  expect(at("ACCEPT.proof")).toBeGreaterThan(at("commentSection"));
  expect(at("ACCEPT.changes")).toBeGreaterThan(at("ACCEPT.proof"));
  expect(at("ACCEPT.checks")).toBeGreaterThan(at("ACCEPT.changes"));
  expect(card.slice(card.indexOf('id("accept-body")'))).not.toContain("commentSection(");
});
