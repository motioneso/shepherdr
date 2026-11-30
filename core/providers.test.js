import { describe, expect, test } from "bun:test";
import { PROVIDERS, providerFor, providerOf } from "./providers.js";

describe("task provider", () => {
  test("the latest agent's CLI decides", () => {
    const t = { agents: [{ agent: "claude" }, { agent: "codex" }] };
    expect(providerOf(t)?.key).toBe("codex");
    expect(providerOf(t)?.color).toBe("#49a3b0");
  });
  test("an agent with no CLI name, or an unknown one, has no provider", () => {
    expect(providerOf({ agents: [] })).toBeNull();
    expect(providerOf({})).toBeNull();
    expect(providerOf({ agents: [{ agent: "auto" }] })).toBeNull();
    expect(providerOf({ agents: [{ agent: "bash" }] })).toBeNull();
  });
  test("Antigravity reads as Gemini, with its full name for the hover", () => {
    expect(providerFor("agy")).toMatchObject({ name: "Gemini", full: "Antigravity (Gemini)" });
  });
  test("every provider has a distinct colour", () => {
    const colors = Object.values(PROVIDERS).map((p) => p.color);
    expect(new Set(colors).size).toBe(colors.length);
  });
});
