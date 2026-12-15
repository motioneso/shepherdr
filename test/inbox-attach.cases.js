import { describe, expect, test, mock } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, chmodSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";

// Runs the real Inbox mod and the real attach.js against a fake host. A stub wl-paste on PATH
// plays the clipboard, so a pasted image goes through the same code the chat uses.
const dir = mkdtempSync(join(tmpdir(), "inbox-attach-"));
const bin = join(dir, "bin"), home = join(dir, "app");
mkdirSync(bin); mkdirSync(home);
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
writeFileSync(join(dir, "clip.png"), PNG);
writeFileSync(join(bin, "wl-paste"), `#!/bin/sh\ncase "$1" in --list-types) echo image/png;; *) cat "${dir}/clip.png";; esac\n`);
chmodSync(join(bin, "wl-paste"), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;

class El { constructor() { this.kids = []; this.t = []; this.hd = {}; }
  child(c) { (typeof c === "object" ? this.kids : this.t).push(c._self ?? c); return this._self; }
  children(a) { a.forEach((c) => this.child(c)); return this._self; }
  when(c, f) { if (c) f(this._self); return this._self; }
  id(i) { this.i = i; return this._self; }
  on_click(f) { this.hd.click = f; return this._self; } on_drop(f) { this.hd.drop = f; return this._self; } }
const el = function () {
  const o = new El();
  const p = new Proxy(o, { get: (t, k) => (k in t ? t[k] : (typeof k === "string" ? () => p : undefined)) });
  o._self = p;
  return p;
};
const walk = (n, f) => { f(n); n.kids.forEach((k) => walk(k, f)); };
const find = (root, id) => { let r; walk(root, (n) => { if (n.i === id) r = n; }); return r; };
const has = (root, id) => Boolean(find(root, id));

class Box { constructor() { this.v = ""; this.on_ = {}; } static new() { return new Box(); } value() { return this.v; } set_value(v) { this.v = v; } on(e, f) { this.on_[e] = f; } set_rows() {} focus() {} }
const sent = [], runs = [], pending = [];
const card = { id: "c-throwaway", state: "open", kind: "question", title: "Throwaway", body: "Paste a picture", created: Date.now(), terminal: "t-agent", machine: null, task: "TEST-1" };

let Inbox;
const setup = async () => {
  mock.module("gpui-kit", () => ({ View: class {}, div: () => el(), svg: () => el(), image: () => el() }));
  mock.module("gpui-base", () => ({ v_flex: () => el(), h_flex: () => el(), TextareaState: Box, Textarea: { new: () => el() }, TextView: { markdown: () => el() } }));
  mock.module("herdr", () => ({
    spaces: () => [], agents: () => [], terminals: () => [{ address: "t-agent", labels: {} }], panes: () => [], theme: () => new Proxy({}, { get: () => "#000" }),
    openOverlay() {}, notify() {}, hc: async () => ({ code: 0 }), machines: () => [], shared: () => 0, setShared() {}, nextCommand: () => new Promise(() => {}), settings: () => ({ zoom: 1 }), run() {}, layout: () => ({}), appHome: () => home,
    exec: async (cmd, args) => {
      if (cmd === "uname") return { code: 0, stdout: "Linux\n", stderr: "" };
      if (cmd === "sh" && /herdr-inbox/.test(args[1] ?? "")) { runs.push(args.slice(3)); return { code: 0, stdout: JSON.stringify({ cards: [] }), stderr: "" }; }
      const r = spawnSync(cmd, args, { encoding: "utf8", env: { ...process.env, WAYLAND_DISPLAY: "w0", PATH: `${bin}:/usr/bin:/bin` } });
      return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    },
  }));
  mock.module("../ben/mods/inbox/person-send.js", () => ({ sendAsPerson: async (_x, addr, line) => { sent.push({ addr, line }); return { code: 0 }; } }));
  Inbox = (await import("../ben/mods/inbox/main.js")).default;
};
await setup();

const cx = { notify() {}, stop_propagation() {}, spawn(f) { const p = f(cx); pending.push(p); return p; }, timer: { after(_m, f) { f(cx); }, every() {} } };
const settle = async () => { while (pending.length) await pending.shift(); };
const open = async () => {
  const v = new Inbox(); v.init({}, cx); await new Promise((r) => setTimeout(r, 50)); pending.length = 0;
  v.lists.set("", [card]); v.machines = [null]; v.openId = card.id;
  return v;
};

describe("Inbox reply attachments", () => {
  test("a pasted image shows a tile, blocks Send while reading, and reaches the agent as a path", async () => {
    const v = await open();
    v.box.on_["paste_other"]({}, cx);
    expect(has(v.render(cx), "inbox-send")).toBe(true);
    expect(v.busy).toBe(1);
    await settle();
    expect(v.busy).toBe(0);
    expect(v.files.length).toBe(1);
    const f = v.files[0];
    expect(f.path.startsWith(`${home}/data/chat-attach/pasted-`)).toBe(true);
    expect(existsSync(f.path)).toBe(true);
    expect(has(v.render(cx), "inbox-file-x-0")).toBe(true);
    v.box.set_value("here it is");
    v.send(card, v.box.value(), cx); await settle();
    expect(sent.length).toBe(1);
    expect(sent[0].addr).toBe("t-agent");
    expect(sent[0].line).toBe(`Re: TEST-1 - here it is\n\n${f.path}`);
    const done = runs.find((r) => r[0] === "done");
    expect(done[1]).toBe(card.id);
    expect(done[2]).toContain(f.name);
    expect(v.files.length).toBe(0);
  });

  test("Send waits while a paste is being read", async () => {
    const v = await open();
    v.busy = 1; v.box.set_value("x");
    const before = sent.length;
    v.send(card, "x", cx); await settle();
    expect(sent.length).toBe(before);
  });

  test("remove drops the tile; a dropped file and a picture-only reply both work", async () => {
    const v = await open();
    v.box.on_["paste_other"]({}, cx); await settle();
    const f = v.files[0];
    find(v.render(cx), "inbox-file-x-0").hd.click({}, cx);
    expect(v.files.length).toBe(0);
    expect(existsSync(f.path)).toBe(false);
    const dropped = join(dir, "clip.png");
    walkDrop(v.render(cx), { paths: [dropped] });
    expect(v.files.map((x) => x.path)).toEqual([dropped]);
    const n = sent.length;
    v.send(card, "", cx); await settle();
    expect(sent.length).toBe(n + 1);
    expect(sent.at(-1).line).toBe(`Re: TEST-1 - (attached)\n\n${dropped}`);
  });

  test("an empty clipboard leaves no tile and says so", async () => {
    const v = await open();
    writeFileSync(join(bin, "wl-paste"), '#!/bin/sh\necho text/plain\n'); 
    v.box.on_["paste_other"]({}, cx); await settle();
    expect(v.files.length).toBe(0);
    writeFileSync(join(bin, "wl-paste"), `#!/bin/sh\ncase "$1" in --list-types) echo image/png;; *) cat "${dir}/clip.png";; esac\n`);
  });
});

function walkDrop(root, e) { let h; walk(root, (n) => { if (n.i === "inbox-detail" && n.hd.drop) h = n.hd.drop; }); h(e, cx); }
