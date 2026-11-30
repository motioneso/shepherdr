import { describe, expect, test } from "bun:test";
import { MAKERS, PROVIDERS, modelOf, providerFor, providerOf } from "./providers.js";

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
  test("every provider has a logo file", () => {
    const { existsSync } = require("node:fs");
    for (const p of [...Object.values(PROVIDERS), ...MAKERS]) expect(existsSync(`${import.meta.dir}/logos/${p.logo}.svg`)).toBe(true);
  });
  test("an OpenCode row shows its model's maker, else OpenCode's own logo", () => {
    expect(providerFor("opencode", "deepseek-v4-pro")).toMatchObject({ logo: "deepseek", full: "OpenCode (DeepSeek)" });
    expect(providerFor("opencode", "opencode-go/glm-5.3").logo).toBe("zai");
    expect(providerFor("opencode", "kimi-k3").logo).toBe("kimi");
    expect(providerFor("opencode", "qwen4-max").logo).toBe("qwen");
    expect(providerFor("opencode", "MiniMax-M3").logo).toBe("minimax");
    expect(providerFor("opencode", "something-new").logo).toBe("opencode");
    expect(providerFor("opencode", "claude-sonnet-5-5").logo).toBe("opencode");
    expect(providerFor("opencode").logo).toBe("opencode");
  });
  test("only OpenCode follows the model", () => {
    expect(providerFor("claude", "deepseek-v4-pro").logo).toBe("claude");
  });
  test("the model is the agent's --model flag, else the task's", () => {
    expect(modelOf({ agents: [{ agent: "opencode", argv: ["opencode", "-m", "kimi-k3"] }], model: "x" })).toBe("kimi-k3");
    expect(modelOf({ agents: [{ agent: "opencode", argv: ["opencode"] }], model: "glm-5.3" })).toBe("glm-5.3");
    expect(providerOf({ agents: [{ agent: "opencode", argv: ["opencode"] }], model: "glm-5.3" })?.logo).toBe("zai");
    expect(modelOf({})).toBeNull();
  });
});
