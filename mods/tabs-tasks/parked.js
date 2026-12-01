// Agents parked behind a chat pane (the pane-chat switch), known by their core label
// herdr.chat=<chat pane>. Herdr lists an agent through its
// pane, so an agent whose terminal is parked while its chat shows drops out of agents(), tab
// and space status. Mods that list agents add these back, as the chat pane's agent.
// Shared: the source is lib/parked.js; bin/sync-shared copies it into each mod in lib/COPIES.
// Edit lib/parked.js, never a mod's copy, then run bin/sync-shared.

import { focused, shared, machines, exec, hc, appHome, notify } from "herdr";
import { panes, terminals, spaces } from "./live.js";
import { paneOf } from "./own-pane.js";

export const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
const STATES = ["working", "blocked", "done", "idle"];

// Shaped like agents()'s entries; `pane` is the chat pane.
export function chatAgents() {
  const seen = shared("chat.seen") ?? {};
  const chats = new Map(panes().filter((p) => p.mod === "chat").map((p) => [p.pane, p]));
  const own = new Set(panes().map((p) => p.terminal).filter(Boolean));
  const where = new Map(spaces().flatMap((s) => s.tabs.map((t) => [t.id, { s, t }])));
  const now = focused()?.pane;
  const out = [];
  for (const k of terminals()) {
    const pane = paneOf(k.labels?.["herdr.chat"], k.address);
    const p = pane && chats.get(pane);
    if (!p || k.state !== "live" || own.has(k.address)) continue;
    const e = { terminal: k.address };
    let status = STATES.includes(k.status) ? k.status : "idle";
    // Done means finished while nobody looked; looking at its chat makes it idle, as Herdr does.
    if (status === "done" && (now === pane || (seen[e.terminal] ?? -1) >= (k.turn ?? 0))) status = "idle";
    const w = where.get(p.tab);
    out.push({
      address: e.terminal, pane, space: w?.s.id ?? null, space_name: w?.s.name ?? "", tab: p.tab,
      tab_index: w?.t.index ?? 0, tab_name: w?.t.name ?? "", status, app: k.report?.app ?? null,
      program: k.program, title: k.title ?? "", seq: k.turn ?? 0, focused: now === pane,
    });
  }
  return out;
}

// The more urgent of two statuses (null: none).
export const urgent = (a, b) => ((RANK[b] ?? 0) > (RANK[a] ?? 0) ? b : a ?? null);

// A tab's status with its parked agents in it.
export function tabStatus(tab, parked = chatAgents()) {
  return parked.filter((a) => a.tab === tab.id).reduce((s, a) => urgent(s, a.status), tab.status ?? null);
}

// spaces() with parked agents counted in their tabs' and spaces' status.
export function spacesWithChats() {
  const parked = chatAgents();
  if (!parked.length) return spaces();
  const byTab = new Map();
  for (const a of parked) byTab.set(a.tab, urgent(byTab.get(a.tab) ?? null, a.status));
  return spaces().map((s) => {
    const tabs = s.tabs.map((t) => {
      const p = byTab.get(t.id);
      return p ? { ...t, status: urgent(t.status ?? null, p) } : t;
    });
    return { ...s, tabs, status: tabs.reduce((st, t) => urgent(st, t.status), s.status ?? null) };
  });
}

// A parked agent carries the core label herdr.chat=<its chat pane>. When this window sees that
// pane close, the agent ends, as closing its pane would have ended it, and its chat flag and
// asks go with it. While the pane is there, core keep is kept on.
//
// Every window on a core runs this, each naming panes its own way: the server's own window
// says "p1", a Mac window says "xbmx-1/p1", and a label holds whatever its writer's window
// said. A label this window cannot place, or a pane it never saw, is no proof the chat
// closed. So an agent ends only when this window saw its chat pane, then saw it missing on
// two sweeps in a row, while the agent had no pane of its own. A chat that closed while this
// window was not watching leaves its agent running.
//
// A Coordinator never ends here. An agent with live sub-agents ends once they have. Past
// KILL_LIMIT ends in KILL_WINDOW ms the rest are left running for the person. A failed kill is
// tried again. Every end and refusal is logged to LOG in the app's folder.
export const KILL_LIMIT = 2;
export const KILL_WINDOW = 60000;
const LOG = "data/kill-guard.log";
const seen = new Set();
const missing = new Set();
const held = new Set();
const failed = new Set();
const kept = new Set();
let ends = [];
let refusedAt = -Infinity;
async function keepOn(address) {
  kept.add(address);
  try {
    const t = JSON.parse((await hc(["get", address, "--json"])).stdout);
    if (t.keep === false) await hc(["keep", address]);
  } catch { kept.delete(address); }
}

const machineOf = (address) => (address.includes("/") ? address.split("/")[0] : "");

// The forms a chat label may take in this window's panes(): as written, relative to the
// terminal's machine, and, for this computer's terminals, without a writer's machine prefix.
export function chatForms(address, label) {
  const machine = machineOf(address);
  const bare = label.slice(label.lastIndexOf("/") + 1);
  return [label, machine && !label.includes("/") ? `${machine}/${label}` : null, !machine ? bare : null].filter(Boolean);
}

// One line in LOG for every end and refusal; a toast too when loud.
function note(title, body, loud) {
  console.error(`[parked sweep] ${title}: ${body}`);
  if (loud) try { notify({ title, body, level: "error", timeout: 20000 }); } catch {}
  const line = `${new Date().toISOString()} ${title}: ${body}`;
  exec("sh", ["-c", 'mkdir -p "$(dirname "$1")" && printf "%s\\n" "$2" >> "$1"', "x", `${appHome()}/${LOG}`, line]).catch(() => {});
}

// The core's kill, never the window's terminal.kill: that one also ends every sub-agent
// without a pane, even those started with --outlive-parent. A failed kill is retried.
async function end(address, machine) {
  let code;
  try { code = (await hc(["kill", address])).code; } catch { code = -1; }

  // A failed kill keeps its slot under KILL_LIMIT: a timeout may still have ended the agent.
  if (code !== 0) {
    if (!failed.has(address)) note("Could not end an agent whose chat closed", `${address}: hc kill exited ${code}. It will be tried again.`, true);
    failed.add(address);
    seen.add(address);
    return;
  }
  failed.delete(address);
  note("Ended an agent whose chat closed", address, false);
  if (!machine) exec("sh", ["-c", 'rm -f "$1/open/$2" "$1/req/$2".*.json "$1/ans/$2".*.json', "x", `${appHome()}/data/chat-asks`, address]).catch(() => {});
}

export function sweep(now = Date.now()) {
  const ready = new Set(machines().filter((m) => m.layout === "ready").map((m) => m.name ?? ""));
  const have = new Set(panes().map((p) => p.pane));
  const own = new Set(panes().map((p) => p.terminal).filter(Boolean));
  const all = terminals();
  const parents = new Set(all.filter((k) => k.state === "live" && k.parent).map((k) => k.parent));
  const live = new Set();
  for (const k of all) {
    const chat = k.labels?.["herdr.chat"];
    if (!chat || k.state !== "live") { kept.delete(k.address); continue; }
    live.add(k.address);
    const machine = machineOf(k.address);
    const shown = chatForms(k.address, chat).some((c) => have.has(c));
    if (own.has(k.address)) { seen.delete(k.address); missing.delete(k.address); continue; }
    if (shown) {
      seen.add(k.address);
      missing.delete(k.address);
      // Parking turned core keep off: on again, so it survives a lost core like a pane's terminal.
      if (!kept.has(k.address)) keepOn(k.address);
      continue;
    }
    if (!ready.has(machine) || !seen.has(k.address)) { missing.delete(k.address); continue; }
    if (!missing.has(k.address)) { missing.add(k.address); continue; }
    const coordinator = k.labels?.["herdr.role"] === "coordinator";
    if (coordinator || parents.has(k.address)) {
      if (!held.has(k.address)) {
        held.add(k.address);
        note("Kept an agent whose chat closed", `${k.address} is a Coordinator or has sub-agents, so it was left running.`, true);
      }

      // An agent with sub-agents stays seen and missing, so it ends once they have.
      if (coordinator) { missing.delete(k.address); seen.delete(k.address); }
      continue;
    }
    missing.delete(k.address);
    seen.delete(k.address);
    held.delete(k.address);
    ends = ends.filter((t) => now - t < KILL_WINDOW);

    // A burst of closed chats means something is wrong: the rest are left for the person.
    if (ends.length >= KILL_LIMIT) {
      note("Stopped ending agents", `More than ${KILL_LIMIT} chats closed within a minute, so ${k.address} was left running. End it by hand if it should stop. See ${LOG}.`, now - refusedAt > KILL_WINDOW);
      refusedAt = now;

      // One that failed before is a retry, not part of a burst: tried again after the window.
      if (failed.has(k.address)) seen.add(k.address);
      continue;
    }
    ends.push(now);
    end(k.address, machine).catch(() => {});
  }
  for (const a of [...held]) if (!live.has(a)) held.delete(a);
  for (const a of [...failed]) if (!live.has(a)) failed.delete(a);
  for (const a of [...kept]) if (!live.has(a)) kept.delete(a);
  for (const a of [...seen]) if (!live.has(a)) seen.delete(a);
  for (const a of [...missing]) if (!live.has(a)) missing.delete(a);
}
