// Why something needs the person, in a line of at most 40 characters: the reasons the Tasks list, the inbox and
// the web app all show. Shared core: the source is core/needs.js; bin/sync-shared copies it into the mods in
// lib/COPIES (beside lib/inbox.js, which re-exports it). Edit it here, never a copy.
import { words } from "./asks.js";

// At most this many characters, as Shepherdr's status lines (herdr-task's LINE_MAX).
export const LINE_MAX = 40;
export const REASONS = { plan: "Plan to approve", permission: "Asks permission", question: "Question for you",
  reply: "Waits for your reply", flagged: "Question for you", signedOut: "Signed out", stopped: "Agent stopped", hold: "On hold", paused: "Paused for a box restart" };

// One line of at most n characters, cut at a word ("…" at the end) when longer (herdr-task's fit()).
export function fit(text, n = LINE_MAX) {
  const s = String(text ?? "").split(/\s+/).filter(Boolean).join(" ");
  if (s.length <= n) return s;
  let cut = s.slice(0, n - 1);
  if (cut.includes(" ") && s[n - 1] !== " ") cut = cut.slice(0, cut.lastIndexOf(" "));
  return cut.replace(/[ ,;:.-]+$/, "") + "…";
}

// Why a hook's request waits (Claude's PermissionRequest): a plan, its question (cut to fit), or
// what a permission is for, as its card says it ("Run: npm test", "Edit mods/chat/main.js").
export function reqReason(req) {
  const tool = String(req?.tool_name ?? ""), v = req?.tool_input ?? {};
  if (tool === "ExitPlanMode") return REASONS.plan;
  if (tool === "AskUserQuestion") { const q = v?.questions?.[0]?.question; return q ? fit(q) : REASONS.question; }
  return fit(words(req).title) || REASONS.permission;
}

// What a permission is for from the agent's own report (OSC 7501 message: Claude's "approve
// Bash: npm test"), when no hook holds its request: "Run: npm test". Else null.
export function reportReason(msg) {
  const m = /^approve\s+(\S+?):\s*(.+)$/i.exec(String(msg ?? "").trim());
  if (!m) return null;
  return fit(m[1] === "Bash" ? `Run: ${m[2]}` : m[1] === "WebFetch" ? `Fetch ${m[2]}` : `${m[1]} ${m[2]}`);
}

// The inbox's kind for a task from `herdr-task list --json`, or null when it needs nothing from the person.
// An aside (idle, stopped, provider, attention: the Coordinator is told, the board says Working) is never one,
// even with its attention line still on the record. With no Coordinator the task has no aside and its
// old kind counts again.
export function needKind(x) {
  if (x.aside || x.on_hold) return null;
  if (x.needs === "question") return "waiting";
  return x.attention ? "check" : x.state === "ready" ? (x.status === "ready" ? "merge" : null)
    : x.needs === "stopped" || x.status === "stopped" ? "stopped" : x.needs === "reply" || x.needs === "provider" ? "waiting"
    : x.needs === "asks" ? "asks" : null;
}

// Which Needs-you items a list shows. A waiting card (a question, permission or plan an agent asked) shows from
// every space, one row per card: a question no longer blocks its agent, so its task can sit in Working and Needs you
// is the one place that lists it. Anything else shows only in scope.
export function shownNeeds(list, { isCard, inScope = () => true }) {
  return list.filter((x) => isCard(x) || inScope(x));
}
