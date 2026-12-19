// Plan usage: every AI plan's usage as cards (used %, each window's bar and reset, pace against the
// window), and the model picker's choice per task type with its runners-up and the models it left
// out, with why. Opened from the status bar's usage chips (mod.open:plan-usage).
// Reads the usage window's feed and `llm-pick --json --all` (usage-source.js); writes nothing.
// A stale card keeps its last numbers, dimmed and marked stale; a missing reading never shows as 0%.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { theme, shared } from "herdr";
import { TEXT, RADIUS, H, segmented, button, amber, red } from "./ui.js";
import { feedLine, picksLine, formatAge, TONES } from "./core/usage.js";
import { loadFeed, loadPicks } from "./usage-source.js";

const FEED_EVERY = 30000;
const PICKS_EVERY = 120000;

const machineName = (m) => shared("spaces-chat")?.machines?.[m]?.name || m;

export default class PlanUsage extends View {
  init(_props, cx) {
    this.tab = "plans";
    this.feed = null;
    this.on = null;
    this.picks = null;
    this.picksAt = 0;
    this.open = {};
    this.refresh(cx, true);
    cx.timer.every(FEED_EVERY, (cx) => this.refresh(cx, Date.now() - this.picksAt >= PICKS_EVERY ? "if-fresh" : false));
  }

  // The feed, then the picker on the same machine. withPicks: true re-runs llm-pick; "if-fresh" only
  // while the feed is fresh, so a timer never sets off llm-pick's direct read of every plan.
  refresh(cx, withPicks) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        const { on, feed } = await loadFeed();
        this.on = on;
        this.feed = feed;
        cx.notify();
        if (withPicks === true || (withPicks === "if-fresh" && feed.state === "fresh")) {
          this.picks = await loadPicks(on);
          this.picksAt = Date.now();
        }
      } finally {
        this.busy = false;
      }
      cx.notify();
    });
  }

  render(cx) {
    const t = theme();
    const where = this.on ? machineName(this.on) : "";
    const trouble = !this.feed || this.feed.state !== "fresh";
    const line = !this.feed ? "Loading..." : this.tab === "plans" ? feedLine(this.feed, where)
      : this.picks ? `${picksLine(this.picks)} · ${formatAge((Date.now() - this.picksAt) / 1000)}` : "Asking the model picker...";
    const lineColor = this.tab === "plans" && this.feed && trouble ? amber() : this.tab === "picker" && this.picks && !this.picks.ok ? amber() : t.muted;
    return v_flex().id("plan-usage").size_full().min_h(0).p(18).gap(12).bg(t.popover).text_color(t.foreground)
      .child(h_flex().h(H.lg).flex_none().gap(8).items_center()
        .child(div().flex_none().text_size(TEXT.title).font_semibold().child("Plan usage"))
        .child(div().w(8).flex_none())
        .child(segmented("pu-tab", [["plans", "Plans"], ["picker", "Model picker"]], this.tab, (v, _e, cx) => {
          this.tab = v;
          if (v === "picker" && !this.picks) this.refresh(cx, true);
        }))
        .child(div().flex_1())
        .child(div().min_w(0).truncate().text_size(TEXT.label).text_color(lineColor).child(line))
        .child(button("pu-refresh", "Refresh", { kind: "plain", onClick: (_e, cx) => this.refresh(cx, true) })))
      .child(v_flex().id("pu-body").flex_1().min_h(0).overflow_y_scrollbar()
        .child(this.tab === "plans" ? this.plans() : this.picker()));
  }

  // Cards in two columns, in the feed's order (most in reserve first).
  plans() {
    const t = theme();
    const f = this.feed;
    if (!f) return div();
    if (f.state === "missing" || f.state === "broken" || !f.cards.length) {
      return v_flex().py(48).gap(6).items_center().text_size(TEXT.body).text_color(t.muted)
        .child(feedLine(f, this.on ? machineName(this.on) : ""))
        .child(div().text_size(TEXT.label).text_color(t.dim).child("The plan usage window writes this. Is it running?"));
    }
    const cols = [[], []];
    f.cards.forEach((c, i) => cols[i % 2].push(this.card(c, i)));
    return h_flex().w_full().gap(12).items_start()
      .children(cols.map((col, i) => v_flex().id(`pu-col-${i}`).flex_1().min_w(0).gap(12).children(col)));
  }

  card(c, i) {
    const t = theme();
    const tone = (k) => TONES[k] ?? (k === "muted" ? t.dim : t.foreground);
    const badge = c.stale
      ? h_flex().h(20).px(8).flex_none().items_center().rounded(10).bg(amber()).text_color("#1a1200").text_size(TEXT.id).font_medium()
        .tooltip(c.status.was ? `Last reading: ${c.status.was}` : "No fresh reading").child(c.status.text)
      : div().flex_none().text_size(TEXT.label).text_color(tone(c.status.tone)).when(Boolean(c.status.bold), (el) => el.font_semibold()).child(c.status.text);
    const mark = c.logo
      ? svg(`mods/plan-usage/core/logos/${c.logo}.svg`).size(14).flex_none().text_color(c.color)
      : div().size(8).flex_none().rounded(4).bg(c.color);
    return v_flex().id(`pu-card-${i}`).w_full().p(12).gap(10).rounded(RADIUS.card).border_1().border_color(t.border).bg(t.background)
      .child(h_flex().gap(8).items_center()
        .child(mark)
        .child(div().min_w(0).truncate().text_size(TEXT.body).font_medium().child(c.name))
        .when(Boolean(c.plan), (el) => el.child(div().h(18).px(6).flex_none().flex().items_center().rounded(9).bg(t.raised)
          .text_size(TEXT.id).text_color(t.muted).child(c.plan)))
        .child(div().flex_1())
        .child(badge))
      .when(c.windows.length > 0, (el) => el.child(v_flex().gap(8).when(c.stale, (el) => el.opacity(0.55))
        .children(c.windows.flatMap((w, j) => [
          ...(w.pool && w.pool !== c.windows[j - 1]?.pool ? [div().id(`pu-pool-${i}-${j}`).pt(4).text_size(TEXT.id).font_medium().text_color(theme().muted).child(w.pool)] : []),
          this.windowRow(c, w, `${i}-${j}`),
        ]))))
      .when(c.footer.length > 0, (el) => el.child(v_flex().gap(2).children(c.footer.map((l) =>
        div().text_size(TEXT.id).text_color(l.warn ? amber() : t.dim).child(l.text)))));
  }

  // One window: label, bar (with a tick where use should be by now, red past it in deficit), %, then its reset and pace.
  windowRow(c, w, key) {
    const t = theme();
    const fill = w.used === null ? 0 : Math.max(0, Math.min(100, w.used));
    const color = c.stale || w.stale ? t.dim : w.full ? red() : c.color;
    const pace = w.pace ? (w.primary ? w.pace.right : [w.pace.left, w.pace.right].filter(Boolean).join(" · ")) : "";
    return v_flex().id(`pu-w-${key}`).gap(3).when(Boolean(w.stale), (el) => el.opacity(0.55))
      .child(h_flex().gap(8).items_center()
        .child(div().w(74).flex_none().truncate().text_size(TEXT.label).text_color(t.muted).child(w.label))
        .child(div().relative().flex_1().h(6).rounded(3).bg(t.raised)
          .when(fill > 0, (el) => el.child(div().absolute().left(0).top(0).h_full().w(`${fill}%`).rounded(3).bg(color)))
          .when(Boolean(w.over), (el) => el.child(div().absolute().left(`${w.over.from}%`).top(0).h_full()
            .w(`${w.over.to - w.over.from}%`).rounded_r(3).bg(red())))
          .when(w.expected !== null, (el) => el.child(div().absolute().top(-2).h(10).w(2).left(`${w.expected}%`).bg(t.foreground).opacity(0.5))))
        .child(div().w(72).flex_none().text_right().text_size(TEXT.label)
          .text_color(w.used === null ? t.dim : w.full ? red() : t.foreground).child(w.pct)))
      .child(h_flex().pl(82).gap(8).text_size(TEXT.id).text_color(t.dim)
        .child(div().min_w(0).truncate().child(w.reset))
        .child(div().flex_1())
        .when(Boolean(pace), (el) => el.child(div().flex_none().text_color(w.primary ? t.dim : TONES[w.pace.tone]).child(pace))));
  }

  // One row per task type: the top model and plan; a click shows the runners-up and who was left out.
  picker() {
    const t = theme();
    const p = this.picks;
    if (!p) return div();
    if (!p.ok || !p.tasks.length) {
      return v_flex().py(48).items_center().text_size(TEXT.body).text_color(t.muted).child(picksLine(p));
    }
    return v_flex().gap(2).children(p.tasks.map((k) => {
      const open = Boolean(this.open[k.task]);
      const more = [k.ranked.length > 1 ? `${k.ranked.length - 1} more` : "", k.leftOut.length ? `${k.leftOut.length} left out` : ""].filter(Boolean).join(" · ");
      return v_flex().id(`pu-task-${k.task}`).rounded(RADIUS.control).when(open, (el) => el.bg(t.raised))
        .child(h_flex().id(`pu-row-${k.task}`).h(H.lg).px(10).gap(8).items_center().rounded(RADIUS.control).cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.open[k.task] = !open; cx.notify(); })
          .child(div().w(110).flex_none().truncate().text_size(TEXT.body).font_medium().child(k.task))
          .child(k.top
            ? h_flex().min_w(0).gap(8).items_center()
              .child(div().min_w(0).truncate().text_size(TEXT.body).child(k.top.model))
              .when(Boolean(k.top.plan), (el) => el.child(div().flex_none().text_size(TEXT.label).text_color(t.dim).child(k.top.plan)))
              .when(Boolean(k.top.effort), (el) => el.child(div().h(18).px(6).flex_none().flex().items_center().rounded(9).bg(t.raised)
                .text_size(TEXT.id).text_color(t.muted).child(k.top.effort)))
            : div().text_size(TEXT.body).text_color(red()).child("Nothing fits right now"))
          .child(div().flex_1())
          .when(Boolean(more), (el) => el.child(div().flex_none().text_size(TEXT.label).text_color(t.dim).child(open ? "Hide" : more))))
        .when(open, (el) => el.child(this.detail(k)));
    }));
  }

  detail(k) {
    const t = theme();
    const line = (n, e, note, noteColor) => h_flex().h(22).gap(8).items_center().text_size(TEXT.label)
      .child(div().w(18).flex_none().text_right().text_color(t.dim).child(n))
      .child(div().flex_none().text_color(t.foreground).child(e.model))
      .when(Boolean(e.plan), (el) => el.child(div().flex_none().text_color(t.dim).child(e.plan)))
      .when(Boolean(note), (el) => el.child(div().min_w(0).truncate().text_color(noteColor).child(note)));
    return v_flex().pl(120).pr(10).pb(10).gap(2)
      .children(k.ranked.slice(1).map((e, i) => line(`${i + 2}.`, e, e.hint || e.reason, t.muted)))
      .when(k.leftOut.length > 0, (el) => el
        .child(div().pt(6).pb(2).text_size(TEXT.id).font_medium().text_color(t.dim).child("Left out"))
        .children(k.leftOut.map((e) => line("", e, e.reason, amber()))));
  }
}
