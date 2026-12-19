import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { FEED_STALE_SECS, TONES, feedLine, formatAge, formatEta, overshoot, pace, parseFeed, parsePicks, picksLine } from "./usage.js";

const NOW = Date.parse("2026-12-10T07:00:00Z");
const iso = (secsFromNow) => new Date(NOW + secsFromNow * 1000).toISOString();
const WEEK = 604800;

function row(over = {}) {
  return {
    name: "Claude Max", kind: "pace", taken_at: iso(-30), used_pct: 76, window_secs: WEEK, reset_at: iso(211260),
    detail: "", amount: null, reason: null, stale_secs: 0, five_hour_pct: null, provider_id: "claude", plan_label: "Max",
    windows: [{ label: "Weekly", used_pct: 76, window_secs: WEEK, reset_at: iso(211260), group: "" }], credits: null, ...over,
  };
}
const feed = (rows, writtenAgo = 30) => JSON.stringify({ written_at: iso(-writtenAgo), rows });
const one = (r, ago) => parseFeed(feed([r], ago), NOW).cards[0];

describe("pace matches the usage window", () => {
  const golden = JSON.parse(readFileSync(new URL("./usage.cases.json", import.meta.url), "utf8"));
  const now = Date.parse(golden.now);
  for (const c of golden.cases) {
    test(`${c.used}% of ${c.window_secs}s, reset ${c.reset_at}`, () => {
      const p = pace({ used_pct: c.used, window_secs: c.window_secs, reset_at: c.reset_at }, now);
      if (c.pace === null) return expect(p).toBeNull();
      expect(p.stage).toBe(c.pace.stage);
      expect(p.left).toBe(c.pace.left);
      expect(p.right).toBe(c.pace.right);
      expect(p.expected).toBeCloseTo(c.pace.expected, 6);
    });
  }
});

describe("the feed", () => {
  test("no file is missing, never a 0% card", () => {
    for (const text of [null, undefined, ""]) {
      const f = parseFeed(text, NOW);
      expect(f.state).toBe("missing");
      expect(f.cards).toEqual([]);
    }
    expect(feedLine(parseFeed(null, NOW), "xbmx-1")).toBe("No usage data on xbmx-1: the usage window isn't writing its feed");
  });

  test("a file that can't be read is broken", () => {
    expect(parseFeed("{not json", NOW).state).toBe("broken");
    expect(parseFeed(JSON.stringify({ rows: [] }), NOW).state).toBe("broken");
    expect(parseFeed(JSON.stringify({ written_at: "yesterday", rows: [] }), NOW).state).toBe("broken");
    expect(parseFeed(JSON.stringify({ written_at: iso(0), rows: "x" }), NOW).state).toBe("broken");
  });

  test("a fresh card shows its share, pace and reset like the usage window", () => {
    const f = parseFeed(feed([row()]), NOW);
    expect(f.state).toBe("fresh");
    expect(feedLine(f)).toBe("Updated just now");
    const c = f.cards[0];
    expect(c.stale).toBe(false);
    expect(c.color).toBe("#cc7c5e");
    expect(c.status).toEqual({ text: "11% in deficit", tone: "deficit" });
    expect(c.windows[0].pct).toBe("76%");
    expect(c.windows[0].pace.right).toMatch(/^Runs out in /);
    expect(c.windows[0].reset).toMatch(/^Resets in 2d 10h · /);
    expect(c.chip).toMatchObject({ text: "76%", used: 76, tone: "deficit" });
  });

  test("a real 0% stays 0%, a missing reading never becomes 0%", () => {
    const zero = one(row({ used_pct: 0, windows: [{ label: "Weekly", used_pct: 0, window_secs: WEEK, reset_at: iso(319260), group: "" }] }));
    expect(zero.windows[0].pct).toBe("0%");
    expect(zero.chip.text).toBe("0%");
    const none = one(row({ used_pct: null, windows: [{ label: "Weekly", used_pct: null, window_secs: WEEK, reset_at: iso(1000), group: "" }] }));
    expect(none.windows[0].pct).toBe("no reading");
    expect(none.windows[0].used).toBeNull();
    expect(none.chip.text).toBe("no reading");
    expect(none.status.text).not.toMatch(/0%/);
  });

  test("a row the usage window couldn't refresh is stale: last share kept, no pace", () => {
    const c = one(row({ stale_secs: 1320 }));
    expect(c.stale).toBe(true);
    expect(c.status.tone).toBe("stale");
    expect(c.status.text).toBe("Stale · 22m old");
    expect(c.status.was).toBe("76% used");
    expect(c.windows[0].pct).toBe("76%");
    expect(c.windows[0].pace).toBeNull();
    expect(c.chip.tone).toBe("plain");
  });

  test("a feed the usage window stopped writing makes every card stale", () => {
    const f = parseFeed(feed([row(), row({ name: "Kimi", kind: "spend", provider_id: "kimi", windows: [], used_pct: null, amount: "$0.00 this month", detail: "$13.09 left" })], FEED_STALE_SECS + 60), NOW);
    expect(f.state).toBe("stale");
    expect(f.cards.every((c) => c.stale)).toBe(true);
    expect(feedLine(f)).toBe("Stale: the usage window last wrote 16m ago");
  });

  test("no-data and money rows", () => {
    const f = parseFeed(feed([
      row({ name: "Meta Muse", kind: "nodata", provider_id: "", windows: [], used_pct: null, reason: "muse not installed" }),
      row({ name: "Kimi", kind: "spend", provider_id: "kimi", windows: [], used_pct: null, amount: "$0.00 this month", detail: "$13.09 left", plan_label: "API" }),
      row({ name: "OpenRouter", kind: "balance", provider_id: "openrouter", windows: [], used_pct: null, amount: "$2.81 left" }),
      row(),
    ]), NOW);
    expect(f.cards.map((c) => c.name)).toEqual(["Claude Max", "Kimi", "OpenRouter", "Meta Muse"]);
    const [, kimi, or, muse] = f.cards;
    expect(muse.status).toEqual({ text: "muse not installed", tone: "muted" });
    expect(muse.chip).toBeNull();
    expect(muse.stale).toBe(false);
    expect(kimi.status.text).toBe("$0.00 this month");
    expect(kimi.chip.text).toBe("$13.09");
    expect(kimi.footer.map((x) => x.text)).toEqual(["$13.09 left"]);
    expect(or.chip.text).toBe("$2.81");
  });

  test("Gemini's idle side pools fold into a note, its chip shows the tightest usable pool", () => {
    const c = one(row({
      name: "Google AI Pro", provider_id: "antigravity", plan_label: "AI Pro", used_pct: 77, windows: [
        { label: "Gemini · Weekly", used_pct: 77, window_secs: WEEK, reset_at: iso(225180), group: "Gemini" },
        { label: "Gemini · 5h", used_pct: 1, window_secs: 18000, reset_at: iso(16000), group: "Gemini" },
        { label: "Claude & GPT · Weekly", used_pct: 0, window_secs: WEEK, reset_at: null, group: "Claude & GPT" },
        { label: "Claude & GPT · 5h", used_pct: 0, window_secs: 18000, reset_at: null, group: "Claude & GPT" },
      ],
    }));
    expect(c.windows.map((w) => w.label)).toEqual(["Gemini · Weekly", "Gemini · 5h"]);
    expect(c.footer.map((x) => x.text)).toEqual(["Claude & GPT: 0% used"]);
    expect(c.chip.text).toBe("77%");
    expect(c.plan).toBe("");
  });

  test("a window in deficit marks the stretch from its pace tick to its reading, for the red overshoot", () => {
    const c = one(row());
    const tick = c.windows[0].expected;
    expect(tick).toBeCloseTo(65.1, 1);
    expect(c.windows[0].over).toEqual({ from: tick, to: 76 });
    expect(c.chip.over).toEqual({ from: tick, to: 76 });

    const win = (used) => ({ windows: [{ label: "Weekly", used_pct: used, window_secs: WEEK, reset_at: iso(211260), group: "" }], used_pct: used });
    expect(one(row(win(20))).windows[0].over).toBeNull();
    expect(one(row(win(65))).windows[0].over).toBeNull();
    expect(one(row(win(65))).chip.over).toBeNull();
    expect(one(row({ stale_secs: 120 })).windows[0].over).toBeNull();
    expect(one(row({ stale_secs: 120 })).chip.over).toBeNull();
    expect(overshoot(130, { tone: "deficit", expected: 40 })).toEqual({ from: 40, to: 100 });
    expect(overshoot(null, { tone: "deficit", expected: 40 })).toBeNull();
  });

  test("a spent monthly window marks the whole plan used up, in red, until it resets", () => {
    const go = one(row({ name: "OpenCode Go", provider_id: "opencodego", plan_label: "", used_pct: 0,
      windows: [
        { label: "5-hour", used_pct: 0, window_secs: 18000, reset_at: iso(15000), group: "" },
        { label: "Weekly", used_pct: 0, window_secs: WEEK, reset_at: iso(320000), group: "" },
        { label: "Monthly", used_pct: 100, window_secs: 2592000, reset_at: iso(11 * 86400), group: "" },
      ] }));
    expect(go.status).toEqual({ text: expect.stringMatching(/^Monthly limit used up · resets Dec 2[01]$/), tone: "spent" });
    expect(TONES.spent).toBe(TONES.deficit);
    // the usable windows no longer claim to last until reset
    expect(go.windows.map((w) => w.pace && w.pace.right)).toEqual([null, null, "Runs out now"]);
    expect(go.windows.map((w) => w.expected === null)).toEqual([true, true, false]);
    // the status-bar chip reads as spent, not as the weekly 0%
    expect(go.chip).toMatchObject({ text: "used up", used: 100, tone: "spent", over: null });

    // under 100% is still a reading, not used up
    const near = one(row({ windows: [{ label: "Weekly", used_pct: 99, window_secs: WEEK, reset_at: iso(211260), group: "" }], used_pct: 99 }));
    expect(near.status.tone).toBe("deficit");
    expect(near.chip.text).toBe("99%");

    // a reset later today names the time
    const today = one(row({ windows: [{ label: "5-hour", used_pct: 100, window_secs: 18000, reset_at: iso(60), group: "" }], used_pct: 100 }));
    expect(today.status.text).toMatch(/^5-hour limit used up · resets \d{1,2}:\d{2} [AP]M$/);

    // a stale reading keeps the stale label and remembers it was used up
    expect(one(row({ windows: [{ label: "Weekly", used_pct: 100, window_secs: WEEK, reset_at: iso(9000), group: "" }], stale_secs: 120 })).status)
      .toMatchObject({ tone: "stale", was: expect.stringMatching(/^Weekly limit used up/) });
  });

  test("Gemini is used up only once every model pool has a spent window", () => {
    const gemini = (claude) => one(row({ name: "Google AI Pro", provider_id: "antigravity", plan_label: "", used_pct: 100,
      windows: [
        { label: "Gemini · Weekly", used_pct: 100, window_secs: WEEK, reset_at: iso(200000), group: "Gemini" },
        { label: "Gemini · 5h", used_pct: 16, window_secs: 18000, reset_at: iso(9000), group: "Gemini" },
        { label: "Claude & GPT · Weekly", used_pct: claude, window_secs: WEEK, reset_at: claude ? iso(300000) : null, group: "Claude & GPT" },
      ] }));
    expect(gemini(0).status.tone).not.toBe("spent");
    expect(gemini(0).chip.text).not.toBe("used up");
    // the plan frees up when its first pool resets: Gemini's, in 200000 s, before Claude & GPT's in 300000 s
    const both = gemini(100);
    expect(both.status.text).toMatch(/^Gemini · Weekly limit used up · resets /);
    expect(both.chip.text).toBe("used up");
  });

  test("a used-up plan sorts after the plans still judged on pace, and a money plan keeps its balance", () => {
    const spent = row({ name: "OpenCode Go", provider_id: "opencodego", used_pct: 100,
      windows: [{ label: "Monthly", used_pct: 100, window_secs: 2592000, reset_at: iso(86400), group: "" }] });
    const f = parseFeed(feed([spent, row()]), NOW);
    expect(f.cards.map((c) => c.name)).toEqual(["Claude Max", "OpenCode Go"]);
    const money = one(row({ name: "Kimi", provider_id: "kimi", kind: "balance", amount: "$13.09 left",
      windows: [{ label: "Monthly", used_pct: 100, window_secs: 2592000, reset_at: iso(86400), group: "" }] }));
    expect(money.status).toMatchObject({ text: "$13.09 left", bold: true });
  });

  test("a full window and the plan pill", () => {
    const c = one(row({ name: "ChatGPT Pro", provider_id: "codex", plan_label: "Pro 5x", used_pct: 100,
      windows: [{ label: "Weekly", used_pct: 100, window_secs: WEEK, reset_at: iso(1560), group: "" }],
      credits: { reset_credits_count: 2, reset_credits_expires_at: "2026-12-12T22:27:29+00:00" } }));
    expect(c.windows[0].full).toBe(true);
    expect(c.windows[0].pace.right).toBe("Runs out now");
    expect(c.plan).toBe("Pro 5x");
    expect(c.footer[0].text).toMatch(/^2 reset credits \(exp Dec 1[23]\)$/);
    expect(one(row()).plan).toBe("");
  });

  test("a nearly full five-hour window warns only while the reading is fresh", () => {
    expect(one(row({ five_hour_pct: 85 })).footer[0]).toEqual({ text: "5h 85% used, nearly full", warn: true });
    expect(one(row({ five_hour_pct: 85, taken_at: iso(-2000) })).footer).toEqual([]);
  });

  test("ages and durations", () => {
    expect(formatAge(5)).toBe("just now");
    expect(formatAge(125)).toBe("2m ago");
    expect(formatAge(7300)).toBe("2h ago");
    expect(formatAge(86400 * 3)).toBe("3d ago");
    expect(formatEta(0)).toBe("now");
    expect(formatEta(95520)).toBe("1d 2h");
  });
});

describe("the picker's ranking", () => {
  const all = {
    source: "feed", order: ["build", "plan"],
    tasks: {
      plan: [{ model: "Opus 5.5", plan: "Claude Max", tier: 3, status: "pace_drop", reason: "ahead of pace, used last", hint: "claude", effort: "high" }],
      build: [{ model: "glm-5.3", plan: "OpenCode Go", status: "ok", reason: "47 points in reserve" }, { model: "kimi-k3", plan: "OpenCode Go", status: "ok", reason: "" }],
    },
    left_out: { build: [{ model: "gpt-6.1-sol", plan: "ChatGPT Pro", reason: "the week is used up" }], plan: [] },
  };

  test("every task type in the picker's order, with the left-out models and why", () => {
    const p = parsePicks(JSON.stringify(all));
    expect(p.ok).toBe(true);
    expect(p.tasks.map((t) => t.task)).toEqual(["build", "plan"]);
    expect(p.tasks[0].top.model).toBe("glm-5.3");
    expect(p.tasks[0].ranked.map((e) => e.model)).toEqual(["glm-5.3", "kimi-k3"]);
    expect(p.tasks[0].leftOut).toEqual([{ model: "gpt-6.1-sol", plan: "ChatGPT Pro", reason: "the week is used up" }]);
    expect(p.tasks[1].top).toMatchObject({ model: "Opus 5.5", effort: "high", status: "pace_drop" });
    expect(picksLine(p)).toBe("From the live usage feed");
  });

  test("an llm-pick without the left-out list still ranks", () => {
    const { left_out: _, ...old } = all;
    const p = parsePicks(JSON.stringify({ ...old, source: "direct" }));
    expect(p.tasks[0].leftOut).toEqual([]);
    expect(picksLine(p)).toMatch(/read the plans directly/);
  });

  test("a task with nothing ranked has no top pick", () => {
    const p = parsePicks(JSON.stringify({ source: "feed", order: ["image"], tasks: { image: [] } }));
    expect(p.tasks[0].top).toBeNull();
  });

  test("bad output is not ok", () => {
    for (const text of ["", "nope", "null", JSON.stringify({ source: "feed" })]) {
      expect(parsePicks(text)).toEqual({ ok: false, source: null, tasks: [] });
    }
    expect(picksLine(parsePicks("x"))).toBe("The model picker didn't answer");
  });
});

describe("which plan feeds each compact reading", () => {
  const pro = () => row({
    name: "Google AI Pro", provider_id: "antigravity", plan_label: "Gemini", used_pct: 43, windows: [
      { label: "Gemini · Weekly", used_pct: 43, window_secs: WEEK, reset_at: iso(300000), group: "Gemini" },
      { label: "Gemini · 5h", used_pct: 15, window_secs: 18000, reset_at: iso(1000), group: "Gemini" },
    ],
  });
  const agyClaude = (extra = {}) => row({
    name: "Antigravity Claude", provider_id: "antigravity", plan_label: "Opus + Sonnet", used_pct: 79, windows: [
      { label: "Claude & GPT · Weekly", used_pct: 79, window_secs: WEEK, reset_at: iso(200000), group: "Claude & GPT" },
      { label: "Claude & GPT · 5h", used_pct: 0, window_secs: 18000, reset_at: null, group: "Claude & GPT" },
    ], ...extra,
  });
  const chips = (rows) => parseFeed(feed(rows), NOW).cards.filter((c) => c.chip).map((c) => `${c.short} ${c.chip.text}`);

  for (const order of ["pro first", "claude first"]) {
    test(`Gemini reads Google AI Pro (43%), not the Claude pool (79%), ${order}`, () => {
      const rows = order === "pro first" ? [pro(), agyClaude()] : [agyClaude(), pro()];
      const got = chips(rows);
      expect(got.filter((c) => c.startsWith("Gemini"))).toEqual(["Gemini 43%"]);
      expect(got).toContain("agy Claude 79%");
    });
  }

  test("a hidden plan leaves the cards altogether, so only Gemini 43% is left", () => {
    expect(chips([pro(), agyClaude({ hidden: true })])).toEqual(["Gemini 43%"]);
  });

  const geminiCard = (rows) => parseFeed(feed(rows), NOW).cards.find((c) => c.provider === "antigravity");

  test("the hidden Claude & GPT pool stays out of the strip but fills the Gemini detail", () => {
    const cards = parseFeed(feed([pro(), agyClaude({ hidden: true })]), NOW).cards;
    expect(cards.map((c) => c.name)).toEqual(["Google AI Pro"]);
    expect(cards[0].chip.text).toBe("43%");
    const own = cards[0].windows.filter((w) => !w.pool).map((w) => w.label);
    expect(own).toEqual(["Gemini · Weekly", "Gemini · 5h"]);
  });

  test("pool windows in the Gemini detail are labelled and carry used %, reset and pace", () => {
    const pool = geminiCard([pro(), agyClaude({ hidden: true })]).windows.filter((w) => w.pool === "Claude & GPT");
    expect(pool.map((w) => w.label)).toEqual(["Weekly"]);
    expect(pool[0].pct).toBe("79%");
    expect(pool[0].reset).not.toBe("");
    expect(pool[0].pace).not.toBeNull();
  });

  test("a hidden pool with no Gemini card to join, or a shown pool, adds no extra windows", () => {
    expect(parseFeed(feed([agyClaude({ hidden: true })]), NOW).cards).toEqual([]);
    expect(geminiCard([pro(), agyClaude()]).windows.some((w) => w.pool)).toBe(false);
  });

  test("a stale pool, or a stale Gemini card, shows its pool windows without pace and dimmed", () => {
    for (const rows of [[pro(), agyClaude({ hidden: true, stale_secs: 120 })], [{ ...pro(), stale_secs: 120 }, agyClaude({ hidden: true })]]) {
      const w = geminiCard(rows).windows.filter((x) => x.pool);
      expect(w.length).toBe(1);
      expect(w[0].pace).toBeNull();
      expect(w[0].stale).toBe(true);
    }
    expect(geminiCard([pro(), agyClaude({ hidden: true })]).windows.find((x) => x.pool).stale).toBeUndefined();
  });

  test("a no-data Gemini card, or one that already carries the pool, gets no second copy", () => {
    expect(geminiCard([row({ name: "Google AI Pro", provider_id: "antigravity", kind: "nodata", windows: [] }), agyClaude({ hidden: true })]).windows).toEqual([]);
    const mixed = pro();
    mixed.windows.push({ label: "Claude & GPT · 5h", used_pct: 90, window_secs: 18000, reset_at: iso(500), group: "Claude & GPT" });
    expect(geminiCard([mixed, agyClaude({ hidden: true })]).windows.filter((x) => x.pool)).toEqual([]);
  });

  test("other hidden plans never reach the Gemini detail", () => {
    const codex = row({ name: "ChatGPT Pro", provider_id: "codex", hidden: true, windows: [{ label: "Weekly", used_pct: 16, window_secs: WEEK, reset_at: iso(1000), group: "" }] });
    const cards = parseFeed(feed([pro(), codex, agyClaude({ hidden: true })]), NOW).cards;
    expect(cards.map((c) => c.name)).toEqual(["Google AI Pro"]);
    expect(cards[0].windows.map((w) => w.label)).not.toContain("16%");
    expect(cards[0].windows.filter((w) => w.pool).length).toBe(1);
  });

  test("hidden is only honoured as true; other plans and old feeds without it still show", () => {
    expect(chips([pro(), agyClaude({ hidden: "yes" }), row({ name: "ChatGPT Pro", provider_id: "codex", hidden: true })])).toEqual(["Gemini 43%", "agy Claude 79%"]);
    expect(parseFeed(feed([row({ name: "ChatGPT Pro", provider_id: "codex", hidden: true })]), NOW).cards).toEqual([]);
  });

  test("a Google AI Pro row that also carries the Claude pool still reads Gemini's own pool", () => {
    const mixed = pro();
    mixed.windows.push({ label: "Claude & GPT · 5h", used_pct: 90, window_secs: 18000, reset_at: iso(500), group: "Claude & GPT" });
    expect(chips([mixed])).toEqual(["Gemini 43%"]);
  });
});
