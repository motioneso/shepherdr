// Inbox: cards agents post for the person (a question that blocks work, or an answer to something
// asked for). Cards live on the machine the agent runs on (herdr-inbox). This panel lists them,
// shows one in full, and sends the reply into the posting agent's chat as "Re: <task or title> - <reply>".
// All host calls run in timers or click handlers. A draw only reads fields and spaces() once.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea, TextView } from "gpui-base";
import { spaces, agents, terminals, panes, exec, theme, shared, setShared, nextCommand, settings, run, layout, appHome } from "herdr";
import { button, link, plainError, TEXT, RADIUS } from "./ui.js";
import { sendAsPerson } from "./person-send.js";
import * as attach from "./attach.js";
import { codeBlock, splitCode } from "./codecopy.js";
import { openCards, doneCards, badgeCount, mergeCards, replyLine, reroutedReplyLine, reroutedLabel, heldLabel, addressOf, fallbackAgent, doneArgs, skipWhileRunning, linkify, chatTarget, boxRows } from "./cards.js";

const ICON = "mods/inbox/inbox.svg";
const GONE = "That agent is gone, and nobody else is in its space. Your reply was not sent.";
const CLI = ["-c", '[ -x "$HOME/.local/bin/herdr-inbox" ] || exit 127; exec "$HOME/.local/bin/herdr-inbox" "$@"', "x"];
const KEY = (m) => m ?? "";

const ago = (ms) => {
  const m = Math.floor((Date.now() - ms) / 60000);
  if (m < 1) return "just now";
  return m < 60 ? `${m}m ago` : m < 1440 ? `${Math.floor(m / 60)}h ago` : `${Math.floor(m / 1440)}d ago`;
};

const THUMB = 56;
// A macOS file chooser (several files); Linux uses the chat's portal picker.
const MAC_PICK = 'set fs to choose file with multiple selections allowed\nset out to {}\nrepeat with f in fs\nset end of out to POSIX path of f\nend repeat\nset AppleScript\'s text item delimiters to linefeed\nreturn out as text';

const KIND = { question: "Question", answer: "Answer" };

export default class Inbox extends View {
  init(_props, cx) {
    this.lists = new Map();     // machine key -> last good cards
    this.sentTo = new Map();    // "<machine>:<id>" -> rerouted label, preserved across reloads if CLI lacks --sent-to
    this.down = new Set();      // machine keys that failed their last load
    this.machines = [];         // distinct remote machines of the open spaces
    this.drawn = Date.now();    // last draw, so a copy that is gone can be told from a live one
    this.openId = null;         // card shown in full
    this.hot = null;            // open row under the pointer (its x shows)
    this.showDone = false;
    this.note = null;           // message under the reply box
    this.sending = false;
    this.gen = 0;               // bumps when a card is closed here, to drop older in-flight loads
    this.box = TextareaState.new({ placeholder: "Your reply" });
    this.box.set_rows(1);
    this.lineH = 0;             // measured height of one line, layout px
    this.textH = 0;             // measured height of the reply wrapped at the box's width
    this.box.on("change", (_e, cx) => cx.notify());
    this.files = [];            // attachments for the open card's reply: { path, name, image, temp }
    this.busy = 0;              // pastes or picks still being read; Send waits for them
    this.views = {};            // image path -> { rel, w, h } for thumbnails
    this.viewAsked = new Set();
    // A paste with no text: the clipboard's image or copied files become attachments.
    this.box.on("paste_other", (_e, cx) => this.paste(cx));
    // The textarea says Enter as "submit" (Shift+Enter stays its new line), as in the chat composer.
    this.box.on("submit", (e, cx) => {
      if (e?.shift || !this.replyCard) return;
      // Enter's new line lands around the submit: take it out now and again just after.
      const strip = () => { const v = this.box.value(); if (/\n$/.test(v)) this.box.set_value(v.replace(/\n+$/, "")); };
      strip();
      cx.timer.after(0, strip);
      this.send(this.replyCard, this.box.value(), cx);
    });
    // One load at a time, so a slow machine cannot stack calls or return an old list over a new one.
    this.load = skipWhileRunning(this.load.bind(this));
    cx.timer.every(4000, (cx) => cx.spawn(async (cx) => this.load(cx)));
    cx.timer.every(60000, (cx) => cx.notify());
    cx.spawn(async (cx) => this.load(cx));
    // "inbox.open-card" arrives from outside (a clicked notification); the card id waits in PENDING.
    cx.spawn(async (cx) => {
      await this.takePending(cx);
      for (;;) {
        const c = await nextCommand();
        // A copy that has not drawn lately is gone or hidden. It leaves the file for a live copy.
        if (c === "open-card" && Date.now() - this.drawn < 20000) await this.takePending(cx);
      }
    });
  }

  addFiles(list) {
    for (const f of list) if (!this.files.some((x) => x.path === f.path)) this.files.push(f);
    this.files = this.files.slice(0, 20);
  }

  // Forgets the draft's attachments (a pasted image nobody sent is removed from disk).
  clearFiles() {
    for (const f of this.files) attach.drop(f);
    this.files = [];
  }

  paste(cx) {
    if (this.sending) return;
    const at = this.openId;
    this.busy++;
    this.note = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const got = await attach.fromClipboard();
        // The card changed while it was read: the files belong to no open draft.
        if (at === this.openId) this.addFiles(got); else got.forEach((f) => attach.drop(f));
      } catch {
        this.note = "Couldn't read the pasted image. Try again.";
      }
      this.busy--;
      cx.notify();
    });
  }

  pick(cx) {
    if (this.sending) return;
    const at = this.openId;
    this.busy++;
    this.note = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const mac = (await exec("uname", ["-s"]))?.stdout?.trim() === "Darwin";
        const r = mac
          ? await exec("osascript", ["-e", MAC_PICK])
          : await exec("sh", ["-c", 'P=/usr/bin/python3; [ -x "$P" ] || P=python3; exec "$P" -I "$1"', "x", `${appHome()}/mods/chat/pick-files.py`]);
        // A cancelled Mac chooser exits non-zero with nothing to say.
        if (r.code !== 0 && !mac) this.note = "Couldn't open the file picker.";
        if (at === this.openId) this.addFiles(attach.paths(String(r.stdout ?? "").split(/\r?\n/).filter(Boolean)));
      } catch {
        this.note = "Couldn't open the file picker.";
      }
      this.busy--;
      cx.notify();
    });
  }

  // Thumbnails load through attach.viewable (image() reads from the app's folder).
  needViews(cx) {
    const want = this.files.filter((f) => f.image && !this.views[f.path] && !this.viewAsked.has(f.path)).map((f) => f.path);
    if (!want.length) return;
    for (const p of want) this.viewAsked.add(p);
    cx.timer.after(0, (cx) => cx.spawn(async (cx) => {
      Object.assign(this.views, await attach.viewable(want, null));
      cx.notify();
    }));
  }

  thumb(t, f) {
    const v = this.views[f.path];
    const box = div().relative().size(THUMB).flex_none().rounded(8).overflow_hidden().bg(t.raised);
    const edge = div().absolute().inset_0().rounded(8).border_1().border_color(t.foreground + "1a");
    if (!f.image) {
      return box.border_1().border_color(t.border).flex().items_center().justify_center()
        .child(svg("mods/chat/file.svg").size(16).text_color(t.dim));
    }
    if (!v) return box.child(edge);
    const c = attach.cover(v.w, v.h, THUMB);
    return box.child(image(v.rel).absolute().left(c.left).top(c.top).w(c.w).h(c.h)).child(edge);
  }

  // Opens the card named in the pending file, then removes the file.
  async takePending(cx) {
    try {
      // Claim the file by renaming it, so two clicks never read or delete each other's id.
      // A file older than 10 minutes is dropped unread.
      const script = 'f="$HOME/.herdr/open-card"; t="$f.$$"; mv "$f" "$t" 2>/dev/null || exit 1; '
        + 'if [ -n "$(find "$t" -mmin -10 2>/dev/null)" ]; then cat "$t"; fi; rm -f "$t"';
      const r = await exec("sh", ["-c", script]);
      const id = r.code === 0 ? r.stdout.trim() : "";
      if (!id) return;
      this.openId = id;
      this.note = null;
      this.box.set_value("");
      this.clearFiles();
      cx.notify();
    } catch {}
  }

  // Grows the reply box to its wrapped text, one to eight rows, then it scrolls.
  sizeBox() {
    // One spare row (pulled back by a negative margin) keeps the words from overflowing the box.
    const rows = boxRows(this.textH, this.lineH, Infinity);
    const want = Math.min(rows, 8);
    const spare = Boolean(this.lineH) && rows <= 8;
    const key = `${want}|${spare}`;
    if (key === this.boxKey) return;
    this.boxKey = key;
    this.spare = spare;
    this.box.set_rows(spare ? want + 1 : want);
  }

  // The card's task name: that task's chat in the Tasks panel, or a coordinator's own chat.
  openChat(card) {
    const t = chatTarget(card, terminals());
    if (!t) return;
    const has = (n, id) => Boolean(n && typeof n === "object") && (n.id === id || (n.children ?? []).some((c) => has(c, id)));
    if (t.kind === "agent") {
      const chat = t.terminal.labels?.["herdr.chat"];
      const all = panes();
      const thread = Object.entries(shared("chat.threads") ?? {}).find(([p, v]) => v?.terminal === t.address && all.some((x) => x.pane === p))?.[0];
      const p = all.find((x) => x.pane === chat && x.mod === "chat") ?? (thread && all.find((x) => x.pane === thread)) ?? all.find((x) => x.terminal === t.address);
      if (p) {
        const s = spaces().find((x) => x.tabs.some((b) => b.id === p.tab));
        if (s && !s.active) run("space.select", { id: s.id });
        run("tab.select", { id: p.tab });
        run("pane.focus", { pane: p.pane });
      } else run("terminal.peek", { terminal: t.address });
      return;
    }
    if (!has(layout(), "tasks-thread")) {
      if (t.address) run("terminal.peek", { terminal: t.address });
      return;
    }
    if (t.kind === "task") {
      setShared("tasks.thread", { terminal: t.address, task: card.task || null, title: card.title, at: Date.now() });
    }
    run("layout.select", { stack: "panel-body", child: "tasks" });
    run("layout.select", { stack: "tasks", child: t.kind === "list" ? "tasks-list" : "tasks-thread" });
    if (t.kind === "task" && has(layout(), "tasks-thread-body")) run("layout.select", { stack: "tasks-thread-body", child: "tasks-thread-chat" });
    run("layout.show", { id: "panel" });
  }

  async run(machine, args) {
    const r = await exec("sh", [...CLI, ...args], { on: machine ?? undefined });
    if (r.code !== 0) {
      const err = new Error(r.stderr?.trim() || `exit ${r.code}`);
      err.code = r.code;
      throw err;
    }
    return r.stdout;
  }

  // Local machine (null, when herdr-inbox exists locally) plus distinct remote machines of open spaces.
  async load(cx) {
    const gen = this.gen;
    const remotes = [...new Set(spaces().map((s) => s.machine).filter(Boolean))];
    const targets = [null, ...remotes];
    const active = new Set();
    await Promise.all(targets.map(async (m) => {
      const k = KEY(m);
      try {
        const out = JSON.parse(await this.run(m, ["list", "--state", "all", "--json"]));
        // A list read before a card was closed here is older than what is on screen.
        if (gen === this.gen) this.lists.set(k, out.cards ?? []);
        this.down.delete(k);
        active.add(m);
      } catch (e) {
        if (m === null && e?.code === 127) {
          this.lists.delete(k);
          this.down.delete(k);
          return;
        }
        this.down.add(k);
        active.add(m);
      }
    }));
    this.machines = targets.filter((m) => active.has(m));
    this.publish();
    cx.notify();
  }

  close(card, reply, sentTo = "") {
    this.gen++;
    if (sentTo) this.sentTo.set(`${card.machine ?? ""}:${card.id}`, sentTo);
    const patch = (list) => list.map((c) => (c.id === card.id ? { ...c, state: "done", reply, answered_at: Date.now(), ...(sentTo ? { sent_to: sentTo } : {}) } : c));
    for (const [k, list] of this.lists.entries()) this.lists.set(k, patch(list));
    this.publish();
  }

  all() {
    return mergeCards(this.machines, this.lists).map((c) => {
      if (c.sent_to) return c;
      const saved = this.sentTo.get(`${c.machine ?? ""}:${c.id}`);
      return saved ? { ...c, sent_to: saved } : c;
    });
  }

  publish() {
    const n = badgeCount(this.all());
    if (shared("inbox.open") !== n) setShared("inbox.open", n);
  }

  fallbackAgents() {
    const spList = spaces();
    const spaceNames = new Map(spList.map((s) => [s.id, s.name ?? ""]));
    const terms = new Map((terminals() ?? []).map((t) => [t.address, t]));
    const seen = new Set();
    const out = [];
    for (const a of agents() ?? []) {
      const k = terms.get(a.address);
      const labels = k?.labels ?? {};
      seen.add(a.address);
      out.push({
        ...a,
        role: labels["herdr.role"] ?? null,
        template: k?.template ?? null,
        task: labels["herdr.task"] ?? null,
        parent: k?.parent ?? null,
        space_name: spaceNames.get(a.space) ?? "",
      });
    }
    for (const k of terms.values()) {
      if (seen.has(k.address) || k.state !== "live") continue;
      const labels = k.labels ?? {};
      const isCoord = labels["herdr.role"] === "coordinator" || k.template === "coordinator" || k.template === "assistant";
      if (!isCoord) continue;
      const rawSpace = labels["herdr.coordinator.space"] || labels["herdr.space"] || "";
      if (!rawSpace) continue;
      const m = k.address.includes("/") ? k.address.split("/")[0] : null;
      const space = m && !rawSpace.includes("/") ? `${m}/${rawSpace}` : rawSpace;
      const rawTab = labels["herdr.coordinator.tab"] || labels["herdr.tab"] || "";
      const tab = rawTab && m && !rawTab.includes("/") ? `${m}/${rawTab}` : rawTab;
      const where = typeof labels.where === "string" && labels.where.includes(" / ") ? labels.where : "";
      out.push({
        address: k.address,
        space,
        tab,
        tab_name: where ? where.split(" / ").slice(1).join(" / ") : "",
        role: labels["herdr.role"] ?? null,
        template: k.template ?? null,
        task: labels["herdr.task"] ?? null,
        parent: k.parent ?? null,
        space_name: spaceNames.get(space) ?? (where ? where.split(" / ")[0] : ""),
      });
    }
    return out;
  }

  async holdIfQuiet(addr, text) {
    const k = (terminals() ?? []).find((x) => x.address === addr);
    const labels = k?.labels;
    // Only a manual deafen holds a reply. An asleep coordinator wakes when the reply arrives.
    if (!labels || labels["herdr.deafened"] !== "1") return null;
    const parts = String(addr).split("/");
    const target = parts.pop();
    const machine = parts.length ? parts.join("/") : null;
    try {
      const r = await exec("sh", ["-c", 'exec "$HOME/.local/bin/herdr-deafen" "$@"', "deafen", "hold", target, text], { on: machine, timeout: 15000 });
      if (r.code !== 0) return "error";
      const out = JSON.parse(r.stdout);
      if (out?.deafened) return "deafened";
      if (out?.asleep) return "asleep";
      return null;
    } catch {
      return "error";
    }
  }

  send(card, text, cx) {
    text = String(text).trim();
    const files = this.files.slice();
    if ((!text && !files.length) || this.sending || this.busy) return;
    const addr = addressOf(card.machine, card);
    this.sending = true;
    this.note = null;
    cx.notify();
    cx.spawn(async (cx) => {
      // The posting agent first; if it has ended, the space's coordinator, else a long-lived non-worker agent.
      let sentTo = null;
      let sentToLabel = "";
      let holdError = false;
      const spaceNameOf = (bareSpace) => {
        if (!bareSpace) return "";
        const m = card.machine ?? null;
        const sp = (spaces() ?? []).find((s) => (s.machine ?? null) === m && String(s.id ?? "").split("/").pop() === bareSpace);
        return sp?.name && sp.name !== "~" ? sp.name : "";
      };
      // Each file's path where the receiving agent is, appended like a chat attachment.
      const withFiles = async (line, to, machine) => {
        if (!files.length) return line;
        return [line, ...(await attach.deliver(files, to, machine))].join("\n\n");
      };
      if (addr) {
        let line = replyLine(card, text || "(attached)");
        try { line = await withFiles(line, addr, card.machine); } catch (e) {
          this.note = `${plainError(e)}`.trim() || "A file didn't reach the agent's machine.";
          this.sending = false; cx.notify(); return;
        }
        const held = await this.holdIfQuiet(addr, line);
        if (held === "error") {
          holdError = true;
        } else if (held) {
          sentTo = addr;
          const k = (terminals() ?? []).find((x) => x.address === addr);
          const space = card.space || String(k?.labels?.["herdr.space"] || k?.labels?.["herdr.task.space"] || k?.labels?.["herdr.coordinator.space"] || "").split("/").pop() || "";
          sentToLabel = heldLabel(spaceNameOf(space), held);
        } else {
          try {
            if ((await sendAsPerson(exec, addr, line)).code === 0) sentTo = addr;
          } catch {}
        }
      }
      if (!sentTo && !holdError) {
        const k = addr ? (terminals() ?? []).find((x) => x.address === addr) : null;
        const space = card.space || String(k?.labels?.["herdr.space"] || k?.labels?.["herdr.task.space"] || k?.labels?.["herdr.coordinator.space"] || "").split("/").pop() || "";
        const alt = fallbackAgent(this.fallbackAgents(), card.machine, { ...card, space });
        if (alt && alt.address !== addr) {
          let line = reroutedReplyLine(card, text || "(attached)");
          try { line = await withFiles(line, alt.address, card.machine); } catch (e) {
            this.note = `${plainError(e)}`.trim() || "A file didn't reach the agent's machine.";
            this.sending = false; cx.notify(); return;
          }
          const name = alt.space_name || spaceNameOf(space);
          const held = await this.holdIfQuiet(alt.address, line);
          if (held === "error") {
            holdError = true;
          } else if (held) {
            sentTo = alt.address;
            sentToLabel = heldLabel(name, held);
          } else {
            try {
              if ((await sendAsPerson(exec, alt.address, line)).code === 0) {
                sentTo = alt.address;
                sentToLabel = reroutedLabel(name);
              }
            } catch {}
          }
        }
      }
      if (!sentTo) {
        this.note = holdError ? "Could not hold reply for deafened coordinator; try again." : GONE;
        this.sending = false;
        cx.notify();
        return;
      }
      try {
        const reply = [text, ...files.map((f) => f.name)].filter(Boolean).join("\n");
        try {
          await this.run(card.machine, doneArgs(card, reply, sentToLabel));
        } catch (e) {
          if (sentToLabel && /--sent-to|unrecognized arguments/i.test(String(e?.message ?? ""))) {
            await this.run(card.machine, doneArgs(card, reply));
          } else throw e;
        }
        this.close(card, reply, sentToLabel);
        this.box.set_value("");
        this.files = this.files.filter((f) => !files.includes(f));
        this.openId = null;
        if (sentToLabel) this.note = sentToLabel;
        await this.load(cx);
      } catch (e) {
        this.note = `Sent, but the card did not close. ${plainError(e)}`.trim();
      }
      this.sending = false;
      cx.notify();
    });
  }

  dismiss(card, cx) {
    this.note = null;
    cx.spawn(async (cx) => {
      try { await this.run(card.machine, doneArgs(card, "")); this.close(card, ""); this.openId = null; this.clearFiles(); cx.notify(); }
      catch (e) { this.note = `Couldn't dismiss it. ${plainError(e)}`.trim(); cx.notify(); }
    });
  }

  render(cx) {
    this.cx = cx;
    this.drawn = Date.now();
    const t = theme();
    const cards = this.all();
    const card = this.openId && cards.find((c) => c.id === this.openId);
    const body = card ? this.detail(card, t) : this.list(cards, t);
    return v_flex().id("inbox").size_full().min_h(0).rounded(RADIUS.card).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(TEXT.body)
      .child(h_flex().h(42).flex_none().pl(14).pr(8).gap(8).items_center().border_b(1).border_color(t.border)
        .when(Boolean(card), (el) => el.child(button("inbox-back", "‹ Inbox", { kind: "plain", onClick: () => { this.openId = null; this.note = null; this.clearFiles(); } })))
        .child(div().font_semibold().child(card ? card.title : "Inbox")))
      .child(body);
  }

  zoom() { const z = Number(settings()?.zoom); return Number.isFinite(z) && z > 0 ? z : 1; }

  list(cards, t) {
    const open = openCards(cards);
    const done = doneCards(cards);
    const down = this.machines.filter((m) => this.down.has(KEY(m)));
    return v_flex().id("inbox-list").flex_1().min_h(0).overflow_y_scrollbar().p(6).gap(2)
      .children(down.map((m) => div().m(6).p(10).rounded(8).bg(t.surface).border_1().border_color(t.border).text_size(12).text_color(t.muted)
        .child(`Can't reach ${m ?? "this computer"}. Showing what it last sent.`)))
      .when(Boolean(this.note), (el) => el.child(div().m(6).p(10).rounded(8).bg(t.surface).border_1().border_color(t.border).text_size(12).text_color(t.muted).child(this.note)))
      .when(!open.length, (el) => el.child(v_flex().px(18).py(28).gap(6).items_center()
        .child(svg(ICON).size(16).flex_none().text_color(t.dim))
        .child(div().pt(4).font_medium().child("Nothing waiting on you."))
        .child(div().max_w(250).text_center().text_size(TEXT.label).text_color(t.muted).child("Questions and answers from agents show here."))))
      .children(open.map((c) => this.row(c, t)))
      .when(done.length > 0, (el) => el.child(button("inbox-done-toggle", `${this.showDone ? "▾" : "▸"} Done (${done.length})`, { kind: "plain", onClick: () => { this.showDone = !this.showDone; } })))
      .when(this.showDone, (el) => el.children(done.map((c) => this.row(c, t, true))));
  }

  // A list row. An open one shows a small x at its top right while the pointer is on it (this.hot); it marks
  // the card done with no reply and sends the agent nothing.
  row(c, t, isDone = false) {
    const on = !isDone && this.hot === c.id;
    const body = v_flex().id(`inbox-${c.id}`).px(10).py(8).gap(2).rounded(RADIUS.card).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { this.openId = c.id; this.note = null; this.box.set_value(""); this.clearFiles(); cx.notify(); })
      .child(h_flex().gap(8).items_center().when(!isDone, (el) => el.pr(28))
        .child(div().flex_none().text_size(TEXT.id).text_color(isDone ? t.dim : t.accent).font_medium().child(KIND[c.kind] ?? c.kind))
        .child(div().flex_1().min_w(0).truncate().font_medium().text_color(isDone ? t.muted : t.foreground).child(c.title))
        .child(div().flex_none().text_size(TEXT.id).text_color(t.dim).child(ago(isDone ? c.answered_at : c.created))))
      .when(Boolean(c.task), (el) => el.child(div().text_size(TEXT.label).text_color(t.dim).child(c.task)));
    if (isDone) return body;
    return div().id(`inbox-wrap-${c.id}`).relative().w_full()
      .on_hover((h, cx) => { const next = h ? c.id : this.hot === c.id ? null : this.hot; if (next !== this.hot) { this.hot = next; cx.notify(); } })
      .child(body)
      .when(on, (el) => el.child(div().id(`inbox-x-${c.id}`).absolute().top(8).right(8).size(20).flex().items_center().justify_center()
        .rounded(6).cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.raised).text_color(t.foreground))
        .on_click((_e, cx) => { cx.stop_propagation(); this.dismiss(c, cx); })
        .child(svg("mods/chat/x.svg").size(14).flex_none())));
  }

  detail(c, t) {
    const isOpen = c.state === "open";
    this.replyCard = isOpen ? c : null;
    if (isOpen) this.needViews(this.cx);
    const dest = chatTarget(c, terminals());
    return v_flex().id("inbox-detail").flex_1().min_h(0).overflow_y_scrollbar().p(14).gap(10)
      .on_drop((e, cx) => { if (isOpen && !this.sending) this.addFiles(attach.paths(e.paths ?? [])); cx.notify(); })
      .child(h_flex().gap(4).items_center().text_size(TEXT.label).text_color(t.dim)
        .child(KIND[c.kind] ?? c.kind)
        .when(Boolean(dest), (el) => el.child("·")
          .child(link("inbox-task", c.task || "Open chat", () => this.openChat(c)).text_color(t.accent)))
        .when(!dest && Boolean(c.task), (el) => el.child(`· ${c.task}`))
        .child(`· ${ago(c.created)}`))
      // The card's own full text, never a summary: markdown with clickable links and selectable text.
      .child(v_flex().w_full().gap(8).text_size(TEXT.body).text_color(t.foreground)
        .children(splitCode(c.body).map((p, i) => p.type === "code"
          ? codeBlock(this, `${c.id}-c${i}`, p.lang, p.code)
          : div().w_full().child(TextView.markdown(`inbox-body-${c.id}-${i}`, linkify(p.text) || " ").selectable(true))))
        .when(!String(c.body ?? "").trim(), (el) => el.child(TextView.markdown(`inbox-body-${c.id}`, " "))))
      .when(isOpen && c.options?.length > 0, (el) => el.child(h_flex().gap(6).flex_wrap()
        .children(c.options.map((o, i) => button(`inbox-opt-${i}`, o, { kind: "secondary", disabled: this.sending, onClick: (_e, cx) => this.send(c, o, cx) })))))
      .when(isOpen, (el) => el.child(v_flex().gap(8)
        // Enter sends (the box's submit); Shift+Enter stays a new line.
        .child(div().id("inbox-composer").p(8).rounded(8).border_1().border_color(t.input)
          .child(div().relative().w_full()
            // Measured, unseen: a line's height, and the reply wrapped at the box's width.
            .child(div().id("inbox-line-h").absolute().top(0).left(0).opacity(0).text_size(13).child("Xg")
              .on_size_change((size, cx) => { const h = size.height / this.zoom(); if (Math.abs(this.lineH - h) > 0.1) { this.lineH = h; this.sizeBox(); cx.notify(); } }))
            .child(div().absolute().top(0).left(0).right(0).h(0).overflow_hidden().opacity(0)
              .child(div().id("inbox-text-h").w_full().text_size(13)
                .child(/\n$/.test(this.box.value()) || !this.box.value() ? `${this.box.value()} ` : this.box.value())
                .on_size_change((size, cx) => { const h = size.height / this.zoom(); if (Math.abs(this.textH - h) > 0.1) { this.textH = h; this.sizeBox(); cx.notify(); } })))
            .child(Textarea.new(this.box).w_full().text_size(13).text_color(t.foreground)
              .when(Boolean(this.spare && this.lineH), (el) => el.mb(-this.lineH)))))
        .when(this.files.length > 0, (el) => el.child(div().flex().flex_wrap().gap(8).pt(2).children(this.files.map((f, i) =>
          div().relative().flex_none().child(this.thumb(t, f))
            .child(div().id(`inbox-file-x-${i}`).absolute().top(-6).right(-6).size(18).flex().items_center().justify_center().rounded(9).cursor_pointer()
              .bg(t.popover).border_1().border_color(t.border).text_color(t.muted).hover((s) => s.text_color(t.foreground))
              .on_click((_e, cx) => { cx.stop_propagation(); attach.drop(f); this.files = this.files.filter((x) => x !== f); cx.notify(); })
              .child(svg("mods/chat/x.svg").size(10)))))))
        .when(this.busy > 0, (el) => el.child(div().text_size(TEXT.label).text_color(t.dim).child("Adding the file…")))
        .child(h_flex().gap(8).items_center()
          .child(button("inbox-send", this.sending ? "Sending…" : "Send", { kind: "primary", disabled: this.sending || this.busy > 0, onClick: (_e, cx) => this.send(c, this.box.value(), cx) }))
          .child(button("inbox-attach", "Attach", { kind: "secondary", icon: "mods/chat/paperclip.svg", disabled: this.sending, onClick: (_e, cx) => this.pick(cx) }))
          .child(button("inbox-dismiss", "Dismiss", { kind: "plain", onClick: (_e, cx) => this.dismiss(c, cx) })))))
      .when(Boolean(this.note), (el) => el.child(div().p(10).rounded(8).bg(t.surface).border_1().border_color(t.border).text_size(12).text_color(t.muted).child(this.note)))
      .when(!isOpen, (el) => el.child(v_flex().gap(4).text_size(TEXT.label).text_color(t.muted)
        .when(Boolean(c.sent_to), (el) => el.child(div().text_size(TEXT.id).text_color(t.dim).child(c.sent_to)))
        .child(TextView.markdown(`inbox-reply-${c.id}`, c.reply ? `You answered: ${linkify(c.reply)}` : "Dismissed.").selectable(true))));
  }
}
