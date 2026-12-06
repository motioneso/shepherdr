// The home network's way in: a second listener on this machine's home LAN address, plain http, no sign-in.
// Only that listener uses this gate, and it uses nothing else: Tailscale's login header and the local token mean
// nothing there. A request gets in only when
// - its socket's peer address (never a header) is on the listener's own /24,
// - its Host is the listener's own address and port (a DNS-rebinding page sends its own name),
// - a write or socket carries the page's own origin, and a write the x-shepherdr header no plain form or link can send.
// Browsers send no Sec-Fetch-* headers to plain http, so Host and Origin are what stop another site here.
// When one is sent, cross-site is refused as on the tailnet, except a top-level page load of the app (auth.ts pageLoad).
//
// Settings: on unless SHEPHERDR_LAN=off or ~/.herdr/shepherdr.json has "lan": { "on": false }.
// The address and port: SHEPHERDR_LAN_ADDR / SHEPHERDR_LAN_PORT, else "lan": { "address", "port" }, else the defaults.
import { readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { pageLoad, type Pass } from "./auth.ts";

export type Lan = { address: string; port: number };
export const LAN_DEFAULT: Lan = { address: "192.168.50.36", port: 5198 };

const READS = new Set(["GET", "HEAD"]);

/** The four numbers of a plain dotted IPv4 address, or null (IPv6, the ::ffff: form, anything else). */
export function ipv4(a: string | null | undefined): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a ?? "");
  if (!m) return null;
  const n = m.slice(1).map(Number);
  return n.every((x, i) => x <= 255 && String(x) === m[i + 1]) ? n : null;
}

/** Whether peer is on address's /24. */
export function onSubnet(peer: string | null | undefined, address: string): boolean {
  const p = ipv4(peer), a = ipv4(address);
  return !!p && !!a && p[0] === a[0] && p[1] === a[1] && p[2] === a[2];
}

export function lanGate(req: Request, l: Lan, peer: string | null | undefined, socket = false): Pass {
  const h = req.headers;
  if (req.method === "OPTIONS") return { ok: false, status: 403, why: "no cross-site requests" };
  if (h.get("sec-fetch-site") === "cross-site" && !pageLoad(req, socket)) return { ok: false, status: 403, why: "cross-site" };
  if (!onSubnet(peer, l.address)) return { ok: false, status: 403, why: "only the home network" };
  const own = `${l.address}:${l.port}`;
  if ((h.get("host") ?? "").toLowerCase() !== own) return { ok: false, status: 421, why: "wrong host" };
  if (socket || !READS.has(req.method)) {
    if (h.get("origin") !== `http://${own}`) return { ok: false, status: 403, why: "wrong origin" };
    if (!socket && h.get("x-shepherdr") !== "1") return { ok: false, status: 403, why: "missing x-shepherdr" };
  }
  return { ok: true, who: "lan", via: "lan" };
}

/** The LAN listener's setting: off (and why), or its address and port. */
export function lanSetting(file: string, env: Record<string, string | undefined> = process.env): { on: false; why: string } | ({ on: true } & Lan) {
  if (env.SHEPHERDR_LAN === "off") return { on: false, why: "SHEPHERDR_LAN=off" };
  let s: any = {};
  try { s = JSON.parse(readFileSync(file, "utf8"))?.lan ?? {}; } catch {}
  if (s.on === false) return { on: false, why: `"lan": { "on": false } in ${file}` };
  const address = env.SHEPHERDR_LAN_ADDR || (typeof s.address === "string" ? s.address : LAN_DEFAULT.address);
  const port = Number(env.SHEPHERDR_LAN_PORT || s.port || LAN_DEFAULT.port);
  // one address on one network: never every address (0.0.0.0), this machine's own loopback, or multicast
  const n = ipv4(address);
  if (!n || n[0] === 0 || n[0] === 127 || n[0] >= 224) return { on: false, why: `${address} isn't a home network address` };
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { on: false, why: `${port} isn't a port` };
  return { on: true, address, port };
}

/** Whether a network interface here holds address now. */
export function hasAddress(address: string, nets = networkInterfaces()): boolean {
  return Object.values(nets).some((list) => (list ?? []).some((n) => n.family === "IPv4" && n.address === address));
}
