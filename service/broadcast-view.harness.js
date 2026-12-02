import { beforeAll, expect, mock, test } from "bun:test";
import { writeFileSync } from "node:fs";

// The megaphone dialog's own render code (mods/coordinator/broadcast.js) on a recording GPUI stub:
// the box, the recipient rows, a send through the real broadcast code, and the delivered list.
function chain() { return this; }
class El {
  constructor() { this.n = { id: null, texts: [], kids: [], click: null }; }
  id(i) { this.n.id = i; return this; }
  on_click(f) { this.n.click = f; return this; }
  child(c) { if (typeof c === "string") this.n.texts.push(c); else if (c?.n) this.n.kids.push(c.n); return this; }
  children(a) { for (const c of a) this.child(c); return this; }
  when(c, f) { if (c) f(this); return this; }
}
Object.setPrototypeOf(El.prototype, new Proxy({}, { get: (_t, p) => (p === "then" ? undefined : chain) }));
const dump = (n, d = 0) => (n.texts.length || n.id ? [`${"  ".repeat(d)}${n.id ? `[${n.id}] ` : ""}${n.texts.join(" ")}`.trimEnd()] : []).concat(n.kids.flatMap((k) => dump(k, d + 1)));
class Box { static new() { return new Box(); } constructor() { this.v = ""; } value() { return this.v; } set_value(v) { this.v = v; } on() {} focus() {} release() {} set_auto_grow() {} }

const sends = [];
const co = (address, space) => ({ address, state: "live", labels: { "herdr.role": "coordinator", "herdr.coordinator.space": space } });
let B;
beforeAll(async () => {
  mock.module("gpui-kit", () => ({ View: class {}, div: () => new El(), svg: () => new El(), image: () => new El() }));
  mock.module("gpui-base", () => ({ v_flex: () => new El(), h_flex: () => new El(), TextareaState: Box, Textarea: { new: () => new El() } }));
  mock.module("herdr", () => ({
    props: () => ({ view: "broadcast", overlay: "o1" }),
    theme: () => new Proxy({}, { get: () => "#888" }),
    settings: () => ({ dark: true }),
    closeOverlay() {},
    exec: async (_p, args) => {
      if (_p === "sh") return { code: 0, stdout: '{"deafened":false}' };
      sends.push(args[2]);
      return args[2] === "t2" ? { code: 1, stderr: JSON.stringify({ error: { kind: "blocked", message: "x" } }) } : { code: 0, stdout: "{}" };
    },
    machines: () => [{ name: null, layout: "ready" }, { name: "off", layout: "unavailable" }],
    terminals: () => [co("t1", "gen"), co("t2", "rng")],
    spaces: () => [{ id: "gen", name: "General", machine: null }, { id: "rng", name: "Ranger", machine: null }, { id: "off/x", name: "Moss", machine: "off" }],
    agents: () => [], panes: () => [], openOverlay() {}, notify() {}, layout: () => ({}), shared: () => null, setShared() {}, home: () => "/h", readTextFile: async () => "", appHome: () => "/a",
  }));
  B = await import("../mods/coordinator/broadcast.js");
});

test("box lists who will get it, sends, and shows delivered / not delivered", async () => {
  const cx = { notify() {}, focus_handle: () => ({ focus() {} }) };
  const view = {};
  B.broadcastInit(view, cx);
  const before = dump(B.broadcastDraw(view, cx).n);
  expect(before.join("\n")).toContain("Broadcast to every coordinator");
  expect(before.join("\n")).toContain("Goes to 2 coordinators");
  expect(before.join("\n")).toContain("Moss (off)");
  view.box.set_value("Router firmware update, network drops for a few minutes");
  await B.broadcastSend(view, cx);
  const after = dump(B.broadcastDraw(view, cx).n);
  expect(sends.sort()).toEqual(["t1", "t2"]);
  expect(view.rows.map((r) => r.state)).toEqual(["delivered", "blocked", "offline"]);
  expect(after.join("\n")).toContain("1 of 3 delivered");
  expect(after.join("\n")).toContain("Close");
  if (process.env.BROADCAST_DUMP) writeFileSync(process.env.BROADCAST_DUMP, `BEFORE SEND\n${before.join("\n")}\n\nAFTER SEND\n${after.join("\n")}\n`);
});

// Ben's first real broadcast: every line had a result, the button stayed on "Sending...".
test("the box finishes once every line has a result, even if a redraw call fails", async () => {
  sends.length = 0;
  let calls = 0;
  const cx = { notify() { if (++calls > 2) throw new Error("window gone"); }, focus_handle: () => ({ focus() {} }) };
  const view = {};
  B.broadcastInit(view, cx);
  view.box.set_value("Router update");
  await B.broadcastSend(view, cx).catch(() => {});
  const out = dump(B.broadcastDraw(view, cx).n).join("\n");
  expect(out).not.toContain("Sending...");
  expect(out).toContain("Sent");
  expect(out).toContain("Close");
  expect(out).not.toContain("broadcast-send");
});
