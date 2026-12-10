// The status bar: the shown space's machine (as the sidebar names it) and branch, the red Needs-you
// badge (the Tasks panel's count, inbox.js) when something needs the person, each AI plan's usage
// (a chip per plan; a click opens Plan usage), and the palette key. No agent count: the Tasks panel
// shows the work.
import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { theme, run, window, keys, shared } from "herdr";
import { spaces, inRender } from "./live.js";
import { count as needsYou } from "./inbox.js";
import { countBadge, TEXT, RADIUS, amber, red } from "./ui.js";
import { TONES, parseFeed } from "./core/usage.js";
import { loadFeed } from "./usage-source.js";

// How often the chips re-read the usage feed (the usage window writes it every few minutes).
const USAGE_EVERY = 60000;

// A machine as the sidebar shows it (mods/spaces-chat sections.js machineLook): the name it was
// given there, else its own.
const machineName = (m) => (shared("spaces-chat")?.machines?.[m ?? ""]?.name) || (m ?? "This computer");

export default class WorkspaceStatus extends View {
  init(_props, cx) {
    this.usage = null;
    this.readUsage(cx);
    cx.timer.every(USAGE_EVERY, (cx) => this.readUsage(cx));
  }

  readUsage(cx) {
    cx.spawn(async (cx) => {
      // A failed read counts as no data: an old parse would keep its age and look fresh.
      this.usage = (await loadFeed().catch(() => null))?.feed ?? parseFeed(null);
      cx.notify();
    });
  }

  // One chip per plan: its colour, a small bar and the headline %, coloured by pace (or its money left).
  // A stale plan's % turns amber; with no feed at all, one dim "No usage data".
  chips() {
    const t = theme();
    const f = this.usage;
    if (!f) return null;
    const group = h_flex().id("usage").h(20).px(6).gap(8).items_center().rounded(RADIUS.control).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click(() => run("mod.open", { name: "plan-usage" }));
    const shown = f.cards.filter((c) => c.chip);
    if (f.state === "missing" || f.state === "broken" || !shown.length) {
      return group.tooltip("Open Plan usage").text_color(t.dim).child(f.state === "broken" ? "Usage feed unreadable" : "No usage data");
    }
    const stale = shown.filter((c) => c.stale).length;
    return group.tooltip(stale ? `${stale} of ${shown.length} plans have no fresh reading. Open Plan usage` : "Open Plan usage")
      .children(shown.map((c, i) => {
        const used = c.chip.used;
        return h_flex().id(`usage-${i}`).flex_none().gap(4).items_center()
          .child(div().size(6).flex_none().rounded(3).bg(c.color))
          .child(div().text_color(t.muted).child(c.short))
          .when(used !== null, (el) => el.child(div().relative().w(24).h(4).flex_none().rounded(2).bg(t.border)
            .when(used > 0, (el) => el.child(div().absolute().left(0).top(0).h_full().w(`${Math.min(100, used)}%`).rounded(2)
              .bg(c.stale ? t.dim : used >= 98 ? red() : c.color)))
            .when(Boolean(c.chip.over), (el) => el.child(div().absolute().left(`${c.chip.over.from}%`).top(0).h_full()
              .w(`${c.chip.over.to - c.chip.over.from}%`).rounded_r(2).bg(red())))))
          .child(div().text_color(c.stale ? amber() : TONES[c.chip.tone] ?? t.foreground).child(c.chip.text));
      }));
  }

  // The palette key as actually bound, not a hardcoded one; without a
  // binding the hint stays useful ("Commands") instead of lying.
  hint() {
    const mac = window()?.platform === "macos";
    const mod = { cmd: mac ? "⌘" : "Ctrl+", ctrl: mac ? "⌃" : "Ctrl+", shift: mac ? "⇧" : "Shift+", alt: mac ? "⌥" : "Alt+", option: mac ? "⌥" : "Alt+" };
    const b = keys().find((k) => k.section === "global" && k.action === "app.palette");
    const parts = b && b.keys.endsWith("--") ? [...b.keys.slice(0, -2).split("-"), "-"] : b?.keys.split("-");
    const key = parts && parts.map((p) => mod[p.toLowerCase()] ?? p.toUpperCase()).join("");
    return key ? `${key}  Commands` : "Commands";
  }

  // One copy of Herdr's live lists for the whole render (live.js): past ~50 ms Herdr stops it.
  render(cx) {
    return inRender(() => this.draw(cx));
  }

  draw() {
    const t = theme();
    const space = spaces().find(s => s.active);
    const needs = needsYou();
    const label = (icon, text) => h_flex().gap(6).items_center().child(svg(`mods/workspace-chrome/${icon}.svg`).size(14)).child(text);
    return h_flex().size_full().px(14).gap(16).items_center().bg(t.chrome).border_t(1).border_color(t.border).text_size(TEXT.label).text_color(t.muted)
      .child(label(space?.machine ? "server" : "monitor", machineName(space?.machine ?? null)))
      .when(Boolean(space?.branch), el => el.child(label("branch", space.branch)))
      .when(needs > 0, el => el.child(h_flex().gap(6).items_center().child(countBadge(needs, 0, t.chrome)).child("Needs you")))
      .child(div().flex_1())
      .when(Boolean(this.usage), (el) => el.child(this.chips()))
      .child(div().id("palette").px(6).h(20).flex().items_center().rounded(RADIUS.control).text_color(t.dim).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => run("app.palette")).child(this.hint()));
  }
}
