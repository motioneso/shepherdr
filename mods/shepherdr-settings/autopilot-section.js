// The Autopilot section (DECISIONS.md, "Shepherdr gaps being closed": Autopilot, no sandbox): a
// space's Coordinator wakes on a schedule or on task events, and each wake brings it the heartbeat
// (plain text) and its saved progress. Otherwise it's the same regular Coordinator.
// One setting for every space, as Tasks is (the person's decision): the heartbeat, the schedule and
// the events, laid out as the Tasks page's rows. A space only switches it on or off, with the switch
// in its Coordinator's header (mods/pane-chat/autopilot.js); this page has no switch, no Run now and no
// space's own. herdr-task keeps it (`herdr-task autopilot ... --everywhere`, its scheduler wakes the
// spaces that are on); this shows it and asks herdr-task to change it. The heartbeat is one plain
// text file, edited here in a small box, saved a moment after typing stops and on leaving it.
// Every space's scheduler runs on its Coordinator's machine, so this page shows the settings of the machine whose
// Coordinators it serves (this computer if it has one, else the first connected machine that does) and saves to this
// computer and to every machine (`herdr-task --on <machine> ...`); a machine it can't reach is skipped, with a note.
// Words and picks: core/autopilot.js (the web's too).

import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { exec, appHome, home, terminals, machines, shared } from "herdr";
import { TEXT, RADIUS, H, segmented } from "./ui.js";
import * as AP from "./core/autopilot.js";

const CLI = () => `${appHome()}/mods/tasks/bin/herdr-task`;
const CUSTOM = "custom";
const MONO = "JetBrains Mono";
// Where the settings are written: this computer (null) and every machine Herdr lists as reachable.
const named = () => machines().filter((m) => m.name && !m.temporary);
const targets = () => [null, ...named().filter((m) => m.layout !== "unavailable").map((m) => m.name)];
// The machine whose settings the page shows (null: this computer).
const sourceNow = () => AP.sourceMachine(terminals(), machines().filter((m) => m.name && m.layout === "ready").map((m) => m.name), shared("coordinator.slots"));
const onArgs = (machine, args) => (machine ? ["--on", machine, ...args] : args);

// herdr-task <argv> (already pointed at its machine): { out } (its JSON), { refused } (it answered with an error),
// or throws when it could not be reached (no answer from herdr-task at all).
async function run(argv) {
  const r = await exec(CLI(), argv).catch((e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) }));
  let out = null;
  try { out = JSON.parse(r.stdout); } catch {}
  if (out && !out.error && r.code === 0) return { out };
  if (out?.error) return { refused: out.error };
  throw new Error((r.stderr || "herdr-task failed").replace(/^herdr-task: /, "").trim());
}

// Writes run one after another, so the newest words are the last to land on every machine.
const queued = (view, fn) => (view.ap.chain = (view.ap.chain ?? Promise.resolve()).then(fn, fn));

// Writes to every target; fills view.ap's error and note, and gives back the shown machine's answer.
async function writeAll(view, mk) {
  const ap = view.ap, shown = ap.source ?? null;
  let mine = null;
  const refused = [];
  const r = await AP.fanOut(targets(), async (m) => {
    const got = await run(mk(m));
    if (got.refused) refused.push(got.refused);
    else if (m === shown) mine = got.out;
  });
  ap.err = refused[0] ?? "";
  // Machines known to be down are not tried; they are named too.
  const down = named().filter((m) => m.layout === "unavailable").map((m) => ({ machine: m.name }));
  ap.note = AP.skipNote([...r.skipped.map((x) => ({ machine: x.machine ?? "this computer" })), ...down]);
  return mine;
}

const tilde = (p) => (p && p.startsWith(`${home()}/`) ? `~${p.slice(home().length)}` : p ?? "");

// The section's state, made in the window's init (the boxes need a live host call).
export function autopilotInit(view, cx) {
  const ap = { e: null, every: InputState.new({ placeholder: AP.CUSTOM_PLACEHOLDER }), err: "", custom: false,
    beat: { box: TextareaState.new({ placeholder: "" }), file: null, saved: null, gen: 0, savedAt: 0, focus: false } };
  ap.every.on("submit", (_e, cx) => saveEvery(view, cx));
  ap.every.on("blur", (_e, cx) => saveEvery(view, cx));
  ap.every.on("change", (_e, cx) => { ap.err = ""; cx.notify(); });
  const b = ap.beat;
  b.box.set_auto_grow(4, 12);
  b.box.on("change", (_e, cx) => {
    const gen = ++b.gen;
    cx.notify();
    cx.timer.after(AP.SAVE_AFTER_MS, (cx) => { if (gen === b.gen) saveBeat(view, cx); });
  });
  b.box.on("focus", (_e, cx) => { b.focus = true; cx.notify(); });
  b.box.on("blur", (_e, cx) => { b.focus = false; saveBeat(view, cx); });
  ap.source = sourceNow();
  ap.note = "";
  ap.reload = (cx) => cx.spawn(async (cx) => {
    const r = await exec(CLI(), onArgs(ap.source, ["autopilot", "show", "--everywhere", "--json"])).catch(() => null);
    try { ap.e = AP.everywhereOf({ everywhere: JSON.parse(r?.stdout ?? "") }); } catch { ap.e ??= AP.everywhereOf(null); }
    cx.notify();
  });
  ap.reload(cx);
  // The shown machine follows where Coordinators are (they can start after the window opens).
  cx.timer.every(5000, (cx) => {
    const now = sourceNow();
    if (now === ap.source) return;
    ap.source = now;
    ap.reload(cx);
    if (!b.focus && b.box.value() === b.saved) ap.readBeat(cx);
  });
  // "Saved" goes again a moment after a save.
  cx.timer.every(1000, (cx) => { if (b.savedAt && Date.now() - b.savedAt < 3000) cx.notify(); });
  // The heartbeat file (made with herdr-task's starter when missing), read into the box.
  ap.readBeat = (cx) => cx.spawn(async (cx) => {
    const r = await exec(CLI(), onArgs(ap.source, ["autopilot", "heartbeat", "--read", "--json"])).catch(() => null);
    let got = null;
    try { got = JSON.parse(r?.stdout ?? ""); } catch {}
    b.file = got?.heartbeat ?? null;
    if (!b.file) { ap.err = AP.NO_HEARTBEAT; cx.notify(); return; }
    b.saved = got.text ?? AP.STARTER;
    b.box.set_value(b.saved);
    cx.notify();
  });
  ap.readBeat(cx);
  return ap;
}

// herdr-task autopilot <args> --everywhere, here and on every machine; its refusal shows under the settings, and
// a machine that couldn't be reached in a small note.
function act(view, args, cx) {
  const ap = view.ap;
  cx.spawn(async (cx) => {
    const out = await queued(view, () => writeAll(view, (m) => onArgs(m, ["autopilot", ...args, "--everywhere", "--json"])));
    if (out) ap.e = AP.everywhereOf({ everywhere: out });
    cx.notify();
  });
}

function saveEvery(view, cx) {
  const ap = view.ap;
  if (!ap.e) return;
  const v = ap.every.value().trim();
  if (v === (ap.e.every ?? "")) return;
  act(view, ["set", "--every", v], cx);
}

// The heartbeat's words, written when they changed since last saved.
function saveBeat(view, cx) {
  const b = view.ap.beat;
  const v = b.box.value();
  if (!b.file || b.saved === null || v === b.saved) return;
  b.saved = v;
  cx.spawn(async (cx) => {
    await queued(view, () => writeAll(view, (m) => AP.heartbeatArgv(m, v)));
    if (!view.ap.err) b.savedAt = Date.now();
    cx.notify();
  });
}

// `view`: the settings window (its title and row pieces).
export function autopilotSection(view, t, cx) {
  const ap = view.ap, a = ap.e;
  if (!a) return v_flex().child(view.title(t, AP.TITLE)).child(div().text_size(TEXT.label).text_color(t.dim).child("Loading…"));

  // The Custom box shows the saved rule: when it changes (a save here, or a Coordinator's); never
  // while it's only being typed in.
  const key = a.every ?? "";
  if (ap.everyKey !== key) {
    ap.everyKey = key;
    ap.custom = false;
    cx.timer.after(0, (cx) => { ap.every.set_value(a.every ?? ""); cx.notify(); });
  }
  const saved = String(a.every ?? "").trim().toLowerCase();
  const preset = ap.custom ? CUSTOM : AP.presetOf(saved) ?? CUSTOM;
  const pick = (v, _e, cx) => {
    if (v === CUSTOM) { ap.custom = true; ap.every.focus(); return; }
    ap.custom = false;
    if (v !== saved) act(view, ["set", "--every", v], cx);
  };
  const events = new Set(a.events ?? []);
  const chip = ([id, label]) => {
    const picked = events.has(id);
    return h_flex().id(`ap-ev-${id}`).h(H.sm).px(8).items_center().rounded(RADIUS.control).text_size(TEXT.label).cursor_pointer()
      .border_1().border_color(picked ? t.input : t.border)
      .when(picked, (el) => el.bg(t.selected).text_color(t.foreground))
      .when(!picked, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => {
        const next = picked ? [...events].filter((e) => e !== id) : [...events, id];
        act(view, ["set", "--on", AP.eventsIn(next).join(",")], cx);
      })
      .child(label);
  };
  const customBox = preset === CUSTOM ? v_flex().gap(6)
    .child(div().w_full().h(H.lg).px(9).flex().items_center().rounded(RADIUS.control).border_1().border_color(ap.err ? t.blocked : t.input).bg(t.background)
      .child(Input.new(ap.every).w_full().text_size(TEXT.body).text_color(t.foreground)))
    .child(div().text_size(TEXT.label).line_height("17px").text_color(ap.err ? t.blocked : t.dim).child(ap.err || AP.CUSTOM_HINT)) : null;
  // The heartbeat: its file small on top ("Saved" a moment after a save), the words in a small
  // monospace box that grows a little.
  const b = ap.beat;
  const beatBox = v_flex().w_full().gap(6)
    .child(h_flex().gap(8).items_center().text_size(TEXT.label)
      .child(div().flex_1().min_w(0).truncate().font_family(MONO).text_color(t.dim).child(tilde(b.file)))
      .when(Date.now() - b.savedAt < 2000, (el) => el.child(div().flex_none().text_color(t.dim).child(AP.SAVED))))
    .child(Textarea.new(b.box).w_full().px(10).py(8).rounded(RADIUS.control).border(1)
      .border_color(b.focus ? t.accent : t.input).bg(t.background)
      .font_family(MONO).text_size(TEXT.label).line_height("18px").text_color(t.foreground));

  return v_flex()
    .child(view.title(t, AP.TITLE))
    .child(div().pb(8).text_size(TEXT.label).line_height("17px").text_color(t.dim).child(AP.ABOUT))
    .when(Boolean(ap.source), (el) => el.child(div().pb(8).text_size(TEXT.label).line_height("17px").text_color(t.dim)
      .child(`Showing ${ap.source}'s settings, where the Coordinators run. Changes are saved on this computer and on every machine.`)))
    .when(Boolean(ap.note), (el) => el.child(div().pb(8).text_size(TEXT.label).line_height("17px").text_color(t.blocked).child(ap.note)))
    .child(view.row(t, AP.ROWS.heartbeat.label, AP.ROWS.heartbeat.about, null, null, beatBox))
    .child(view.row(t, AP.ROWS.every.label, AP.ROWS.every.about,
      segmented("ap-every", [...AP.PRESETS, [CUSTOM, AP.CUSTOM]], preset, pick), null, customBox))
    .child(view.row(t, AP.ROWS.events.label, AP.ROWS.events.about, null, null,
      h_flex().gap(6).flex_wrap().children(AP.EVENTS.map(chip))))
    .when(Boolean(ap.err) && preset !== CUSTOM, (el) => el.child(div().pt(6).text_size(TEXT.label).text_color(t.blocked).child(ap.err)));
}

// Closing the window: the heartbeat's last words are saved (resolves once written).
export function autopilotFlush(view) {
  const b = view.ap?.beat;
  if (!b?.file || b.saved === null || b.box.value() === b.saved) return Promise.resolve();
  b.saved = b.box.value();
  const v = b.saved;
  return queued(view, () => writeAll(view, (m) => AP.heartbeatArgv(m, v))).catch(() => {});
}
