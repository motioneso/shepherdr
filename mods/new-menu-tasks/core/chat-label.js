// Shared core: the source is core/chat-label.js; bin/sync-shared copies it into the mods that use it. Edit it here.
// A terminal's herdr.chat label names its chat pane as the window that wrote it sees that pane. A window on
// another machine writes "<its name for this computer>/<pane>", so a reader here must drop that prefix, and
// only that one: "abl10/<pane>" read on this computer is the Mac's pane and must stay as it is.
// Plain JS: no herdr, node or DOM.

// The label as a pane id in this window. Only a prefix in `self` (this computer's own names elsewhere) is
// dropped; any other machine's, or a name this window has as a machine of its own (`remotes`), stays.
export function localPane(label, self = [], remotes = []) {
  const at = typeof label === "string" ? label.indexOf("/") : -1;
  if (at < 0) return label;
  const machine = label.slice(0, at);
  return self.includes(machine) && !remotes.includes(machine) ? label.slice(at + 1) : label;
}

// This computer's names as other machines know it, from the text of ~/.herdr/shepherdr.json (a pushed
// copy's "here") and of ~/.herdr/machine-hold.json (the machine another window's tick ran here as).
export function selfNames(settingsText, holdText) {
  const field = (text, key) => {
    try {
      const v = JSON.parse(text ?? "")?.[key];
      return typeof v === "string" && v && !v.includes("/") ? [v] : [];
    } catch {
      return [];
    }
  };
  return [...new Set([...field(settingsText, "here"), ...field(holdText, "machine")])];
}
