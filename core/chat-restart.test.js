import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// Run the native chat's actual lookup method with only its host boundary replaced.
// In particular, the window's terminal list can lag behind a successful hc run.
const source = readFileSync(new URL("../mods/chat/main.js", import.meta.url), "utf8");
const body = source.slice(source.indexOf("  async locate(cx) {"), source.indexOf("  // Shows another terminal from now on"));
function lookup(terminal, list = []) {
  const hc = async () => ({ stdout: JSON.stringify(terminal), stderr: "" });
  return Function("hc", "terminals", "machines", "panes", "localAddress", `return ({${body}}).locate`)(
    hc, () => list, () => [], () => [], (address) => address,
  );
}
function chat(address = "told") {
  return { addr: address, originKey: address, phase: "ready", machine: null,
    set(phase) { this.phase = phase; }, checkLost: async () => false,
    follow_to(address) { this.addr = address; this.phase = "finding"; } };
}

test("external restart follows the retained handoff before the terminal list catches up", async () => {
  const view = chat();
  await lookup({ state: "finished", labels: { "herdr.chat.replaced-by": "tnew" } }).call(view, {});
  expect(view.addr).toBe("tnew");
  expect(view.phase).toBe("finding"); // ended makes follow() close the chat pane and its tab
});

test("a remote chat follows the replacement on the same machine", async () => {
  const view = chat("other/told");
  await lookup({ state: "finished", labels: { "herdr.chat.replaced-by": "tnew" } }).call(view, {});
  expect(view.addr).toBe("other/tnew");
});

test("a finished agent without a restart still ends normally", async () => {
  const view = chat();
  await lookup({ state: "finished", labels: {} }).call(view, {});
  expect(view.phase).toBe("ended");
});
