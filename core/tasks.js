// A task as the person sees it: its status (one of seven, as herdr-task shows them), why it needs them, its
// second line, its order in a group, and the words for times. The same rules as herdr-task's task_status(),
// for the Tasks panel (mods/tasks) and the web app alike: what Herdr knows live (a task's agents and their
// status) comes in as arguments, so nothing here reads Herdr.
// Shared core: the source is core/tasks.js; bin/sync-shared copies it into the mods in lib/COPIES.
import { REASONS, fit } from "./needs.js";

// An agent's own status, most urgent first.
export const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
export const STATUS = { needs: "Needs you", working: "Working", merging: "Merging", ready: "Ready", queued: "Queued", todo: "To do", hold: "On hold", done: "Done" };
export const RANK_OF = Object.fromEntries(["needs", "ready", "merging", "working", "queued", "todo", "hold", "done"].map((id, i) => [id, i]));
// The list's order: its groups, and the filter row's chips.
export const ORDER = ["needs", "ready", "merging", "working", "queued", "hold", "todo", "done", "automations"];
// How the list can be grouped (the ⋯ menu's Group by; Shepherdr's GROUP_WORDS). "folder" was Space's old key.
export const GROUP_BY = ["status", "space", "machine", "machine-space"];
export const groupBy = (v) => (v === "folder" ? "space" : GROUP_BY.includes(v) ? v : "status");

export const machineOf = (address) => (address?.includes("/") ? address.split("/")[0] : null);
// A machine as people read it (the Spaces sidebar's words): its name, or This computer.
export const machineName = (m) => m ?? "This computer";
// A list's task id: HAT-4.
export const refOf = (list, task) => `${list.prefix}-${task.id}`;
// A task's pin key (shared "tasks.pinned"): "<machine, empty here>:<folder>#<id>".
export const taskKey = (list, task) => `${list.machine ?? ""}:${list.folder}#${task.id}`;
// A task list's unique key across machines and folders: "<machine, empty here>:<folder>".
export const listKey = (list) => `${list.machine ?? ""}:${list.folder}`;

// A space id without its machine prefix ("laptop/sp123" -> "sp123"), as tasks store it.
export const bareSpace = (id) => String(id ?? "").split("/").pop() ?? "";

// The distinct space ids (bare) a list's tasks name.
export function spaceIdsOf(tasks) {
  const seen = new Set();
  for (const t of tasks ?? []) if (t.space) seen.add(bareSpace(t.space));
  return [...seen];
}

// The one space a list's tasks name, else null (none named, or several). With live (a Set of bare ids of open
// spaces), ids of closed or recreated spaces are ignored: tasks keep the id of the space that started them.
/** @param {any[]} tasks @param {Set<string> | null} [live] */
export function ownerOf(tasks, live = null) {
  return soleOwner(spaceIdsOf(tasks), live);
}

function soleOwner(ids, live) {
  const kept = (ids ?? []).filter((id) => !live || live.has(id));
  return kept.length === 1 ? kept[0] : null;
}

// A space's extra folders in the shared setting "tasks.extraFolders". An entry is keyed by the space's id
// (survives a rename) or its name in any case (survives the space being made again).
/**
 * @param {Record<string, string[]> | null | undefined} extraFolders
 * @param {{ id?: string | null, name?: string | null } | string | null | undefined} space a space, or just its name
 * @returns {string[]}
 */
export function extrasOf(extraFolders, space) {
  if (!extraFolders || typeof extraFolders !== "object") return [];
  const s = typeof space === "string" ? { name: space } : (space ?? {});
  const name = String(s.name ?? "").trim().toLowerCase(), id = s.id ? bareSpace(s.id) : "";
  const hit = (/** @type {string} */ k) => (!!name && k.trim().toLowerCase() === name) || (!!id && bareSpace(k.trim()) === id);
  return [...new Set(Object.entries(extraFolders).flatMap(([k, v]) => (hit(k) && Array.isArray(v) ? v : [])))];
}

// What inSpace needs besides the active space, from the open spaces: home, the other spaces' folders, and the
// bare ids of the active machine's open spaces.
/** @param {any[]} spaces @param {any} active @param {string | null} [home] */
export function spaceCtxFor(spaces, active, home = null) {
  const others = (spaces ?? []).filter((s) => s !== active && s.id !== active?.id).map((s) => ({ folder: s.folder, machine: s.machine ?? null }));
  const live = new Set((spaces ?? []).filter((s) => (s.machine ?? null) === (active?.machine ?? null)).map((s) => bareSpace(s.id)));
  return { home, others, live };
}

// Whether a list (or folder + machine) belongs to the active space: its own folder, a folder inside
// it (a coordinator keeps each project's tasks in a subfolder), or any extraFolders configured for it,
// or a list whose tasks name this space and no other open one, wherever its folder is.
// The list's owner comes from list.spaceIds with ctx.live, else list.owner.
// A folder inside another space's folder belongs to that space, and a space at home or at the root
// owns no subfolders (they are unrelated projects). ctx = { home, others: [{ folder, machine }], live }.
export function inSpace(list, activeSpace, extraFolders = null, ctx = {}) {
  if (!activeSpace) return true;
  if ((list.machine ?? null) !== (activeSpace.machine ?? null)) return false;
  if (list.folder === activeSpace.folder) return true;
  const owner = list.spaceIds && ctx.live ? soleOwner(list.spaceIds, ctx.live) : list.owner;
  if (owner && owner === bareSpace(activeSpace.id)) return true;
  if (extrasOf(extraFolders, activeSpace).includes(list.folder)) return true;
  const own = String(activeSpace.folder ?? "").replace(/\/+$/, "");
  const within = (dir, root) => Boolean(root) && String(dir ?? "").startsWith(`${root}/`);
  if (!own || own === String(ctx.home ?? "").replace(/\/+$/, "") || !within(list.folder, own)) return false;
  return !(ctx.others ?? []).some((o) => (o.machine ?? null) === (list.machine ?? null) && o.folder !== own && within(o.folder, own) && (list.folder === o.folder || within(list.folder, o.folder.replace(/\/+$/, ""))));
}

// The id of the open space whose Tasks panel shows a list, else null: the first space inSpace accepts.
/** @param {any} list @param {any[]} spaces @param {Record<string, string[]> | null} [extraFolders] @param {string | null} [home] @returns {string | null} */
export function spaceOfList(list, spaces, extraFolders = null, home = null) {
  return (spaces ?? []).find((s) => inSpace(list, s, extraFolders, spaceCtxFor(spaces, s, home)))?.id ?? null;
}

// Extra folders a space shows besides its own, used when the shared setting "tasks.extraFolders" is absent.
// Ranger by its id and by its name, so a rename or a new Ranger space both keep its list.
const RANGER_GAME = ["/mnt/unity-nvme/projects/ranger-game"];
export const EXTRA_FOLDERS = { spf30d5d9a805330cd117bbce02ccd5db0: RANGER_GAME, Ranger: RANGER_GAME };

// The open space a task belongs to in the web app: the open space that started it, else the one whose Tasks
// panel shows its list (spaceOfList). Empty string when none. cache (a Map by listKey) keeps each list's answer.
/** @param {any} task @param {any} list @param {any[]} spaces @param {Record<string, string[]> | null} [extraFolders] @param {string | null} [home] @param {Map<string, string> | null} [cache] @returns {string} */
export function placeOfTask(task, list, spaces, extraFolders = null, home = null, cache = null) {
  if (task?.space && (spaces ?? []).some((s) => s.id === task.space)) return task.space;
  const k = listKey(list);
  if (cache?.has(k)) return /** @type {string} */ (cache.get(k));
  const id = spaceOfList(list, spaces, extraFolders, home) ?? "";
  cache?.set(k, id);
  return id;
}

// The Tasks panel check, for one machine's open spaces and task lists: each space's panel count (the lists
// inSpace shows) must equal the web app's count (tasks placeOfTask puts there). Returns
// { spaces: [{ id, name, panel, web }], mismatches: [{ id, name, panel, web, onlyPanel, onlyWeb }] },
// where onlyPanel/onlyWeb list up to five task refs seen on one side only.
/** @param {any[]} spaces @param {any[]} lists @param {Record<string, string[]> | null} [extraFolders] @param {string | null} [home] */
export function tasksCheck(spaces, lists, extraFolders = null, home = null) {
  const out = { spaces: /** @type {any[]} */ ([]), mismatches: /** @type {any[]} */ ([]) };
  const full = (lists ?? []).map((l) => ({ ...l, machine: l.machine ?? null, spaceIds: spaceIdsOf(l.tasks) }));
  const cache = new Map();
  const refs = (l) => (l.tasks ?? []).map((t) => t.ref ?? `${l.prefix ?? l.folder}-${t.id}`);
  for (const s of spaces ?? []) {
    const ctx = spaceCtxFor(spaces, s, home);
    const panel = new Set(full.filter((l) => inSpace(l, s, extraFolders, ctx)).flatMap(refs));
    const web = new Set(full.flatMap((l) => (l.tasks ?? []).filter((t) => placeOfTask(t, l, spaces, extraFolders, home, cache) === s.id)
      .map((t) => t.ref ?? `${l.prefix ?? l.folder}-${t.id}`)));
    const row = { id: s.id, name: s.name, panel: panel.size, web: web.size };
    out.spaces.push(row);
    const onlyPanel = [...panel].filter((r) => !web.has(r)), onlyWeb = [...web].filter((r) => !panel.has(r));
    if (onlyPanel.length || onlyWeb.length) out.mismatches.push({ ...row, onlyPanel: onlyPanel.slice(0, 5), onlyWeb: onlyWeb.slice(0, 5) });
  }
  return out;
}

// Lists in view for the Tasks panel: when allSpaces is off, the active space's lists only; when on,
// every list, narrowed to selectedSpaces (listKey strings) if any picked keys match a known list.
export function scopeLists(lists, { allSpaces = false, activeSpace = null, extraFolders = null, selectedSpaces = null, ctx = {} } = {}) {
  const base = allSpaces ? lists : lists.filter((l) => inSpace(l, activeSpace, extraFolders, ctx));
  if (!allSpaces || !selectedSpaces) return base;
  const picked = selectedSpaces instanceof Set ? selectedSpaces : new Set(selectedSpaces);
  if (!picked.size) return base;
  const narrowed = base.filter((l) => picked.has(listKey(l)));
  return narrowed.length ? narrowed : base;
}

// Short header subtitle next to "Tasks": the active space's name when All is off, else "All spaces"
// or the narrowed space pick(s).
export function scopeLabel({ allSpaces = false, activeSpaceName = "", selectedNames = [] } = {}) {
  if (!allSpaces) return activeSpaceName || "";
  if (!selectedNames.length) return "All spaces";
  return selectedNames.length === 1 ? selectedNames[0] : `${selectedNames.length} spaces`;
}

// herdr-task's auto_prefix: the initials of the folder name's words (herdr-app-ttt -> HAT, up to
// 5), or a single word's first 4 letters (shepherdr -> SHEP); at least 2 letters.
export function autoPrefix(folder) {
  const name = String(folder ?? "").split("/").filter(Boolean).pop() ?? "";
  const ws = name.replace(/([a-z])([A-Z])/g, "$1 $2").split(/[^A-Za-z]+/).filter(Boolean);
  let p = ws.length > 1 ? ws.map((w) => w[0]).join("").slice(0, 5) : (ws[0] ?? "").slice(0, 4);
  if (p.length < 2) p = ws.join("").length >= 2 ? ws.join("").slice(0, 2) : "TASK";
  return p.toUpperCase();
}

// An agent was started for the task under STARTING_MS ago and hasn't ended (as herdr-task's).
export const STARTING_MS = 90000;
export function starting(task, now = Date.now()) {
  const last = task.agents?.[task.agents.length - 1];
  if (last?.ended) return false;
  const at = Math.max(0, ...[task.started, last?.at, task.review?.at].filter((x) => typeof x === "number"));
  return now - at < STARTING_MS;
}

const WARM_PENDING_MS = 5 * 60_000;
const warmHandoffActive = (task, now) => Boolean(task?.warm_handoff_pending && now - (task.warm_handoff_pending.at ?? 0) < WARM_PENDING_MS);

// A turn a task kept for an agent (ready_turns, question.turns). herdr-task keys them by the agent's own id on the
// machine that runs it ("t3rr"), while another machine's window names that agent "<machine>/t3rr": try the full
// address, then the machine's own id, so a Ready task isn't taken for back at work on every other machine.
const keptTurn = (kept, address) => {
  if (!kept) return undefined;
  const own = String(address).split("/").pop();
  return kept[address] ?? kept[own];
};

// A Ready task whose agent took up work again since it said ready (a message in its chat from anyone,
// herdr-task fix or resume) is Working again until its next ready, as herdr-task's busy_again(). Herdr counts an
// agent's finished turns (its terminal's turn): ready keeps, per agent, the turn it is on once the one it said
// ready in has ended (task.ready_turns); working on that turn or a later one is new work. Not while it merges as
// asked, nor a reviewer's turn, nor during a warm-context handoff; a ready said before turns were kept: any work once STARTING_MS have passed.
export const WORKING_AGAIN = "Working again";
export function busyAgain(task, live, now = Date.now()) {
  if (task.state !== "ready" || task.merge_requested || warmHandoffActive(task, now)) return false;
  const seen = task.ready_turns;
  if (!seen && now - (task.ready_at ?? 0) < STARTING_MS) return false;
  return live.some((a) => a.status === "working" && a.role !== "reviewer" && (a.turn ?? 0) >= (keptTurn(seen, a.address) ?? 0));
}

// A provider retry's line (herdr-task's retry_line): "Provider overloaded · Retry in 2m".
export function retryLine(r, now = Date.now()) {
  return r.due ? `${r.reason} · Retry in ${Math.max(1, Math.ceil((r.due - now) / 60000))}m` : `${r.reason} · Retrying`;
}

// A running agent's turn counter ends a flagged question. Ask stores the first turn after the asking one, so an
// agent at work on that turn or a later one has taken the question up, and one whose turn count passed it has
// finished a turn since (the reply came and ended between two ticks). The asking turn's own end never counts.
// A reviewer's turn never does, nor does a warm-context handoff turn.
export function questionAnswered(task, live, now = Date.now()) {
  if (warmHandoffActive(task, now)) return false;
  const seen = task.question?.turns ?? {};
  return live.some((a) => {
    if (a.role === "reviewer") return false;
    const turn = a.turn ?? 0, kept = keptTurn(seen, a.address), from = kept ?? 0;
    return (a.status === "working" && turn >= from) || (kept !== undefined && turn > from);
  });
}

// A task whose agent sits idle counts as busy while a background run of its own was seen this recently, but only
// for BG_HIDE_MS after its last turn ended: a wait loop or a dev server cannot hide an idle agent for ever.
export const BG_BUSY_MS = 150_000;
export const BG_HIDE_MS = 20 * 60_000;

// Whether a background run still hides an idle agent: one was seen lately and the agents' last turn ended within
// BG_HIDE_MS. live agents carry statusMs, when their status last changed; none known means nothing to hide behind.
export function bgHides(task, live, now = Date.now()) {
  const ended = Math.max(0, ...live.map((a) => a.statusMs ?? 0));
  return live.length > 0 && ended > 0 && now - (task.bg_busy ?? 0) < BG_BUSY_MS && now - ended < BG_HIDE_MS;
}

// A task's status (its section), why it needs the person, and its live agents. live: its agents now
// ([{ address, status, ... }], only while it runs or is ready); loaded: false while its machine's agents
// aren't known yet; each { address, status, turn, role }. The same rules as herdr-task's status_aside():
// its record, then its agents' own status. Needs you holds only what the person must do (an agent asking,
// a flagged question, signed out). Every other stop is an aside: Working on the board, the space's Coordinator
// told. aside: "idle" | "stopped" | "attention" | "provider" | null. Without a running Coordinator an aside is Needs
// you again, with the kind it had before asides. The news pass stamps task.assistant = true while the space's
// Coordinator runs; a task it never stamped counts as having none, the safe side.
export function place(list, task, { live = [], loaded = true, now = Date.now() } = {}) {
  const st = task.state;
  if (!(st === "running" || st === "ready")) live = [];
  const status = live.reduce((s, a) => ((RANK[a.status] ?? 0) > (RANK[s] ?? 0) ? a.status : s), null);
  const states = live.map((a) => a.status);
  let section = ["todo", "queued", "done"].includes(st) ? st : null, needs = null, why = null, aside = null;
  const need = (kind, text) => { section = "needs"; needs = kind; why = text; };
  // Goes to the Coordinator; with none, the person gets it as before.
  const toAssistant = (kind, text, needsKind, asideText = text) => {
    if (!task.assistant) need(needsKind, text);
    else { section = "working"; aside = kind; why = asideText; }
  };
  const done = () => ({ list, task, live, status, section, needs, why, aside });
  // The person's hold (herdr-task hold): its own group, whatever it was doing; it tells nothing.
  if (task.on_hold && st !== "done") return { list, task, live, status, section: "hold", needs: null, why: task.hold_why ? `${REASONS.hold}: ${fit(task.hold_why)}` : REASONS.hold, aside: null };
  if (task.restart_paused) return { list, task, live, status, section: "queued", needs: null, why: REASONS.paused, aside: null };
  if (section) return done();
  // Cut off by its model's provider (herdr-task tick): Working while Herdr waits to tell it to
  // carry on ("Provider overloaded · Retry in 2m"); an aside once the tries are used up, Needs you
  // only when signed out.
  const retry = st === "running" && task.retry && live.some((a) => a.address === task.retry.address) ? task.retry : null;
  // Why it waits: herdr-task's words (a flagged question, its agent's own status line, its last words),
  // kept on the task by its scheduler (task.waits), else the standard reason.
  if (states.includes("blocked")) need("asks", task.question?.text ? fit(task.question.text) : task.waits ?? REASONS.question);
  else if (task.question && !questionAnswered(task, live, now)) need("question", fit(task.question.text) || REASONS.flagged);
  else if (retry?.over && retry.reason === REASONS.signedOut) need("provider", retry.reason);
  else if (task.attention) toAssistant("attention", task.attention, "attention");
  else if (retry?.over) toAssistant("provider", retry.reason, "provider");
  else if (retry) { section = "working"; why = retryLine(retry, now); }
  // Back at work after it said ready: no Accept until it says ready again.
  else if (busyAgain(task, live, now)) { section = "working"; why = WORKING_AGAIN; }
  else if (st === "ready") {
    section = (task.merge_requested && live.length) || (task.auto_merge && task.pr && !task.merged) ? "merging" : "ready";
    // As herdr-task's: a pull request that merges by itself once GitHub's checks pass.
    if (section === "merging" && !(task.merge_requested && live.length)) why = "Merges once its checks pass";
  }
  // Its agents' terminals aren't known yet (the machine is loading): no verdict yet.
  else if ((!warmHandoffActive(task, now) && states.some((x) => x !== "idle" && x !== "done")) || (!live.length && !loaded)) section = "working";
  // Just started (herdr-task's starting()): its terminal still runs the shell that starts the
  // agent, or the agent is idle before its first message lands.
  else if (starting(task, now)) section = "working";
  // Idle but a background run of its own was seen lately, and its last turn ended less than BG_HIDE_MS ago: still
  // at work. Never with no Coordinator: then the person gets the idle agent as Needs you.
  else if (task.assistant && bgHides(task, live, now)) { section = "working"; why = "Waiting on a background run"; }
  // Quiet without saying ready: alive, it ended its turn (on what: task.waits); its process
  // gone, the agent stopped.
  else if (live.length) toAssistant("idle", task.waits ?? REASONS.reply, "reply", null);
  else toAssistant("stopped", REASONS.stopped, "stopped");
  return done();
}

// Why a queued task waits: the tasks it comes after that aren't done, else the folder is full.
// running: how many of the list's tasks run with a live agent now.
// byId: optional Map<id, task> pre-indexed once per list so many queued rows stay O(1) each.
export function queueReason(list, task, running, byId = list._byId) {
  if (task.restart_paused) return REASONS.paused;
  let wait = [];
  if (task.after?.length) {
    const map = byId ?? new Map(list.tasks.map((x) => [x.id, x]));
    wait = task.after.filter((i) => map.has(i) && map.get(i).state !== "done");
  }
  // Another folder's or machine's task (herdr-task --after WEB-2, vm-b:HAT-12): its state as
  // herdr-task last read it ("gone": removed, it holds nothing up).
  const ext = (task.after_ext ?? []).filter((x) => !["done", "gone"].includes(x.state)).map((x) => x.ref);
  if (wait.length || ext.length) return `after ${[...wait.map((i) => refOf(list, { id: i })), ...ext].join(", ")}`;
  // In plain words, as herdr-task's queue_reason: the folder's limit, else its machine too busy
  // (herdr-task tick's "held": "vm-a's memory is 92% full", HERD-40).
  if (running >= (list.config?.max_running ?? 10)) return `Waits: ${running === 1 ? "1 task is" : `${running} tasks are`} running here`;
  return task.held ? `Waits: ${task.held}` : "Starts soon";
}

// Minutes left show from the agent's very first estimate on: a rough guess beats none (DECISIONS.md,
// SHEP-13). Herdr never shows more than the agent said.
export const estimated = (p) => typeof p?.left === "number";

// What a task's agent last said (herdr-task status), as shown: { text, done, left (minutes), paused };
// none once it's ready or waits for a go or other tasks. Its minutes count down while it works and
// stop while it waits on the person (herdr-task notes when: progress.paused_at). own: the progress an
// agent reports itself (OSC 7501: { pct, msg }), which gives the % done, and its message is the line
// until it says one through herdr-task status.
export function reportOf(task, section, own = null, now = Date.now()) {
  const p = task.progress;
  if (task.state !== "running" || !["working", "needs"].includes(section)) return null;
  const text = p?.text || own?.msg || null;
  if (!text && !own) return null;
  const done = own ? own.pct : p?.done ?? null;
  let left = null;
  if (estimated(p)) {
    const rem = Math.max(0, p.left - ((p.paused_at ?? now) - (p.at ?? now)));
    left = rem < 60000 ? 0 : Math.ceil(rem / 60000);
  }
  return { text, done, left, paused: section === "needs" };
}

// Sort within a section: the newest activity first; to do by the order set with `herdr-task order`
// (ordered tasks first), then in the order they were added.
export function order(section) {
  if (section === "todo") {
    const rank = (x) => (typeof x.task.order === "number" ? x.task.order : Infinity);
    return (a, b) => (rank(a) === rank(b) ? a.task.id - b.task.id : rank(a) < rank(b) ? -1 : 1);
  }
  if (section === "done") return (a, b) => (b.task.done_at ?? 0) - (a.task.done_at ?? 0);
  return (a, b) => (b.task.ready_at ?? b.task.started ?? 0) - (a.task.ready_at ?? a.task.started ?? 0);
}

// Whether every word typed is in one of these, any case (Shepherdr's matches(): its lists' filters).
export function matches(q, ...fields) {
  const words = String(q).toLowerCase().split(/\s+/).filter(Boolean);
  const all = fields.filter((f) => f != null && f !== "").join(" ").toLowerCase();
  return words.every((w) => all.includes(w));
}

// "9:00" today, "Tue 9:00" this week, else "Nov 12 9:00".
export function day(ms, now = Date.now()) {
  const d = new Date(ms), today = new Date(now);
  const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === today.toDateString()) return hm;
  // Within the week: its day; further: its date ("Nov 12").
  if (Math.abs(ms - now) < 6 * 86400000) return `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()]} ${hm}`;
  return `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()]} ${d.getDate()} ${hm}`;
}

export function ago(ms, suffix = true, now = Date.now()) {
  const m = Math.floor((now - ms) / 60000);
  const s = m < 1 ? "<1m" : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
  return suffix ? (m < 1 ? "just now" : `${s} ago`) : s;
}

// Every second line starts with a capital ("After HERD-14"), an agent's own words too; a word
// already in mixed case ("iOS") is left as it is.
export const capital = (s) => (/^[a-z](?![A-Z])/.test(String(s)) ? s[0].toUpperCase() + s.slice(1) : s);

// Minutes left, as Shepherdr writes them under the dot: "6m", "<1m", "2h".
export const short = (n) => (n < 1 ? "<1m" : n < 60 ? `${n}m` : `${Math.round(n / 60)}h`);

// A row's second line, as Shepherdr's: Needs you and Merging, why; Working, why or what its agent says it's
// doing (w: reportOf); Queued, what it waits for (queued: queueReason's words); Ready, since when.
export function secondLine(p, w, queued = null, now = Date.now()) {
  const { section } = p;
  return section === "needs" || section === "merging" ? p.why : section === "working" ? p.why ?? w?.text ?? null
    : section === "queued" ? p.why ?? queued
    : section === "ready" ? (p.task.ready_at ? `Ready ${ago(p.task.ready_at, true, now)}` : "Ready to accept") : null;
}

// The minutes left under a working row's dot ("6m"), once its agent gave them.
export const leftOf = (p, w) => (p.section === "working" && !p.why && w?.left != null ? short(w.left) : null);
