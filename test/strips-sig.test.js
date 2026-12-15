import { describe, expect, test, mock } from "bun:test";

// the window's modules exist only inside Herdr: stand-ins are enough to fingerprint a strip
const chain = () => new Proxy(function () {}, { get: () => chain(), apply: () => chain() });
mock.module("gpui-kit", () => ({ div: chain, svg: chain }));
mock.module("gpui-base", () => ({ h_flex: chain, v_flex: chain, Input: chain }));
mock.module("../mods/chat/ui.js", () => ({ button: chain, red: () => "#f00", RADIUS: {}, TEXT: {} }));

const { sig } = await import("../mods/chat/strips.js");

describe("card strip fingerprint", () => {
  // The chat reuses its cached rows while fingerprints match. A secret card's box is made a moment
  // after its first draw, so the row must change once the box exists or it stays a dead placeholder.
  test("an input strip changes once its box exists", () => {
    const before = sig({ key: "box", kind: "input", state: null, placeholder: "Paste the value" });
    const after = sig({ key: "box", kind: "input", state: { box: true }, placeholder: "Paste the value" });
    expect(after).not.toBe(before);
  });
});
