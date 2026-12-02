// The helper runs beside the coordinator, so its locked queue is shared by all windows.
// Source: lib/deafen.js; bin/sync-shared copies it into the mods that use it.
export const DEAFENED = "herdr.deafened";
export const isDeafened = (terminal) => terminal?.labels?.[DEAFENED] === "1";

export async function deafenCommand(runExec, address, action, text = null) {
  const parts = String(address).split("/");
  const target = parts.pop();
  const machine = parts.length ? parts.join("/") : null;
  const args = ["-c", 'exec "$HOME/.local/bin/herdr-deafen" "$@"', "deafen", action, target];
  if (text !== null) args.push(text);
  return runExec("sh", args, { on: machine, timeout: 35000 });
}

export async function sendAutomatic(runExec, send, address, text) {
  const r = await deafenCommand(runExec, address, "hold", text);
  if (r.code !== 0) return r; // do not claim delivery when the queue is unavailable
  try {
    if (JSON.parse(r.stdout).deafened) return { code: 0, stdout: '{"deafened":true}', stderr: "" };
  } catch { return { code: 1, stderr: "Could not read the deafen state" }; }
  return send(address, text);
}
