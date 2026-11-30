// A herdr.chat label as a pane id in this window (core/chat-label.js has the rule). This computer's own
// names on other machines come from two files, read again at most once a minute, and from a chat address
// a chat proved local (learnSelf).
// Shared: the source is lib/own-pane.js; bin/sync-shared copies it into each mod in lib/COPIES.
// Edit lib/own-pane.js, never a mod's copy, then run bin/sync-shared.

import { home, readTextFile, machines } from "herdr";
import { localPane, selfNames } from "./core/chat-label.js";

const AGAIN = 60_000;
let read = [], learned = [], at = 0, pending = null;

// The names now. A stale read starts a new one; its answer counts from the next call.
export function selfNow() {
  if (!pending && Date.now() - at > AGAIN) loadSelf();
  return [...new Set([...read, ...learned])];
}

// Reads the two files again. Resolves once they are read; never rejects.
export function loadSelf() {
  at = Date.now();
  pending ??= Promise.all([".herdr/shepherdr.json", ".herdr/machine-hold.json"].map((f) => readTextFile(`${home()}/${f}`).catch(() => null)))
    .then(([s, h]) => { read = selfNames(s, h); }, () => {})
    .finally(() => { pending = null; });
  return pending;
}

// A name a chat proved is this computer's (core/chat-view.js localAddress).
export function learnSelf(name) {
  if (name && !name.includes("/") && !learned.includes(name)) learned = [...learned, name];
}

// The label as a pane id here.
export function paneOf(label) {
  if (typeof label !== "string" || !label.includes("/")) return label;
  return localPane(label, selfNow(), machines().map((m) => m.name).filter(Boolean));
}
