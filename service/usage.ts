// Plan usage for the web app, read as the window's Plan usage reads it (lib/usage-source.js): the usage window's feed
// here, else on the first linked machine that has one, and llm-pick on that same machine. Raw text out; the page words
// it with core/usage.js. Read-only.
import { FEED_PATH } from "../core/usage.js";

const FEED = `cat "$HOME/${FEED_PATH}"`;
const PICK = 'command -v llm-pick >/dev/null 2>&1 && exec llm-pick --json --all || exec "$HOME/llm-usage-panel/bin/llm-pick" --json --all';

export type Run = (argv: string[], on: string | null, timeout: number) => Promise<{ code: number; stdout: string }>;

/** { on: the machine with the feed (null: here or none), feed: its text or null, picks: llm-pick's JSON or null } */
export async function planUsage(run: Run, machines: string[], withPicks: boolean) {
  for (const on of [null, ...machines]) {
    const r = await run(["sh", "-c", FEED], on, 10).catch(() => null);
    if (r?.code !== 0) continue;
    const p = withPicks ? await run(["sh", "-c", PICK], on, 30).catch(() => null) : null;
    return { ok: true, on, feed: r.stdout, picks: p?.code === 0 ? p.stdout : null };
  }
  return { ok: true, on: null, feed: null, picks: null };
}
