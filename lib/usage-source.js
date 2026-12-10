// Where the plan-usage feed comes from: this computer's own, else the first connected machine that
// writes one (a Mac reads the server's). llm-pick runs on the same machine as the feed, because its
// ranking reads that feed. Read-only: nothing here writes the feed or changes the picker.
import { exec, readTextFile, home, machines } from "herdr";
import { FEED_PATH, parseFeed, parsePicks } from "./core/usage.js";

// Prefers PATH's llm-pick, else the panel checkout's. --all is the unlogged form.
const PICK = 'command -v llm-pick >/dev/null 2>&1 && exec llm-pick --json --all || exec "$HOME/llm-usage-panel/bin/llm-pick" --json --all';

// The machine that last had a feed: tried first next time, so a Mac doesn't walk every machine.
let lastOn;

async function remoteFeed(on) {
  const r = await exec("sh", ["-c", `cat "$HOME/${FEED_PATH}"`], { on, timeout: 10000 }).catch(() => null);
  return r && r.code === 0 ? r.stdout : null;
}

function candidates() {
  const others = machines().filter((m) => m.name && !m.temporary && m.layout !== "unavailable").map((m) => m.name);
  return lastOn ? [lastOn, ...others.filter((n) => n !== lastOn)] : others;
}

// -> { on, feed } where on is null for this computer, else the machine's name.
// With no feed anywhere, on is null and the feed is "missing".
export async function loadFeed(now = Date.now()) {
  const local = await readTextFile(`${home()}/${FEED_PATH}`).catch(() => null);
  if (local != null) {
    lastOn = null;
    return { on: null, feed: parseFeed(local, now) };
  }
  for (const on of candidates()) {
    const text = await remoteFeed(on);
    if (text != null) {
      lastOn = on;
      return { on, feed: parseFeed(text, now) };
    }
  }
  return { on: null, feed: parseFeed(null, now) };
}

// llm-pick's ranking on the machine that has the feed. With the feed over 15 minutes old, llm-pick reads
// every plan directly and rewrites the feed, so run it on the person's say-so or while the feed is fresh.
// -> parsePicks' shape; ok is false on failure.
export async function loadPicks(on) {
  const r = await exec("sh", ["-c", PICK], { ...(on ? { on } : {}), timeout: 20000 }).catch(() => null);
  return r && r.code === 0 ? parsePicks(r.stdout) : parsePicks("");
}
