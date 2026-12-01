// Real broadcast to throwaway sessions: the shipped targets/body/send code, the real python send path.
// usage: bun real-send.mjs <addr-a-blocked> <addr-b> <addr-c>
import { broadcastTargets, sendBroadcast, broadcastSummary } from "../../core/broadcast.js";
import { sendAsPerson } from "../../core/person-send.js";

const [a, b, c] = process.argv.slice(2);
const co = (address, space) => ({ address, state: "live", labels: { "herdr.role": "coordinator", "herdr.coordinator.space": space } });
const spaces = [
  { id: "alpha", name: "Alpha (blocked on a question)", machine: null },
  { id: "bravo", name: "Bravo", machine: null },
  { id: "charlie", name: "Charlie", machine: null },
  { id: "delta", name: "Delta (no coordinator)", machine: null },
  { id: "far/echo", name: "Echo", machine: "far" },
];
const terminals = [co(a, "alpha"), co(b, "bravo"), co(c, "charlie")];
const machines = [{ name: null, layout: "ready" }, { name: "far", layout: "unavailable" }];
const run = async (cmd, args) => {
  const p = Bun.spawn([cmd, ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, stdout, stderr };
};
const rows = broadcastTargets(spaces, terminals, machines);
const out = await sendBroadcast(rows, "TEST BROADCAST from the megaphone check. Ignore it, reply with the single word ok.", (addr, body) => sendAsPerson(run, addr, body));
for (const r of out) console.log(`${r.name.padEnd(34)} ${r.state.padEnd(10)} ${r.address ?? "-"}${r.detail ? "  " + r.detail : ""}`);
console.log(broadcastSummary(out));
