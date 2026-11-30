// Which provider a task's agent runs on, as a name and a colour for that name in the Tasks panel
// (the window's and the web app's). The working dot itself stays amber.
// Keys are the CLI's own name, as herdr-task records it per agent (claude, agy, codex, ...).
// Colours are CodexBar's per-provider colours (notes/provider-colors.md).
// Shared core: the source is core/providers.js; bin/sync-shared copies it into the mods in lib/COPIES.
export const PROVIDERS = {
  claude: { name: "Claude", color: "#cc7c5e" },
  agy: { name: "Gemini", full: "Antigravity (Gemini)", color: "#60ba7e" },
  codex: { name: "Codex", color: "#49a3b0" },
  opencode: { name: "OpenCode", color: "#3b82f6" },
  muse: { name: "Muse", color: "#0668e1" },
};

// The provider a task's latest agent runs on (the actual CLI, never "auto"), or null when unknown.
export function providerOf(task) {
  const key = task?.agents?.[task.agents.length - 1]?.agent;
  return providerFor(key);
}

export function providerFor(key) {
  const p = PROVIDERS[key];
  return p ? { key, ...p, full: p.full ?? p.name } : null;
}
