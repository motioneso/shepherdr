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
// stops at a NUL, so not that). Run with exec("sh", ["-c", READ_LISTS], { on }).
export const READ_LISTS = 'cd "$HOME/.herdr/tasks" 2>/dev/null || exit 0; for f in *.json .*.json; do [ -f "$f" ] && printf "%s\\n" "$f" && cat "$f" && printf "\\n@@herdr-task-list@@\\n"; done; true';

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
export class ListsStore {
  constructor(exec) {
    this.exec = exec;
    this.byMachine = new Map(); // "" or a machine's name -> its lists, as built
    this.raw = new Map();       // the same -> what was read last, to skip unchanged reads
    this.reads = new Map();     // machines being read now -> whether to read again after
  }

  // Forget a machine and its lists.
  drop(machine) {
    this.byMachine.delete(machine);
    this.raw.delete(machine);
  }

  // Reads one machine (null: this computer). Resolves { again, error, changed }: again when a
  // request came during the read, error when the read failed, changed when the lists did.
  async load(machine, build) {
    const k = machine ?? "";
    if (this.reads.has(k)) { this.reads.set(k, true); return { busy: true }; }
    this.reads.set(k, false);
    let text, error = null, again = false;
    try { text = (await this.exec("sh", ["-c", READ_LISTS], { on: machine ?? undefined })).stdout; }
    catch (e) { error = e?.message ?? String(e); }
    finally {
      again = this.reads.get(k);
      this.reads.delete(k);
    }
    if (error !== null) return { again, error, changed: false };
    if (this.raw.get(k) === text) return { again, error: null, changed: false };
    this.raw.set(k, text);
    this.byMachine.set(k, taskLists(text).map(build));
    return { again, error: null, changed: true };
  }
}
