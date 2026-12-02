// Autopilot in a Coordinator's header (DECISIONS.md, "Shepherdr gaps being closed": a plain on/off
// switch on the left, right after the agent name and folder). herdr-task keeps it (`herdr-task
// autopilot ...`, its scheduler wakes the Coordinator) in ~/.herdr/tasks/.autopilot.json; this reads
// that file and asks herdr-task to change it. A Coordinator on another machine keeps its Autopilot there (its
// scheduler runs there), so its reads and flips go to that machine: `herdr-task --on <machine> autopilot ...`.
//
// The switch: "Autopilot", and when on its next wake dim after it. No menu: the heartbeat, the
// schedule and the events, one setting for every space, live in Shepherdr settings › Autopilot
// (core/autopilot.js pilotFor: this space's switch, Everywhere's rest). It always turns on when clicked;
// while its heartbeat is still empty a "Write a heartbeat" link after it opens that page. The
// control is the same width in every state, so nothing in the header moves when it flips.

import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { link, TEXT, openSettings, toast, plainError } from "./ui.js";
import { theme, home, appHome, exec, readTextFile, notify, shared, setShared } from "herdr";
import { terminals } from "./live.js";
import { pilotFor, headerDetail, apTarget, apArgv, readDue } from "./core/autopilot.js";

const FILE = () => `${home()}/.herdr/tasks/.autopilot.json`;
const CLI = () => `${appHome()}/mods/tasks/bin/herdr-task`;
// Wide enough for "Autopilot  Next 14:30"; a narrow header shows the switch only.
export const CHIP_W = 150, CHIP_COMPACT_W = 28, COMPACT_BELOW = 480;
const CHIP_H = 22;

// Where the Coordinator in this terminal (or waiting in this lazy slot) keeps its Autopilot: { machine, space }
// (machine null: this computer), else null.
export function apSpace(address, lazy) {
  const labels = address && !lazy ? terminals().find((x) => x.address === address)?.labels : null;
  return apTarget(address, labels, lazy);
}

const keyOf = (t) => (t ? `${t.machine ?? ""}|${t.space}` : null);

const sig = (a) => JSON.stringify([a?.on, a?.next_run, Boolean(a?.pending), Boolean(a?.inflight), a?.every, a?.events]);

// Reads this header's space from the file; redraws only when what the switch shows changed.
export function apPoll(view, cx) {
  const target = view.apTarget;
  if (!target || view.apBusy) return;
  if (target.machine) return apPollRemote(view, target, cx);
  const space = target.space;
  const key = view.apFor;
  cx.spawn(async (cx) => {
    let a = null;
    // What applies here: the space's own, else Everywhere's (core/autopilot.js, herdr-task's rule).
    try { a = pilotFor(JSON.parse((await readTextFile(FILE())) ?? "{}"), space); } catch { a = { on: false }; }
    if (view.apFor !== key || view.apBusy) return;
    // On with its heartbeat maybe empty: looked at now and then (about every 30 s) until written.
    if (a.on && view.apBlank !== false && (view.apBeat = (view.apBeat ?? 0) + 1) % 8 === 1) checkBlank(view, target, cx);
    if (!a.on) view.apBlank = null;
    if (view.ap && sig(a) === sig(view.ap)) return;
    view.ap = a;
    cx.notify();
  });
}

// Another machine's space: read through herdr-task there, at most every 15 s and right after a flip. A failed read
// keeps what is shown, with no toast. Its answer says whether the heartbeat is still empty.
function apPollRemote(view, target, cx) {
  const key = view.apFor;
  if (view.apReading || !readDue(view.apReadAt, Date.now(), view.apForce)) return;
  view.apReading = true;
  view.apReadAt = Date.now();
  view.apForce = false;
  cx.spawn(async (cx) => {
    let a = null;
    try { a = await ap(["show"], target); } catch {}
    view.apReading = false;
    if (!a || view.apFor !== key || view.apBusy) return;
    const blank = a.on ? Boolean(a.heartbeat_blank) : null;
    if (view.ap && sig(a) === sig(view.ap) && blank === view.apBlank) return;
    view.ap = a;
    view.apBlank = blank;
    cx.notify();
  });
}

// Whether this space's heartbeat is still empty (view.apBlank); redraws when that changes.
function checkBlank(view, target, cx) {
  const key = view.apFor;
  cx.spawn(async (cx) => {
    let blank = null;
    try { const shown = await ap(["show"], target); blank = shown.heartbeat_blank ?? (!shown.heartbeat || (await blankHeartbeat(shown.heartbeat))); } catch {}
    if (view.apFor !== key || blank === null || blank === view.apBlank) return;
    view.apBlank = blank;
    cx.notify();
  });
}

// Called from render: a new space (or a nudge after a flip) reads the file again.
export function apWatch(view, target, cx) {
  const bump = shared("autopilot.at") ?? 0;
  const key = keyOf(target);
  if (key === view.apFor && bump === view.apBump) return;
  if (key !== view.apFor) { view.ap = null; view.apBlank = null; view.apBeat = 0; view.apReadAt = null; view.apReading = false; }
  // A flip (here or in another header) is read again at once.
  else view.apForce = true;
  view.apFor = key;
  view.apTarget = target;
  view.apBump = bump;
  if (target) cx.timer.after(0, (cx) => apPoll(view, cx));
}

// What follows "Autopilot" while on (core/autopilot.js, the web's header too).
const detail = (a) => headerDetail(a);

// The switch as Shepherdr settings draws its toggles, header-sized; the knob slides.
export function headerKnob(t, on, pane) {
  return div().relative().w(28).h(16).flex_none().rounded(8).bg(on ? t.accent : t.hover)
    .child(div().id(`ap-knob-${pane}`).absolute().top(2).left(on ? 14 : 2).size(12).rounded(6)
      .bg(on ? t.accent_foreground : t.muted).transition("left", 120));
}

export function apChip(view, t, target, pane, compact) {
  const a = view.ap;
  const on = Boolean(a?.on);
  return h_flex().id(`ap-${pane}`).flex_none().w(compact ? CHIP_COMPACT_W : CHIP_W).h(CHIP_H).gap(7).items_center()
    .text_size(TEXT.label).cursor_pointer()
    .on_click((_e, cx) => { cx.stop_propagation(); apToggle(view, target, cx); })
    // Tooltips are a name at most (DECISIONS.md): only the compact switch, which hides its word.
    .when(compact, (el) => el.tooltip("Autopilot"))
    .child(headerKnob(t, on, pane))
    .when(!compact, (el) => el
      .child(div().flex_none().font_medium().text_color(on ? t.foreground : t.muted).child("Autopilot"))
      .when(on, (el) => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim)
        .when(Boolean(a?.inflight), (el) => el.loop("opacity", { from: 0.35, to: 1, period: 1200 }))
        .child(detail(a)))));
}

// herdr-task autopilot <args> --space <space> (on the space's machine when that is another): its JSON, or throws with its words.
async function ap(args, target) {
  const r = await exec(CLI(), apArgv(target, args)).catch((e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) }));
  let out = null;
  try { out = JSON.parse(r.stdout); } catch {}
  if (r.code !== 0 || !out || out.error) throw new Error(out?.error ?? (r.stderr || "herdr-task failed").replace(/^herdr-task: /, "").trim());
  return out;
}

// The heartbeat as herdr-task first writes it: unchanged counts as empty.
let starter = null;
async function blankHeartbeat(file) {
  const text = await readTextFile(file).catch(() => null);
  if (!text?.trim()) return true;
  if (starter === null) {
    const r = await exec("python3", ["-c", "import sys; sys.path.insert(0, sys.argv[1]); from herdr_task.autopilot import STARTER; sys.stdout.write(STARTER)",
      `${appHome()}/mods/tasks/bin`]).catch(() => null);
    starter = r?.code === 0 ? r.stdout : "";
  }
  return Boolean(starter) && text.trim() === starter.trim();
}

// Settings › Autopilot: one setting for every space (Everywhere's page).
const openAutopilot = (_target) => openSettings({ section: "autopilot" });

// "Write a heartbeat": after the switch while it's on and its heartbeat is still empty.
export function apHeartbeatLink(view, target, pane) {
  return view.ap?.on && view.apBlank === true ? link(`ap-beat-${pane}`, "Write a heartbeat", () => openAutopilot(target)) : null;
}

// Flips it. On with an empty heartbeat still turns on; the header then offers "Write a heartbeat".
function apToggle(view, target, cx) {
  // A remote space whose first read failed still flips (off until its Coordinator's machine answers).
  const was = view.ap ?? (target.machine ? { on: false } : null);
  if (!was || view.apBusy) return;
  const on = !was.on;
  view.apBusy = true;
  // It flips at once; herdr-task's answer then says the rest.
  view.ap = on ? { ...was, on } : { ...was, on, next_run: null, pending: null, inflight: null };
  cx.notify();
  cx.spawn(async (cx) => {
    try {
      view.ap = await ap([on ? "on" : "off"], target);
      if (target.machine) view.apBlank = on ? Boolean(view.ap.heartbeat_blank) : null;
      else if (on) checkBlank(view, target, cx);
    } catch (e) {
      view.ap = was;
      toast({ title: `Autopilot didn't turn ${on ? "on" : "off"}`, body: plainError(e), level: "error" });
    }
    view.apBusy = false;
    view.apForce = true;
    setShared("autopilot.at", Date.now());
    cx.notify();
  });
}
