// What Claude asks the person through the PermissionRequest hook (ask-hook.sh), in words for
// the chat's card, and the hook's answers. Nothing is allowed unread, and nothing is too long
// to answer in the chat: the card shows the whole request, scrolling inside itself.
// Shared core: the source is core/asks.js (the window's mods, the service and the web app all use it);
// bin/sync-shared copies it into each mod in lib/COPIES. Edit core/asks.js, never a copy, then run bin/sync-shared.

// A card shows up to this many lines (the whole of any real request), each up to LINE characters.
const SHOWN = 2000, LINE = 2000;
const clip = (s, n) => { s = String(s ?? ""); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const base = (p) => String(p ?? "").split("/").filter(Boolean).pop() ?? "";
const firstLine = (s) => String(s ?? "").split("\n")[0];
// A file as the person knows it: from the agent's folder, else from home, else whole; just its
// name when that would be long (a reason is at most 40 characters).
function rel(p, cwd) {
  const f = String(p ?? "");
  const home = (/^(\/home\/[^/]+|\/Users\/[^/]+|\/root)(?=\/)/.exec(f) ?? [])[0];
  const r = cwd && f.startsWith(`${cwd}/`) ? f.slice(cwd.length + 1) : home ? `~${f.slice(home.length)}` : f;
  return r.length > 32 ? base(f) : r;
}
const host = (u) => { try { return new URL(String(u)).host || String(u); } catch { return String(u ?? ""); } };

// Lines of detail, and whether some had to be left out (past SHOWN lines or LINE characters:
// the card says so, the terminal has the rest).
function lines(...parts) {
  const all = parts.filter((p) => p !== undefined && p !== null && p !== "").flatMap((p) => String(p).split("\n"));
  const long = all.some((l) => l.length > LINE);
  return { detail: all.slice(0, SHOWN).map((l) => clip(l, LINE)).join("\n"), cut: all.length > SHOWN || long };
}
// An MCP server as people know it: "executor-me" is Executor, "claude_ai_Gmail" is Gmail.
function app(server) {
  const w = String(server).replace(/^(claude_ai|plugin)_/i, "").replace(/[-_](me|mcp|server)$/i, "").replace(/[-_]+/g, " ").trim();
  return w ? w[0].toUpperCase() + w.slice(1) : String(server);
}

// { title, detail, cut, kind: "permission" | "question" | "plan", options?, question? }
export function words(req) {
  const tool = String(req?.tool_name ?? "");
  const v = req?.tool_input && typeof req.tool_input === "object" ? req.tool_input : {};
  const cwd = String(req?.cwd ?? "");
  switch (tool) {
    case "AskUserQuestion": {
      // Each question with its options: the chat's question card answers them all at once.
      const questions = (Array.isArray(v.questions) ? v.questions : []).map((q) => ({
        text: String(q?.question ?? ""), header: String(q?.header ?? ""), multi: q?.multiSelect === true,
        options: (Array.isArray(q?.options) ? q.options : []).map((o) => {
          const label = typeof o === "string" ? o : String(o?.label ?? "");
          return { label, name: label.replace(/\s*\(recommended\)\s*$/i, ""), recommended: /\(recommended\)\s*$/i.test(label), description: typeof o === "object" ? o?.description ?? "" : "" };
        }).filter((o) => o.label),
      })).filter((q) => q.text);
      return { kind: "questions", title: questions[0]?.text ?? "A question", detail: "", questions, cut: false };
    }
    case "ExitPlanMode": {
      const l = lines(v.plan);
      return { kind: "plan", title: "Plan to approve", ...l };
    }
    case "Bash": return { kind: "permission", title: `Run: ${clip(firstLine(v.command), 120)}`, ...lines(v.description, v.command) };
    case "Write": return { kind: "permission", title: `Write ${rel(v.file_path, cwd)}`, ...lines(v.file_path, v.content) };
    case "Edit": return { kind: "permission", title: `Edit ${rel(v.file_path, cwd)}`, ...lines(v.file_path,
      ...String(v.old_string ?? "").split("\n").map((l) => `- ${l}`), ...String(v.new_string ?? "").split("\n").map((l) => `+ ${l}`)) };
    case "MultiEdit": return { kind: "permission", title: `Edit ${rel(v.file_path, cwd)}`, ...lines(v.file_path,
      ...(Array.isArray(v.edits) ? v.edits : []).flatMap((e) => [...String(e?.old_string ?? "").split("\n").map((l) => `- ${l}`), ...String(e?.new_string ?? "").split("\n").map((l) => `+ ${l}`)])) };
    case "NotebookEdit": return { kind: "permission", title: `Edit ${rel(v.notebook_path, cwd)}`, ...lines(v.notebook_path, v.new_source) };
    case "Read": return { kind: "permission", title: `Read ${rel(v.file_path, cwd)}`, ...lines(v.file_path) };
    case "Glob": case "Grep": return { kind: "permission", title: `Search for ${clip(v.pattern, 80)}`, ...lines(v.path) };
    case "WebFetch": return { kind: "permission", title: `Fetch ${clip(host(v.url), 100)}`, ...lines(v.url, v.prompt) };
    case "WebSearch": return { kind: "permission", title: `Search the web: ${clip(v.query, 100)}`, detail: "", cut: false };
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  const json = Object.keys(v).length ? JSON.stringify(v, null, 1) : "";
  // A tool of an app (MCP): the app's name up top, the tool and its input below.
  return { kind: "permission", title: mcp ? `Use ${app(mcp[1])}` : `Use ${tool || "a tool"}`, ...(mcp ? lines(mcp[2], json) : lines(json)) };
}

const out = (decision) => JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });
export const allow = () => out({ behavior: "allow" });
export const deny = (message = "The person declined this in the chat.") => out({ behavior: "deny", message });
// A question's answer goes back as the tool's input with `answers`; Claude then goes on.
export const answer = (req, label) => out({ behavior: "allow", updatedInput: { ...(req.tool_input ?? {}), answers: { [String(req.tool_input?.questions?.[0]?.question ?? "")]: label } } });
// All of a question card's answers: { [question text]: answer } (several picks joined with ", ",
// "Other" as written), as Claude's own prompt would give them.
export const answers = (req, map) => out({ behavior: "allow", updatedInput: { ...(req.tool_input ?? {}), answers: map } });
// "Chat about this": no answers; Claude hears the person wants to talk it over first.
export const chatAbout = () => deny("The person wants to talk about these questions before answering, and the card is now closed. In your chat reply, put the questions again in plain words, with each option and any command they need to see. Then wait for their message and talk it through. Once they are ready to decide, ask on a card again if you still need the answers.");
// "x" on a card: no decision and no answer. Claude hears the card is no longer needed and goes on without it.
export const DISMISSED = "The person dismissed this card: it is no longer needed. Go on without it, and don't ask again unless it comes up anew.";
export const dismissed = () => deny(DISMISSED);
// No decision: Claude shows its own prompt in the terminal.
export const release = () => "";

// How a card's answer went, for its quiet line ("Allowed in the chat"); null for no decision (the terminal asks
// instead). ask: { words }, text: the hook's answer, where: "in the chat", "in the task's chat"...
export function howAnswered(ask, text, where) {
  let d = null;
  try { d = JSON.parse(text).hookSpecificOutput?.decision; } catch {}
  if (!d) return null;
  const plan = ask.words.kind === "plan";
  if (d.behavior === "allow") return `${plan ? "Approved" : d.updatedInput ? "Answered" : "Allowed"} ${where}`;
  if (d.message === DISMISSED) return `Dismissed ${where}`;
  if (ask.words.kind === "questions") return `Left to talk over ${where}`;
  return plan ? `Sent back to planning ${where}` : `Denied ${where}`;
}

// An answer that came too late: the request stopped waiting meanwhile (answered in the terminal, timed out), so
// nothing was sent.
export const GONE = "That question was already answered or closed, so nothing was sent.";

// A hook request that is a question, as grep finds it in the request's file (ask-hook.sh checks the same).
export const QUESTION = '"tool_name" *: *"AskUserQuestion"';

// A question ask's combined text, matching how core/chat-log.js builds { kind: "ask", text }.
export function askText(ask) {
  const qs = ask?.words?.questions;
  if (Array.isArray(qs) && qs.length) return qs.map((q) => q?.text).filter(Boolean).join("\n\n");
  const raw = ask?.req?.tool_input?.questions;
  if (Array.isArray(raw) && raw.length) return raw.map((q) => q?.question).filter(Boolean).join("\n\n");
  return String(ask?.words?.title ?? "");
}

// Matches each waiting question card to its own open/parked "ask" item in the conversation log
// (returns Map<itemIndex, card>). Each card claims at most one item and vice versa; unmatched
// cards stay out of the map so callers still show them by timestamp rather than losing them or
// overwriting an unrelated question's line.
export function matchQuestionItems(items, entries) {
  const matched = new Map();
  if (!Array.isArray(items) || !Array.isArray(entries) || !entries.length) return matched;
  const openIdx = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it?.kind === "ask" && (!it.closed || it.closed === "parked")) openIdx.push(i);
  }
  if (!openIdx.length) return matched;
  const usedItems = new Set();
  const usedEntries = new Set();
  // Match newest waiting cards first so if the same question was asked earlier (already answered)
  // and asked again now (still waiting), the waiting card claims the newer log entry.
  const order = entries.map((e, idx) => ({ e, idx })).sort((a, b) => (b.e.at ?? 0) - (a.e.at ?? 0) || b.idx - a.idx);
  const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
  const pick = (entry, eq) => {
    let best = -1, bestDiff = Infinity;
    for (let k = openIdx.length - 1; k >= 0; k--) {
      const i = openIdx[k];
      if (usedItems.has(i) || !eq(items[i].text, entry.text)) continue;
      const iat = items[i].at, eat = entry.at;
      if (iat > 0 && eat > 0) {
        const diff = Math.abs(iat - eat);
        if (diff < bestDiff) { bestDiff = diff; best = i; }
      } else {
        return i;
      }
    }
    return best;
  };
  for (const { e, idx } of order) {
    if (!e?.text) continue;
    const i = pick(e, (a, b) => a === b);
    if (i >= 0) { matched.set(i, e.card); usedItems.add(i); usedEntries.add(idx); }
  }
  for (const { e, idx } of order) {
    if (usedEntries.has(idx) || !norm(e?.text)) continue;
    const i = pick(e, (a, b) => norm(a) === norm(b));
    if (i >= 0) { matched.set(i, e.card); usedItems.add(i); usedEntries.add(idx); }
  }
  for (const { e, idx } of order) {
    if (usedEntries.has(idx) || !norm(e?.text)) continue;
    const i = pick(e, (a, b) => norm(String(a ?? "").split("\n")[0]) === norm(b));
    if (i >= 0) { matched.set(i, e.card); usedItems.add(i); usedEntries.add(idx); }
  }
  return matched;
}
