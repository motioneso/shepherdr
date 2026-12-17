// What needs the person, from every space and machine: the Tasks panel's "Needs you" (mods/tasks;
// there is no Inbox panel). Items are derived
// each time from what is there now and never stored, so they go once handled:
//   ask      a Claude agent asks (a permission, a plan, questions) through the chat's
//            PermissionRequest hook (mods/chat/ask-hook.sh): answered on its chat's card
//   blocked  any other agent waiting for the person (its live status), here or elsewhere
//   merge    a task in Ready (herdr-task's status ready): kept in "inbox.tasks" but not an
//            item, since it sits in Tasks' Ready, not Needs you (ready(): the green counts)
//   check    a task with something wrong (failing checks, a conflict, ...: its attention)
//   stopped  a task whose agent ended before it said ready ("Agent stopped")
//   waiting  a task whose agent went quiet without saying ready (herdr-task's derived status:
//            Needs you, needs "reply"): why (its own status line, its question or last words)
//   auto     an automation that failed to fire or to start its task
//   provider a coordinator (coordinator) its model's provider kept cutting off: herdr-task tick
//            told it to carry on after 1, 2, 4 and 8 minutes, and the fifth try was cut off too,
//            or the error is one waiting can't fix (signed out, out of allowance)
//
// Each item says why in at most 40 characters (reasonOf: as Shepherdr, a standard reason or the
// agent's own question cut to fit, never its message pasted): the Tasks row, the red counts'
// alerts and toasts say the same. A task's reason is herdr-task's (its why); an ask's comes from
// the hook's request; a waiting agent's from its own status report (OSC 7501 kind).
//
// The engine (startInbox) runs in the tab bar, which is always loaded. It shares what takes a
// program to find out: shared "inbox.asks" (waiting requests), "inbox.tasks", "inbox.autos".
// Live agents are read where the items are made (items()).
//
// Claude's hook asks the chat about a permission or plan only while someone touches
// data/chat-asks/open/<terminal>: the chat does while it shows the agent; the engine does for
// every Claude agent here that isn't on screen as a terminal, so their asks wait for its chat.
// When one comes on screen as a terminal, those asks are released and Claude asks in the
// terminal as usual. A question (AskUserQuestion) always waits for its card and is never
// released: Claude shows its menu in the terminal meanwhile, so either one answers it.
//
// Shared: the source is lib/inbox.js; bin/sync-shared copies it into each mod in lib/COPIES.
// Edit lib/inbox.js, never a mod's copy, then run bin/sync-shared.

import { LINE_MAX, REASONS, fit, reqReason, reportReason, needKind } from "./core/needs.js";
import { QUESTION } from "./core/asks.js";
import { notifies, spaceOfTerminal } from "./notify.js";
import { toast, toastWho as whoOf } from "./ui.js";
import { exec, appHome, home, focused, shared, setShared, watchFolder, readTextFile, writeTextFile, playSound, settings, run, layout } from "herdr";
import { terminals, agents, panes, spaces } from "./live.js";
import { paneOf } from "./own-pane.js";

const CLI = () => `${appHome()}/mods/tasks/bin/herdr-task`;
export const ASKS = () => `${appHome()}/data/chat-asks`;
const pre = (machine, id) => (machine && id && !String(id).includes("/") ? `${machine}/${id}` : id ?? null);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const put = (key, value) => { if (!same(shared(key), value)) setShared(key, value); };

// Claude Code here, live: the agents whose asks the hook can bring.
const claudeHere = (k) => k.state === "live" && !String(k.address).includes("/")
  && (k.program?.key === "claude" || k.agent === "claude-code" || k.report?.app === "claude-code");

// The chat pane showing a terminal, if one is open.
export function chatOf(address) {
  const c = paneOf(terminals().find((k) => k.address === address)?.labels?.["herdr.chat"], address);
  return c && panes().some((p) => p.pane === c && p.mod === "chat") ? c : null;
}

// On screen as a terminal: its pane is in the shown tab, with no chat showing it.
function onScreen(address) {
  const tab = focused()?.tab;
  return Boolean(tab) && panes().some((p) => p.terminal === address && p.tab === tab) && !chatOf(address) && !threadShown(address);
}

// A task worker's thread (mods/chat openThread(): shared "chat.threads" = { [pane]: { terminal,
// task, title } }) in the shown tab: its asks are answered on the thread's card there.
function threadShown(address) {
  const tab = focused()?.tab;
  return Boolean(tab) && Object.entries(shared("chat.threads") ?? {}).some(([pane, v]) => v?.terminal === address
    && panes().some((p) => p.pane === pane && p.mod === "chat" && p.tab === tab));
}

// ---- the engine (the tab bar runs it) --------------------------------------------------------

let started = false;
const alerted = new Set(), seenAt = new Map();

export function startInbox(cx) {
  if (started) return;
  started = true;
  cx.spawn(async (cx) => {
    await exec("sh", ["-c", 'mkdir -p "$1/open" "$1/req" "$1/ans"', "x", ASKS()]).catch(() => {});
    let watch = null;
    for (;;) {
      await flags().catch(() => {});
      await readAsks().catch(() => {});
      watch ??= watchFolder(`${ASKS()}/req`).catch(() => null).finally(() => { watch = null; });
      await Promise.race([watch, cx.sleep(4000)]);
    }
  });
  cx.spawn(async () => { await readTasks().catch(() => {}); });
  // Agents' alerts (herdr-task alert): labels, so no program to run; a look each second.
  cx.timer.every(1000, () => agentAlerts());
  cx.timer.every(20000, (cx) => cx.spawn(async () => { await readTasks().catch(() => {}); }));
  // A thread asked for (shared "chat.threadreq") that no coordinator chat took within 1.5 s
  // (none open in that space, or it shows its terminal): go to the worker itself instead.
  let fellBack = null;
  cx.timer.every(500, () => {
    const q = shared("chat.threadreq");
    if (!q?.terminal || q.at === fellBack || shared("chat.threadack") === q.at) return;
    const age = Date.now() - q.at;
    if (age < 1500 || age > 6000) return;
    fellBack = q.at;
    toAgent(q.terminal);
  });
}

// Touches the hook's flag for every Claude agent here that isn't on screen as a terminal.
async function flags() {
  const off = terminals().filter(claudeHere).map((k) => k.address).filter((a) => /^[\w.-]+$/.test(a) && !onScreen(a));
  if (off.length) await exec("sh", ["-c", 'cd "$1/open" && shift && touch -- "$@"', "x", ASKS(), ...off]);
}

// The waiting requests (<terminal>.<time>.<hook pid>.json), here and on connected machines:
// one whose hook is gone is dropped.
const REMOTE_ASKS = 'd="${HERDR_APP_HOME:-$HOME/.config/herdr-app}/data/chat-asks"; [ -d "$d/req" ] || exit 0; for f in "$d"/req/*.json; do [ -f "$f" ] || continue; n=${f##*/}; n=${n%.json}; [ -f "$d/ans/$n.json" ] && continue; p=${n##*.}; if kill -0 "$p" 2>/dev/null; then if grep -q -- "$1" "$f"; then echo "$n.json q"; else echo "$n.json"; fi; fi; done; true';
const remoteAsksCache = new Map();
async function readAsks() {
  // Each line: the file, then " q" when it is a question.
  const r = await exec("sh", ["-c", 'cd "$1/req" 2>/dev/null || exit 0; for f in *.json; do [ -f "$f" ] || continue; [ -f "$1/ans/$f" ] && continue; p=${f%.json}; p=${p##*.}; if kill -0 "$p" 2>/dev/null; then if grep -q -- "$2" "$f"; then echo "$f q"; else echo "$f"; fi; else rm -f "$f"; fi; done; true', "x", ASKS(), QUESTION]);
  const lines = r.stdout.split("\n").map((l) => l.split(" ")).filter(([f]) => f.endsWith(".json")).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const asks = lines.map(([f, q]) => ({ id: f.slice(0, -5), terminal: f.split(".")[0], question: q === "q" }));
  // A permission or plan that came on screen as a terminal goes back to it; a question stays.
  for (const a of asks) if (!a.question && onScreen(a.terminal)) await release(a.id);
  const left = asks.filter((a) => a.question || !onScreen(a.terminal)).map(({ id, terminal }) => ({ id, terminal }));
  // Connected machines' waiting asks (e.g. a Mac window viewing server agents).
  // Publish local asks + cached remote asks first so a slow remote machine never delays local cards,
  // then refresh remote machines in parallel with a bounded timeout.
  const remoteMachines = [...new Set(terminals().filter((k) => k.state === "live" && String(k.address).includes("/")).map((k) => k.address.split("/")[0]))].filter((m) => /^[\w.-]+$/.test(m));
  for (const m of [...remoteAsksCache.keys()]) if (!remoteMachines.includes(m)) remoteAsksCache.delete(m);
  const publish = () => {
    const all = [...left];
    for (const m of remoteMachines) for (const a of remoteAsksCache.get(m) ?? []) all.push(a);
    // A few seconds in, an ask Herdr shows no agent waiting for gets its own alert.
    const now = Date.now();
    for (const a of all) {
      if (!seenAt.has(a.id)) seenAt.set(a.id, now);
      else if (now - seenAt.get(a.id) >= 3000 && !alerted.has(a.id)) { alerted.add(a.id); alert(a).catch(() => {}); }
    }
    for (const id of seenAt.keys()) if (!all.some((a) => a.id === id)) { seenAt.delete(id); alerted.delete(id); }
    put("inbox.asks", all);
  };
  publish();
  if (remoteMachines.length) {
    await Promise.all(remoteMachines.map(async (m) => {
      const rr = await exec("sh", ["-c", REMOTE_ASKS, "x", QUESTION], { on: m, timeout: 8000 }).catch(() => null);
      if (rr?.code === 0) {
        const rlines = rr.stdout.split("\n").map((l) => l.split(" ")).filter(([f]) => f.endsWith(".json")).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        remoteAsksCache.set(m, rlines.map(([f]) => {
          const local = f.slice(0, -5);
          return { id: `${m}/${local}`, local, machine: m, terminal: `${m}/${local.split(".")[0]}` };
        }));
      }
    }));
    publish();
  }
}

// No decision: Claude asks in its terminal.
const release = (id) => writeTextFile(`${ASKS()}/ans/${id}.json`, "", null).catch(() => {});

// A new ask nobody's chat shows: the sound and toast an agent needing you gets, unless Herdr
// already gave them (the agent shows as blocked). An open chat alerts by itself. It says why, as
// the Tasks row does.
async function alert(a) {
  if (chatOf(a.terminal) || threadShown(a.terminal) || terminals().find((k) => k.address === a.terminal)?.status === "blocked") return;
  // A Coordinator whose space's Notify is Off stays quiet, and so does a task on hold.
  if (!notifies(terminals().find((k) => k.address === a.terminal), "need")) return;
  let req = null;
  try {
    const raw = a.machine && a.local
      ? (await exec("sh", ["-c", 'cat "${HERDR_APP_HOME:-$HOME/.config/herdr-app}/data/chat-asks/req/$1.json" 2>/dev/null; true', "x", a.local], { on: a.machine, timeout: 8000 }).catch(() => null))?.stdout
      : await readTextFile(`${ASKS()}/req/${a.id}.json`);
    req = JSON.parse(raw ?? "");
  } catch {}
  if (settings()?.sounds?.enabled !== false) playSound("blocked");
  const k = terminals().find((x) => x.address === a.terminal);
  toast({ title: `${whoOf(k)} · Needs you`, body: req ? reqReason(req) : REASONS.question, level: "alert",
    action: { name: "tabs-tasks.inbox", args: {} } });
}

// ---- agents' alerts --------------------------------------------------------------------------

// `herdr-task alert "<title>" --body "<why>"` (as Shepherdr's `shepherdr alert`): the agent's own
// terminal gets the core label herdr.alert = { id, at, title, body, task?, about? }, which every
// Herdr client sees at once. Each new one: the blocked sound and a toast, a click on it goes to
// the agent (a task's chat in the Tasks panel). A task's agent, or an alert about a task
// (--task), always reaches the person; a Coordinator's follows its space's Notify (notify.js).
// After a restart, only those from the last 15 seconds still show.
const ALERT = "herdr.alert";
const shownAlert = new Map(); // terminal -> the id of its alert last seen
let alertsFrom = 0;
const clip = (text, n) => (text.length > n ? `${text.slice(0, n - 1).trimEnd()}…` : text);

function agentAlerts() {
  alertsFrom ||= Date.now() - 15000;
  for (const k of terminals()) {
    const raw = k.labels?.[ALERT];
    if (!raw) continue;
    let a = null;
    try { a = JSON.parse(raw); } catch {}
    if (!a?.id || shownAlert.get(k.address) === a.id) continue;
    shownAlert.set(k.address, a.id);
    if (!(Number(a.at) >= alertsFrom) || !(a.about || notifies(k, "need")) || k.labels?.["herdr.hold"]) continue;
    if (settings()?.sounds?.enabled !== false) playSound("blocked");
    toast({ title: clip(`${whoOf(k, a.task)} · ${String(a.title ?? "")}`, 60), body: clip(String(a.body ?? ""), 300), level: "alert",
      action: { name: `tabs-tasks.alert-${k.address.replace(/\//g, "~")}` } });
  }
}

// A click on an alert's toast (the tab bar's "alert-<terminal>" command; a mod command carries
// no args): a task's agent opens on its chat in the Tasks panel, anything else goes to the agent.
export function toAlert(args) {
  const terminal = args?.terminal;
  if (!terminal) return;
  const k = terminals().find((x) => x.address === terminal);
  if (k?.labels?.["herdr.task"] && hasNode(layout(), "tasks-thread")) {
    setShared("tasks.thread", { terminal, task: null, title: agentInfo(terminal)?.title ?? null, at: Date.now() });
    run("layout.select", { stack: "panel-body", child: "tasks" });
    run("layout.select", { stack: "tasks", child: "tasks-thread" });
    run("layout.show", { id: "panel" });
    return;
  }
  toAgent(terminal);
}

// ---- reasons ------------------------------------------------------------------------------

// The reasons and their line (core/needs.js, shared with the web app), here as before.
export { LINE_MAX, REASONS, fit, reqReason, reportReason } from "./core/needs.js";

// Why an item needs the person, in at most LINE_MAX characters. req: an ask's request, when read.
export function reasonOf(item, req = null) {
  if (item.why) return item.why;
  if (item.kind === "ask") return req ? reqReason(req) : REASONS.question;
  if (item.kind === "blocked") {
    // A task worker: herdr-task's reason (its tool call, question, plan, or its report's kind).
    const t = (shared("inbox.tasks") ?? []).find((x) => x.kind === "asks" && x.live?.includes(item.terminal));
    if (t?.why) return t.why;
    const report = terminals().find((k) => k.address === item.terminal)?.report;
    const kind = report?.kind;
    return kind === "auth" ? REASONS.signedOut : kind === "permission" ? reportReason(report?.msg) ?? REASONS.permission : REASONS.question;
  }
  if (item.kind === "check") return fit(item.attention);
  // "Agent stopped" only when its process really ended; one alive and waiting (its own words
  // came as item.why above) waits for the person.
  if (item.kind === "stopped") return REASONS.stopped;
  if (item.kind === "waiting") return REASONS.reply;
  return null;
}

// Tasks and automations, here and on each machine that has tasks. One read at a time: a slow
// machine mustn't stack them every 20 s.
let reading = null;
function readTasks() {
  return reading ??= readTasksNow().finally(() => { reading = null; });
}

async function readTasksNow() {
  const r = await exec("sh", ["-c", 'ls "$HOME/.herdr/tasks/.remote" 2>/dev/null; true']).catch(() => null);
  const where = [null, ...(r?.stdout ?? "").split("\n").filter(Boolean)];
  const tasks = [], autos = [];
  for (const machine of where) {
    const on = machine ? ["--on", machine] : [];
    const list = await json(CLI(), [...on, "list", "--all", "--json"]);
    for (const g of Array.isArray(list) ? list : []) for (const x of g.tasks ?? []) {
      // Ready: herdr-task's own status, the same as Tasks' Ready group and Shepherdr's green
      // counts (not Merging, nor one whose agent asks: that agent is a "blocked" item).
      // "asks": its agent waits (a live blocked terminal, an item of its own): kept for its reason.
      // "provider": cut off by its model's provider, the tries used up (herdr-task tick).
      const kind = needKind(x);
      if (!kind) continue;
      const last = x.agents?.[x.agents.length - 1];
      tasks.push({ kind, machine, folder: g.folder, name: g.name, ref: x.ref ?? `#${x.id}`, title: x.title, attention: x.attention ?? null, why: x.why ?? null,
        pr: x.pr ?? null, space: pre(machine, x.space), tab: pre(machine, x.tab), live: (x.live ?? []).map((a) => pre(machine, a.address)),
        merging: Boolean(x.merge_requested && x.live?.length), at: x.ready_at ?? last?.ended ?? last?.at ?? x.started ?? x.created ?? 0 });
    }
    const auto = await json(CLI(), [...on, "auto", "list", "--all", "--json"]);
    for (const a of Array.isArray(auto) ? auto : []) if (a?.last_error)
      autos.push({ machine, id: a.id, ref: a.ref ?? null, title: a.title, folder: a.folder, error: a.last_error, last_task: a.last_task ?? null });
  }
  put("inbox.tasks", tasks);
  put("inbox.autos", autos);
  await readRetries();
}

// Coordinators (coordinators) here that their provider kept cutting off (herdr-task tick's
// .retries.json): an item each, and once a toast. Task workers' show on their tasks.
const told = new Set();
async function readRetries() {
  let rows = {};
  try { rows = JSON.parse(await readTextFile(`${home()}/.herdr/tasks/.retries.json`) ?? "{}") ?? {}; } catch {}
  const over = Object.values(rows).filter((r) => r?.role === "coordinator" && r.over && r.reason && !r.stale
    && terminals().some((k) => k.address === r.address && k.state === "live"))
    .map((r) => ({ terminal: r.address, why: r.reason, cut: r.cut, at: r.at ?? 0 }));
  for (const r of over) if (!told.has(`${r.terminal}:${r.cut}`)) {
    told.add(`${r.terminal}:${r.cut}`);
    if (settings()?.sounds?.enabled !== false) playSound("blocked");
    toast({ title: `${whoOf(terminals().find((k) => k.address === r.terminal))} · ${r.why}`, body: "Write to it to carry on, or restart it.", level: "alert",
      action: { name: "tabs-tasks.inbox", args: {} } });
  }
  put("inbox.provider", over);
}

// Output the same as last time isn't parsed again (one entry per command: a few per machine).
// Not a file mtime check: herdr-task derives states (an agent gone quiet) without a file changing.
const parsed = new Map();
async function json(cmd, args) {
  const r = await exec(cmd, args).catch(() => null);
  if (!r || r.code !== 0) return null;
  const key = [cmd, ...args].join("\0"), last = parsed.get(key);
  if (last?.out === r.stdout) return last.value;
  let value = null;
  try { value = JSON.parse(r.stdout); } catch {}
  parsed.set(key, { out: r.stdout, value });
  return value;
}

// ---- the items ----------------------------------------------------------------------------

// Every item now, most urgent first: asks and waiting agents, then problems. These are Tasks'
// "Needs you" and the red counts; a task ready to merge isn't one (it's in Ready: ready()).
export function items() {
  const asks = shared("inbox.asks") ?? [];
  const asking = new Set(asks.map((a) => a.terminal));
  const all = terminals();
  // A held task's agent asks quietly: its card is listed and counted, marked held, but raises no alert.
  const held = new Set(all.filter((k) => k.labels?.["herdr.hold"]).map((k) => k.address));
  const out = asks
    .map((a) => ({ key: `ask:${a.id}`, kind: "ask", id: a.id, ...(a.machine ? { machine: a.machine, local: a.local } : {}), terminal: a.terminal, ...(held.has(a.terminal) ? { held: true } : {}), at: Number(String(a.local ?? a.id).split(".")[1]) * 1000 || 0 }));
  forgetUnblocked(all);
  for (const k of all)
    if (k.state === "live" && k.status === "blocked" && !asking.has(k.address) && !k.labels?.["herdr.hold"])
      out.push({ key: `blocked:${k.address}`, kind: "blocked", terminal: k.address, at: blockedSince(k.address) });
  const tasks = shared("inbox.tasks") ?? [];
  for (const x of tasks) if (x.kind !== "merge" && x.kind !== "asks") out.push({ key: `${x.kind}:${x.machine ?? ""}:${x.folder}:${x.ref}`, ...x });
  for (const p of shared("inbox.provider") ?? []) if (!asking.has(p.terminal) && !held.has(p.terminal)) out.push({ key: `provider:${p.terminal}`, kind: "provider", ...p });
  for (const a of shared("inbox.autos") ?? []) out.push({ key: `auto:${a.machine ?? ""}:${a.id}`, kind: "auto", ...a, at: a.error?.at ?? 0 });
  return out;
}

export const count = () => items().length;

// Pre-indexed lookup maps for tabOf() so countsByTab() and readyByTab() run in O(items + terminals + panes)
// instead of rescanning terminals() and panes() linearly for every item.
function indexTabs() {
  const ts = terminals(), ps = panes();
  const termByAddr = new Map();
  const coordBySpace = new Map();
  const paneById = new Map();
  const paneByTerm = new Map();
  const chatPanes = new Set();
  for (const p of ps) {
    paneById.set(p.pane, p);
    if (p.terminal && !paneByTerm.has(p.terminal)) paneByTerm.set(p.terminal, p);
    if (p.mod === "chat") chatPanes.add(p.pane);
  }
  for (const k of ts) {
    termByAddr.set(k.address, k);
    if (k.state === "live" && (k.labels?.["herdr.role"] === "coordinator" || k.template === "assistant" || k.template === "coordinator")) {
      const m = k.address.includes("/") ? k.address.split("/")[0] : "";
      for (const id of [k.labels?.["herdr.space"], k.labels?.["herdr.coordinator.space"]]) {
        if (!id) continue;
        const key = `${m}\0${id}`;
        if (!coordBySpace.has(key)) coordBySpace.set(key, k);
      }
    }
  }
  return { termByAddr, coordBySpace, paneById, paneByTerm, chatPanes };
}

// The tab an item is in, for the red counts on tabs and spaces: its agent's (where its chat
// shows it, else its pane), or its task's. Task agents have no tab (herdr-task runs them with no
// pane, as hc children of the space's coordinator): theirs is their parent's, else their space's
// coordinator's (labels herdr.task.space, or a task's space).
export function tabOf(item, depth = 0, ctx = null) {
  const up = (address) => (address && depth < 3 ? tabOf({ terminal: address }, depth + 1, ctx) : null);
  const coordFor = (space) => {
    if (!space) return null;
    if (!ctx) return coordinatorOf(space);
    const s = String(space), m = s.includes("/") ? s.split("/")[0] : "", id = m ? s.slice(m.length + 1) : s;
    return ctx.coordBySpace.get(`${m}\0${id}`) ?? null;
  };
  if (!item.terminal) return item.tab ?? up(coordFor(item.space)?.address);
  const k = ctx ? ctx.termByAddr.get(item.terminal) : terminals().find((x) => x.address === item.terminal);
  let pane;
  if (ctx) {
    const c = paneOf(k?.labels?.["herdr.chat"], k?.address);
    pane = (c && ctx.chatPanes.has(c) ? c : null) ?? ctx.paneByTerm.get(item.terminal)?.pane;
  } else {
    pane = chatOf(item.terminal) ?? panes().find((p) => p.terminal === item.terminal)?.pane;
  }
  const m = String(item.terminal).includes("/") ? item.terminal.split("/")[0] : null;
  const space = k?.labels?.["herdr.task.space"];
  const paneTab = pane ? (ctx ? ctx.paneById.get(pane)?.tab : panes().find((p) => p.pane === pane)?.tab) : null;
  return paneTab || k?.labels?.["herdr.tab"]
    || up(k?.parent) || up(space && coordFor(m ? `${m}/${space}` : space)?.address) || null;
}

// A space's live coordinator ("vm/sp3": on that machine), or null.
function coordinatorOf(space) {
  if (!space) return null;
  const s = String(space), m = s.includes("/") ? s.split("/")[0] : null, id = m ? s.slice(m.length + 1) : s;
  return terminals().find((k) => k.state === "live" && (k.labels?.["herdr.role"] === "coordinator" || k.template === "assistant" || k.template === "coordinator")
    && (k.address.includes("/") ? k.address.split("/")[0] : null) === m
    && [k.labels?.["herdr.space"], k.labels?.["herdr.coordinator.space"]].includes(id)) ?? null;
}

// tab id -> how many items are in it.
export function countsByTab(list = items()) {
  const m = new Map();
  if (!list.length) return m;
  const ctx = indexTabs();
  for (const it of list) { const tab = tabOf(it, 0, ctx); if (tab) m.set(tab, (m.get(tab) ?? 0) + 1); }
  return m;
}

// The tasks in Tasks' Ready, for the green counts (beside the red ones), and per tab.
export const ready = () => (shared("inbox.tasks") ?? []).filter((x) => x.kind === "merge");
export const readyCount = () => ready().length;
export function readyByTab(list = ready()) {
  const m = new Map();
  if (!list.length) return m;
  const ctx = indexTabs();
  for (const it of list) { const tab = tabOf(it, 0, ctx); if (tab) m.set(tab, (m.get(tab) ?? 0) + 1); }
  return m;
}

// When an agent started waiting: the first time this window saw it so (its tab's last change
// when that is later is no better, so the first sight it is).
const since = new Map();
function blockedSince(address) {
  if (!since.has(address)) since.set(address, Date.now());
  return since.get(address);
}

// Those no longer waiting start over. One pass over one list: a terminals() per waiting agent,
// per waiting agent, took the status bar past Herdr's render time (SHEP-15).
function forgetUnblocked(all) {
  const blocked = new Set(all.filter((k) => k.status === "blocked").map((k) => k.address));
  for (const a of since.keys()) if (!blocked.has(a)) since.delete(a);
}

// ---- going there --------------------------------------------------------------------------

// Shows what needs the person: the Tasks panel on its Active tab (shared "tasks.show").
export function showInbox() {
  setShared("tasks.show", { tab: "active", at: Date.now() });
  run("layout.select", { stack: "panel-body", child: "tasks" });
  run("layout.show", { id: "panel" });
}

// To an agent: its chat if one shows it, else its pane, else Herdr finds it.
export function toAgent(address) {
  const chat = chatOf(address);
  if (chat) { selectTabOf(chat); run("pane.focus", { pane: chat }); return; }
  // A task worker's thread, open beside its coordinator's chat (mods/chat).
  const thread = Object.entries(shared("chat.threads") ?? {}).find(([p, v]) => v?.terminal === address && panes().some((x) => x.pane === p))?.[0];
  if (thread) { selectTabOf(thread); run("pane.focus", { pane: thread }); return; }
  const p = panes().find((x) => x.terminal === address);
  if (p) { selectTab(p.tab); run("pane.focus", { pane: p.pane }); return; }
  // No pane (a task worker runs without one): peek at its terminal over the tab.
  peekTerminal(address);
}

// A terminal with no pane (a task worker or reviewer, which has no tab by design): its raw
// screen in the Tasks panel's task view, Terminal side (mods/chat/panel.js openTaskThread(),
// then requestWorkerTerminal()). A layout without that view gets Herdr's own peek.
const hasNode = (n, id) => Boolean(n && typeof n === "object") && (n.id === id || (n.children ?? []).some((c) => hasNode(c, id)));
export function peekTerminal(terminal, task = null, title = null) {
  if (!hasNode(layout(), "tasks-thread")) { run("terminal.peek", { terminal }); return; }
  setShared("tasks.thread", { terminal, task, title: title ?? agentInfo(terminal)?.title ?? null, at: Date.now() });
  run("layout.select", { stack: "panel-body", child: "tasks" });
  run("layout.select", { stack: "tasks", child: "tasks-thread" });
  run("layout.show", { id: "panel" });
  setShared("tasks.thread.termreq", { terminal, at: Date.now() });
}

function selectTab(tab) {
  const s = spaces().find((x) => x.tabs.some((t) => t.id === tab));
  if (s && !s.active) run("space.select", { id: s.id });
  run("tab.select", { id: tab });
}
const selectTabOf = (pane) => { const p = panes().find((x) => x.pane === pane); if (p) selectTab(p.tab); };

// The agents an item is about, for its name and status.
export const agentInfo = (address) => agents().find((a) => a.address === address) ?? null;
export const terminalInfo = (address) => terminals().find((k) => k.address === address) ?? null;
