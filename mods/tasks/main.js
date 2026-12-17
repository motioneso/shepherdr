// Tasks: named pieces of work with a prompt, one list per folder (the repo root in git, worktrees
// included). Each folder's list is ~/.herdr/tasks/<slug>.json on the machine the folder is on,
// changed only through the herdr-task CLI (bin/herdr-task), which coordinators and agents use.
// This panel only shows them: it reads those files, and a click opens the task in this panel
// (drill in: its chat). A running task's agents carry the label herdr.task=<key>; its status is
// theirs, read live.
// Every list on every machine: this computer's, and each connected machine's (read now and then).
// Grouped by status (Needs you, Ready, Merging, Working, Queued, To do, Done, then Automations),
// space, machine, or machine then space (shared "tasks.groupby", from the header's ⋯:
// mods/tasks-menu; the machine ones only while more than one machine has tasks).
// "Needs you" lists everything that needs the person (inbox.js), here or not.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { machines, exec, readTextFile, watchFolder, appHome, home, run, theme, nextCommand, shared, setShared, openOverlay, layout } from "herdr";
import { spaces, panes, agents, terminals, inRender } from "./live.js";
import { paneOf } from "./own-pane.js";
// What needs the person, from every space and machine (lib/inbox.js, shared; the tab
// bar runs its engine): agents asking or waiting, task problems, failed automations, merges.
import { items as needs, ASKS, toAgent, reasonOf, reqReason, REASONS, fit } from "./inbox.js";
import { words } from "./core/asks.js";
import { shownNeeds } from "./core/needs.js";
import { taskDot, ownProgress } from "./dot.js";
// The rules for a task's status, order and words: shared with the web app (core/tasks.js).
import { RANK, STATUS, RANK_OF, ORDER, GROUP_BY, groupBy, machineOf, machineName, refOf, taskKey, listKey, inSpace, ownerOf, scopeLists, scopeLabel, autoPrefix, place,
  queueReason, reportOf as report, secondLine, leftOf, order, matches, day, ago, capital, short } from "./core/tasks.js";
import { providerOf } from "./core/providers.js";
import { ListsStore } from "./core/tasklists.js";
import { button, pillToggle, TEXT, H, RADIUS, red, amber } from "./ui.js";

const CLI = () => `${appHome()}/mods/tasks/bin/herdr-task`;
const SEPARATOR = "#9db0d0"; // the To do / Done lines: a light bluish white
const DONE_SHOWN = 5; // Done rows a group shows before "Show N more"
const ROWS_SHOWN = 30; // Rows a group builds before "Show N more" (a long list drew too slowly)
const GROUP_SWITCH_W = 78;
const ALL_ROWS_SHOWN = 12; // Status/flat group cap in All mode before "Show N more" (keeps QuickJS under 50ms)
const ALL_SPACE_ROWS = 6; // Space group cap in All mode before "Show N more"
const PAGE_STEP = 20; // Incremental rows added per "Show more" click (non-persisted so huge lists never wedge)
// Task ids in a monospace column (Herdr ships JetBrains Mono: each character is 0.6 em wide).
const ID_FONT = "JetBrains Mono", ID_SIZE = TEXT.id, ID_CHAR = ID_SIZE * 0.6;
// Every list in ~/.herdr/tasks on a machine is read with READ_LISTS and kept by taskLists (one
// rule with herdr-task's: tasklists.js).
// Pinned tasks, as Pinned spaces (mods/spaces-chat): a view choice, never a change to the task.
// Shared "tasks.pinned" = ["<machine, empty here>:<folder>#<id>"] (shared.json: survives
// restarts); the task chat's header (mods/chat/panel.js) and a row's right-click menu
// (mods/tasks-menu) pin with the same keys.
const PINS = "tasks.pinned";
const pinnedKeys = () => { const v = shared(PINS); return Array.isArray(v) ? v : []; };

// The space a list's folder is (a space on its machine working there), and its place in the
// sidebar's order: the list goes by that space's name, else its folder's.
// spaces() is read once a render (render() fills this), not once a row.
let spaceAt = null;
function spaceOf(list) {
  if (!spaceAt) { spaceAt = new Map(); for (const [i, s] of spaces().entries()) { const k = `${s.machine ?? ""}:${s.folder}`; if (!spaceAt.has(k)) spaceAt.set(k, { name: s.name, at: i }); } }
  return spaceAt.get(`${list.machine ?? ""}:${list.folder}`) ?? { name: list.name, at: Infinity };
}
const placeName = (list) => spaceOf(list).name;

// herdr-task, here or (through its --on) on the machine that holds the folder. Resolves with its
// JSON output; rejects with its error.
async function cli(machine, [command, ...args], folder) {
  const r = await exec(CLI(), [...(machine ? ["--on", machine] : []), command, "--json", "--folder", folder, ...args]);
  let out = null;
  try { out = JSON.parse(r.stdout || "null"); } catch {}
  if (r.code !== 0 || !out || out.error) throw new Error(out?.error || r.stderr?.trim() || "herdr-task failed");
  return out;
}

// A space can list extra folders whose tasks it shows besides its own, by space name, in the shared
// setting "tasks.extraFolders" (shared.json), e.g. { "Ranger": ["/path/to/ranger-game"] }.
// Used when the setting is absent (the app rewrites shared.json, so a hand edit does not last).
const EXTRA_FOLDERS = { Ranger: ["/mnt/unity-nvme/projects/ranger-game"] };

// What inSpace needs to tell a space's own subfolders from another space's or from home.
function spaceCtx(active) {
  return { home: home(), others: spaces().filter((s) => s !== active && s.id !== active?.id).map((s) => ({ folder: s.folder, machine: s.machine })) };
}

function inThisSpace(folder, machine = null, owner = null) {
  const a = spaces().find((s) => s.active) ?? null;
  const extra = shared("tasks.extraFolders") ?? EXTRA_FOLDERS;
  return inSpace({ folder, machine, owner }, a, extra, spaceCtx(a));
}

export { GROUP_BY };

export default class Tasks extends View {
  init(_props, cx) {
    this.lists = [];       // [{ folder, name, kind, slug, prefix, machine, tasks }]: every machine's
    this.store = new ListsStore(exec); // "" (this computer) or a machine's name -> its lists, as read
    this.ready = false;         // this computer's lists were read once
    this.error = null;          // why this computer's lists couldn't be read
    // Folded headings and groups showing all their Done rows, by group key: remembered.
    const saved = (k) => { try { const v = JSON.parse(localStorage.getItem(k) ?? "[]"); return new Set(Array.isArray(v) ? v : []); } catch { return new Set(); } };
    this.shutKeys = saved("shut");
    this.openKeys = saved("unshut");
    // The filter row's choice: "all" (grouped) or one status, flat.
    try { this.filter = localStorage.getItem("filter") ?? "all"; } catch { this.filter = "all"; }
    // Header "All" toggle: off = current space only (default), on = tasks from every space. Remembered across restarts.
    try { this.allSpaces = localStorage.getItem("allSpaces") === "1"; } catch { this.allSpaces = false; }
    // In All mode, optional subset of space keys ("<machine>:<folder>") picked in the Spaces filter menu.
    this.spaceFilter = saved("spaceFilter");
    this.filterAt = shared("tasks.filterreq")?.at ?? 0;
    const sp0 = shared("tasks.spacereq");
    this.spaceAt = sp0?.at ? `${sp0.at}:${sp0.seq ?? 0}` : "";
    this.searchAt = shared("tasks.searchreq")?.at ?? 0;
    if (shared("tasks.menuopen")) setShared("tasks.menuopen", null); // left over if the app quit with More open
    if (shared("tasks.spacemenuopen")) setShared("tasks.spacemenuopen", null); // left over if the app quit with Spaces open
    this.allDone = saved("alldone");
    this.pageLimits = new Map(); // non-persisted incremental "Show more" limits for flat/archived/search views
    this.asks = new Map(); // an ask's id -> its words (asks.js), read from the hook's request
    this.reading = new Set();
    this.prefixes = new Map(); // another folder's list (not loaded here): "<machine> <slug>" -> its prefix (null: none found)
    // A toast asks for Needs you (shared "tasks.show"): only asks made from now on.
    this.shownAt = shared("tasks.show")?.at ?? 0;
    // The search field (Shepherdr's "Filter tasks"): filters as you type, Done and archived tasks
    // too. Esc clears it; F gets to it while the list holds the keyboard.
    this.query = InputState.new({ placeholder: "Filter tasks" });
    this.query.on("change", (_e, cx) => cx.notify());
    this.query.on("focus", (_e, cx) => { this.searching = true; cx.notify(); });
    this.query.on("blur", (_e, cx) => { this.searching = false; cx.notify(); });
    // The add form (the + in the header): a title and an optional description, saved as a To do task.
    this.adding = false;
    this.addBusy = false;
    this.addTitle = InputState.new({ placeholder: "Task title" });
    this.addTitle.on("change", (_e, cx) => cx.notify());
    this.addDesc = TextareaState.new({ placeholder: "Description (optional)" });
    this.addDesc.set_auto_grow(3, 8);
    this.addDesc.on("change", (_e, cx) => cx.notify());
    this.listFocus = cx.focus_handle();
    bindSearchKeys(cx, "tasks_search");
    // The Archived view (the "Archived" row at the bottom): this list's archived tasks instead.
    this.archivedOpen = false;
    // Keys: tasks.status, tasks.space, tasks.machine, tasks.machine-space group the list that way;
    // tasks.filter-<status>; tasks.search goes to the search field.
    // At most 5 s per wait (one pending nextCommand), so a reload's old build ends at its next
    // cx use instead of staying in memory.
    cx.spawn(async (cx) => {
      let cmd = null;
      for (;;) {
        cmd ??= nextCommand();
        const c = await Promise.race([cmd, cx.sleep(5000)]);
        if (c === undefined) continue;
        cmd = null;
        if (c === "search") this.query.focus();
        else if (GROUP_BY.includes(c) || c === "folder") setShared("tasks.groupby", groupBy(c));
        // tasks.filter-all, tasks.filter-needs, ...: the filter row's chip.
        else if (c.startsWith("filter-") && (c === "filter-all" || ORDER.includes(c.slice(7)))) {
          this.pickFilter(c.slice(7));
        }
        cx.notify();
      }
    });
    // This computer's lists, read again whenever ~/.herdr/tasks changes; every other machine's
    // (their files can't be watched) now and then.
    cx.spawn(async (cx) => this.load(cx, null));
    this.watch(cx);
    this.loadRemote(cx);
    cx.timer.every(10000, (cx) => this.loadRemote(cx));
    // Times like "4m" and "2h ago" move on by the minute.
    cx.timer.every(60000, (cx) => cx.notify());
  }

  // ~/.herdr/tasks here changes: read again. One watch for the panel's life.
  watch(cx) {
    if (this.watching) return;
    this.watching = true;
    cx.spawn(async (cx) => {
      try {
        let w = null;
        for (;;) {
          // At most 5 s per wait, as the commands above.
          w ??= watchFolder(`${home()}/.herdr/tasks`).then(() => true);
          if (!(await Promise.race([w, cx.sleep(5000)]))) continue;
          w = null;
          await this.load(cx, null);
        }
      } catch {}
      this.watching = false;
    });
  }

  // Every connected machine's lists (not one Herdr can't reach now: its last lists stay). A machine
  // no longer in machines() takes its lists with it.
  loadRemote(cx) {
    const ms = machines().map((m) => m.name).filter(Boolean);
    for (const m of [...this.store.byMachine.keys()]) if (m && !ms.includes(m)) { this.store.drop(m); this.merge(); cx.notify(); }
    for (const m of machines()) if (m.name && m.layout !== "unavailable") cx.spawn(async (cx) => this.load(cx, m.name));
  }

  // One machine's lists (null: this computer's).
  async load(cx, machine = null) {
    const build = (d) => {
      const prefix = d.prefix || autoPrefix(d.folder);
      const tasks = Array.isArray(d.tasks) ? d.tasks : [];
      const _active = [];
      const _archived = [];
      const _archivedById = new Map();
      const _byId = new Map();
      const _todo = [];
      let _maxIdLen = 0;
      for (const task of tasks) {
        _byId.set(task.id, task);
        const len = prefix.length + 1 + String(task.id).length;
        if (len > _maxIdLen) _maxIdLen = len;
        if (task.archived && task.state === "done") {
          _archived.push(task);
          _archivedById.set(String(task.id), task);
        } else {
          _active.push(task);
          if (task.state === "todo" && !task.archived) _todo.push({ task });
        }
      }
      const _todoSeq = _todo.sort(order("todo")).map((x) => x.task);
      const _todoIndex = new Map(_todoSeq.map((task, i) => [task, i]));
      return { ...d, machine, prefix, tasks, owner: ownerOf(tasks), _active, _archived, _archivedById, _byId, _todoSeq, _todoIndex, _maxIdLen };
    };
    const r = await this.store.load(machine, build);
    if (r.again) cx.spawn(async (cx) => this.load(cx, machine));
    if (r.busy) return;
    if (r.error !== null) {
      // Another machine out of reach keeps its last lists, quietly.
      if (!machine) { this.error = `Couldn't read the task lists: ${r.error}`; this.ready = true; cx.notify(); }
      return;
    }
    if (!machine) { this.ready = true; this.error = null; }
    if (!r.changed) { cx.notify(); return; }
    this.merge();
    cx.notify();
  }

  // Every machine's lists as one: this computer's first, then the machines' in the sidebar's order.
  merge() {
    const order = [null, ...machines().map((m) => m.name).filter(Boolean)];
    this.lists = [...this.store.byMachine.entries()].sort(([a], [b]) => order.indexOf(a || null) - order.indexOf(b || null)).flatMap(([, ls]) => ls);
  }

  // Current render's frame cache, guarded against staleness if QuickJS interrupts a render
  // (QuickJS skips finally on interruption, matching lib/live.js's 250ms staleness guard).
  activeFrame() {
    const f = this.frame;
    return f && Date.now() - f.at < 250 ? f : null;
  }

  termOf(address) {
    if (!address) return null;
    const f = this.activeFrame();
    if (!f) return terminals().find((t) => t.address === address) ?? null;
    if (!f.termByAddr) {
      f.termByAddr = new Map();
      const ts = (f.terminals ??= terminals());
      for (const t of ts) if (!f.termByAddr.has(t.address)) f.termByAddr.set(t.address, t);
    }
    return f.termByAddr.get(address) ?? null;
  }

  spaceIndex() {
    const f = this.activeFrame();
    if (f?.spaceIdx) return f.spaceIdx;
    const byId = new Map(), byKey = new Map();
    for (const s of spaces()) {
      if (!byId.has(s.id)) byId.set(s.id, s);
      if (s.folder != null) {
        const k = `${s.machine ?? "\x01"}\0${s.folder}`;
        if (!byKey.has(k)) byKey.set(k, s);
      }
    }
    const idx = { byId, byKey };
    if (f) f.spaceIdx = idx;
    return idx;
  }

  listIndex() {
    const f = this.activeFrame();
    if (f?.listIdx) return f.listIdx;
    const byFolder = new Map(), bySlug = new Map();
    for (const l of this.lists) {
      if (l.folder != null) {
        const fk = `${l.machine ?? "\x01"}\0${l.folder}`;
        if (!byFolder.has(fk)) byFolder.set(fk, l);
      }
      if (l.slug != null) {
        const sk = `${l.machine ?? "\x01"}\0${l.slug}`;
        if (!bySlug.has(sk)) bySlug.set(sk, l);
      }
    }
    const idx = { byFolder, bySlug };
    if (f) f.listIdx = idx;
    return idx;
  }

  // Live non-shell task terminals indexed once per render by "<machine>\0<slug>#<id>".
  liveMap() {
    const f = this.activeFrame();
    if (f?.liveByTask) return f.liveByTask;
    const shown = f ? (f.agents ??= new Map(agents().map((a) => [a.address, a]))) : new Map(agents().map((a) => [a.address, a]));
    const paneByTerm = f ? (f.paneByTerm ??= new Map(panes().filter((p) => p.terminal).map((p) => [p.terminal, p.pane]))) : new Map(panes().filter((p) => p.terminal).map((p) => [p.terminal, p.pane]));
    const byTask = new Map();
    const list = f ? (f.terminals ??= terminals()) : terminals();
    for (const k of list) {
      const tk = k.labels?.["herdr.task"];
      if (!tk || k.state !== "live" || k.program?.key === "shell" || k.program?.shell) continue;
      const m = machineOf(k.address);
      const a = shown.get(k.address);
      const st = a?.status ?? (RANK[k.status] ? k.status : null);
      const tab = k.labels?.["herdr.tab"];
      const chat = k.labels?.["herdr.chat"];
      const pane = paneByTerm.get(k.address) ?? (chat ? (m && !chat.includes("/") ? `${m}/${chat}` : paneOf(chat)) : null);
      const entry = { address: k.address, status: st, program: a?.program ?? k.program, tab: tab && m ? `${m}/${tab}` : tab, pane,
        role: k.labels?.["herdr.role"] ?? "worker", turn: k.turn, statusMs: k.status_ms };
      const mk = `${m ?? ""}\0${tk}`;
      let arr = byTask.get(mk);
      if (!arr) { arr = []; byTask.set(mk, arr); }
      arr.push(entry);
    }
    if (f) f.liveByTask = byTask;
    return byTask;
  }

  // A task's agents now: live terminals labelled with its key, on the folder's machine.
  live(list, task) {
    return this.liveMap().get(`${list.machine ?? ""}\0${list.slug}#${task.id}`) ?? [];
  }

  // Whether a machine's agents have finished loading (cached once per render as a Map).
  isLoaded(machine) {
    const f = this.activeFrame();
    let map = f?.machineLoaded;
    if (!map) {
      map = new Map();
      for (const m of machines()) map.set(m.name ?? null, m.layout !== "loading");
      if (f) f.machineLoaded = map;
    }
    return map.get(machine ?? null) !== false;
  }

  // Current layout, read once per render (reused for both inbox check and tasks-thread check).
  frameLayout() {
    const f = this.activeFrame();
    return f ? (f.layout ??= layout()) : layout();
  }

  // A task's status (its section), why it needs the person, and its live agents: core/tasks.js's
  // place(), with what Herdr knows live (its agents now, whether its machine has loaded).
  place(list, task) {
    const st = task.state;
    const live = st === "running" || st === "ready" ? this.live(list, task) : [];
    const loaded = st === "running" ? this.isLoaded(list.machine) : true;
    return place(list, task, { live, loaded });
  }

  // Count of tasks in a list that are running with a live agent, cached once per list per render
  // on this.frame so many queued rows stay O(1) each instead of rescanning list.tasks every row.
  // Outside render() (e.g., click handler), resolves liveMap() at most once for the whole call.
  runningCount(list) {
    const f = this.activeFrame();
    const cache = f ? (f.runningCount ??= new Map()) : null;
    if (cache?.has(list)) return cache.get(list);
    let n = 0;
    let byTask = null;
    const prefix = `${list.machine ?? ""}\0${list.slug}#`;
    for (const x of (list._active ?? list.tasks)) {
      if (x.state !== "running") continue;
      byTask ??= this.liveMap();
      if (byTask.get(`${prefix}${x.id}`)?.length) n++;
    }
    cache?.set(list, n);
    return n;
  }

  // Why a queued task waits (core/tasks.js): the tasks it comes after, else the folder is full.
  queueReason(list, task) {
    let byId = list._byId;
    if (!byId && task.after?.length) {
      const f = this.activeFrame();
      const mapCache = f ? (f.byId ??= new Map()) : null;
      byId = mapCache?.get(list);
      if (!byId) {
        byId = new Map(list.tasks.map((x) => [x.id, x]));
        mapCache?.set(list, byId);
      }
    }
    return queueReason(list, task, this.runningCount(list), byId);
  }

  // Herdr cuts off a render that takes too long ("interrupted"): one render reads terminals(),
  // agents(), panes() and each space's coordinator tab once (this.frame, live.js), not once per row.
  render(cx) {
    this.frame = { at: Date.now() };
    try { return inRender(() => this.draw(cx)); } finally { this.frame = null; }
  }

  draw(cx) {
    spaceAt = null;
    const t = theme();
    // A toast's "needs you" (inbox.js showInbox): Needs you opens.
    const show = shared("tasks.show");
    if (show?.at && show.at !== this.shownAt) { this.shownAt = show.at; this.fold("needs", false); }
    // A pick from the filter row's More (mods/tasks-menu).
    const fq = shared("tasks.filterreq");
    if (fq?.at && fq.at !== this.filterAt) { this.filterAt = fq.at; this.pickFilter(fq.key); }
    // A pick from the filter row's Spaces picker (mods/tasks-menu, All mode).
    // Authoritative full selection set with monotonic seq so rapid picks never desync.
    const spq = shared("tasks.spacereq");
    const spStamp = spq?.at ? `${spq.at}:${spq.seq ?? 0}` : "";
    if (spStamp && spStamp !== this.spaceAt) {
      this.spaceAt = spStamp;
      if (Array.isArray(spq.selected)) this.setSpaceFilter(spq.selected);
      else if (spq.key === null) this.clearSpaceFilter();
      else if (spq.key) this.toggleSpaceFilter(spq.key);
    }
    // Ctrl+K's jump (mods/jump) to a task with no chat to open: the list, searched for it, all statuses.
    const sq = shared("tasks.searchreq");
    if (sq?.at && sq.at !== this.searchAt) { this.searchAt = sq.at; this.pickFilter("all"); this.archivedOpen = false; this.query.set_value(String(sq.q ?? "")); }
    // A pick of Move to top / up / down / bottom in a row's menu (mods/tasks-menu). One older than a
    // few seconds is left over from before this panel loaded: it is not run again.
    const oq = shared("tasks.orderreq");
    if (oq?.at && oq.at !== this.orderAt) {
      this.orderAt = oq.at;
      if (Date.now() - oq.at < 10000) cx.spawn(async (cx) => this.moveTask(oq.key, oq.how, cx));
    }
    // A pick of Hold / Take off hold in a row's menu (mods/tasks-menu), with the same staleness rule.
    const hq = shared("tasks.holdreq");
    if (hq?.at && hq.at !== this.holdAt) {
      this.holdAt = hq.at;
      if (Date.now() - hq.at < 10000) cx.spawn(async (cx) => this.holdTask(hq.key, hq.on, cx));
    }
    // Prune pins against ALL loaded non-archived tasks across every space so toggling All off or
    // narrowing by space never drops pins for tasks in hidden spaces.
    this.prunePins(cx);
    // In the sidebar's order: each list as its space, a list no space works in after its machine's
    // spaces, by name.
    const activeSpace = spaces().find((s) => s.active) ?? null;
    const extraFolders = shared("tasks.extraFolders") ?? EXTRA_FOLDERS;
    const listIdx = new Map(this.lists.map((l, i) => [l, i]));
    const allLists = [...this.lists].sort((a, b) => spaceOf(a).at - spaceOf(b).at || listIdx.get(a) - listIdx.get(b));
    const modeLists = scopeLists(allLists, { allSpaces: this.allSpaces, activeSpace, extraFolders, ctx: spaceCtx(activeSpace) });
    const activeSpaceKeys = this.allSpaces ? modeLists.filter((l) => this.spaceFilter.has(listKey(l))).map(listKey) : [];
    const lists = scopeLists(allLists, { allSpaces: this.allSpaces, activeSpace, extraFolders, selectedSpaces: this.spaceFilter, ctx: spaceCtx(activeSpace) });
    const scopedKeys = new Set(lists.map(listKey));
    const allMulti = new Set(modeLists.filter((l) => l.tasks.length || l.automations?.length).map((l) => l.machine ?? "")).size > 1;
    // Identify any archived task woken up by a live working/blocked agent in O(live terminals)
    // instead of scanning all archived tasks on every render.
    const liveByTask = this.liveMap();
    const revivedOf = new Map(); // list -> Set<task>
    for (const l of modeLists) {
      if (!l._archivedById?.size) continue;
      const prefixKey = `${l.machine ?? ""}\0${l.slug}#`;
      for (const [mk, arr] of liveByTask) {
        if (!mk.startsWith(prefixKey)) continue;
        if (!arr.some((a) => a.status === "working" || a.status === "blocked")) continue;
        const id = mk.slice(prefixKey.length);
        const task = l._archivedById.get(id);
        if (task) {
          let set = revivedOf.get(l);
          if (!set) { set = new Set(); revivedOf.set(l, set); }
          set.add(task);
        }
      }
    }
    const spaceItems = this.allSpaces
      ? modeLists.map((l) => {
          const activeCount = (l._active ? l._active.length : l.tasks.length) + (revivedOf.get(l)?.size ?? 0);
          return { key: listKey(l), label: allMulti ? `${placeName(l)} · ${machineName(l.machine)}` : placeName(l), count: activeCount };
        })
      : [];
    const selectedSpaceNames = activeSpaceKeys.map((k) => {
      const l = modeLists.find((x) => listKey(x) === k);
      return l ? placeName(l) : k;
    });
    const scopeText = scopeLabel({
      allSpaces: this.allSpaces,
      activeSpaceName: activeSpace?.name ?? (modeLists[0] ? placeName(modeLists[0]) : ""),
      selectedNames: selectedSpaceNames,
    });
    // What the search field holds: only what matches it shows, in its group, every Done one too.
    const q = this.query.value().trim();
    // Archived tasks (herdr-task: Done ones archive themselves after a while) leave every list and
    // count: only the Archived view and a search materialize/sort them; normal renders skip all
    // archived tasks completely (just keeping the count) so All mode stays fast with 1,000+ tasks.
    const needArchived = this.archivedOpen || Boolean(q);
    let archivedCount = 0;
    const archived = [];
    let placed = [];
    for (const l of lists) {
      const revived = revivedOf.get(l);
      const act = l._active ?? l.tasks;
      for (const task of act) placed.push(this.place(l, task));
      if (revived) for (const task of revived) placed.push(this.place(l, task));
      const arch = l._archived;
      if (arch?.length) {
        archivedCount += arch.length - (revived?.size ?? 0);
        if (needArchived) {
          for (const task of arch) {
            if (!revived?.has(task)) archived.push(this.place(l, task));
          }
        }
      }
    }
    if (needArchived && archived.length > 1) archived.sort((a, b) => (b.task.archived ?? 0) - (a.task.archived ?? 0));
    // Needs you: asks, stuck agents, problems, failed automations (a task ready to merge is in Ready).
    // A waiting card shows from every space (core/needs.js shownNeeds); the rest only in scope.
    const needInScope = (x) => {
      if (this.allSpaces && !activeSpaceKeys.length) return true;
      const w = this.needWhere(x);
      if (w.folder) return this.allSpaces ? scopedKeys.has(listKey({ machine: w.machine, folder: w.folder })) : inThisSpace(w.folder, w.machine, this.lists.find((l) => l.folder === w.folder && (l.machine ?? null) === (w.machine ?? null))?.owner ?? null);
      return !this.allSpaces ? false : !activeSpaceKeys.length;
    };
    let inbox = shownNeeds(needs(), { isCard: (x) => x.kind === "ask", inScope: needInScope });
    this.readAsks(inbox, cx);
    this.readPrefixes(inbox, cx);
    if (q) {
      placed = placed.filter((p) => this.found(p, q));
      inbox = inbox.filter((x) => this.needFound(x, q));
    }
    const found = q ? archived.filter((p) => this.found(p, q)) : archived;
    // Pinned (the person's pins, shared "tasks.pinned"): at the top of the grouped list, and in no
    // other group there, Needs you included (its item for a pinned task shows as that task's row).
    const pinSet = this.pins();
    const isPin = (p) => pinSet.has(taskKey(p.list, p.task));
    const pinned = placed.filter(isPin);
    const pinNamed = new Set(pinned.map((p) => `${p.list.machine ?? ""}:${p.list.folder}:${refOf(p.list, p.task)}`));
    const pinLive = new Set(pinned.flatMap((p) => p.live.map((a) => a.address)));
    const pinNeed = (x) => pinNamed.has(`${x.machine ?? ""}:${x.folder}:${x.ref}`) || Boolean(x.terminal && pinLive.has(x.terminal));
    // Ids sit in a column as wide as the longest one anywhere here, so every title lines up.
    // Automations go by name, with no id (their own group).
    let maxIdLen = 0;
    for (const l of lists) {
      const n = l._maxIdLen ?? 0;
      if (n > maxIdLen) maxIdLen = n;
    }
    for (const x of inbox) { const n = String(x.ref ?? (x.terminal && this.taskRef(x.terminal)) ?? "").length; if (n > maxIdLen) maxIdLen = n; }
    this.idWidth = Math.ceil(maxIdLen * ID_CHAR) + 1;
    // Group by (the ⋯ menu): by machine only while more than one machine has tasks; Machine › Space
    // is then by space.
    const multi = new Set(lists.filter((l) => l.tasks.length || l.automations?.length).map((l) => l.machine ?? "")).size > 1;
    const chosen = groupBy(shared("tasks.groupby"));
    const by = multi || !chosen.startsWith("machine") ? chosen : chosen === "machine" ? "status" : "space";
    this.names = { machine: true, space: true };

    // Needs you: everything that needs the person (inbox.js), each waiting card
    // from every space and the rest in scope. A task in it isn't shown again
    // further down.
    const named = new Set(inbox.filter((x) => x.ref && x.folder).map((x) => `${x.machine ?? ""}:${x.folder}:${x.ref}`));
    const asking = new Set(inbox.filter((x) => x.terminal).map((x) => x.terminal));
    const inNeeds = (p) => named.has(`${p.list.machine ?? ""}:${p.list.folder}:${refOf(p.list, p.task)}`) || p.live.some((a) => asking.has(a.address));
    // A task Herdr saw go wrong that the list hasn't caught up with yet shows as itself.
    const extra = placed.filter((p) => p.section === "needs" && !inNeeds(p)).sort(order("needs"));
    placed = placed.filter((p) => p.section !== "needs" && !inNeeds(p));
    const sorted = (ps) => [...ps].sort((a, b) => RANK_OF[a.section] - RANK_OF[b.section] || order(a.section)(a, b));

    const needList = [...inbox.map((x) => ({ row: this.needRow(x, t), pin: pinNeed(x) })),
      ...extra.map((p) => ({ row: this.row(p, t, { machine: true, space: true }), pin: isPin(p) }))].filter((n) => n.row);
    const needRows = needList.map((n) => n.row);
    // Each status's tasks, bucketed in one O(N) pass and sorted in its own order (Done newest first).
    const tasksOf = {};
    for (const s of ORDER.slice(1, -1)) tasksOf[s] = [];
    for (const p of placed) if (tasksOf[p.section]) tasksOf[p.section].push(p);
    for (const s of ORDER.slice(1, -1)) if (tasksOf[s].length > 1) tasksOf[s].sort(order(s));
    const autos = lists.flatMap((l) => (l.automations ?? []).filter((a) => !q || matches(q, a.title, placeName(l), l.name, l.machine))
      .map((a) => [l, a]));
    // The filter row: All, then a chip for each status that holds something now.
    const count = (k) => (k === "needs" ? needRows.length : k === "automations" ? autos.length : tasksOf[k].length);
    // Shepherdr settings' "Status filters" off (shared "tasks.filters" false): no status chips, all shown.
    const filters = shared("tasks.filters") !== false;
    // A chip picked stays picked while searching, even with nothing matching (its list says so).
    const keep = filters && Boolean(q) && ORDER.includes(this.filter);
    const chips = ORDER.filter((k) => count(k) || (keep && k === this.filter));
    const filter = filters && chips.includes(this.filter) ? this.filter : "all";
    // What rows say of where they are: all of it in a flat list or by status; by machine, the
    // space; by space, nothing inside a space's own group (the headings say it).
    this.names = filter !== "all" || by === "status" ? { machine: true, space: true }
      : by === "machine" ? { machine: false, space: true } : { machine: false, space: false };
    // Shepherdr settings' "Where on task rows" off (shared "tasks.place" false): rows say none
    // in single-space mode; in All mode rows always show their space so keys from different spaces
    // can't be confused.
    if (shared("tasks.place") === false && !this.allSpaces) this.names = { machine: false, space: false };
    // Rows sitting outside space-grouped headings (Pinned, Needs you, Automations, Archived) always
    // identify their space in All mode.
    const alwaysNames = this.allSpaces ? { machine: true, space: true } : this.names;
    // A status's rows, built lazily (only the visible slice) so picking To do / Done / Automations
    // in All mode with hundreds of tasks never exceeds QuickJS's render budget.
    const autoThunks = autos.map(([l, a]) => () => this.autoRow(l, a, placed, t, alwaysNames));
    // Searching unfolds groups without disabling the row cap (so a 1-letter query stays fast).
    const open = Boolean(q);
    const note = (text) => div().px(18).py(28).text_center().text_size(TEXT.label).text_color(t.dim).child(text);
    const body = [];
    const rowLimit = this.allSpaces ? ALL_ROWS_SHOWN : ROWS_SHOWN;
    const spaceLimit = this.allSpaces ? ALL_SPACE_ROWS : ROWS_SHOWN;
    if (this.archivedOpen) { this.names = { machine: true, space: true }; body.push(this.archivedView(found, q, t)); }
    else if (filter !== "all") {
      const flatKey = `flat:${filter}`;
      const cap = this.pageLimits.get(flatKey) ?? rowLimit;
      const raw = filter === "needs" ? needRows : filter === "automations" ? autoThunks : tasksOf[filter];
      const total = raw.length;
      const cut = total > cap ? total - cap : 0;
      const slice = cut ? raw.slice(0, cap) : raw;
      const rows = filter === "needs" ? slice : filter === "automations" ? slice.map((fn) => fn()) : slice.map((p) => this.row(p, t));
      const what = filter === "needs" ? "tasks that need you" : filter === "automations" ? "automations" : `${STATUS[filter]} tasks`;
      if (rows.length) {
        const expanded = cap > rowLimit;
        body.push(v_flex().flex_none().gap(1).children(rows)
          .when(cut > 0 || expanded, (el) => el.child(h_flex().id(`more-${flatKey}`).h(28).pl(32).pr(8).items_center().rounded(RADIUS.card).cursor_pointer()
            .text_size(TEXT.label).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => {
              if (cut > 0) this.pageLimits.set(flatKey, cap + PAGE_STEP);
              else this.pageLimits.delete(flatKey);
              cx.notify();
            })
            .child(cut > 0 ? `Show ${Math.min(cut, PAGE_STEP)} more (${cut} left)` : "Show less"))));
      } else {
        body.push(note(`No ${what} match “${q}”.`));
      }
    }
    else {
      // Pinned first, whatever the grouping, in status order; every one shows (Done ones too).
      if (pinned.length) body.push(this.group("pinned", "Pinned", sorted(pinned).map((p) => () => this.row(p, t, alwaysNames)), t, { open }));
      const ownNeeds = needList.filter((n) => !n.pin).map((n) => n.row);
      if (ownNeeds.length) body.push(this.group("needs", STATUS.needs, ownNeeds, t, { open }));
      const rest = placed.filter((p) => !isPin(p));
      if (by === "status") {
        for (const s of ORDER.slice(1, -1)) {
          const ps = tasksOf[s].filter((p) => !isPin(p));
          // A group shows only when it holds something (To do too).
          if (!ps.length) continue;
          // In All mode, Done starts folded (1 click opens it) and each group caps at ALL_ROWS_SHOWN
          // with incremental "Show more" so 300+ active tasks across spaces stay well under 50ms.
          body.push(this.group(s, STATUS[s], ps.map((p) => () => this.row(p, t)), t, {
            open, done: s === "done" ? ps.length : 0, rule: s === "done" && body.length > 0,
            limit: rowLimit, defaultShut: this.allSpaces && s === "done",
          }));
        }
      } else {
        const before = body.length;
        // Pre-group rest by list once (O(N)) instead of filtering per space (O(L*N)).
        const restByList = new Map();
        for (const p of rest) {
          let arr = restByList.get(p.list);
          if (!arr) { arr = []; restByList.set(p.list, arr); }
          arr.push(p);
        }
        // A space's group: its tasks in status order. By space across machines, the machine
        // quiet after its name (Shepherdr's note).
        const spaceGroup = (l, note) => {
          const ps = sorted(restByList.get(l) ?? []);
          // Each status gets a small label, and a thin line sets the running work apart from To do.
          const rows = ps.flatMap((p, i) => {
            const first = i === 0 || ps[i - 1].section !== p.section;
            const line = first && i > 0 && ((p.section === "todo" && ps[i - 1].section !== "done") || p.section === "done");
            const out = [];
            if (line) out.push(() => div().flex_none().h(1).mx(8).my(5).bg(SEPARATOR));
            if (first) out.push(() => div().flex_none().px(8).pt(i > 0 && !line ? 6 : 2).pb(2).text_size(TEXT.label).text_color(t.dim).child(STATUS[p.section]));
            out.push(() => this.row(p, t));
            return out;
          });
          return ps.length ? this.group(`folder:${l.machine ?? ""}:${l.folder}`, placeName(l), rows, t, { open, note, count: ps.length,
            limit: spaceLimit,
            hint: l.machine ? `${l.machine}:${l.folder}` : tilde(l.folder, home()), done: ps.filter((p) => p.section === "done").length }) : null;
        };
        const machinesOf = [...new Set(lists.map((l) => l.machine ?? null))];
        if (by === "space") body.push(...lists.map((l) => spaceGroup(l, multi ? machineName(l.machine) : null)).filter(Boolean));
        else for (const [i, mc] of machinesOf.entries()) {
          const ps = sorted(rest.filter((p) => (p.list.machine ?? null) === mc));
          if (!ps.length) continue;
          const key = `machine:${mc ?? ""}`;
          if (by === "machine") body.push(this.group(key, machineName(mc), ps.map((p) => () => this.row(p, t)), t, { open,
            limit: rowLimit, done: ps.filter((p) => p.section === "done").length, machine: true, first: body.length === before }));
          else {
            body.push(this.group(key, machineName(mc), [], t, { open, machine: true, first: body.length === before, count: ps.length }));
            if (open || !this.shut(key)) body.push(...lists.filter((l) => (l.machine ?? null) === mc).map((l) => spaceGroup(l, null)).filter(Boolean));
          }
        }
      }
      // Automations: their own group, last.
      if (autoThunks.length) body.push(this.group("automations", "Automations", autoThunks, t, { open, limit: rowLimit }));
      // Nothing at all to show: say so once (never "yet").
      if (!body.length && this.ready && !q) body.push(note(this.emptyLine(lists, activeSpaceKeys)));
      // Searching, the archived tasks that match come last, as a group; else a row opens them.
      if (q && found.length) { this.names = { machine: true, space: true }; body.push(this.group("archived", "Archived", found.map((p) => () => this.row(p, t)), t, { open, limit: rowLimit })); }
      else if (!q && archivedCount) body.push(this.archivedLink(archivedCount, t));
      if (q && !body.length && this.ready) body.push(note(`No tasks match “${q}”.`));
    }

    const showSpacePicker = this.allSpaces && spaceItems.length > 0;
    const showFilterRow = !this.archivedOpen && (filters || showSpacePicker);
    return v_flex().id("tasks").size_full().min_h(0).on_size_change((size, cx) => { if (size.width !== this.width) { this.width = size.width; cx.notify(); } }).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .child(h_flex().h(42).flex_none().pl(14).pr(8).gap(6).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("Tasks"))
        .child(div().id("task-scope").flex_1().min_w(0).truncate().text_size(TEXT.label).text_color(t.dim).child(scopeText))
        .child(pillToggle("task-all", "All", this.allSpaces, () => this.setAllSpaces(!this.allSpaces),
          { tip: this.allSpaces ? "Showing all spaces" : "Show tasks from all spaces" }))
        .child(h_flex().id("task-add").size(H.sm).flex_none().items_center().justify_center().rounded(RADIUS.control).cursor_pointer()
          .text_color(this.adding ? t.foreground : t.muted).when(this.adding, (el) => el.bg(t.hover))
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Add a task")
          .on_click((_e, cx) => { this.adding = !this.adding; if (this.adding) this.addTitle.focus(); cx.notify(); })
          .child(svg("mods/workspace-chrome/plus.svg").size(14).flex_none()))
        .child(h_flex().id("task-more").size(H.sm).flex_none().items_center().justify_center().rounded(RADIUS.control).cursor_pointer().text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Group by")
          // Its menu (mods/tasks-menu): a 28 heading, then 32 rows (ui.js menuRow).
          .on_click(() => openOverlay({ mod: "tasks-menu", kind: "popup", at: "pointer", width: 200, height: 8 + 28 + (multi ? 4 : 2) * 32, props: { menu: "group", machines: multi } }))
          .child(svg("mods/tasks/more.svg").size(14).flex_none())))
      .when(this.adding, (el) => el.child(this.addForm(t)))
      .child(this.searchField(t))
      .when(showFilterRow, (el) => el.child(this.filterRow(chips, count, filter, t, {
        statusOn: filters,
        spacePicker: showSpacePicker ? { items: spaceItems, selected: activeSpaceKeys, names: selectedSpaceNames } : null,
        // Picking a status shows one flat list, so the switch only matters (and shows) on All statuses.
        groupSwitch: showSpacePicker && filter === "all" ? by : null,
      })))
      // A press in the list gives it the keyboard: F then goes to the search field.
      .child(v_flex().id("task-list").flex_1().min_h(0).overflow_y_scrollbar().p(6).gap(6)
        .track_focus(this.listFocus)
        .on_mouse_down("left", () => this.listFocus.focus())
        .when(Boolean(this.drag), (el) => el.cursor_grabbing()
          .on_window_mouse_up("left", (_e, cx) => this.dragEnd(true, cx))
          .on_hover((on, cx) => { if (!on && this.drag?.row) { this.drag.row = null; cx.notify(); } }))
        .on_key_down((e, cx) => {
          if (e.keystroke === "escape" && this.drag) { cx.stop_propagation(); this.dragEnd(false, cx); }
          else if (e.keystroke === "f" && !this.searching) { cx.stop_propagation(); this.query.focus(); cx.notify(); }
          else if (e.keystroke === "escape" && this.archivedOpen) { cx.stop_propagation(); this.archivedOpen = false; cx.notify(); }
        })
        .when(Boolean(this.error), (el) => el.child(h_flex().m(6).p(10).gap(8).items_start().rounded(RADIUS.card).bg(t.surface).border_1().border_color(t.border)
          .child(div().size(8).mt(5).flex_none().rounded(4).bg(red()))
          .child(div().flex_1().text_size(TEXT.label).text_color(t.muted).child(this.error))))
        .when(!this.ready && !this.error, (el) => el.child(div().px(18).py(28).text_center().text_size(TEXT.label).text_color(t.dim).child("Reading tasks…")))
        .children(body));
  }

  // The filter row: All statuses (not the header's All, which is spaces), a chip for each status that wants a look (Needs you, Working, Ready) as
  // far as the panel's width allows, the rest behind More, and (in All mode) a Spaces picker at the right.
  // It never wraps and never scrolls. Widths are estimated: about 7px a character at 12px.
  filterRow(chips, count, filter, t, { statusOn = true, spacePicker = null, groupSwitch = null } = {}) {
    const label = (k) => (k === "automations" ? "Automations" : STATUS[k]);
    const est = (text, n) => 16 + text.length * 7 + (n > 0 ? 5 + String(n).length * 7 : 0) + 2;
    const MORE = 62;
    const spaceLabel = spacePicker
      ? (!spacePicker.selected.length ? "Spaces" : spacePicker.names.length === 1 ? spacePicker.names[0] : `${spacePicker.selected.length} spaces`)
      : null;
    const spaceWidth = (spaceLabel ? Math.min(128, 30 + spaceLabel.length * 7) + 6 : 0) + (groupSwitch ? GROUP_SWITCH_W + 2 : 0);
    let room = (this.width ?? 360) - 12 - (statusOn ? est("All statuses", 0) : 0) - spaceWidth;
    const shown = [];
    const primary = statusOn ? ["needs", "working", "ready"].filter((k) => chips.includes(k)) : [];
    const others = statusOn && chips.length > primary.length;
    for (const [i, k] of primary.entries()) {
      const w = est(label(k), count(k));
      // Room for More too, unless this is the last chip and nothing else goes in it.
      if (w + (others || i < primary.length - 1 ? MORE : 0) > room) break;
      shown.push(k);
      room -= w;
    }
    const inMore = statusOn ? chips.filter((k) => !shown.includes(k)) : [];
    const picked = inMore.includes(filter) ? filter : null;
    const items = inMore.map((k) => ({ key: k, label: label(k), count: count(k) }));
    return h_flex().id("task-filter").flex_none().px(6).pt(6).gap(2).items_center().overflow_hidden()
      .when(statusOn, (el) => el
        .child(this.chip("all", "All statuses", 0, filter, t))
        .children(shown.map((k) => this.chip(k, label(k), count(k), filter, t)))
        .when(inMore.length > 0, (el) => el.child(this.moreChip(picked, picked ? label(picked) : "More", picked ? count(picked) : 0, items, filter, t))))
      .when(Boolean(spacePicker), (el) => el
        .child(div().flex_1().min_w(2))
        .when(Boolean(groupSwitch), (r) => r.child(this.groupChip(groupSwitch, t)))
        .child(this.spaceChip(spaceLabel, spacePicker, t)));
  }

  // All mode's grouping switch: flips the list between By status and By space (shared "tasks.groupby",
  // the same setting as the header menu's Group by, so it is kept).
  groupChip(by, t) {
    const text = by === "status" ? "By status" : by.startsWith("machine") ? "By machine" : "By space";
    return h_flex().id("chip-groupby").h(H.sm).w(GROUP_SWITCH_W).flex_none().items_center().justify_center().rounded(RADIUS.control).cursor_pointer().text_size(TEXT.label)
      .bg(t.background).text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(by === "status" ? "Group by space instead" : "Group by status instead")
      .on_click((_e, cx) => { setShared("tasks.groupby", by === "status" ? "space" : "status"); cx.notify(); })
      .child(text);
  }

  // The Spaces filter chip (All mode): opens a multi-select popup menu of spaces to narrow the list.
  spaceChip(text, spacePicker, t) {
    const picked = spacePicker.selected.length > 0;
    const open = Boolean(shared("tasks.spacemenuopen"));
    const lit = picked ? t.selected : open ? t.hover : t.background;
    const rows = 1 + spacePicker.items.length; // "All spaces" + each space
    const h = Math.min(360, 8 + 28 + rows * 32);
    return h_flex().id("chip-spaces").h(H.sm).max_w(136).pl(8).pr(6).gap(4).flex_none().items_center().rounded(RADIUS.control).cursor_pointer().text_size(TEXT.label)
      .bg(lit).text_color(picked || open ? t.foreground : t.muted)
      .hover((s) => s.bg(picked ? t.selected : t.hover).text_color(t.foreground))
      .tooltip(picked ? `Filtered to ${spacePicker.names.join(", ")}` : "Filter by space")
      .on_mouse_down("left", (e) => { this.spacesAt = e.bounds; })
      .on_click(() => {
        const b = this.spacesAt;
        const w = 220;
        const x = b ? Math.max(8, Math.round(b.x + b.width - w)) : undefined;
        openOverlay({ mod: "tasks-menu", kind: "popup", width: w, height: h,
          at: b ? { x, y: b.y + b.height + 4 } : "pointer",
          props: { menu: "spaces", items: spacePicker.items, selected: spacePicker.selected, h } });
      })
      .child(div().min_w(0).truncate().child(text))
      .child(svg("mods/workspace-chrome/chevron-down.svg").size(12).flex_none().text_color(open ? t.muted : t.dim));
  }

  // The More chip: a chip like the others with a chevron. Its menu (mods/tasks-menu) opens under it, left edges
  // lined up; while it's open (shared "tasks.menuopen", kept by the menu) the chip sits on the hover background.
  moreChip(picked, text, n, items, filter, t) {
    const open = Boolean(shared("tasks.menuopen"));
    const lit = picked ? t.selected : open ? t.hover : t.background;
    return h_flex().id("chip-more").h(H.sm).pl(8).pr(6).gap(4).flex_none().items_center().rounded(RADIUS.control).cursor_pointer().text_size(TEXT.label)
      .bg(lit).text_color(picked || open ? t.foreground : t.muted)
      .hover((s) => s.bg(picked ? t.selected : t.hover).text_color(t.foreground))
      .on_mouse_down("left", (e) => { this.moreAt = e.bounds; })
      .on_click((_e, cx) => {
        const b = this.moreAt;
        openOverlay({ mod: "tasks-menu", kind: "popup", width: 168, height: 8 + items.length * 32,
          at: b ? { x: b.x, y: b.y + b.height + 4 } : "pointer", props: { menu: "filter", items, current: filter } });
      })
      .child(text)
      .when(n > 0, (el) => el.child(div().text_color(t.dim).child(String(n))))
      .child(svg("mods/workspace-chrome/chevron-down.svg").size(12).flex_none().text_color(open ? t.muted : t.dim));
  }

  // A filter chip: a status and how many hold it; the chosen one sits on a soft background.
  chip(key, label, n, filter, t) {
    const on = key === filter;
    return h_flex().id(`chip-${key}`).h(H.sm).px(8).gap(5).flex_none().items_center().rounded(RADIUS.control).cursor_pointer().text_size(TEXT.label)
      .bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.muted)
      .hover((s) => s.bg(on ? t.selected : t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { this.pickFilter(key); cx.notify(); })
      .child(label)
      .when(n > 0, (el) => el.child(div().text_color(t.dim).child(String(n))));
  }

  pickFilter(key) {
    this.filter = key;
    this.pageLimits.clear();
    try { localStorage.setItem("filter", key); } catch {}
  }

  setAllSpaces(on) {
    this.allSpaces = Boolean(on);
    try { localStorage.setItem("allSpaces", this.allSpaces ? "1" : "0"); } catch {}
  }

  setSpaceFilter(keys) {
    this.spaceFilter = new Set(Array.isArray(keys) ? keys.filter((k) => typeof k === "string") : []);
    try { localStorage.setItem("spaceFilter", JSON.stringify([...this.spaceFilter])); } catch {}
  }

  toggleSpaceFilter(key) {
    if (this.spaceFilter.has(key)) this.spaceFilter.delete(key);
    else this.spaceFilter.add(key);
    try { localStorage.setItem("spaceFilter", JSON.stringify([...this.spaceFilter])); } catch {}
  }

  clearSpaceFilter() {
    this.spaceFilter.clear();
    try { localStorage.setItem("spaceFilter", "[]"); } catch {}
  }

  // Resolve a Needs-you item's { machine, folder, name } from its folder, its terminal's task or
  // space labels (covering pane-less task workers and parked Coordinators), or agents().
  needWhere(x) {
    const f = this.activeFrame();
    const m = x.machine ?? (x.terminal ? machineOf(x.terminal) : null);
    const { byId: spById, byKey: spByKey } = this.spaceIndex();
    if (x.folder) {
      const list = this.listIndex().byFolder.get(`${m ?? "\x01"}\0${x.folder}`) ?? null;
      const sp = spByKey.get(`${m ?? "\x01"}\0${x.folder}`) ?? null;
      const fallback = String(x.folder).split("/").filter(Boolean).pop() ?? null;
      return { machine: m, folder: x.folder, name: x.name ?? (list ? placeName(list) : sp?.name ?? fallback) };
    }
    if (x.terminal) {
      const k = this.termOf(x.terminal);
      const labels = k?.labels ?? {};
      const taskLabel = labels["herdr.task"];
      if (taskLabel) {
        const slug = String(taskLabel).split("#")[0];
        const list = slug ? this.listOf(slug, m) : null;
        if (list) return { machine: m, folder: list.folder, name: placeName(list) };
      }
      const sid = labels["herdr.coordinator.space"] ?? labels["herdr.space"] ?? labels["herdr.task.space"];
      if (sid) {
        const full = m && !String(sid).includes("/") ? `${m}/${sid}` : String(sid);
        const sp = spById.get(full) ?? spById.get(String(sid)) ?? null;
        if (sp) return { machine: sp.machine ?? m, folder: sp.folder ?? null, name: sp.name };
      }
      const ag = f ? (f.agents ??= new Map(agents().map((a) => [a.address, a]))).get(x.terminal) : agents().find((a) => a.address === x.terminal);
      const sp = ag?.space ? spById.get(ag.space) ?? null : null;
      if (sp) return { machine: sp.machine ?? m, folder: sp.folder ?? null, name: sp.name };
      if (ag?.space_name) return { machine: m, folder: null, name: ag.space_name };
    }
    return { machine: m, folder: null, name: x.name ?? null };
  }

  // A row's second line (row()): Needs you and Merging, why; Working, what its agent says it's
  // doing (or a provider retry's line); Queued, what it waits for; Ready, when it got there (its
  // summary is the Accept card's, never this line's).
  statusLine(p, w = reportOf(p.task, p.section, p.live)) {
    return secondLine(p, w, p.section === "queued" ? this.queueReason(p.list, p.task) : null);
  }

  // Archived (herdr-task's archive_pass), unless its agent works or asks again: someone wrote to
  // it, and it's back (herdr-task's next tick makes that stick).
  shelved(p) {
    if (!p.task.archived || p.task.state !== "done") return false;
    return !this.live(p.list, p.task).some((a) => a.status === "working" || a.status === "blocked");
  }

  // A task the search finds: by its id, title, status line or summary (and its pull request's
  // number), or where it is: its space, folder and machine.
  found(p, q) {
    return matches(q, refOf(p.list, p.task), p.task.title, this.statusLine(p), p.task.summary, p.task.pr?.number ? `#${p.task.pr.number}` : null,
      placeName(p.list), p.list.name, machineName(p.list.machine));
  }

  // A Needs-you item the search finds: its task's id and title (or the agent's name) and why, or
  // where it is: its folder or space, and machine.
  needFound(x, q) {
    const ref = x.ref ?? (x.terminal ? this.taskRef(x.terminal) : null);
    const title = x.title ?? (x.terminal ? this.taskTitle(x.terminal) ?? agentName(x.terminal) : null);
    const w = this.needWhere(x);
    return matches(q, ref, title, reasonOf(x), x.kind === "ask" ? this.asks.get(x.id)?.reason : null,
      x.name, w.name, machineName(w.machine));
  }

  // The search field, as Shepherdr's FilterBox: a magnifier, the box, and at its end F (its key)
  // while empty, or an X that clears it.
  // The add form: title, description, Cancel and Add. Add makes a To do task in this space's folder and
  // starts no agent. The description is stored as the task's prompt.
  addForm(t) {
    const title = String(this.addTitle.value() ?? "").trim();
    const field = (child) => div().w_full().px(10).py(6).rounded(RADIUS.control).border_1().border_color(t.input).bg(t.background).child(child);
    return v_flex().flex_none().gap(6).p(8).border_b(1).border_color(t.border)
      .child(field(Input.new(this.addTitle).w_full().text_size(13).text_color(t.foreground)))
      .child(field(Textarea.new(this.addDesc).w_full().text_size(13).text_color(t.foreground)))
      .child(h_flex().gap(6).justify_end()
        .child(button("add-cancel", "Cancel", { kind: "plain", size: "xs", onClick: (_e, cx) => this.closeAdd(cx) }))
        .child(button("add-save", this.addBusy ? "Adding…" : "Add task", { kind: "primary", size: "xs", disabled: !title || this.addBusy, onClick: (_e, cx) => { cx.spawn(async (cx) => this.submitAdd(cx)); } })));
  }

  closeAdd(cx) {
    this.adding = false;
    this.addTitle.set_value("");
    this.addDesc.set_value("");
    cx.notify();
  }

  async submitAdd(cx) {
    const title = String(this.addTitle.value() ?? "").trim();
    if (!title || this.addBusy) return;
    const desc = String(this.addDesc.value() ?? "").trim();
    const active = spaces().find((s) => s.active) ?? null;
    const list = this.lists.find((l) => inThisSpace(l.folder, l.machine, l.owner));
    const folder = list?.folder ?? active?.folder;
    if (!folder) { this.error = "Couldn't add the task: no folder for this space."; cx.notify(); return; }
    const machine = list ? (list.machine ?? null) : (active?.machine ?? null);
    this.addBusy = true; cx.notify();
    try {
      await cli(machine, ["add", "--here", ...(desc ? ["--prompt", desc] : []), title], folder);
      this.addBusy = false;
      this.closeAdd(cx);
    } catch (e) { this.addBusy = false; this.error = `Couldn't add the task: ${e?.message ?? e}`; cx.notify(); }
    await this.load(cx, machine);
  }

  searchField(t) {
    const q = this.query.value();
    return div().flex_none().px(6).pt(6)
      .child(h_flex().id("task-search").h(30).pl(9).pr(4).gap(7).items_center().rounded(8).border_1()
        .border_color(this.searching ? t.accent : t.input).bg(t.background)
        .key_context("tasks_search")
        .on_action("tasks_search_clear", (_e, cx) => { cx.stop_propagation(); this.clearSearch(cx); })
        .child(svg("mods/workspace-chrome/search.svg").size(14).flex_none().text_color(t.dim))
        .child(Input.new(this.query).flex_1().min_w(0).text_size(13).text_color(t.foreground))
        .when(Boolean(q), (el) => el.child(h_flex().id("task-search-x").size(H.sm - 2).flex_none().items_center().justify_center().rounded(RADIUS.control)
          .cursor_pointer().text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Clear")
          .on_click((_e, cx) => { cx.stop_propagation(); this.query.set_value(""); cx.notify(); })
          .child(svg("mods/workspace-chrome/x.svg").size(13).flex_none())))
        .when(!q && !this.searching, (el) => el.child(searchKey(t))));
  }

  // Esc: clears the field; with nothing in it, the keyboard goes back to the list.
  clearSearch(cx) {
    if (this.query.value()) this.query.set_value("");
    else this.listFocus.focus();
    cx.notify();
  }

  // At the very bottom of the list, once it has archived tasks: "Archived", how many, and a
  // chevron; it opens them (Shepherdr's ArchivedLink). A button that opens a view, not a task.
  archivedLink(n, t) {
    return div().flex_none().pt(6).border_t(1).border_color(t.border)
      .child(h_flex().id("task-archived").h(32).px(8).gap(10).items_center().rounded(RADIUS.card).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.archivedOpen = true; cx.notify(); })
        .child(h_flex().w(14).h(14).flex_none().items_center().justify_center()
          .child(svg("mods/workspace-chrome/archive.svg").size(14).flex_none().text_color(t.dim)))
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child("Archived"))
        .child(div().flex_none().text_size(TEXT.label).text_color(t.dim).child(String(n)))
        .child(svg("mods/workspace-chrome/chevron-right.svg").size(12).flex_none().text_color(t.dim)));
  }

  // The Archived view: back to the tasks, its heading and count, then the archived tasks, the
  // latest archived first (the search narrows them too). Capped at ROWS_SHOWN before "Show N more"
  // so opening Archived in All mode (hundreds of tasks) stays within QuickJS's render budget.
  archivedView(ps, q, t) {
    const note = (text) => div().px(8).py(8).text_size(TEXT.label).text_color(t.dim).child(text);
    const key = "flat:archived";
    const base = this.allSpaces ? ALL_ROWS_SHOWN : ROWS_SHOWN;
    const cap = this.pageLimits.get(key) ?? base;
    const cut = ps.length > cap ? ps.length - cap : 0;
    const shown = cut ? ps.slice(0, cap) : ps;
    const expanded = cap > base;
    return v_flex().flex_none().gap(1)
      .child(h_flex().h(30).pl(2).pr(8).gap(6).items_center().text_size(TEXT.label)
        .child(h_flex().id("task-archived-back").size(H.sm).flex_none().items_center().justify_center().rounded(RADIUS.control).cursor_pointer()
          .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Back to tasks")
          .on_click((_e, cx) => { this.archivedOpen = false; this.pageLimits.delete(key); cx.notify(); })
          .child(svg("mods/workspace-chrome/chevron-left.svg").size(14).flex_none()))
        .child(div().flex_1().min_w(0).truncate().font_medium().text_color(t.dim).child("Archived"))
        .child(div().flex_none().text_color(t.dim).child(ps.length ? String(ps.length) : "")))
      .children(shown.map((p) => this.row(p, t)))
      .when(cut > 0 || expanded, (el) => el.child(h_flex().id(`more-${key}`).h(28).pl(32).pr(8).items_center().rounded(RADIUS.card).cursor_pointer()
        .text_size(TEXT.label).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          if (cut > 0) this.pageLimits.set(key, cap + PAGE_STEP);
          else this.pageLimits.delete(key);
          cx.notify();
        })
        .child(cut > 0 ? `Show ${Math.min(cut, PAGE_STEP)} more (${cut} left)` : "Show less")))
      .when(!ps.length, (el) => el.child(note(q ? `No archived tasks match “${q}”.` : "No archived tasks. Done tasks come here on their own.")))
      .child(note("Archived tasks keep their chat and summary. Search finds them too."));
  }

  // The list's line when it shows nothing at all: how tasks come, unless there are some (all
  // archived, say).
  emptyLine(scopedLists = this.lists, activeSpaceKeys = []) {
    if (this.allSpaces && activeSpaceKeys.length) return scopedLists.some((l) => l.tasks.length) ? "Nothing to do." : "No tasks in the selected spaces.";
    if (!this.allSpaces) return scopedLists.some((l) => l.tasks.length) ? "Nothing to do." : "No tasks in this space.";
    return this.lists.some((l) => l.tasks.length) ? "Nothing to do." : "No tasks on any machine. Ask a Coordinator to plan some.";
  }

  // Folded headings ("<group key>"), remembered.
  shut(key, defaultShut = false) {
    return defaultShut ? !this.openKeys.has(key) : this.shutKeys.has(key);
  }
  fold(key, shut, defaultShut = false) {
    if (defaultShut) {
      if (shut) this.openKeys.delete(key); else this.openKeys.add(key);
      try { localStorage.setItem("unshut", JSON.stringify([...this.openKeys])); } catch {}
    } else {
      if (shut) this.shutKeys.add(key); else this.shutKeys.delete(key);
      try { localStorage.setItem("shut", JSON.stringify([...this.shutKeys])); } catch {}
    }
  }

  // A group: a heading that folds it (a chevron, its label and count; no icon: icons go on rows
  // only), then its rows. Done rows past the newest few wait behind "Show N more".
  // open (searching): every row shows, folded or not, and the heading is just a heading.
  // note: quiet after the label (by space across machines, the machine). machine: a machine's
  // heading (by machine, or over its spaces' groups: count, theirs), a step above the others: its
  // name brighter and larger, and a hairline over it but the first (Shepherdr's MachineHeading).
  group(key, label, rows, t, { hint, done = 0, open = false, note = null, machine = false, first = false, rule = false, count = rows.length, limit = ROWS_SHOWN, defaultShut = false } = {}) {
    const shut = !open && this.shut(key, defaultShut);
    // Keep groups bounded even during search (open only unfolds them) and page incrementally
    // via non-persisted pageLimits when a group is larger than limit so huge lists stay under 50ms.
    const baseCap = done > DONE_SHOWN ? Math.min(limit, rows.length - (done - DONE_SHOWN)) : limit;
    const cap = this.pageLimits.get(key) ?? (this.allDone.has(key) && rows.length <= ROWS_SHOWN * 2 ? rows.length : baseCap);
    const cut = rows.length > cap ? rows.length - cap : 0;
    const expanded = cap > baseCap;
    // Rows may be given as functions; never build rows when the group is folded shut.
    const shown = shut ? [] : (cut ? rows.slice(0, cap) : rows).map((r) => (typeof r === "function" ? r() : r));
    return v_flex().flex_none().gap(1)
      .when(machine && !first, (el) => el.mt(4).pt(6).border_t(1).border_color(t.border))
      .when(rule, (el) => el.mt(4).pt(6).border_t(1).border_color(SEPARATOR))
      // As Shepherdr's: the whole heading is the button; the chevron in the rows' icon column
      // (brighter on hover), the label small and dim, the count at the far right.
      .child(h_flex().id(`head-${key}`).h(30).px(8).gap(10).items_center().rounded(RADIUS.card).text_size(TEXT.label)
        .when(!open, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover))
          .on_hover((on, cx) => { this.hoverHead = on ? key : this.hoverHead === key ? null : this.hoverHead; cx.notify(); })
          .on_click((_e, cx) => { this.fold(key, !shut, defaultShut); cx.notify(); }))
        .child(h_flex().w(14).h(14).flex_none().items_center().justify_center()
          .child(svg(`mods/workspace-chrome/chevron-${shut ? "right" : "down"}.svg`).size(12).flex_none()
            .text_color(this.hoverHead === key ? t.foreground : t.dim)))
        .child(h_flex().id(`head-${key}-label`).flex_1().min_w(0).gap(4).items_center().when(Boolean(hint), (el) => el.tooltip(hint))
          .child(div().min_w(0).truncate().when(machine, (el) => el.text_size(TEXT.body).font_semibold().text_color(t.muted))
            .when(!machine, (el) => el.font_medium().text_color(t.dim)).child(label))
          .when(Boolean(note), (el) => el.child(div().flex_none().text_color(t.dim).child(`· ${note}`))))
        .child(div().flex_none().text_color(t.dim).child(count ? String(count) : "")))
      .when(!shut, (el) => el.children(shown)
        .when(cut > 0 || expanded, (el) => el.child(h_flex().id(`more-${key}`).h(28).pl(32).pr(8).items_center().rounded(RADIUS.card).cursor_pointer()
          .text_size(TEXT.label).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => {
            if (cut > 0) this.pageLimits.set(key, cap + PAGE_STEP);
            else { this.pageLimits.delete(key); this.allDone.delete(key); try { localStorage.setItem("alldone", JSON.stringify([...this.allDone])); } catch {} }
            cx.notify();
          })
          .child(cut > 0 ? (cut > PAGE_STEP ? `Show ${PAGE_STEP} more (${cut} left)` : `Show ${cut} more`) : "Show less"))));
  }

  // The circle of a To do row marks the task done (herdr-task done); the press stops here, so the row does not open.
  // The work runs in cx.spawn: a handler's own cx is gone after its first await, so the reload and the error
  // notice after the command would throw and the list would not change.
  doneButton(p, key, glyph) {
    return div().id(`done-${key}`).w(14).h(14).flex().items_center().justify_center().cursor_pointer()
      .tooltip("Mark done")
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); cx.spawn(async (cx) => this.complete(p, cx)); })
      .child(glyph);
  }

  async complete(p, cx) {
    const machine = p.list.machine ?? null, ref = refOf(p.list, p.task);
    try {
      await cli(machine, ["done", ref], p.list.folder);
      // Show the row as Done now; the read below confirms it.
      p.task.state = "done";
      p.task.done_at = new Date().toISOString();
      p.list._todoSeq = null;
      p.list._todoIndex = null;
      cx.notify();
    }
    catch (e) { this.error = `Couldn't complete ${ref}: ${e?.message ?? e}`; cx.notify(); }
    await this.load(cx, machine);
  }

  // A row's status mark: Shepherdr's task dot (dot.js); a Working row's pie shows its % done.
  glyph(p, w) {
    const prov = p.section === "working" ? providerOf(p.task) : null;
    const dot = taskDot(p.section, { pct: w?.done });
    return prov ? div().id(`prov-${taskKey(p.list, p.task)}`).tooltip(`Runs on ${prov.full}`).child(dot) : dot;
  }

  // An automation (herdr-task auto), by its name (no id), and on the right when it runs next
  // ("Didn't start" in red, the error on the title's hover). A click opens its last task.
  autoRow(list, a, placed, t, whereNames = null) {
    const f = this.activeFrame();
    let last = null;
    if (a.last_task) {
      const pre = `${list.prefix}-`;
      if (list._byId && String(a.last_task).startsWith(pre)) {
        const num = Number(String(a.last_task).slice(pre.length));
        last = list._byId.get(num) ?? list.tasks.find((x) => `${list.prefix}-${x.id}` === a.last_task) ?? null;
      } else {
        last = list.tasks.find((x) => `${list.prefix}-${x.id}` === a.last_task) ?? null;
      }
    }
    let placedByTask = f?.placedByTask;
    if (last && !placedByTask) {
      placedByTask = new Map(placed.map((q) => [q.task, q]));
      if (f) f.placedByTask = placedByTask;
    }
    const p = last && (placedByTask?.get(last) ?? this.place(list, last));
    const go = p ? this.target(p) : null;
    const err = a.last_error?.message;
    // Why it won't run as planned goes on the second line, as every reason does; when it runs next stays on the right.
    const sub = err ? "Didn't start" : a.paused ? "Paused" : null;
    const when = !err && !a.paused && a.next_run ? day(a.next_run) : null;
    return this.line(`auto-${list.machine ?? ""}:${list.folder}#${a.id}`, {
      go, why: err, glyph: svg("mods/tasks/repeat.svg").size(14).flex_none().text_color(err ? red() : t.dim),
      ref: null, title: a.title, dim: a.paused, sub, meta: when, where: this.whereOf(list.machine, placeName(list), whereNames),
    }, t);
  }

  // A "Needs you" item: which task (or agent) on its first line, and on the second why, in at
  // most 40 characters (inbox.js reasonOf: a standard reason or its own question, cut to fit).
  needRow(x, t) {
    // Where it is: its task list, space or folder (and its machine, when not this computer).
    const w = this.needWhere(x);
    const at = this.whereOf(w.machine, w.name, true);
    const v = (glyph, title, go, why, ref = x.ref, sub = reasonOf(x)) => this.line(`need-${x.key}`, { glyph, ref, title, go, why, where: at, sub }, t);
    // An agent's item: its task's title when it works on one, else its name.
    const who = (address) => this.taskTitle(address) ?? agentName(address);
    switch (x.kind) {
      case "ask": {
        const w = this.asks.get(x.id);
        const why = w?.reason ?? reasonOf(x);
        return v(needDot(), who(x.terminal), () => this.toCard(x), null, this.taskRef(x.terminal), x.held ? `On hold · ${why}` : why);
      }
      case "blocked": return v(needDot(), who(x.terminal), () => this.toWorker(x.terminal), null, this.taskRef(x.terminal));
      case "provider": return v(needDot(), who(x.terminal), () => this.toWorker(x.terminal), null, this.taskRef(x.terminal));
      // A task's own item: the task opens, as its row anywhere does.
      case "check": return v(needDot(), x.title ?? x.ref, () => this.openNeed(x), x.attention?.length > 40 ? x.attention : null);
      case "waiting":
      case "stopped": return v(needDot(), x.title ?? x.ref, () => this.openNeed(x));
      // An automation goes by its name, with no id.
      case "auto": return v(svg("mods/tasks/repeat.svg").size(14).flex_none().text_color(red()),
        x.title ?? x.ref, () => this.fold("automations", false), x.error?.message, null, x.error?.kind === "fire" ? "Didn't run" : "Didn't start its task");
    }
    return null;
  }

  // A task's Needs-you item (check, waiting, stopped): the task itself opens, as its row in any
  // group would; its list not read yet, its live agent's chat.
  openNeed(x) {
    const list = this.lists.find((l) => (l.machine ?? null) === (x.machine ?? null) && l.folder === x.folder);
    const task = list?.tasks.find((y) => refOf(list, y) === x.ref);
    const go = task ? this.target(this.place(list, task)) : null;
    if (go) go();
    else if (x.live?.[0]) this.toWorker(x.live[0], x);
  }

  // To an agent: a task's worker (a reviewer too) opens inside this panel (drill in); any other
  // agent (a Coordinator asking) goes to its chat (inbox.js).
  toWorker(address, x = null) {
    const k = terminals().find((y) => y.address === address);
    const m = machineOf(address);
    if (threads() && k?.labels?.["herdr.task"]) {
      const [slug, id] = k.labels["herdr.task"].split("#");
      const list = this.listOf(slug, m);
      const task = list?.tasks.find((y) => String(y.id) === id);
      return openThread({ terminal: address, task: x?.ref ?? this.taskRef(address), title: x?.title ?? task?.title ?? "",
        key: list ? { machine: m, folder: list.folder, slug, id: Number(id) } : null });
    }
    toAgent(address);
  }

  // A waiting card's agent, its chat scrolled to the card and lit (mods/chat: shared "chat.jumpreq").
  toCard(x) {
    setShared("chat.jumpreq", { terminal: x.terminal, ask: x.id, at: Date.now() });
    this.toWorker(x.terminal);
  }

  // The task an agent works on (its herdr.task label), as its id, when its list is loaded.
  taskRef(address) {
    const key = this.termOf(address)?.labels?.["herdr.task"];
    const [slug, id] = String(key ?? "").split("#");
    const list = key && this.listOf(slug, machineOf(address));
    if (list) return refOf(list, { id });
    // Another folder's task: its list's prefix (readPrefixes).
    const pre = key && id ? this.prefixes.get(`${machineOf(address) ?? ""} ${slug}`) : null;
    return pre ? `${pre}-${id}` : null;
  }

  // The prefix of each list an agent's task (its herdr.task label) is in, when that list isn't
  // loaded here (another folder's, without All): read once from its file, so its row has its id.
  readPrefixes(list, cx) {
    for (const it of list) {
      const key = it.terminal && this.termOf(it.terminal)?.labels?.["herdr.task"];
      const slug = String(key ?? "").split("#")[0];
      const m = machineOf(it.terminal), at = `${m ?? ""} ${slug}`;
      if (!slug || this.prefixes.has(at) || this.listOf(slug, m)) continue;
      this.prefixes.set(at, null);
      cx.spawn(async (cx) => {
        const text = await readTextFile(`${home()}/.herdr/tasks/${slug}.json`, { on: m }).catch(() => null);
        let d = null;
        try { d = JSON.parse(text || "null"); } catch {}
        if (d?.folder) { this.prefixes.set(at, d.prefix || autoPrefix(d.folder)); cx.notify(); }
      });
    }
  }

  // A machine's list, by its slug (the herdr.task label's first part).
  listOf(slug, machine) {
    if (slug == null) return null;
    const f = this.activeFrame();
    if (!f) return this.lists.find((l) => l.slug === slug && (l.machine ?? null) === (machine ?? null)) ?? null;
    return this.listIndex().bySlug.get(`${machine ?? "\x01"}\0${slug}`) ?? null;
  }

  // What a row says of where it is, on its right, as far as its group doesn't say it already
  // (this.names, set by render()): its machine (not this computer) and its space or folder.
  // override: true (a Needs you row) or explicit { machine, space }.
  whereOf(machine, name, override = null) {
    const n = override === true ? { machine: true, space: true } : override ?? this.names ?? { machine: true, space: true };
    return [n.machine ? machine : null, n.space ? name : null].filter(Boolean).join(" · ") || null;
  }

  // The title of the task an agent works on (its herdr.task label), when its list is loaded.
  taskTitle(address) {
    const key = this.termOf(address)?.labels?.["herdr.task"];
    const [slug, id] = String(key ?? "").split("#");
    const list = key ? this.listOf(slug, machineOf(address)) : null;
    if (!list) return null;
    const task = list._byId ? list._byId.get(Number(id)) : list.tasks.find((x) => String(x.id) === id);
    return task?.title || null;
  }

  // Reads what each ask asks, once (the hook's request file; the chat shows the same card).
  readAsks(list, cx) {
    for (const it of list) {
      if (it.kind !== "ask" || this.asks.has(it.id) || this.reading.has(it.id)) continue;
      this.reading.add(it.id);
      cx.spawn(async (cx) => {
        const text = it.machine && it.local
          ? (await exec("sh", ["-c", 'cat "${HERDR_APP_HOME:-$HOME/.config/herdr-app}/data/chat-asks/req/$1.json" 2>/dev/null; true', "x", it.local], { on: it.machine, timeout: 8000 }).catch(() => null))?.stdout ?? null
          : await readTextFile(`${ASKS()}/req/${it.id}.json`).catch(() => null);
        let req = null;
        try { req = JSON.parse(text ?? ""); } catch {}
        this.asks.set(it.id, req ? { ...words(req), reason: reqReason(req) } : null);
        this.reading.delete(it.id);
        cx.notify();
      });
    }
    for (const id of [...this.asks.keys()]) if (!list.some((x) => x.id === id)) this.asks.delete(id);
  }

  // Where a click on a task goes: always into it, inside this panel (drill in; never a tab, a
  // peek or the Coordinator's box). Its worker while one runs (the one asking first; a reviewer
  // alone too); else its last agent's conversation, read from that agent's own log, with Resume
  // (mods/chat); a task that never started says why it waits. Nowhere in a layout without the view.
  target(p) {
    const f = this.activeFrame();
    const has = f ? (f.threads ??= hasThread(this.frameLayout())) : hasThread(this.frameLayout());
    if (!has) return null;
    const { list, task } = p;
    const m = list.machine ?? null;
    const key = { machine: m, folder: list.folder, slug: list.slug, id: task.id };
    const open = (terminal, more = {}) => () => openThread({ terminal, task: refOf(list, task), title: task.title, key, prompt: String(task.prompt ?? ""), ...more });
    const worker = p.live.find((x) => x.role !== "reviewer" && x.status === "blocked") ?? p.live.find((x) => x.role !== "reviewer") ?? p.live[0];
    if (worker) return open(worker.address);
    const last = task.agents?.[task.agents.length - 1];
    if (last?.address) return open(m ? `${m}/${last.address}` : last.address, { log: last.log ? { path: last.log, kind: last.agent ?? null } : null });
    return () => openThread({ terminal: null, task: refOf(list, task), title: task.title, key, prompt: String(task.prompt ?? ""),
      note: p.section === "queued" ? capital(this.queueReason(list, task)) : "This task hasn't started." });
  }

  row(p, t, whereNames = null) {
    const { list, task, live, section } = p;
    const f = this.activeFrame();
    const shown = f ? (f.agents ??= new Map(agents().map((a) => [a.address, a]))) : new Map(agents().map((a) => [a.address, a]));
    const focused = live.some((a) => shown.get(a.address)?.focused);
    // The second line, as Shepherdr's: Working, what its agent says it's doing (herdr-task status),
    // its minutes left under the dot, or a provider retry's line while Herdr waits; Needs you,
    // why; Queued, what it waits for ("after HERD-3"); Merging, why it waits. Never on the right.
    const w = reportOf(task, section, live);
    const sub = this.statusLine(p, w);
    const left = leftOf(p, w);
    // Pin / Unpin in its right-click menu (not an archived task's: archived ones drop out of Pinned).
    const key = taskKey(list, task);
    return this.line(`task-${key}`, {
      go: this.target(p), glyph: section === "todo" ? this.doneButton(p, key, this.glyph(p, w)) : this.glyph(p, w), ref: refOf(list, task), title: task.title, sub, left,
      provider: section === "working" ? providerOf(task) : null,
      dim: section === "done", selected: focused, where: this.whereOf(list.machine, placeName(list), whereNames),
      action: section === "ready" ? this.acceptButton(p, t) : null,
      pin: this.shelved(p) ? null : { key, on: this.pins().has(key), place: section === "todo" ? this.todoPlace(list, task) : null,
        hold: task.state === "done" ? null : task.on_hold ? "unhold" : "hold" },
    }, t);
  }

  // A To do task's place in its list's To do order (core/tasks.js order, set by `herdr-task order`):
  // { at, of }, 1-based. Precomputed once per load() so All mode renders in O(1) per row.
  todoSeq(list) {
    if (list._todoSeq) return list._todoSeq;
    const f = this.activeFrame();
    const cache = f ? (f.todoSeq ??= new Map()) : new Map();
    if (!cache.has(list)) cache.set(list, (list._active ?? list.tasks).filter((x) => x.state === "todo" && !x.archived).map((x) => ({ task: x })).sort(order("todo")).map((x) => x.task));
    return cache.get(list);
  }

  todoPlace(list, task) {
    if (list._todoIndex) {
      const i = list._todoIndex.get(task);
      return i === undefined ? null : { at: i + 1, of: list._todoSeq.length };
    }
    const seq = this.todoSeq(list), i = seq.indexOf(task);
    return i < 0 ? null : { at: i + 1, of: seq.length };
  }

  // Drag to reorder (To do rows). this.drag = { key, list, row, side }: the row being dragged, its
  // list, and the row boundary the pointer is over (row's key and "top" or "bottom"), or null.
  // Rows of the same list only. Release commits through moveTask; Escape or release off a row cancels.
  dragStart(key, cx) {
    this.drag = { key, list: key.slice(0, key.lastIndexOf("#")), row: null, side: null };
    this.listFocus.focus();
    cx.notify();
  }

  dragOver(pin, e, cx) {
    const d = this.drag;
    if (!d) return;
    const side = e.local_position.y > e.bounds.height / 2 ? "bottom" : "top";
    if (d.row === pin.key && d.side === side) return;
    d.row = pin.key; d.side = side;
    cx.notify();
  }

  dragEnd(commit, cx) {
    const d = this.drag;
    this.drag = null;
    cx.notify();
    if (!commit || !d?.row) return;
    const hash = d.key.lastIndexOf("#"), colon = d.key.indexOf(":");
    const machine = d.key.slice(0, colon) || null, folder = d.key.slice(colon + 1, hash);
    const list = this.lists.find((l) => (l.machine ?? null) === machine && l.folder === folder);
    if (!list) return;
    const seq = this.todoSeq(list).map((x) => taskKey(list, x));
    const from = seq.indexOf(d.key), over = seq.indexOf(d.row);
    if (from < 0 || over < 0) return;
    // Insert before this index in the list with every row in place, then close the gap the drag left.
    const gap = over + (d.side === "bottom" ? 1 : 0);
    const to = gap > from ? gap - 1 : gap;
    if (to === from) return;
    cx.spawn(async (cx) => this.moveTask(d.key, to + 1, cx));
  }

  // A pick of Move to top / up / down / bottom in a row's menu (shared "tasks.orderreq", from
  // mods/tasks-menu) runs `herdr-task order` on the machine that holds the list, then reads it again.
  async moveTask(key, how, cx) {
    const hash = key.lastIndexOf("#"), colon = key.indexOf(":");
    const machine = key.slice(0, colon) || null, folder = key.slice(colon + 1, hash), id = Number(key.slice(hash + 1));
    const list = this.lists.find((l) => (l.machine ?? null) === machine && l.folder === folder);
    const task = list?.tasks.find((x) => x.id === id);
    if (!task) return;
    const i = this.todoSeq(list).indexOf(task);
    const to = typeof how === "number" ? [String(how)] : how === "move-top" ? ["--first"] : how === "move-bottom" ? ["--last"] : [String(how === "move-up" ? i : i + 2)];
    try { await cli(machine, ["order", refOf(list, task), ...to], folder); }
    catch (e) { this.error = `Couldn't move ${refOf(list, task)}: ${e?.message ?? e}`; cx.notify(); }
    await this.load(cx, machine);
  }

  // Hold / Take off hold: runs `herdr-task hold|unhold` on the machine that holds the list, then reads it again.
  async holdTask(key, on, cx) {
    const hash = key.lastIndexOf("#"), colon = key.indexOf(":");
    const machine = key.slice(0, colon) || null, folder = key.slice(colon + 1, hash), id = Number(key.slice(hash + 1));
    const list = this.lists.find((l) => (l.machine ?? null) === machine && l.folder === folder);
    const task = list?.tasks.find((x) => x.id === id);
    if (!task) return;
    try { await cli(machine, [on ? "hold" : "unhold", refOf(list, task)], folder); }
    catch (e) { this.error = `Couldn't ${on ? "hold" : "take off hold"} ${refOf(list, task)}: ${e?.message ?? e}`; cx.notify(); }
    await this.load(cx, machine);
  }

  // The person's pinned tasks (shared "tasks.pinned": task keys), once a render.
  pins() {
    const f = this.activeFrame();
    if (!f) return new Set(pinnedKeys());
    return (f.pins ??= new Set(pinnedKeys()));
  }

  // A pinned task that's archived or deleted drops out, once its list is read (a list not read yet,
  // on a machine out of reach or caught mid-write, keeps its pins). Checked against all loaded lists
  // so toggling All off or narrowing by space never drops pins in other spaces.
  prunePins(cx) {
    const pins = pinnedKeys();
    if (!pins.length) return;
    const have = new Set();
    const read = new Set();
    const liveByTask = this.liveMap();
    for (const l of this.lists) {
      read.add(listKey(l));
      for (const task of (l._active ?? l.tasks)) {
        if (!this.shelved({ list: l, task })) have.add(taskKey(l, task));
      }
      if (l._archivedById?.size) {
        const prefixKey = `${l.machine ?? ""}\0${l.slug}#`;
        for (const [mk, arr] of liveByTask) {
          if (!mk.startsWith(prefixKey)) continue;
          if (!arr.some((a) => a.status === "working" || a.status === "blocked")) continue;
          const task = l._archivedById.get(mk.slice(prefixKey.length));
          if (task) have.add(taskKey(l, task));
        }
      }
    }
    const gone = new Set(pins.filter((k) => !have.has(k) && read.has(k.slice(0, k.lastIndexOf("#")))));
    if (gone.size) cx.timer.after(0, () => setShared(PINS, pinnedKeys().filter((k) => !gone.has(k))));
  }

  // The row's right-click menu (mods/tasks-menu): Pin / Unpin, at the pointer. Rows show no pin of
  // their own: a pinned task sits in the Pinned group.
  rowMenu(pin) {
    // Pin, then the Move items a To do task gets (core/menus.js taskMenu: two when it is at the
    // top or bottom of two or more, else four).
    const pl = pin.place, moves = pl && pl.of > 1 ? (pl.at > 1 ? 2 : 0) + (pl.at < pl.of ? 2 : 0) : 0;
    openOverlay({ mod: "tasks-menu", kind: "popup", at: "pointer", width: 160, height: 8 + 32 * (1 + moves + (pin.hold ? 1 : 0)), props: { menu: "row", key: pin.key, on: pin.on, place: pl, hold: pin.hold } });
  }

  // Ready = "looks done, your call": Accept is the person's one action here, one solid 20 button
  // (ui.js). It merges first when there is something to merge (herdr-task accept follows the merge
  // settings), else it's done. "Accepting…" while the Accept card's accept runs (shared
  // "tasks.accepting", accepting()).
  acceptButton(p, _t) {
    const f = this.activeFrame();
    const map = f ? (f.accepting ??= shared("tasks.accepting") ?? {}) : (shared("tasks.accepting") ?? {});
    const key = `${p.list.machine ?? ""}:${p.list.folder}:${refOf(p.list, p.task)}`;
    const busy = accepting(key, map, f?.at);
    return button(`accept-${key}`, busy ? "Accepting…" : "Accept", { kind: "primary", size: "xs", disabled: busy, onClick: () => this.accept(p) });
  }

  // Accept shows what you approve first: the Accept card (mods/accept-card) runs herdr-task
  // accept from its own Accept; the list reads the change as it reads any.
  accept(p, _cx) {
    openOverlay({ mod: "accept-card", kind: "dialog", modal: true, width: 640, height: 640,
      props: { ref: refOf(p.list, p.task), folder: p.list.folder, machine: p.list.machine ?? null, title: p.task.title } });
  }

  // One row (as Shepherdr's): the glyph, the dim id in its fixed column, then the title, which owns
  // the first line: cut only at the row's edge, never the id. Anything else goes on a second line
  // that starts where the title does: why it needs you or what its agent does (at most 40
  // characters, cut at a word), then at its end the folder (with All) and the button (Accept, the
  // compact 20 one, centred on that line, so the row stays as tall as any other and the title keeps
  // the whole first line). A row with nothing to say under its title is one line, its folder dim at the right.
  // The row has no hover hint: the title has one when it's likely cut (then the whole title) or
  // the row can only name an error (`why`, its message); the second line, when it was cut.
  // `left`: the minutes left, small under the glyph in the working color. `meta`: a short note at
  // the first line's end (an automation's next run). `pin`: { key, on, place }: Pin / Unpin, and Move for To do, in the row's right-click menu.
  line(id, { go, why, glyph, ref, title, sub, left, provider, dim, selected, meta, metaColor, where, action, pin }, t) {
    const idCol = this.idWidth > 1 && Boolean(ref);
    const two = Boolean(sub) || Boolean(action) || (idCol && Boolean(provider));
    const tip = [this.titleCut(title, { meta }) ? title : null, why].filter(Boolean).join(" · ");
    const place = () => div().flex_shrink_1().min_w(0).truncate().text_size(TEXT.label).text_color(t.dim).child(where);
    // The folder gives way first (its strong shrink weight; a direct child of the line, so no
    // wrapper's minimum width holds it): the title is cut only once the folder is gone (the end
    // note, `meta`, stays whole), so a title is never cut while the folder shows.
    const first = h_flex().min_w(0).gap(8).items_center()
      .when(idCol, (el) => el.child(div().flex_none().w(this.idWidth).font_family(ID_FONT).text_size(ID_SIZE).text_color(t.dim).child(ref)))
      .child(div().id(`${id}-title`).flex_auto().min_w(64).truncate().text_color(dim ? t.muted : t.foreground).when(Boolean(tip), (el) => el.tooltip(tip)).child(title))
      .when(Boolean(meta), (el) => el.child(div().flex_none().pl(4).text_size(TEXT.id).text_color(metaColor ?? t.dim).child(meta)))
      .when(!two && Boolean(where), (el) => el.child((this.allSpaces ? place().flex_none().max_w(130) : place().flex_shrink(1000)).when(!meta, (el) => el.pl(4))));
    // To do rows get a grip at the left edge. While one is dragged, rows of its list follow the pointer and
    // show a thin line at the boundary it is over.
    const drag = this.drag, canDrag = Boolean(pin?.place) && pin.place.of > 1;
    const sameList = Boolean(drag && canDrag && pin.key.slice(0, pin.key.lastIndexOf("#")) === drag.list);
    const mark = sameList && drag.row === pin.key && drag.key !== pin.key ? drag.side : null;
    const row = h_flex().id(id).relative().flex_none().pl(18).pr(8).gap(10).rounded(RADIUS.card)
      .when(Boolean(selected), (el) => el.bg(t.selected))
      .when(Boolean(drag && drag.key === pin?.key), (el) => el.opacity(0.45))
      .when(sameList, (el) => el.on_mouse_move((e, cx) => this.dragOver(pin, e, cx)))
      .when(canDrag, (el) => el.child(div().id(`${id}-grip`).absolute().left(0).top(0).bottom(0).w(14).flex().items_center().justify_center().cursor_grab()
        .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.dragStart(pin.key, cx); })
        .child(svg("mods/tasks/grip.svg").size(10).flex_none().text_color(t.dim))))
      .when(mark === "top", (el) => el.child(div().absolute().left(18).right(8).top(-1).h(2).rounded(1).bg(t.foreground)))
      .when(mark === "bottom", (el) => el.child(div().absolute().left(18).right(8).bottom(-1).h(2).rounded(1).bg(t.foreground)))
      .when(Boolean(pin), (el) => el.on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.rowMenu(pin); }))
      .when(Boolean(go), (el) => el.cursor_pointer().hover((s) => s.bg(selected ? t.selected : t.hover)).on_click((_e, cx) => { go(); cx.notify(); }));
    if (!two) return row.h(32).items_center()
      .child(h_flex().w(14).h(14).flex_none().items_center().justify_center().child(glyph))
      .child(first.flex_1());
    // Every second line is at most 40 characters (herdr-task cuts an agent's own; this catches the
    // derived ones: a long queue, a check's message), the whole of it on hover.
    const said = sub ? capital(sub) : null;
    const shown = said ? fit(said) : null;
    // The status line keeps its words: the folder takes only the room left after it (none on a
    // narrow panel), and the button never gives way. The button (20) overflows the 16 line evenly.
    // A working row's provider logo sits under its task number, in the provider's colour; its name is the hover.
    const second = h_flex().h(16).gap(8).items_center().when(idCol && !provider, (el) => el.pl(this.idWidth + 8))
      .when(idCol && Boolean(provider), (el) => el.child(div().id(`${id}-logo`).flex_none().w(this.idWidth).h(16).flex().items_center().tooltip(`Runs on ${provider.full}`)
        .child(svg(`mods/tasks/core/logos/${provider.logo}.svg`).size(12).flex_none().text_color(provider.color))))
      .when(Boolean(shown), (el) => el.child(div().id(`${id}-sub`).flex_shrink_1().min_w(0).truncate().text_size(TEXT.label).text_color(t.muted)
        .when(shown !== said, (el) => el.tooltip(said)).child(shown)))
      .when(this.allSpaces, (el) => el.child(div().flex_1().min_w(4)).when(Boolean(where), (r) => r.child(place().flex_none().max_w(130))))
      .when(!this.allSpaces, (el) => el.child(h_flex().flex_1().min_w(0).justify_end().when(Boolean(where), (r) => r.child(place()))))
      .when(Boolean(action), (el) => el.child(action));
    return row.py(6).items_start()
      // The glyph sits level with the title; the minutes level with the second line.
      .child(v_flex().w(14).flex_none().items_center()
        .child(h_flex().w(14).h(18).items_center().justify_center().child(glyph))
        .when(Boolean(left), (el) => el.child(div().h(16).mt(2).flex().items_center().flex_none().font_family(ID_FONT).text_size(TEXT.id)
          .font_semibold().text_color(amber()).child(left))))
      .child(v_flex().flex_1().min_w(0).gap(2).child(first.h(18)).child(second));
  }

  // Whether a row's title is likely cut: the panel's width less the row's fixed parts (border,
  // list and row padding, glyph, id column, and its end note; a folder gives way first), about 7px
  // a character.
  titleCut(title, { meta }) {
    const est = (s) => String(s).length * 7;
    let room = (this.width ?? 360) - 2 - 12 - 16 - 24 - (this.idWidth > 1 ? this.idWidth + 8 : 0);
    if (meta) room -= est(meta) + 12;
    return est(title) > room;
  }
}

const searchKey = (t) => h_flex().h(18).px(5).mr(3).flex_none().items_center().rounded(4).border_1().border_color(t.border)
  .font_family(ID_FONT).text_size(TEXT.id).text_color(t.dim).child("F");

// Esc in a search field (key context `context`) clears it: the "<context>_clear" action.
const boundSearch = new Set();
function bindSearchKeys(cx, context) {
  if (boundSearch.has(context)) return;
  boundSearch.add(context);
  try { cx.bind_keys([{ keystroke: "escape", action: `${context}_clear`, context: `${context} > Input` }]); } catch {}
}

const tilde = (p, h) => (h && (p === h || p.startsWith(h + "/")) ? `~${p.slice(h.length)}` : p);

// An agent's name: the one it was given (hc --name), else its program's.
function agentName(address) {
  const k = terminals().find((x) => x.address === address);
  return k?.name || k?.program?.name || address;
}

// Task threads: a click drills into the task inside this panel (the layout's "tasks" stack: this
// list is "tasks-list", the task "tasks-thread", mods/chat/panel.js), never a side chat. Only
// where the shown layout has that view. Shared "tasks.thread" = { terminal (its agent, live or its
// last one; null: never started), task (its id), title, key ({ machine, folder, slug, id }), log
// ({ path, kind }: an ended agent's own log), note (why one never started waits), at }.
const hasThread = (n) => Boolean(n && typeof n === "object") && (n.id === "tasks-thread" || (n.children ?? []).some(hasThread));
const threads = () => hasThread(layout());
function openThread({ terminal = null, task = null, title = null, key = null, log = null, note = null, prompt }) {
  setShared("tasks.thread", { terminal, task, title, key, log, note, ...(prompt === undefined ? {} : { prompt }), at: Date.now() });
  run("layout.select", { stack: "tasks", child: "tasks-thread" });
}

// The Accept card's accept under way (shared "tasks.accepting" = { "<machine>:<folder>:<ref>": at },
// mods/accept-card): its row says "Accepting…". One older than 10 minutes was left by a quit.
function accepting(key, map = shared("tasks.accepting"), now = Date.now()) {
  const at = map?.[key];
  return typeof at === "number" && now - at < 600000;
}

// Needs you's mark, whatever is needed: Shepherdr's red dot. What is needed shows in the row's words only.
const needDot = () => taskDot("needs");

// What a task's agent last said (core/tasks.js reportOf), with the progress its own terminal reports.
export function reportOf(task, section, live = []) {
  return report(task, section, ownProgress(live.map((a) => a.address)));
}
