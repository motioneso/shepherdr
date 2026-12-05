// A task's Description: the text the task was made with (its prompt), read from and saved to
// herdr-task on the task's machine. A child of the Tasks panel's task view (taskwhere.js), picked
// in its header. It reads only while shown: on showing, then every 3 s, and never over an unsaved edit.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea } from "gpui-base";
import { button, RADIUS } from "./ui.js";
import { exec, theme, shared, setShared, appHome } from "herdr";
import { shown } from "./taskwhere.js";
import { codeBlock, splitCode } from "./codecopy.js";

const DESC = "tasks-thread-desc";
const EVERY = 3000;

const keyOf = () => {
  const th = shared("tasks.thread");
  return th?.key && th?.task ? JSON.stringify([th.key.machine ?? null, th.key.folder, th.task, th.at ?? 0]) : null;
};

const CLI = () => `${appHome()}/mods/tasks/bin/herdr-task`;
const onArgs = (k) => (k.machine ? ["--on", k.machine] : []);

async function save(text) {
  const th = shared("tasks.thread");
  const k = th.key;
  const r = await exec(CLI(), [...onArgs(k), "edit", "--json", "--folder", k.folder, `--prompt=${text}`, th.task]);
  let out = null;
  try { out = JSON.parse(r.stdout || "null"); } catch {}
  if (r.code !== 0 || !out || out.error) throw new Error(out?.error || r.stderr?.trim() || "herdr-task failed");
}

async function ask() {
  const th = shared("tasks.thread");
  const k = th?.key;
  const r = await exec(CLI(), [...onArgs(k), "show", th.task, "--json", "--folder", k.folder]);
  let out = null;
  try { out = JSON.parse(r.stdout || "null"); } catch {}
  if (r.code !== 0 || !out || out.error) return { error: out?.error || r.stderr?.trim() || "herdr-task failed" };
  const task = out.task ?? out;
  return { title: task.title ?? "", text: String(task.prompt ?? "").trim(), notes: Array.isArray(task.notes) ? task.notes : [] };
}

export default class Description extends View {
  init(_props, cx) {
    this.res = null;
    this.key = null;
    this.at = 0;
    this.asking = false;
    this.saved = "";      // the text as the task has it
    this.busy = false;
    this.fail = null;
    this.notes = [];      // the task's notes, oldest first
    this.box = TextareaState.new({ placeholder: "Describe what this task should do" });
    // Starts about eight rows tall and grows with the text; the panel scrolls past that.
    this.box.set_auto_grow(8, 200);
    this.box.on("change", (_e, cx) => cx.notify());
    cx.timer.every(EVERY, (cx) => this.refresh(cx));
  }

  refresh(cx) {
    if (!shown(DESC) || this.asking) return;
    const key = keyOf();
    if (key !== this.key) { this.key = key; this.res = null; this.at = 0; this.fail = null; this.notes = []; this.notesAt = 0; this.box.set_value(""); this.saved = ""; this.loaded = false; this.codeMark = null; }
    if (!key) return cx.notify();
    // The panel hands over the description when a task opens: shown at once, no program to wait on.
    const given = shared("tasks.thread")?.prompt;
    if (typeof given === "string") {
      this.at = Date.now();
      // Only on opening: later passes must not replace what is being typed.
      if (!this.loaded) {
        const text = given.trim();
        this.res = { text };
        this.box.set_value(text); this.saved = text; this.loaded = true;
      }
      // The notes come from the task itself, read in the background beside the handed-over text.
      if (Date.now() - (this.notesAt ?? 0) < 15000) return cx.notify();
      this.notesAt = Date.now();
      this.asking = true;
      cx.spawn(async (cx) => {
        try { const r = await ask(); if (keyOf() === key && !r.error) this.notes = r.notes; } catch {}
        this.asking = false;
        cx.notify();
      });
      return cx.notify();
    }
    this.asking = true;
    cx.spawn(async (cx) => {
      let res;
      try { res = await ask(); } catch (e) { res = { error: String(e?.message ?? e) }; }
      this.asking = false;
      if (keyOf() === key) {
        this.res = res; this.at = Date.now();
        if (!res.error) this.notes = res.notes;
        // Fill the box on first read, and follow outside changes while it is unedited.
        const dirty = this.loaded && this.box.value() !== this.saved;
        if (!res.error && (!this.loaded || !dirty)) { this.box.set_value(res.text); this.saved = res.text; this.loaded = true; }
      }
      cx.notify();
    });
  }

  commit(text, cx) {
    if (this.busy) return;
    this.busy = true; this.fail = null; cx.notify();
    cx.spawn(async (cx) => {
      try {
        await save(text);
        this.saved = text;
        const th = shared("tasks.thread");
        if (th && typeof th.prompt === "string") setShared("tasks.thread", { ...th, prompt: text });
      }
      catch (e) { this.fail = `Couldn't save: ${e?.message ?? e}`; }
      this.busy = false;
      cx.notify();
    });
  }

  note(text, t, error) {
    return v_flex().flex_1().items_center().justify_center().px(24)
      .child(div().max_w(300).text_center().text_size(12.5).text_color(error ? t.ansi1 : t.dim).child(text));
  }

  // Notes sit under the description, oldest first: when, who, then the text.
  notesBlock(t) {
    const stamp = (at) => {
      const d = new Date(Number(at) || 0), p = (n) => String(n).padStart(2, "0");
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    };
    return v_flex().id("task-notes").mt(14).gap(8)
      .child(div().text_size(12).text_color(t.muted).child("Notes"))
      .children(this.notes.map((n, i) => v_flex().id(`task-note-${i}`).gap(2).px(10).py(6).rounded(RADIUS.control).border_1().border_color(t.border)
        .child(div().text_size(11).text_color(t.dim).child(`${stamp(n.at)} · ${n.by || "person"}`))
        .child(v_flex().gap(6).text_size(13).text_color(t.foreground).children(splitCode(n.text).map((p, j) => p.type === "code"
          ? codeBlock(this, `note-${i}-${j}`, p.lang, p.code)
          : div().child(p.text))))));
  }

  render(cx) {
    const t = theme();
    const key = keyOf();
    if (shown(DESC) && (this.key !== key || Date.now() - this.at >= EVERY)) cx.timer.after(0, (cx) => this.refresh(cx));
    const root = v_flex().id("task-desc").size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13);
    if (!key) return root.child(this.note("Open a task from the list to see its description.", t));
    const res = this.key === key ? this.res : null;
    if (!res) return root.child(this.note("Reading the task…", t));
    if (res.error) return root.child(this.note(`Couldn't read the task: ${res.error}`, t, true));
    const text = String(this.box.value() ?? "");
    const dirty = text !== this.saved;
    return root
      .child(h_flex().h(34).flex_none().px(14).gap(6).items_center().border_b(1).border_color(t.border).text_size(12).text_color(t.muted)
        .child(div().flex_1().child(dirty ? "Description (unsaved)" : "Description"))
        .when(dirty && !this.busy, (el) => el.child(button("desc-revert", "Revert", { kind: "plain", size: "xs", onClick: (_e, cx) => { this.box.set_value(this.saved); this.fail = null; cx.notify(); } })))
        .child(button("desc-save", this.busy ? "Saving…" : "Save", { kind: "primary", size: "xs", disabled: !dirty || this.busy, onClick: (_e, cx) => this.commit(text, cx) })))
      .when(Boolean(this.fail), (el) => el.child(div().flex_none().px(14).py(6).text_size(12).text_color(t.ansi1).child(this.fail)))
      .child(div().id("task-desc-body").flex_1().min_h(0).overflow_y_scrollbar().p(10)
        .child(Textarea.new(this.box).w_full().px(10).py(8).rounded(RADIUS.control).border_1().border_color(t.input).bg(t.background).text_size(13).text_color(t.foreground))
        .when(this.notes.length > 0, (el) => el.child(this.notesBlock(t))));
  }
}
