// How the service reads a machine's task lists without flooding the core link.
// Reading this machine's folder goes straight to disk; another machine's goes through the core, one read at a time.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { END } from "../core/tasklists.js";

/** This machine's ~/.herdr/tasks as READ_LISTS prints it (name, file, separator line), without a core command. */
export async function localListsOutput(dir: string): Promise<string> {
  let names: string[] = [];
  try { names = (await readdir(dir)).filter((f) => f.endsWith(".json")); } catch { return `${END}\n`; }
  // the shell's order: *.json first, then .*.json
  names.sort((a, b) => Number(a.startsWith(".")) - Number(b.startsWith(".")) || (a < b ? -1 : a > b ? 1 : 0));
  let out = "";
  for (const f of names) {
    try { out += `${f}\n${await readFile(join(dir, f), "utf8")}\n@@herdr-task-list@@\n`; } catch {}
  }
  return `${out}${END}\n`;
}

/** Runs `read` for a key; a request that comes while it runs waits for one more run after it, so no more than one read
 *  per key is ever in flight and the last change is always seen. */
export function singleFlight<K>(read: (key: K) => Promise<void>): (key: K) => Promise<void> {
  const state = new Map<K, { running: Promise<void>; again: boolean }>();
  return (key) => {
    const s = state.get(key);
    if (s) { s.again = true; return s.running; }
    const entry = { again: false, running: Promise.resolve() };
    entry.running = (async () => {
      try {
        do { entry.again = false; await read(key).catch(() => {}); } while (entry.again);
      } finally { state.delete(key); }
    })();
    state.set(key, entry);
    return entry.running;
  };
}
