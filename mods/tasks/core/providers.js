// Which provider a task's agent runs on, as a name and a colour for that name in the Tasks panel
// (the window's and the web app's). The working dot itself stays amber.
// Keys are the CLI's own name, as herdr-task records it per agent (claude, agy, codex, ...).
// logo: the SVG in core/logos/ (CodexBar's icons; notes/provider-logos.md), drawn in the provider's colour.
// Colours are CodexBar's per-provider colours (notes/provider-colors.md).
// Shared core: the source is core/providers.js; bin/sync-shared copies it into the mods in lib/COPIES.
export const PROVIDERS = {
  claude: { name: "Claude", color: "#cc7c5e", logo: "claude" },
  agy: { name: "Gemini", full: "Antigravity (Gemini)", color: "#60ba7e", logo: "antigravity" },
  codex: { name: "Codex", color: "#49a3b0", logo: "codex" },
  opencode: { name: "OpenCode", color: "#3b82f6", logo: "opencode" },
  muse: { name: "Muse", color: "#0668e1", logo: "muse" },
};

// OpenCode runs many makers' models, so its rows show the maker's logo. Matched on the model id, in order.
export const MAKERS = [
  { re: /deepseek/i, name: "DeepSeek", logo: "deepseek", color: "#4d6bfe" },
  { re: /glm|zhipu|z-?ai/i, name: "GLM (Zhipu)", logo: "zai", color: "#2d6cdf" },
  { re: /kimi|moonshot/i, name: "Kimi (Moonshot)", logo: "kimi", color: "#1783ff" },
  { re: /qwen/i, name: "Qwen", logo: "qwen", color: "#7c5cff" },
  { re: /minimax|abab/i, name: "MiniMax", logo: "minimax", color: "#f23f5d" },
  { re: /mimo/i, name: "MiMo (Xiaomi)", logo: "mimo", color: "#ff6900" },
  { re: /claude/i, name: "Claude", logo: "claude", color: "#cc7c5e" },
  { re: /gpt|codex|\bo[134]\b/i, name: "OpenAI", logo: "codex", color: "#49a3b0" },
  { re: /gemini/i, name: "Gemini", logo: "gemini", color: "#60ba7e" },
  { re: /muse/i, name: "Muse", logo: "muse", color: "#0668e1" },
];

export function makerOf(model) {
  return model ? MAKERS.find((m) => m.re.test(String(model))) ?? null : null;
}

// The model a task's latest agent was started with: its --model / -m flag, else the task's own.
export function modelOf(task) {
  const argv = task?.agents?.[task.agents.length - 1]?.argv;
  if (Array.isArray(argv)) {
    const at = argv.findIndex((a) => a === "--model" || a === "-m");
    if (at >= 0 && argv[at + 1]) return String(argv[at + 1]);
  }
  return task?.model ?? task?.picker?.model ?? null;
}

// The provider a task's latest agent runs on (the actual CLI, never "auto"), or null when unknown.
export function providerOf(task) {
  const key = task?.agents?.[task.agents.length - 1]?.agent;
  return providerFor(key, modelOf(task));
}

// `model` only matters for opencode: a known maker replaces the logo (and its colour) and the hover says whose model it is.
export function providerFor(key, model = null) {
  const p = PROVIDERS[key];
  if (!p) return null;
  const out = { key, ...p, full: p.full ?? p.name };
  const maker = key === "opencode" ? makerOf(model) : null;
  if (maker) Object.assign(out, { logo: maker.logo, color: maker.color, full: `OpenCode (${maker.name})` });
  return out;
}
