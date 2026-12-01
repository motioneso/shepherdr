// Coordinator views, by props().view:
//   "close"         dialog: close a coordinator that has live workers ({ tab })
//   "agents"        popup: restart an agent tab as another installed agent ({ terminal })
//   "restart-confirm" / "restart-wait" / "restart-force" / "restart-after"
//                   dialogs: the restart button's screens (restart.py has the run they show)
//   "instructions"  pane: the coordinator template, editable, saved as you type
// Starting, restarting and closing live in coordinator.js and the *.sh scripts beside it.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState } from "gpui-base";
import { props, theme, settings, knownAgents, closeOverlay, home, exec, readTextFile, writeTextFile, watchFolder, shared, setShared } from "herdr";
import { terminals, inRender } from "./live.js";
import { coordinatorIn, workersOf, entryFor, restartAgent, closeCoordinator, taskOf, switchTask,
  restartCommand, restartStatus, restartCounts, restartLast, openRestart } from "./coordinator.js";
import { TEXT, H, RADIUS, button as uiButton, heading, dialogFooter, plainError } from "./ui.js";
// Switch agent's words: core/menus.js (the web app's Switch agent reads the same).
import { SWITCH_AGENT } from "./core/menus.js";
// The instructions view's words (its note per role, Saved., Done): core/settings.js (the web app's editor reads the same).
import { INSTRUCTIONS } from "./core/settings.js";
import { broadcastInit, broadcastRelease, broadcastDraw } from "./broadcast.js";

// The instructions view edits props.file (default: the coordinator template); props.role picks its note.
// Panes saved before the roles became templates name the old files: they open the templates.
const TEMPLATES = () => `${home()}/.config/herdr-core/templates`;
const MOVED = () => ({ [`${TEMPLATES()}/coordinator.md`]: `${TEMPLATES()}/assistant.md`,
  [`${home()}/.herdr/instructions/worker.md`]: `${TEMPLATES()}/worker.md`, [`${home()}/.herdr/instructions/reviewer.md`]: `${TEMPLATES()}/reviewer.md` });
const FILE = () => { const f = props()?.file ?? `${TEMPLATES()}/assistant.md`; return MOVED()[f] ?? f; };
const DIR = () => FILE().split("/").slice(0, -1).join("/");
const NOTES = INSTRUCTIONS.notes;
const NOTE = () => NOTES[props()?.role] ?? NOTES.coordinator;

// The restart screens' words (the phone shows the same).
const RESTART = {
  confirmTitle: "Restart the box?",
  confirm: (m, k) => `This asks all ${m} agents in ${k} ${k === 1 ? "space" : "spaces"} to finish what they're running, write down where they are, and stop. Nothing gets killed. When every agent has stopped, the box restarts by itself, logs back in, and wakes each agent from its notes.`,
  notNow: "Not now", start: "Start wind-down",
  waiting: (n, m) => `Winding down (${n} of ${m} stopped)`,
  running: (runs, min) => `Waiting on ${runs}, ${min} min so far`,
  writing: "Writing notes", stopped: "Stopped", silent: "Not answering",
  cancel: "Cancel", force: "Restart now anyway",
  rebooting: "Restarting the box", resuming: "Waking the agents from their notes",
  rebootFailed: "Reboot didn't happen", tryAgain: "Try again",
  forceTitle: "Restart now anyway?", forceBack: "Go back", forceGo: "Restart now",
  forceBody: "These agents have not stopped. Restarting now ends whatever they are still running.",
  forceIdle: "Has not stopped yet",
  backAt: (t) => `Back up at ${t}`, restartedAt: (t, n) => `Restarted at ${t}. ${n} ${n === 1 ? "agent" : "agents"} woke from their notes.`,
  back: "Working again", failed: "Did not come back", held: "Waiting on you", blocked: "Was waiting on you, still is", done: "Done",
};
const clock = (ms) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
const label = (rec) => String(rec.where ?? rec.address).replace(" / ", " \u00b7 ");
// One agent's line while winding down.
const windText = (rec) => rec.status === "running"
  ? RESTART.running((rec.runs ?? []).join(", "), Math.max(0, Math.floor((Date.now() - (rec.since_ms ?? Date.now())) / 60000)))
  : rec.status === "stopped" ? RESTART.stopped : rec.status === "silent" ? RESTART.silent : RESTART.writing;
const unfinished = (run) => Object.values(run.agents ?? {}).filter((r) => r.status !== "stopped");

export default class Coordinator extends View {
  init(_props, cx) {
    const view = props()?.view;
    if (view?.startsWith("restart-")) this.machine = props()?.machine ?? "";
    if (view === "broadcast") {
      broadcastInit(this, cx);
    } else if (view === "close") {
      this.stop = true;
      this.handle = cx.focus_handle();
      this.handle.focus();
    } else if (view === "restart-confirm") {
      this.handle = cx.focus_handle();
      this.handle.focus();
      cx.spawn(async (cx) => {
        try {
          await restartCommand("status", this.machine, "--json");
          this.counts = await restartCounts(this.machine);
        } catch (e) { this.error = plainError(e); }
        cx.notify();
      });
    } else if (view === "restart-wait" || view === "restart-force") {
      this.handle = cx.focus_handle();
      this.handle.focus();
      this.run = null;
      // Every 2 s while open. A run that has ended closes the screen (the window's header opens the After screen).
      // A failed read keeps what was shown and tries again.
      cx.spawn(async (cx) => {
        while (!this.gone) {
          const run = await restartStatus(this.machine);
          if (this.gone) return;
          if (run && !run.id) { closeOverlay(props().overlay); return; }
          if (run) { this.run = run; cx.notify(); }
          await cx.sleep(2000);
        }
      });
    } else if (view === "restart-after") {
      this.handle = cx.focus_handle();
      this.handle.focus();
      cx.spawn(async (cx) => { this.last = await restartLast(this.machine); cx.notify(); });
    } else if (view === "agents") {
      this.agents = null;
      this.handle = cx.focus_handle();
      this.handle.focus();
      cx.spawn(async (cx) => {
        try { this.agents = await knownAgents(); } catch { this.agents = []; }
        cx.notify();
      });
    } else if (view === "instructions") {
      this.load(cx);
      // Someone else edited the file (another pane, an editor): show theirs unless we're mid-edit.
      cx.spawn(async (cx) => {
        let w = null;
        for (;;) {
          // At most 5 s per wait, so a reload's old build ends at its next cx use.
          w ??= watchFolder(DIR());
          const changed = await Promise.race([w, cx.sleep(5000)]);
          if (!changed) continue;
          w = null;
          if (!changed.some((p) => p === FILE() || p === DIR()) || this.pending) continue;
          const text = await readTextFile(FILE());
          if (text !== null && text !== this.saved) { this.raw = text; this.saved = text; this.code?.set_value(text); cx.notify(); }
        }
      });
    }
  }

  load(cx) {
    cx.spawn(async (cx) => {
      // A file not there yet is made on the first save (expected: null).
      this.raw = await readTextFile(FILE()).catch(() => null);
      this.saved = this.raw ?? "";
      const t = theme();
      this.code = EditorState.new({
        language: "markdown", value: this.saved, soft_wrap: true, line_numbers: false,
        font_family: settings().font_family, font_size: 12.5,
        syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 },
      });
      // Saved shortly after typing stops, not on every key.
      this.code.on("change", (_e, cx) => {
        this.pending?.cancel();
        this.pending = cx.timer.after(600, (cx) => this.save(cx));
      });
      cx.notify();
    });
  }

  save(cx) {
    this.pending = null;
    const text = this.code.value();
    if (text === this.saved) return;
    cx.spawn(async (cx) => {
      try {
        if (this.raw === null) await exec("mkdir", ["-p", DIR()]);
        await writeTextFile(FILE(), text, this.raw === null ? null : this.saved);
        this.raw = text;
        this.saved = text;
        this.error = null;
        this.status = INSTRUCTIONS.saved;
      } catch (e) {
        this.error = INSTRUCTIONS.notSaved(e?.message ?? e);
      }
      cx.notify();
    });
  }

  async close(cx) {
    this.gone = true;
    broadcastRelease(this);
    if (this.pending && this.code && this.code.value() !== this.saved) await writeTextFile(FILE(), this.code.value(), this.raw === null ? null : this.saved).catch(() => {});
  }

  // One copy of Herdr's live lists for the whole render (live.js): past ~50 ms Herdr stops it.
  render(cx) {
    return inRender(() => this.draw(cx));
  }

  draw(cx) {
    const view = props()?.view;
    if (view === "broadcast") return broadcastDraw(this, cx);
    if (view === "close") return this.closeDialog();
    if (view === "agents") return this.agentMenu();
    if (view === "restart-confirm") return this.restartConfirm();
    if (view === "restart-wait") return this.restartWait();
    if (view === "restart-force") return this.restartForce();
    if (view === "restart-after") return this.restartAfter();
    return this.instructions();
  }

  // As a pane, or as a dialog over Settings (props.overlay, props.title): then a title and Done.
  instructions() {
    const t = theme();
    const p = props();
    return v_flex().size_full().min_h(0).bg(t.background)
      .when(Boolean(p?.overlay), (el) => el.child(h_flex().flex_none().h(44).pl(16).pr(8).gap(12).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(TEXT.body).font_semibold().text_color(t.foreground).child(p.title ?? INSTRUCTIONS.title))
        .child(uiButton("instructions-done", INSTRUCTIONS.done, { kind: "primary", onClick: () => closeOverlay(p.overlay) }))))
      .child(this.code
        ? div().flex_1().min_h(0).px(6).pt(6).child(Editor.new(this.code))
        : div().flex_1())
      .child(h_flex().flex_none().px(12).py(8).gap(12).items_start().border_t(1).border_color(t.border).text_size(12)
        .child(div().flex_1().min_w(0).text_color(t.dim).child(NOTE()))
        .when(Boolean(this.error || this.status), (el) => el.child(div().flex_none().text_color(this.error ? t.blocked : t.dim).child(this.error ?? this.status))));
  }

  // Restart this tab's agent as another installed one.
  agentMenu() {
    const t = theme();
    const p = props();
    const k = terminals().find((x) => x.address === p.terminal);
    const list = (this.agents ?? []).filter((a) => a.installed);
    const current = k && entryFor(k, list);
    const pick = (a) => {
      closeOverlay(p.overlay);
      if (!k || a === current) return;
      // A task's agent switches through herdr-task, which keeps the task's tab and folder.
      if (taskOf(k)) switchTask(k, a.key);
      else restartAgent(k, a.run);
    };
    return v_flex().id("agents").track_focus(this.handle).w_full().min_h(0).p(5).bg(t.popover).text_size(TEXT.body)
      .on_key_down((e) => {
        if (e.key === "escape") closeOverlay(p.overlay);
        const a = /^[1-9]$/.test(e.key) ? list[Number(e.key) - 1] : null;
        if (a) pick(a);
      })
      .child(div().px(8).child(heading(SWITCH_AGENT.title)))
      .when(this.agents === null, (el) => el.child(div().px(8).py(6).text_color(t.dim).child(SWITCH_AGENT.loading)))
      .children(list.map((a, i) => {
        const on = a === current;
        return h_flex().id(`agent-${a.key}`).h(H.lg).px(8).gap(8).rounded(RADIUS.control).items_center().flex_none()
          .text_color(on ? t.dim : t.foreground)
          .when(!on, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => pick(a)))
          .child(div().size(16).flex_none().flex().items_center().justify_center()
            .child(a.tint ? svg(a.icon).size(14).flex_none().text_color(on ? t.dim : t.foreground) : image(a.icon).size(14).flex_none()))
          .child(div().flex_1().min_w(0).truncate().child(a.name))
          .child(div().flex_none().text_size(TEXT.label).text_color(t.dim).child(on ? SWITCH_AGENT.current : i < 9 ? String(i + 1) : ""));
      }));
  }

  // The restart screens share one frame: a title, a body that fills, a footer.
  restartFrame(id, title, body, footer, onEnter = null) {
    const t = theme();
    return v_flex().id(id).track_focus(this.handle).size_full().min_h(0).p(18).gap(12).bg(t.popover).text_size(TEXT.body)
      .on_key_down((e, cx) => {
        if (e.key === "escape") closeOverlay(props().overlay);
        else if (e.key === "enter" && onEnter) onEnter(cx);
        else return;
        cx.stop_propagation();
      })
      .child(div().text_size(TEXT.title).font_semibold().text_color(t.foreground).child(title))
      .child(body)
      .child(footer);
  }

  // Runs a restart command; a refusal shows in the footer's note.
  async restartDo(cx, verb, then) {
    try {
      const result = await restartCommand(verb, this.machine, ...(verb === "start" ? ["--json"] : []));
      if (verb === "start") {
        setShared("restart.machine", this.machine);
        let id = null;
        try { id = JSON.parse(result)?.id ?? null; } catch { /* status polling can recover the run id */ }
        setShared("restart.run", id);
      } else if (verb === "cancel" && shared("restart.machine") === this.machine) {
        setShared("restart.machine", null);
        setShared("restart.run", null);
      }
      this.error = null;
      then?.();
    } catch (e) {
      this.error = plainError(e) || "That did not work. Try again.";
    }
    cx.notify();
  }

  // One row per agent: its name at the left, its state at the right.
  restartRows(rows) {
    const t = theme();
    return v_flex().id("restart-rows").flex_1().min_h(0).overflow_y_scroll().gap(6)
      .children(rows.map(([name, text, dim], i) => h_flex().id(`restart-row-${i}`).gap(12).items_start().flex_none()
        .child(div().flex_1().min_w(0).truncate().text_color(dim ? t.dim : t.foreground).child(name))
        .child(div().flex_none().max_w(260).text_color(dim ? t.dim : t.muted).child(text))));
  }

  restartConfirm() {
    const t = theme();
    const go = (cx) => this.restartDo(cx, "start", () => { closeOverlay(props().overlay); openRestart("restart-wait", this.machine); });
    const n = this.counts;
    return this.restartFrame("restart-confirm", this.machine ? `Restart ${this.machine}?` : RESTART.confirmTitle,
      div().flex_1().text_color(t.muted).child(n ? RESTART.confirm(n.agents, n.spaces) : ""),
      dialogFooter({ cancelLabel: RESTART.notNow, onCancel: () => closeOverlay(props().overlay), note: this.error ?? "", error: Boolean(this.error),
        primary: { id: "restart-start", label: RESTART.start, disabled: !n, onClick: (_e, cx) => go(cx) } }),
      (cx) => { if (n) go(cx); });
  }

  restartWait() {
    const t = theme();
    const run = this.run;
    const failed = run?.phase === "rebooting" && run.reboot_failed;
    const winding = !run || run.phase === "winding-down";
    const recs = Object.values(run?.agents ?? {});
    const order = { running: 0, silent: 1, asked: 2, writing: 2, stopped: 3 };
    const rows = recs.filter((r) => winding || r.status === "held").sort((a, b) => (order[a.status] ?? 2) - (order[b.status] ?? 2))
      .map((r) => [label(r), winding ? windText(r) : RESTART.held, r.status === "stopped"]);
    const title = failed ? RESTART.rebootFailed : !run ? RESTART.waiting(0, 0) : winding ? RESTART.waiting(run.stopped, run.total)
      : run.phase === "rebooting" ? RESTART.rebooting : RESTART.resuming;
    const cancel = (cx) => this.restartDo(cx, "cancel", () => closeOverlay(props().overlay));
    const footer = failed
      ? dialogFooter({ cancelLabel: RESTART.cancel, onCancel: (_e, cx) => cancel(cx), note: this.error ?? "", error: Boolean(this.error),
          primary: { id: "restart-retry", label: RESTART.tryAgain, onClick: (_e, cx) => this.restartDo(cx, "retry") } })
      : winding
        ? dialogFooter({ cancelLabel: RESTART.cancel, onCancel: (_e, cx) => cancel(cx), note: this.error ?? "", error: Boolean(this.error),
            primary: { id: "restart-force", label: RESTART.force, disabled: !run, onClick: () => { closeOverlay(props().overlay); openRestart("restart-force", this.machine); } } })
        : div().h(H.lg).flex_none();
    return this.restartFrame("restart-wait", title,
      failed ? div().flex_1().text_color(t.muted).child("The box did not restart. Try again, or cancel and the agents carry on where they stopped.")
        : this.restartRows(winding || run?.phase === "resuming" ? rows : []), footer);
  }

  // The second confirm: each busy agent and what it would lose.
  restartForce() {
    const run = this.run;
    const rows = unfinished(run ?? {}).map((r) => [label(r), (r.runs ?? []).join(", ") || RESTART.forceIdle, false]);
    const t = theme();
    return this.restartFrame("restart-force", RESTART.forceTitle,
      v_flex().flex_1().min_h(0).gap(10)
        .child(div().text_color(t.muted).child(RESTART.forceBody))
        .child(this.restartRows(rows)),
      dialogFooter({ cancelLabel: RESTART.forceBack, onCancel: () => { closeOverlay(props().overlay); openRestart("restart-wait", this.machine); },
        note: this.error ?? "", error: Boolean(this.error),
        primary: { id: "restart-go", label: RESTART.forceGo, disabled: !run, onClick: (_e, cx) => this.restartDo(cx, "force", () => { closeOverlay(props().overlay); openRestart("restart-wait", this.machine); }) } }));
  }

  restartAfter() {
    const t = theme();
    const run = this.last;
    const recs = Object.values(run?.agents ?? {});
    const back = recs.filter((r) => r.status === "back").length;
    const text = (r) => r.status === "back" ? (r.blocked ? RESTART.blocked : RESTART.back) : r.status === "failed" ? RESTART.failed : r.status === "held" ? RESTART.held : RESTART.done;
    return this.restartFrame("restart-after", run?.done_ms ? RESTART.backAt(clock(run.done_ms)) : "",
      v_flex().flex_1().min_h(0).gap(10)
        .child(div().text_color(t.muted).child(run?.reboot_ms ? RESTART.restartedAt(clock(run.reboot_ms), back) : ""))
        .child(this.restartRows(recs.map((r) => [label(r), text(r), false]))),
      dialogFooter({ cancelLabel: RESTART.done, onCancel: () => closeOverlay(props().overlay) }));
  }

  // Close a coordinator that still has workers: stop them, or let them finish on their own.
  closeDialog() {
    const t = theme();
    const p = props();
    const coord = coordinatorIn(p.tab);
    const n = workersOf(coord).length;
    const confirm = () => {
      closeOverlay(p.overlay);
      if (coord) closeCoordinator(p.tab, coord, n && this.stop ? "stop" : "keep");
    };
    const choice = (id, stop, title, detail) => {
      const on = this.stop === stop;
      return h_flex().id(id).gap(10).p(10).items_start().rounded(RADIUS.card).border(1).border_color(on ? t.accent : t.border)
        .when(on, (el) => el.bg(t.selected)).cursor_pointer().hover((s) => s.bg(on ? t.selected : t.hover))
        .on_click((_e, cx) => { this.stop = stop; cx.notify(); })
        .child(div().mt(2).size(14).flex_none().rounded(7).border(1.5).border_color(on ? t.accent : t.input).flex().items_center().justify_center()
          .when(on, (el) => el.child(div().size(6).rounded(3).bg(t.accent))))
        .child(v_flex().gap(2).flex_1().min_w(0)
          .child(div().font_medium().text_color(t.foreground).child(title))
          .child(div().text_size(12).text_color(t.muted).child(detail)));
    };
    return v_flex().id("close-coordinator").track_focus(this.handle).size_full().min_h(0).p(18).gap(12).bg(t.popover).text_size(13)
      .on_key_down((e, cx) => {
        if (e.key === "enter") confirm();
        else if (e.key === "escape") closeOverlay(p.overlay);
        else if (e.key === "up" || e.key === "down") this.stop = !this.stop;
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(div().text_size(TEXT.title).font_semibold().text_color(t.foreground).child("Close the Coordinator?"))
      .child(div().text_size(TEXT.body).text_color(t.muted).child(n
        ? `It has ${n} worker${n > 1 ? "s" : ""} running. Their branches and worktrees stay either way.`
        : "It has no workers running."))
      .when(n > 0, (el) => el
        .child(choice("stop", true, "Stop its workers", "Ends the agents it started and closes their tabs."))
        .child(choice("keep", false, "Let them finish", "Workers keep running in their own tabs, on their own.")))
      .child(div().flex_1())
      .child(dialogFooter({ onCancel: () => closeOverlay(p.overlay), primary: { id: "confirm", label: "Close Coordinator", onClick: confirm } }));
  }
}
