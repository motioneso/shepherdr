// The restart button's phone side: each verb runs `herdr-task restart <verb>` on this machine, as the window does
// (lib/coordinator.js). `last` reads the newest run the restart service saved, for the After screen.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type Out = { code: number; stdout: string; stderr: string };
export type RestartIO = { run: (cmd: string[]) => Promise<Out>; dir?: string };

const VERBS = new Set(["status", "start", "cancel", "force", "retry", "last", "counts"]);
export const RESTART_DIR = join(homedir(), ".herdr", "restart");

export async function boxRestart(verb: unknown, io: RestartIO): Promise<Record<string, unknown>> {
  if (typeof verb !== "string" || !VERBS.has(verb)) throw new Error("bad restart command");
  if (verb === "last") return newest(io.dir ?? RESTART_DIR);
  if (verb === "counts") return counts(io);
  const r = await io.run(["herdr-task", "restart", verb, ...(verb === "status" ? ["--json"] : [])]);
  if (r.code !== 0) throw new Error(r.stderr.trim().replace(/^herdr-task: /, "") || r.stdout.trim() || "The restart command failed.");
  if (verb !== "status") return { ok: true };
  try { return JSON.parse(r.stdout || "{}"); } catch { return {}; }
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
async function counts(io: RestartIO) {
  const r = await io.run([process.env.SHEPHERDR_HC || "hc", "ls", "--json"]);
  let list: any[] = [];
  try { const d = JSON.parse(r.stdout || "[]"); list = Array.isArray(d) ? d : d.terminals ?? []; } catch {}
  const mine = list.filter((x) => !String(x.address ?? "/").includes("/") && AGENTS.has(x.agent) && x.name !== "herdr-automations");
  return { agents: mine.length, spaces: new Set(mine.map((x) => String(x.where ?? "").split(" / ")[0])).size };
}
