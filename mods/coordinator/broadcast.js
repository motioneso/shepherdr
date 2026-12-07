// The megaphone's dialog: type one message, see which coordinators it reaches, send, see who got it.
// The logic (targets, body, outcomes) is core/broadcast.js; this file draws it for the coordinator mod.

import { div } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea } from "gpui-base";
import { props, theme, closeOverlay, exec, machines } from "herdr";
import { terminals, spaces } from "./live.js";
import { TEXT, RADIUS, green, red, amber, dialogFooter } from "./ui.js";
import { broadcastTargets, sendBroadcast, broadcastSummary } from "./core/broadcast.js";
import { sendAutomatic } from "./deafen.js";
import { sendAsPerson } from "./core/person-send.js";

export const BROADCAST = {
  title: "Broadcast to every coordinator",
  placeholder: "Type a message for every space's coordinator",
  hint: (n) => `Goes to ${n} ${n === 1 ? "coordinator" : "coordinators"}, marked as a broadcast so each knows the others got it.`,
  send: "Send to all", sending: "Sending...", sent: "Sent", close: "Close", cancel: "Cancel",
  force: "Urgent: wake asleep coordinators",
  states: { ready: "Will get it", delivered: "Delivered", deafened: "Deafened", asleep: "Asleep", offline: "Not delivered", none: "Not delivered", blocked: "Not delivered", failed: "Not delivered", pending: "Sending..." },
};

const stateColor = (t, s) => (s === "delivered" ? green() : s === "ready" || s === "pending" ? t.muted : (s === "blocked" || s === "deafened" || s === "asleep") ? amber() : red());

// The state a view starts with. Call from the view's init().
export function broadcastInit(view, cx) {
  view.handle = cx.focus_handle();
  view.box = TextareaState.new({ placeholder: BROADCAST.placeholder });
  view.box.set_auto_grow(3, 6);
  view.box.on("change", (_e, cx) => cx.notify());
  view.box.focus();
  view.rows = broadcastTargets(spaces(), terminals(), machines());
  view.force = false;
  view.started = false;
  view.busy = false;
}

export function broadcastRelease(view) {
  view.gone = true;
  view.box?.release();
  view.box = null;
}

const text = (view) => String(view.box?.value() ?? "").trim();

// Whether the send has run and every row has its result. Read from the rows, so a failed redraw
// call can never leave the box on "Sending...".
const finished = (view) => view.started && view.rows.every((r) => r.state !== "ready" && r.state !== "pending");

const redraw = (cx) => { try { cx.notify(); } catch { /* the window is gone */ } };

// Sends to every row that will get it; each row updates as its result lands.
export async function broadcastSend(view, cx) {
  const body = text(view);
  if (!body || view.busy || view.started || view.gone) return;
  view.busy = true;
  view.started = true;
  const live = view.rows;
  view.rows = live.map((r) => (r.state === "ready" ? { ...r, state: "pending" } : r));
  redraw(cx);
  try {
    const opts = { force: Boolean(view.force) };
    view.rows = await sendBroadcast(live, body, (addr, msg) => sendAutomatic(exec, (a, body) => sendAsPerson(exec, a, body), addr, msg, opts), (row) => {
      if (view.gone) return;
      view.rows = view.rows.map((r) => (r.id === row.id ? { ...row } : r));
      redraw(cx);
    }, opts);
  } finally {
    view.busy = false;
    redraw(cx);
  }
}

function rowLine(t, r, sent, force) {
  const detail = r.detail ? ` - ${r.detail}` : "";
  const pre = r.deafened ? "Deafened · will hold" : r.asleep ? (force ? "Asleep · will wake" : "Asleep · will hold") : BROADCAST.states[r.state];
  const isPre = !sent && r.state === "ready";
  const label = !sent && (r.state === "offline" || r.state === "none") ? "Will not get it" : isPre ? pre : BROADCAST.states[r.state];
  const color = isPre && (r.deafened || r.asleep) ? amber() : stateColor(t, r.state);
  return h_flex().id(`broadcast-row-${r.id}`).gap(10).items_center().flex_none()
    .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(r.machine ? `${r.name} (${r.machine})` : r.name))
    .child(div().flex_none().text_size(TEXT.label).text_color(color).child(`${label}${detail}`));
}

export function broadcastDraw(view, cx) {
  const t = theme();
  const p = props();
  if (!view.box) return div();
  const n = view.rows.filter((r) => r.state === "ready" || r.state === "pending" || r.state === "delivered" || r.state === "deafened" || r.state === "asleep").length;
  const anyAsleep = view.rows.some((r) => r.asleep && !r.deafened);
  const sent = finished(view);
  const can = Boolean(text(view)) && !view.busy && !view.started && n > 0;
  const go = (cx) => broadcastSend(view, cx);
  return v_flex().id("broadcast").track_focus(view.handle).size_full().min_h(0).p(18).gap(12).bg(t.popover).text_size(TEXT.body)
    .on_key_down((e, cx) => {
      if (e.key === "escape") closeOverlay(p.overlay);
      else if (e.key === "enter" && (e.modifiers?.platform || e.modifiers?.control) && can) go(cx);
      else return;
      cx.stop_propagation();
    })
    .child(div().text_size(TEXT.title).font_semibold().text_color(t.foreground).child(BROADCAST.title))
    .child(sent ? div().w_full().px(10).py(8).rounded(RADIUS.control).border_1().border_color(t.input).text_size(TEXT.body).text_color(t.muted).child(text(view))
      : Textarea.new(view.box).w_full().px(10).py(8).rounded(RADIUS.control).border_1()
      .border_color(t.input).bg(t.background).text_size(TEXT.body).text_color(t.foreground))
    .when(!view.started && anyAsleep, (el) => el.child(
      h_flex().id("broadcast-force").gap(8).items_center().flex_none().cursor_pointer()
        .on_click((_e, cx) => { view.force = !view.force; cx.notify(); })
        .child(div().px(6).py(2).rounded(RADIUS.control).border_1()
          .border_color(view.force ? amber() : t.input)
          .text_size(TEXT.label).text_color(view.force ? amber() : t.muted)
          .child(view.force ? "✓" : " "))
        .child(div().text_size(TEXT.label).text_color(view.force ? t.foreground : t.muted).child(BROADCAST.force))
    ))
    .child(div().text_size(TEXT.label).text_color(t.dim).child(sent ? broadcastSummary(view.rows) : BROADCAST.hint(n)))
    .child(v_flex().id("broadcast-rows").flex_1().min_h(0).overflow_y_scroll().gap(6).children(view.rows.map((r) => rowLine(t, r, sent, view.force))))
    .child(sent
      ? dialogFooter({ note: BROADCAST.sent, cancelLabel: BROADCAST.close, onCancel: () => closeOverlay(p.overlay) })
      : dialogFooter({ cancelLabel: BROADCAST.cancel, onCancel: () => closeOverlay(p.overlay),
        primary: { id: "broadcast-send", label: view.busy ? BROADCAST.sending : BROADCAST.send, disabled: !can, onClick: (_e, cx) => go(cx) } }));
}
