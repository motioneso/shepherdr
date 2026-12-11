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
export const READ_LISTS = `cd "$HOME/.herdr/tasks" 2>/dev/null || { printf "%s\\n" ${END}; exit 0; }; for f in *.json .*.json; do [ -f "$f" ] && printf "%s\\n" "$f" && cat -- "$f" && printf "\\n@@herdr-task-list@@\\n"; done; printf "%s\\n" ${END}`;

// Lists every *.json and .*.json in ~/.herdr/tasks as "<size> <mtime> <inode> <name>", ending
// with END. Works on both GNU stat (-c) and BSD/macOS stat (-f), with a wc -c fallback.
export const LIST_FILES = `cd "$HOME/.herdr/tasks" 2>/dev/null || { printf "%s\\n" ${END}; exit 0; }; for f in *.json .*.json; do [ -f "$f" ] || continue; m=$(stat -c '%s %Y %i' -- "$f" 2>/dev/null || stat -f '%z %m %i' -- "$f" 2>/dev/null) || m="$(wc -c < "$f" | tr -d ' ') 0 0"; printf "%s %s\\n" "$m" "$f"; done; printf "%s\\n" ${END}`;

// Reads only the named files (passed as positional args "$@") in READ_LISTS's format, ending with END.
export const READ_FILES = `cd "$HOME/.herdr/tasks" 2>/dev/null || { printf "%s\\n" ${END}; exit 0; }; for f in "$@"; do [ -f "$f" ] && printf "%s\\n" "$f" && cat -- "$f" && printf "\\n@@herdr-task-list@@\\n"; done; printf "%s\\n" ${END}`;

// Send complete UTF-8 characters. The remote Python (already required by herdr-task)
// finds a safe byte boundary so the desktop receives text directly. Multi-megabyte
// byte-by-byte decoding can exhaust a QuickJS callback's execution budget.
export const READ_CHUNK = `cd "$HOME/.herdr/tasks" || exit 1
python3 - "$@" <<'PYTHON'
import codecs, os, sys
name, offset, limit = sys.argv[1:]
offset = int(offset)
try:
    f = open(name, "rb")
except FileNotFoundError:
    print("MISSING")
else:
    with f:
        st = os.fstat(f.fileno())
        f.seek(offset)
        data = f.read(max(4, int(limit)))
        decoder = codecs.getincrementaldecoder("utf-8")("replace")
        text = decoder.decode(data, final=f.tell() >= st.st_size)
        consumed = len(data) - len(decoder.getstate()[0])
        print(st.st_size, int(st.st_mtime), st.st_ino, offset + consumed)
        sys.stdout.flush()
        sys.stdout.buffer.write(text.encode("utf-8"))
        sys.stdout.buffer.flush()
print("\\n${END}")
PYTHON`;

// Remote exec wraps stdout in base64. Both request sizes leave headroom below 8 MiB.
export const BATCH_BYTES = 2 * 1024 * 1024;
export const CHUNK_BYTES = 1536 * 1024;
const MAX_BATCH_FILES = 200;

// Whether a read printed to the end (its last line is END; trailing blank space is ignored).
export const listsComplete = (text) => typeof text === "string" && text.trimEnd().endsWith(END);

export const isTaskList = (d) => !!d && typeof d === "object" && !Array.isArray(d) && typeof d.folder === "string" && Array.isArray(d.tasks);

// READ_LISTS / READ_FILES output -> [{ slug, ...list }], task lists only.
export function taskLists(stdout) {
  const out = [];
  for (const x of (stdout ?? "").split("\n@@herdr-task-list@@\n")) {
    if (!x.trim()) continue;
    const nl = x.indexOf("\n");
    if (nl < 0) continue;
    let d = null;
    try { d = JSON.parse(x.slice(nl + 1)); } catch {}
    const slug = x.slice(0, nl).replace(/\.json$/, "");
    if (slug && isTaskList(d)) out.push({ slug, ...d });
  }
  return out;
}

function stripEnd(stdout) {
  const trimmed = (stdout ?? "").trimEnd();
  return trimmed.endsWith(END) ? trimmed.slice(0, trimmed.length - END.length) : trimmed;
}

// Parses LIST_FILES output (after listsComplete) -> [{ name, size, sig }].
function parseListing(stdout) {
  const out = [];
  for (const line of stripEnd(stdout).split("\n")) {
    if (!line) continue;
    const m = line.match(/^(\d+) (\d+) (\d+) (.+)$/);
    if (!m) continue;
    out.push({ size: Number(m[1]), sig: `${m[1]}:${m[2]}:${m[3]}`, name: m[4] });
  }
  return out;
}

// Parses READ_FILES output into Map<filename, { slug, ...list } | null>.
function parseBatch(stdout) {
  const out = new Map();
  for (const x of stripEnd(stdout).split("\n@@herdr-task-list@@\n")) {
    if (!x.trim()) continue;
    const nl = x.indexOf("\n");
    if (nl < 0) continue;
    const name = x.slice(0, nl);
    const slug = name.replace(/\.json$/, "");
    let d = null;
    try { d = JSON.parse(x.slice(nl + 1)); } catch {}
    out.set(name, slug && isTaskList(d) ? { slug, ...d } : null);
  }
  return out;
}

// Packs small files into batches whose total byte size (including per-file framing) stays <= batchBytes
// and whose argument count stays <= MAX_BATCH_FILES.
function packBatches(entries, batchBytes) {
  const batches = [];
  let cur = [], curBytes = 0;
  for (const e of entries) {
    const cost = e.size + e.name.length + 32;
    if (cur.length && (curBytes + cost > batchBytes || cur.length >= MAX_BATCH_FILES)) {
      batches.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(e);
    curBytes += cost;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

// One machine's lists at a time, read through exec (herdr's exec(program, args, { on })) and kept
// per machine ("" is this computer). Holds no view code: the panel passes how to build a list.
// Lists are fetched incrementally by file metadata and batched/chunked so no single exec ever
// exceeds Herdr's 8 MiB output cap. A read still running after staleMs without progress is given up
// on: the next request starts a fresh one, and the old one's answer, if it ever comes, is dropped.
export class ListsStore {
  constructor(exec, { now = Date.now, staleMs = 90000, batchBytes = BATCH_BYTES, chunkBytes = CHUNK_BYTES } = {}) {
    this.exec = exec;
    this.now = now;
    this.staleMs = staleMs;
    this.batchBytes = batchBytes;
    this.chunkBytes = chunkBytes;
    this.byMachine = new Map(); // "" or a machine's name -> its lists, as built
    this.files = new Map();     // the same -> Map<filename, { sig, built }>
    this.reads = new Map();     // machines being read now -> { at, again, id }
    this.seq = 0;
  }

  // Forget a machine and its lists.
  drop(machine) {
    this.byMachine.delete(machine);
    this.files.delete(machine);
    // A read in flight for it is then out of date: its answer is dropped.
    this.reads.delete(machine);
  }

  async _run(args, machine, mine) {
    const r = await this.exec("sh", args, { on: machine ?? undefined });
    if (r?.code === 127 && args[1] === READ_CHUNK) throw new Error("python3 is required to read large task lists");
    const text = r?.stdout;
    if (!listsComplete(text)) throw new Error("the read was cut short");
    if (mine) mine.at = this.now();
    return text;
  }

  async _readChunked(entry, k, mine, machine) {
    const parts = [];
    let offset = 0;
    while (offset < entry.size) {
      if (this.reads.get(k) !== mine) return { cancelled: true };
      const text = await this._run(["-c", READ_CHUNK, "tasks", entry.name, String(offset), String(this.chunkBytes)], machine, mine);
      if (this.reads.get(k) !== mine) return { cancelled: true };
      const body = stripEnd(text);
      const nl = body.indexOf("\n");
      const header = body.slice(0, nl);
      if (header === "MISSING") return { vanished: true };
      const m = header.match(/^(\d+) (\d+) (\d+) (\d+)$/);
      if (!m || m.slice(1, 4).join(":") !== entry.sig) throw new Error("file changed during read");
      const next = Number(m[4]);
      if (next <= offset || next > entry.size || !body.endsWith("\n")) throw new Error("the read was cut short");
      parts.push(body.slice(nl + 1, -1));
      offset = next;
    }
    const raw = parts.join("");
    if (!raw.trim()) return { parsed: null };
    let d = null;
    try { d = JSON.parse(raw); } catch {}
    const slug = entry.name.replace(/\.json$/, "");
    return { parsed: slug && isTaskList(d) ? { slug, ...d } : null };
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
    const prevFiles = this.files.get(k) ?? new Map();
    let error = null;
    let changed = false;
    let nextFiles = null;
    let nextLists = null;
    try {
      const listingText = await this._run(["-c", LIST_FILES], machine, mine);
      if (this.reads.get(k) !== mine) return { busy: true };
      const entries = parseListing(listingText);
      const seen = new Set(entries.map((e) => e.name));
      const toRead = entries.filter((e) => prevFiles.get(e.name)?.sig !== e.sig);
      const removed = [...prevFiles.keys()].some((name) => !seen.has(name));

      if (!toRead.length && !removed && this.byMachine.has(k)) {
        changed = false;
      } else {
        const fetched = new Map();
        const small = toRead.filter((e) => e.size <= this.batchBytes);
        const large = toRead.filter((e) => e.size > this.batchBytes);

        for (const batch of packBatches(small, this.batchBytes)) {
          if (this.reads.get(k) !== mine) return { busy: true };
          const text = await this._run(["-c", READ_FILES, "tasks", ...batch.map((e) => e.name)], machine, mine);
          if (this.reads.get(k) !== mine) return { busy: true };
          for (const [name, parsed] of parseBatch(text)) fetched.set(name, parsed);
        }

        const failed = new Set();
        let fileError;
        for (const entry of large) {
          if (this.reads.get(k) !== mine) return { busy: true };
          try {
            const res = await this._readChunked(entry, k, mine, machine);
            if (res.cancelled) return { busy: true };
            if (!res.vanished) fetched.set(entry.name, res.parsed);
          } catch (e) {
            failed.add(entry.name);
            fileError = e;
          }
        }
        if (this.reads.get(k) !== mine) return { busy: true };
        if (failed.size && !fetched.size && !removed) throw fileError;

        nextFiles = new Map();
        nextLists = [];
        for (const e of entries) {
          let file = prevFiles.get(e.name);
          if (fetched.has(e.name)) {
            const parsed = fetched.get(e.name);
            file = { sig: e.sig, built: parsed ? build(parsed) : null };
          } else if (!failed.has(e.name) && file?.sig !== e.sig) {
            continue; // Disappeared after the directory listing.
          }
          // A failed file keeps its last complete version and is retried next poll.
          if (!file) continue;
          nextFiles.set(e.name, file);
          if (file.built) nextLists.push(file.built);
        }
        changed = true;
      }
    } catch (e) {
      error = e?.message ?? String(e);
    }
    // A newer read took over while this one hung: its answer stands.
    if (this.reads.get(k) !== mine) return { busy: true };
    this.reads.delete(k);
    const again = mine.again;
    if (error !== null) return { again, error, changed: false };
    if (!changed) return { again, error: null, changed: false };
    this.files.set(k, nextFiles);
    this.byMachine.set(k, nextLists);
    return { again, error: null, changed: true };
  }
}
