// Every folder's task list in a machine's ~/.herdr/tasks, as the Tasks and Jump panels read them.
// Shared core: the source is core/tasklists.js (the window's mods, the service and the web app all use it);
// bin/sync-shared copies it into each mod in lib/COPIES. Edit core/tasklists.js, never a copy, then run bin/sync-shared.
//
// The rule (herdr-task's is_task_list in mods/tasks/bin/herdr_task/store.py; keep them equal): a
// file there is a task list only when it's a JSON object with a string "folder" and a list
// "tasks". Everything else (herdr-task's own .news.json, .seen.json, .newslog.json, ...; some are
// lists) is skipped. A folder under a hidden one has a dot slug (~/.config/x: .config-x.json), so
// file names can't tell them apart.

// Prints each file's name on a line, then the file, then a line of its own between files (output
// stops at a NUL, so not that), then END on a line. A read without END was cut short (timeout, a
// line that dropped, the output cap): it is never taken for the lists. Run with
// exec("sh", ["-c", READ_LISTS], { on }).
export const END = "@@herdr-task-end@@";
export const READ_LISTS = `cd "$HOME/.herdr/tasks" 2>/dev/null || { printf "%s\\n" ${END}; exit 0; }; for f in *.json .*.json; do [ -f "$f" ] && printf "%s\\n" "$f" && cat "$f" && printf "\\n@@herdr-task-list@@\\n"; done; printf "%s\\n" ${END}`;

// Whether a read printed to the end (its last line is END; trailing blank space is ignored).
export const listsComplete = (text) => typeof text === "string" && text.trimEnd().endsWith(END);

export const isTaskList = (d) => !!d && typeof d === "object" && !Array.isArray(d) && typeof d.folder === "string" && Array.isArray(d.tasks);

// READ_LISTS's output -> [{ slug, ...list }], task lists only.
export function taskLists(stdout) {
  const out = [];
  for (const x of (stdout ?? "").split("\n@@herdr-task-list@@\n")) {
    if (!x.trim()) continue;
    const nl = x.indexOf("\n");
    let d = null;
    try { d = JSON.parse(x.slice(nl + 1)); } catch {}
    const slug = x.slice(0, nl).replace(/\.json$/, "");
    if (slug && isTaskList(d)) out.push({ slug, ...d });
  }
  return out;
}

// One machine's lists at a time, read through exec (herdr's exec(program, args, { on })) and kept
// per machine ("" is this computer). Holds no view code: the panel passes how to build a list.
// A read still running after staleMs is given up on: the next request starts a fresh one, and the
// old one's answer, if it ever comes, is dropped.
export class ListsStore {
  constructor(exec, { now = Date.now, staleMs = 90000 } = {}) {
    this.exec = exec;
    this.now = now;
    this.staleMs = staleMs;
    this.byMachine = new Map(); // "" or a machine's name -> its lists, as built
    this.raw = new Map();       // the same -> what was read last, to skip unchanged reads
    this.reads = new Map();     // machines being read now -> { at, again, id }
    this.seq = 0;
  }

  // Forget a machine and its lists.
  drop(machine) {
    this.byMachine.delete(machine);
    this.raw.delete(machine);
    // A read in flight for it is then out of date: its answer is dropped.
    this.reads.delete(machine);
  }

  // Reads one machine (null: this computer). Resolves { again, error, changed }: again when a
  // request came during the read, error when the read failed or was cut short (the machine keeps
  // its last lists), changed when the lists did. { busy: true } when a read is already running.
  async load(machine, build) {
    const k = machine ?? "";
    const live = this.reads.get(k);
    if (live && this.now() - live.at < this.staleMs) { live.again = true; return { busy: true }; }
    const mine = { at: this.now(), again: false, id: ++this.seq };
    this.reads.set(k, mine);
    let text, error = null;
    try { text = (await this.exec("sh", ["-c", READ_LISTS], { on: machine ?? undefined })).stdout; }
    catch (e) { error = e?.message ?? String(e); }
    // A newer read took over while this one hung: its answer stands.
    if (this.reads.get(k) !== mine) return { busy: true };
    this.reads.delete(k);
    const again = mine.again;
    if (error === null && !listsComplete(text)) error = "the read was cut short";
    if (error !== null) return { again, error, changed: false };
    if (this.raw.get(k) === text) return { again, error: null, changed: false };
    this.byMachine.set(k, taskLists(text).map(build));
    this.raw.set(k, text);
    return { again, error: null, changed: true };
  }
}
