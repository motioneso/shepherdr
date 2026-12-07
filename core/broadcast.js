// The megaphone: one message to every space's coordinator, on every machine.
// Pure logic (who gets it, the words they get, how each send turned out); the window's dialog
// (mods/coordinator) supplies the lists and runs the sends.
// Shared core: the source is core/broadcast.js; bin/sync-shared copies it into the mods in lib/COPIES.

import { assistantOf } from "./spaces.js";

// One row per space: { id, name, machine, address, state, detail }.
// state: "ready" (will be sent), "offline" (its machine is not ready), "none" (no coordinator running).
// spaces: the window's spaces(); terminals: terminals(); machines: machines() ({ name, layout }).
export function broadcastTargets(spaces, terminals, machines = []) {
  const ready = new Set(machines.filter((m) => m.layout === "ready").map((m) => m.name ?? null));
  return spaces.map((s) => {
    const machine = s.machine ?? null;
    const row = { id: s.id, name: s.name || s.id, machine, address: null, state: "ready", detail: "" };
    if (machines.length && !ready.has(machine)) return { ...row, state: "offline", detail: "Machine not reachable" };
    const c = assistantOf(s, terminals);
    if (!c) return { ...row, state: "none", detail: "No coordinator running" };
    return { ...row, address: c.address, deafened: c.labels?.["herdr.deafened"] === "1", asleep: c.labels?.["herdr.asleep"] === "1" };
  });
}

// The message as each coordinator reads it. `names`: every space that gets it.
export function broadcastBody(text, names, opts = {}) {
  const n = names.length;
  const urgent = opts.force ? ' urgent="1"' : "";
  return `<hc broadcast from="person" to="all coordinators"${urgent}/>\n`
    + `Broadcast from the person, sent to ${n} ${n === 1 ? "coordinator" : "coordinators"} (${names.join(", ")}). `
    + `The others were sent the same message, so do not relay it.\n\n${String(text).trim()}`;
}

// A refused send, in a few words. r: { code, stdout, stderr } from hc send.
export function sendOutcome(r) {
  if (r?.code === 0) {
    try {
      const parsed = JSON.parse(r.stdout);
      if (parsed.deafened) return { state: "deafened", detail: "Held until undeafen" };
      if (parsed.asleep) return { state: "asleep", detail: "Held while asleep" };
    } catch { /* ordinary hc result */ }
    return { state: "delivered", detail: "" };
  }
  const raw = String(r?.stderr || r?.stdout || "").trim();
  let kind = null, message = raw;
  try { const e = JSON.parse(raw).error; kind = e?.kind ?? null; message = e?.message ?? raw; } catch { /* plain text */ }
  if (kind === "blocked" || /blocked/.test(raw)) return { state: "blocked", detail: "Waiting on a question or prompt" };
  return { state: "failed", detail: message.split("\n")[0].slice(0, 120) || "The send failed" };
}

// Sends to every "ready" row at once. send(address, body) -> { code, stdout, stderr }.
// onRow(row) is called as each result arrives. Returns every row, in order.
// Never forces a blocked program and never presses keys.
export async function sendBroadcast(rows, text, send, onRow = () => {}, opts = {}) {
  const body = broadcastBody(text, rows.filter((r) => r.state === "ready").map((r) => r.name), opts);
  const out = rows.map((r) => ({ ...r }));
  await Promise.all(out.map(async (row) => {
    if (row.state !== "ready") return onRow(row);
    let r;
    try { r = await send(row.address, body); } catch (e) { r = { code: 1, stderr: String(e?.message ?? e) }; }
    Object.assign(row, sendOutcome(r));
    onRow(row);
  }));
  return out;
}

export const broadcastSummary = (rows) => {
  const ok = rows.filter((r) => r.state === "delivered").length;
  const deaf = rows.filter((r) => r.state === "deafened").length;
  const asleep = rows.filter((r) => r.state === "asleep").length;
  const parts = [`${ok} of ${rows.length} delivered`];
  if (deaf) parts.push(`${deaf} deafened, held`);
  if (asleep) parts.push(`${asleep} asleep, held`);
  return parts.join("; ");
};
