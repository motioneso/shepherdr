// The phone uses the same machine for commands, counts and saved runs. Remote commands go through
// the service's existing machine.exec runner (model.ts), as spaces and task lists do.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type Out = { code: number; stdout: string; stderr: string };
export type RestartIO = { run: (cmd: string[], on?: string | null) => Promise<Out>; dir?: string };

const VERBS = new Set(["status", "start", "shutdown", "cancel", "force", "retry", "last", "counts"]);
export const RESTART_DIR = join(homedir(), ".herdr", "restart");

export async function boxRestart(verb: unknown, io: RestartIO, machine: unknown = null): Promise<Record<string, unknown>> {
  if (typeof verb !== "string" || !VERBS.has(verb)) throw new Error("bad restart command");
  if (machine !== null && (typeof machine !== "string" || !/^[\w.-]{1,80}$/.test(machine))) throw new Error("bad restart machine");
  const on = machine as string | null;
  // Same read as the window's restartLast; never inspect the service's disk for a remote run.
  if (verb === "last") {
    if (!on) return newest(io.dir ?? RESTART_DIR);
    const r = await io.run(["sh", "-c", 'f=$(ls -d "$HOME"/.herdr/restart/*/run.json 2>/dev/null | sort | tail -n1); [ -n "$f" ] && cat "$f"; true'], on);
    if (r.code !== 0) throw new Error(r.stderr.trim() || "Could not read the restart.");
    return JSON.parse(r.stdout || "{}");
  }
  if (verb === "counts") return counts(io, on);
  // Shut down is its own verb, so a service without it refuses instead of running a plain restart.
  const args = verb === "shutdown" ? ["start", "--shutdown"] : [verb, ...(verb === "status" ? ["--json"] : [])];
  const r = await io.run(["herdr-task", "restart", ...args], on);
  if (r.code !== 0) {
    const message = r.stderr.trim().replace(/^herdr-task: /, "") || r.stdout.trim();
    if (message.includes("invalid choice: 'restart'")) throw new Error(`${on || "This machine"} does not have the restart button installed yet`);
    if (message.includes("unrecognized arguments: --shutdown")) throw new Error(`${on || "This machine"} cannot shut down from here yet`);
    throw new Error(message || "The restart command failed.");
  }
  if (verb !== "status") return { ok: true };
  return JSON.parse(r.stdout);
}

function newest(dir: string): Record<string, unknown> {
  if (!existsSync(dir)) return {};
  const ids = readdirSync(dir).filter((d) => existsSync(join(dir, d, "run.json"))).sort();
  const id = ids.at(-1);
  if (!id) return {};
  try { return JSON.parse(readFileSync(join(dir, id, "run.json"), "utf8")); } catch { return {}; }
}

const AGENTS = new Set(["claude-code", "codex", "muse", "opencode"]);

/** the agents a restart would ask to stop and the spaces they sit in (the window's count, lib/coordinator.js) */
async function counts(io: RestartIO, on: string | null) {
  const r = await io.run([(on ? "hc" : process.env.SHEPHERDR_HC || "hc"), "ls", "--json"], on);
  let list: any[] = [];
  try { const d = JSON.parse(r.stdout || "[]"); list = Array.isArray(d) ? d : d.terminals ?? []; } catch {}
  const mine = list.filter((x) => !String(x.address ?? "/").includes("/") && AGENTS.has(x.agent) && x.name !== "herdr-automations");
  return { agents: mine.length, spaces: new Set(mine.map((x) => String(x.where ?? "").split(" / ")[0])).size };
}
