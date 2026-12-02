// Shared core: the source is core/task-view.js; bin/sync-shared copies it into mods/chat/core/. Edit it here.
// The task view's tabs and its Chat | Terminal memory, as pure functions. Plain JS: no herdr, node or DOM.

// The tabs, in order. Terminal is not one: it is the Chat tab's second mode. Description and Browser
// show only when the layout has them; Pull request only once the task has one.
export function taskTabs({ desc = false, pr = false, browser = false } = {}) {
  return [
    ...(desc ? ["desc"] : []),
    "chat",
    "files",
    "changes",
    ...(pr ? ["pr"] : []),
    ...(browser ? ["browser"] : []),
  ];
}

// Which tab a shown view lights: the worker's terminal lights Chat.
export const tabOf = (view) => (view === "term" ? "chat" : view);

// The remembered mode for a task agent: "terminal" or "chat" (the default).
export const modeOf = (modes, terminal) => (terminal && modes?.[terminal] === "terminal" ? "terminal" : "chat");

// The memory after a choice. Only "terminal" is stored; entries for agents not in `alive` are dropped
// (when `alive` is given), so the map doesn't grow without end.
export function withMode(modes, terminal, mode, alive = null) {
  const out = {};
  for (const [k, v] of Object.entries(modes && typeof modes === "object" ? modes : {})) {
    if (v === "terminal" && k !== terminal && (!alive || alive.includes(k))) out[k] = v;
  }
  if (terminal && mode === "terminal") out[terminal] = "terminal";
  return out;
}

// Opening a task, or coming back to Chat: show its terminal when it is remembered, the agent runs,
// and the body is on Chat (a restored Files or Changes view is left alone).
export const restoreTerminal = ({ modes, terminal, live, shown }) => Boolean(live) && shown === "chat" && modeOf(modes, terminal) === "terminal";
