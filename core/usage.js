// Plan usage and the model picker, as plain data for the window and the web app.
// Reads two outputs of ~/llm-usage-panel and never re-reads a provider:
//   - the usage feed (FEED_PATH under home), written by the usage window every few minutes;
//   - `llm-pick --json --all`, the picker's ranking for every task type.
// Pace, reset and window choice follow the usage window (usage_panel/model.py codexbar_pace, window.py, text.py),
// so a card here says what the usage window says.
// Stale or missing data is marked as such and never turns into 0%.
// Shared core: the source is core/usage.js; bin/sync-shared copies it into the mods in lib/COPIES.

export const FEED_PATH = ".local/state/llm-usage-panel/usage.json";
export const PICK_BIN = "llm-usage-panel/bin/llm-pick";

// The usage window rewrites the feed every few minutes; llm-pick treats an older one as gone (feed.py read_feed).
export const FEED_STALE_SECS = 900;
// A row the usage window could not refresh keeps its last reading and says how old it is (window.py: >= 60 s).
export const ROW_STALE_SECS = 60;

const WEEK = 604800;
const FIVE_HOURS = 18000;
const ON_TRACK_BAND = 2.0;
const FIVE_HOUR_WARN = 80;
const FIVE_HOUR_FRESH = 1800;

// CodexBar's colours by the feed's provider_id (usage_panel/colors.py), and the logo in core/logos/.
export const USAGE_PROVIDERS = {
  claude: { short: "Claude", color: "#cc7c5e", logo: "claude" },
  codex: { short: "Codex", color: "#49a3b0", logo: "codex" },
  antigravity: { short: "Gemini", color: "#60ba7e", logo: "antigravity" },
  opencodego: { short: "Go", color: "#3b82f6", logo: "opencode" },
  muse: { short: "Muse", color: "#0668e1", logo: "muse" },
  kimi: { short: "Kimi", color: "#fe603c", logo: "kimi" },
  openrouter: { short: "OpenRouter", color: "#6467f2", logo: null },
};
const UNKNOWN = { color: "#8a8f98", logo: null };

// Pace colours (usage_panel/colors.py), by tone.
export const TONES = { reserve: "#3dc77a", on: "#5ca3fa", deficit: "#f05252", spent: "#f05252", stale: "#eb8f38", muted: null, plain: null };

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const time = (v) => {
  if (typeof v !== "string" || !v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// "2d 4h", "3h 5m", "12m", "now" (model.py _format_eta).
export function formatEta(secs) {
  const mins = Math.max(0, Math.round(secs / 60));
  if (mins <= 0) return "now";
  const d = Math.floor(mins / 1440), h = Math.floor((mins % 1440) / 60), m = mins % 60;
  if (d) return h ? `${d}d ${h}h` : `${d}d`;
  if (h) return m ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

// The countdown in whole minutes, floored (text.py format_countdown_short).
function countdown(secs) {
  const mins = Math.floor(secs / 60);
  const d = Math.floor(mins / 1440), h = Math.floor((mins % 1440) / 60), m = mins % 60;
  if (d) return h ? `${d}d ${h}h` : `${d}d`;
  if (h) return m ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

// "9:41 AM" today, else "Dec 12, 10:00 AM", in this machine's time zone (text.py format_absolute_reset).
function clock(t, now) {
  const at = new Date(t), today = new Date(now);
  const hm = at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  if (at.toDateString() === today.toDateString()) return hm;
  return `${at.toLocaleDateString("en-US", { month: "short" })} ${at.getDate()}, ${hm}`;
}

// "3:32 PM" today, else "Dec 21"; "" when unknown or past.
function resetDay(resetAt, now) {
  const t = time(resetAt);
  if (t === null || t <= now) return "";
  const at = new Date(t);
  if (at.toDateString() === new Date(now).toDateString()) return at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  return `${at.toLocaleDateString("en-US", { month: "short" })} ${at.getDate()}`;
}

// "Resets in 2d 10h · Dec 12, 10:00 AM" (text.py format_reset, style "both"); "" when unknown or past.
export function formatReset(resetAt, now) {
  const t = typeof resetAt === "number" ? resetAt : time(resetAt);
  if (t === null || t <= now) return "";
  return `Resets in ${countdown((t - now) / 1000)} · ${clock(t, now)}`;
}

// "Updated 3m ago" (text.py format_updated).
export function formatAge(secs) {
  const s = Math.max(0, Math.floor(secs));
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

// CodexBar's pace for one window (model.py codexbar_pace): how far ahead of an even spend it is, and when it runs
// out. null when it can't be judged (no reset, outside the window, a fresh five-hour window).
export function pace(win, now) {
  const used = num(win?.used_pct), secs = num(win?.window_secs), reset = time(win?.reset_at);
  if (used === null || !secs || secs <= 0 || reset === null) return null;
  const session = secs === FIVE_HOURS;
  const remaining = (reset - now) / 1000;
  if (remaining <= 0 || remaining > secs) return null;
  const elapsed = clamp(secs - remaining, 0, secs);
  const expected = clamp((elapsed / secs) * 100, 0, 100);
  const actual = clamp(used, 0, 100);
  if (elapsed === 0 && actual > 0) return null;
  if (session && (expected < 3 || actual >= 100)) return null;

  const delta = actual - expected, abs = Math.abs(delta);
  let stage;
  if (abs <= ON_TRACK_BAND) stage = "on_track";
  else if (abs <= 6) stage = delta >= 0 ? "slightly_ahead" : "slightly_behind";
  else if (abs <= 12) stage = delta >= 0 ? "ahead" : "behind";
  else stage = delta >= 0 ? "far_ahead" : "far_behind";

  const projected = elapsed > 0 ? (actual * remaining) / elapsed : 0;
  const room = 100 - actual;
  const speed = room > 0 && projected > 0 ? room / projected : null;
  let eta = null, lasts = false;
  if (actual >= 100) eta = 0;
  else if (elapsed > 0 && actual > 0) {
    const c = room / (actual / elapsed);
    if (c >= remaining) lasts = true;
    else eta = c;
  } else if (elapsed > 0 && actual === 0) lasts = true;

  const r = Math.round(abs);
  const left = stage === "on_track" || r === 0 ? "On pace" : delta > 0 ? `${r}% in deficit` : `${r}% in reserve`;
  let right = "";
  if (lasts) right = !session && delta < -15 && speed !== null && speed >= 1.5 ? "Lasts until reset · 1.5× headroom" : "Lasts until reset";
  else if (eta !== null) {
    const d = formatEta(eta);
    right = session ? (d === "now" ? "Projected empty now" : `Projected empty in ${d}`) : d === "now" ? "Runs out now" : `Runs out in ${d}`;
  }
  const tone = stage === "on_track" ? "on" : delta > 0 ? "deficit" : "reserve";
  return { stage, tone, delta, expected, actual, left, right };
}

// The stretch of a bar past its pace tick, drawn red while the window is in deficit: { from, to } in percent, else null.
export function overshoot(used, p) {
  if (used === null || !p || p.tone !== "deficit") return null;
  const to = clamp(used, 0, 100);
  return to > p.expected ? { from: p.expected, to } : null;
}

function windowsOf(raw) {
  return Array.isArray(raw)
    ? raw.filter((w) => w && typeof w === "object").map((w) => ({
      label: String(w.label ?? ""), used_pct: num(w.used_pct), window_secs: num(w.window_secs),
      reset_at: typeof w.reset_at === "string" ? w.reset_at : null, group: String(w.group ?? ""),
    }))
    : [];
}

// The bars a card draws, and notes for idle side pools (window.py _row_windows, Overview).
function shownWindows(row) {
  if (row.windows.length) {
    const shown = [], idle = [];
    for (const w of row.windows) {
      if (w.group && w.group !== "Gemini" && w.used_pct === 0 && w.reset_at === null) {
        if (!idle.includes(w.group)) idle.push(w.group);
        continue;
      }
      shown.push(w);
    }
    if (!shown.length) return { shown: row.windows.slice(0, 2), notes: [] };
    return { shown, notes: idle.map((g) => `${g}: 0% used`) };
  }
  if ((row.kind === "pace" || row.kind === "usage") && row.used_pct !== null) {
    return { shown: [{ label: "Weekly", used_pct: row.used_pct, window_secs: row.window_secs, reset_at: row.reset_at, group: "" }], notes: [] };
  }
  return { shown: [], notes: [] };
}

// The window a card's headline speaks for (window.py _primary_window).
function primaryWindow(row) {
  const ws = row.windows;
  if (ws.length) return ws.find((w) => w.window_secs === WEEK && w.used_pct === row.used_pct) ?? ws.find((w) => w.window_secs === WEEK) ?? ws[ws.length - 1];
  if ((row.kind === "pace" || row.kind === "usage") && row.used_pct !== null) {
    return { label: "Weekly", used_pct: row.used_pct, window_secs: row.window_secs, reset_at: row.reset_at, group: "" };
  }
  return null;
}

// The window the compact strip shows (window.py headline_window): Gemini's tightest usable pool, else the primary.
function headlineWindow(row) {
  if (row.provider_id === "antigravity" && row.windows.length) {
    // The plan's own pool: a Google AI Pro row speaks for Gemini, never for the Claude & GPT pool.
    const own = row.windows.filter((w) => w.group === "Gemini");
    const windows = own.length ? own : row.windows;
    const usable = windows.filter((w) => w.used_pct !== null && w.used_pct < 100);
    const pool = usable.length ? usable : windows;
    return pool.reduce((a, b) => ((b.used_pct ?? -1) > (a.used_pct ?? -1) || ((b.used_pct ?? -1) === (a.used_pct ?? -1) && b.window_secs === WEEK && a.window_secs !== WEEK) ? b : a));
  }
  return primaryWindow(row);
}

// A window spent to its limit blocks its pool until it resets. A plan is one pool, except Gemini's, one per model
// group (idle ones included): the plan is used up once every pool has a spent window. Returns the window whose
// reset frees the plan first (each pool's last-resetting spent window, then the earliest of those), or null.
function spentWindow(row, shown) {
  if (row.kind !== "pace" && row.kind !== "usage") return null;
  const ws = row.windows.length ? row.windows : shown;
  const pool = (w) => (row.provider_id === "antigravity" ? w.group : "");
  const at = (w) => time(w.reset_at) ?? Infinity;
  const blocked = new Map();
  for (const w of ws) {
    if (w.used_pct === null || w.used_pct < 100) continue;
    const b = blocked.get(pool(w));
    if (!b || at(w) > at(b)) blocked.set(pool(w), w);
  }
  if (!blocked.size || blocked.size !== new Set(ws.map(pool)).size) return null;
  return [...blocked.values()].reduce((a, b) => (at(b) < at(a) ? b : a));
}

// "Monthly limit used up · resets Dec 21"
function spentText(w, now) {
  const when = resetDay(w.reset_at, now);
  return `${w.label ? `${w.label} limit` : "Limit"} used up${when ? ` · resets ${when}` : ""}`;
}

// "2 reset credits (exp Dec 12)" and the like (text.py format_credits).
function credits(c) {
  if (!c || typeof c !== "object") return "";
  const parts = [];
  const rc = c.reset_credits_count;
  if (Number.isInteger(rc) && rc > 0) {
    const noun = rc === 1 ? "reset credit" : "reset credits";
    const exp = time(c.reset_credits_expires_at);
    parts.push(exp !== null ? `${rc} ${noun} (exp ${new Date(exp).toLocaleDateString("en-US", { month: "short" })} ${new Date(exp).getDate()})` : `${rc} ${noun}`);
  }
  if (c.unlimited) parts.push("Unlimited credits");
  else if (c.has_credits && num(c.balance) !== null) parts.push(`Credits: ${c.balance}`);
  if (num(c.extra_used_usd) !== null) {
    parts.push(num(c.extra_limit_usd) !== null ? `Extra: $${c.extra_used_usd.toFixed(2)} / $${c.extra_limit_usd.toFixed(2)}` : `Extra: $${c.extra_used_usd.toFixed(2)}`);
  }
  return parts.join(" · ");
}

const pctText = (v) => (v === null ? "no reading" : `${Math.round(clamp(v, 0, 100))}%`);

// One provider's card. feedAge: seconds since the usage window last wrote the feed.
function cardOf(raw, now, feedAge) {
  const row = {
    name: String(raw.name ?? "Unknown"), kind: String(raw.kind ?? "nodata"), provider_id: String(raw.provider_id ?? ""),
    plan_label: String(raw.plan_label ?? ""), used_pct: num(raw.used_pct), window_secs: num(raw.window_secs),
    reset_at: typeof raw.reset_at === "string" ? raw.reset_at : null, detail: String(raw.detail ?? ""),
    amount: typeof raw.amount === "string" ? raw.amount : null, reason: typeof raw.reason === "string" ? raw.reason : null,
    stale_secs: num(raw.stale_secs) ?? 0, five_hour_pct: num(raw.five_hour_pct), taken_at: time(raw.taken_at),
    windows: windowsOf(raw.windows), credits: raw.credits,
  };
  const prov = USAGE_PROVIDERS[row.provider_id] ?? UNKNOWN;
  // The antigravity plan that only has the Claude & GPT pool is not Gemini, whatever it shares a provider id with.
  const claudePool = row.provider_id === "antigravity" && row.windows.length > 0 && row.windows.every((w) => w.group === "Claude & GPT");
  // How old this card's numbers are: the row's own lag, plus however long the feed itself has gone unwritten.
  const age = Math.max(row.stale_secs + feedAge, row.taken_at !== null ? (now - row.taken_at) / 1000 : 0);
  const stale = row.kind !== "nodata" && (row.stale_secs >= ROW_STALE_SECS || feedAge > FEED_STALE_SECS);
  const { shown, notes } = shownWindows(row);
  const primary = primaryWindow(row);
  // A spent window outranks every other reading: the plan's other windows lose their pace (their "Lasts until
  // reset" would be wrong), its headline and chip say it is used up.
  const spent = row.kind === "nodata" ? null : spentWindow(row, shown);

  const windows = shown.map((w) => {
    const p = stale || (spent && w.used_pct < 100) ? null : pace(w, now);
    const isPrimary = w.window_secs === WEEK || shown.length === 1;
    return {
      label: w.label, used: w.used_pct, pct: pctText(w.used_pct), reset: formatReset(w.reset_at, now),
      primary: isPrimary, full: w.used_pct !== null && w.used_pct >= 98, pace: p, expected: p ? p.expected : null,
      over: overshoot(w.used_pct, p),
    };
  });

  let status = { text: "", tone: "plain" };
  if (row.kind === "nodata") status = { text: row.reason || "no data", tone: "muted" };
  else if (row.kind === "balance" || row.kind === "spend") status = { text: row.amount ?? "", tone: "plain", bold: true };
  else if (primary) {
    const p = stale ? null : pace(primary, now);
    status = p ? { text: p.left, tone: p.tone } : { text: primary.used_pct === null ? "no reading" : `${pctText(primary.used_pct)} used`, tone: "plain" };
  } else status = { text: "no reading", tone: "muted" };
  if (spent) status = { text: spentText(spent, now), tone: "spent" };
  if (stale) status = { text: `Stale · ${formatAge(age).replace(" ago", " old")}`, tone: "stale", was: status.text };

  const footer = [];
  if (!stale && row.five_hour_pct !== null && row.five_hour_pct >= FIVE_HOUR_WARN && age <= FIVE_HOUR_FRESH) {
    footer.push({ text: `5h ${Math.round(row.five_hour_pct)}% used, nearly full`, warn: true });
  }
  const cr = credits(row.credits);
  if (cr) footer.push({ text: cr });
  if ((row.kind === "balance" || row.kind === "spend") && row.detail) footer.push({ text: row.detail });
  for (const n of notes) footer.push({ text: n });

  const head = headlineWindow(row);
  let chip;
  if (row.kind === "balance") chip = { text: (row.amount ?? "").replace(/ left$/, ""), used: null };
  else if (row.kind === "spend") chip = { text: (row.detail || row.amount || "").replace(/ left$/, ""), used: null };
  else if (spent) chip = { text: "used up", used: 100, tone: "spent", expected: null, over: null };
  else if (head) {
    const hp = stale ? null : pace(head, now);
    chip = { text: pctText(head.used_pct), used: head.used_pct, tone: hp ? hp.tone : "plain", expected: hp ? hp.expected : null,
      over: overshoot(head.used_pct, hp) };
  } else chip = null;

  return {
    name: row.name, kind: row.kind, provider: row.provider_id, short: claudePool ? "agy Claude" : prov.short ?? row.name, color: prov.color, logo: prov.logo,
    plan: row.plan_label && !row.name.toLowerCase().includes(row.plan_label.toLowerCase()) ? row.plan_label : "",
    hidden: raw.hidden === true, stale, age, status, windows, footer, chip: row.kind === "nodata" ? null : chip, updated: row.taken_at,
  };
}

// Card order (model.py order): judged plans most in reserve first, then the rest, money, then no data.
function group(card) {
  if (card.kind === "nodata") return 4;
  if (card.kind === "balance" || card.kind === "spend") return 3;
  return card.status.tone === "reserve" || card.status.tone === "on" || card.status.tone === "deficit" ? 1 : 2;
}

// The feed file's text (null when it isn't there) -> what to show.
//   state: "fresh" | "stale" (the usage window stopped writing) | "missing" (no file) | "broken" (can't read it).
//   cards: one per provider, already ordered; empty when missing or broken.
export function parseFeed(text, now = Date.now()) {
  if (text === null || text === undefined || text === "") return { state: "missing", cards: [], writtenAt: null, age: null };
  let raw;
  try { raw = JSON.parse(text); } catch { return { state: "broken", cards: [], writtenAt: null, age: null }; }
  const written = time(raw?.written_at);
  if (!raw || typeof raw !== "object" || written === null || !Array.isArray(raw.rows)) {
    return { state: "broken", cards: [], writtenAt: null, age: null };
  }
  const age = Math.max(0, (now - written) / 1000);
  // Rows the usage window marked hidden stay in the feed for the model picker and never get a card. The one
  // exception is the Claude & GPT pool: its windows ride along inside the Gemini card's detail (never its chip).
  const rows = raw.rows.filter((r) => r && typeof r === "object");
  const cards = rows.filter((r) => r.hidden !== true).map((r) => cardOf(r, now, age));
  const gemini = cards.find((c) => c.provider === "antigravity" && c.short !== "agy Claude");
  if (gemini && gemini.kind !== "nodata" && !gemini.windows.some((w) => w.label.startsWith("Claude & GPT"))) {
    for (const r of rows) {
      if (r.hidden !== true) continue;
      const pool = cardOf(r, now, age);
      if (pool.provider !== "antigravity" || pool.short !== "agy Claude") continue;
      // A stale pool (or a stale Gemini card) shows no pace, and the window dims on its own.
      const old = pool.stale || gemini.stale;
      for (const w of pool.windows) {
        gemini.windows.push({ ...w, label: w.label.replace(/^Claude & GPT · /, ""), pool: "Claude & GPT", primary: false,
          ...(old ? { pace: null, expected: null, over: null, stale: true } : {}) });
      }
    }
  }
  const byGap = (c) => (c.windows.find((w) => w.primary)?.pace?.delta ?? 0);
  cards.sort((a, b) => group(a) - group(b) || byGap(a) - byGap(b) || a.name.localeCompare(b.name));
  return { state: age > FEED_STALE_SECS ? "stale" : "fresh", cards, writtenAt: written, age };
}

// One line for the whole feed: "Updated 3m ago", or why there is nothing to trust.
export function feedLine(feed, where = "") {
  const on = where ? ` on ${where}` : "";
  if (feed.state === "missing") return `No usage data${on}: the usage window isn't writing its feed`;
  if (feed.state === "broken") return `The usage feed${on} can't be read`;
  if (feed.state === "stale") return `Stale: the usage window${on} last wrote ${formatAge(feed.age)}`;
  return `Updated ${formatAge(feed.age)}${on}`;
}

// `llm-pick --json --all` -> per task type, the ranked models and the ones left out (with why), in the picker's order.
//   { ok, source, tasks: [{ task, top, ranked: [{model, plan, status, reason, hint, effort}], leftOut: [{model, plan, reason}] }] }
// leftOut is empty when this llm-pick doesn't report it.
export function parsePicks(text) {
  let raw;
  try { raw = JSON.parse(text); } catch { return { ok: false, source: null, tasks: [] }; }
  if (!raw || typeof raw !== "object" || !raw.tasks || typeof raw.tasks !== "object") return { ok: false, source: null, tasks: [] };
  const order = Array.isArray(raw.order) ? raw.order.filter((t) => typeof t === "string" && t in raw.tasks) : Object.keys(raw.tasks);
  const entry = (e) => ({
    model: String(e?.model ?? ""), plan: String(e?.plan ?? ""), status: String(e?.status ?? ""), reason: String(e?.reason ?? ""),
    hint: String(e?.hint ?? ""), effort: String(e?.effort ?? ""),
  });
  const tasks = order.map((task) => {
    const v = raw.tasks[task];
    const ranked = (Array.isArray(v) ? v : Array.isArray(v?.entries) ? v.entries : []).filter((e) => e && typeof e === "object").map(entry).filter((e) => e.model);
    const left = Array.isArray(v?.left_out) ? v.left_out : Array.isArray(raw.left_out?.[task]) ? raw.left_out[task] : [];
    const leftOut = left.filter((e) => e && typeof e === "object").map((e) => ({ model: String(e.model ?? ""), plan: String(e.plan ?? ""), reason: String(e.reason ?? "") })).filter((e) => e.model);
    return { task, top: ranked[0] ?? null, ranked, leftOut };
  });
  return { ok: true, source: typeof raw.source === "string" ? raw.source : null, tasks };
}

// What the picker's source means for trust: "feed" is the usage window's live feed, anything else is a direct read.
export function picksLine(picks) {
  if (!picks.ok) return "The model picker didn't answer";
  return picks.source === "feed" ? "From the live usage feed" : "The usage feed was old, so the picker read the plans directly";
}
