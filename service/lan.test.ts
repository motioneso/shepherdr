import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gate, type Gate } from "./auth.ts";
import { lanGate, lanSetting, hasAddress, ipv4, LAN_DEFAULT, type Lan } from "./lan.ts";

const l: Lan = { address: "192.168.50.36", port: 5198 };
const ORIGIN = "http://192.168.50.36:5198";
const req = (init: { method?: string; headers?: Record<string, string> } = {}) =>
  new Request("http://192.168.50.36:5198/api/me", { method: init.method ?? "GET", headers: { host: "192.168.50.36:5198", ...init.headers } });
const write = (headers: Record<string, string> = {}) => req({ method: "POST", headers: { origin: ORIGIN, "x-shepherdr": "1", ...headers } });

describe("the home network listener", () => {
  test("a peer on the home network reads", () => {
    expect(lanGate(req(), l, "192.168.50.20")).toMatchObject({ ok: true, via: "lan" });
    expect(lanGate(req(), l, "192.168.50.36")).toMatchObject({ ok: true });
  });
  test("a peer anywhere else is refused, whatever the headers say", () => {
    const forged = { "x-forwarded-for": "192.168.50.20", "x-real-ip": "192.168.50.20", forwarded: "for=192.168.50.20" };
    for (const peer of ["10.42.0.5", "172.17.0.2", "127.0.0.1", "100.64.98.99", "192.168.51.20", "192.168.122.5"])
      expect(lanGate(req({ headers: forged }), l, peer)).toMatchObject({ ok: false, status: 403 });
  });
  test("no peer address, or one that isn't plain IPv4, is refused", () => {
    for (const peer of [null, undefined, "", "::1", "::ffff:192.168.50.20", "192.168.50.020", "192.168.50.256", "192.168.50", " 192.168.50.20"])
      expect(lanGate(req(), l, peer)).toMatchObject({ ok: false, status: 403 });
  });
  test("Tailscale's login header and the local token don't let a non-LAN peer in", () => {
    const h = { "tailscale-user-login": "me@example.com", authorization: "Bearer secret-token" };
    expect(lanGate(req({ headers: h }), l, "127.0.0.1")).toMatchObject({ ok: false, status: 403 });
    expect(lanGate(req({ headers: h }), l, "100.64.98.99")).toMatchObject({ ok: false, status: 403 });
  });
  test("another Host is refused, reads too (DNS rebinding)", () => {
    for (const host of ["evil.example", "evil.example:5198", "192.168.50.36", "192.168.50.98:5198", "192.168.50.36:7788", ""])
      expect(lanGate(req({ headers: { host } }), l, "192.168.50.20")).toMatchObject({ ok: false, status: 421 });
  });
  test("a write needs the page's own origin and the header", () => {
    expect(lanGate(write(), l, "192.168.50.20")).toMatchObject({ ok: true });
    expect(lanGate(write({ "x-shepherdr": "" }), l, "192.168.50.20")).toMatchObject({ ok: false, status: 403 });
    for (const origin of ["http://evil.example", "https://192.168.50.36:5198", "http://192.168.50.36", "http://192.168.50.98:5198", "null", ""])
      expect(lanGate(write({ origin }), l, "192.168.50.20")).toMatchObject({ ok: false, status: 403 });
    const noOrigin = new Request("http://192.168.50.36:5198/api/action", { method: "POST", headers: { host: "192.168.50.36:5198", "x-shepherdr": "1" } });
    expect(lanGate(noOrigin, l, "192.168.50.20")).toMatchObject({ ok: false, status: 403 });
  });
  test("a socket needs the page's own origin", () => {
    expect(lanGate(req({ headers: { origin: ORIGIN } }), l, "192.168.50.20", true)).toMatchObject({ ok: true });
    expect(lanGate(req({ headers: { origin: "http://evil.example" } }), l, "192.168.50.20", true)).toMatchObject({ ok: false, status: 403 });
    expect(lanGate(req(), l, "192.168.50.20", true)).toMatchObject({ ok: false, status: 403 });
  });
  test("cross-site and preflight requests are refused", () => {
    expect(lanGate(req({ headers: { "sec-fetch-site": "cross-site" } }), l, "192.168.50.20")).toMatchObject({ ok: false });
    expect(lanGate(req({ method: "OPTIONS" }), l, "192.168.50.20")).toMatchObject({ ok: false });
  });
  test("a page load opened from another site gets in; the API, frames, writes and sockets don't", () => {
    const NAV = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
    const page = (path: string, init: { method?: string; headers?: Record<string, string> } = {}) =>
      new Request(`http://192.168.50.36:5198${path}`, { method: init.method ?? "GET", headers: { host: "192.168.50.36:5198", ...NAV, ...init.headers } });
    expect(lanGate(page("/"), l, "192.168.50.20")).toMatchObject({ ok: true, via: "lan" });
    expect(lanGate(page("/", { method: "HEAD" }), l, "192.168.50.20")).toMatchObject({ ok: true });
    // the other checks still apply
    expect(lanGate(page("/"), l, "100.64.98.99")).toMatchObject({ ok: false, status: 403 });
    expect(lanGate(page("/", { headers: { host: "evil.example" } }), l, "192.168.50.20")).toMatchObject({ ok: false, status: 421 });
    const refused = { ok: false, status: 403, why: "cross-site" };
    expect(lanGate(page("/api/state"), l, "192.168.50.20")).toMatchObject(refused);
    expect(lanGate(page("/", { headers: { "sec-fetch-dest": "iframe" } }), l, "192.168.50.20")).toMatchObject(refused);
    expect(lanGate(page("/api/state", { headers: { "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" } }), l, "192.168.50.20")).toMatchObject(refused);
    expect(lanGate(page("/", { method: "POST", headers: { origin: ORIGIN, "x-shepherdr": "1" } }), l, "192.168.50.20")).toMatchObject(refused);
    expect(lanGate(page("/api/ws", { headers: { "sec-fetch-mode": "websocket", "sec-fetch-dest": "websocket", origin: ORIGIN } }), l, "192.168.50.20", true)).toMatchObject(refused);
    expect(lanGate(page("/"), l, "192.168.50.20", true)).toMatchObject(refused);
  });
});

describe("the tailnet and local ways in are as before", () => {
  const g: Gate = { owner: "me@example.com", dns: "box.tailnet.example", port: 7788, token: "secret-token" };
  test("a home network Host gets nothing through the 127.0.0.1 gate", () => {
    expect(gate(req(), g)).toMatchObject({ ok: false, status: 421 });
    expect(gate(req({ headers: { authorization: "Bearer secret-token" } }), g)).toMatchObject({ ok: false, status: 421 });
    expect(gate(req({ headers: { "tailscale-user-login": "me@example.com" } }), g, false, true)).toMatchObject({ ok: false, status: 421 });
  });
});

describe("its setting", () => {
  const dir = mkdtempSync(join(tmpdir(), "shep-lan-"));
  const file = (v: unknown) => { const f = join(dir, `${Math.random()}.json`); writeFileSync(f, JSON.stringify(v)); return f; };
  test("on by default, at the home address and its port", () => {
    expect(lanSetting(join(dir, "none.json"), {})).toEqual({ on: true, ...LAN_DEFAULT });
    expect(lanSetting(file({ everywhere: {} }), {})).toEqual({ on: true, ...LAN_DEFAULT });
  });
  test("off from the settings file or the environment", () => {
    expect(lanSetting(file({ lan: { on: false } }), {})).toMatchObject({ on: false });
    expect(lanSetting(join(dir, "none.json"), { SHEPHERDR_LAN: "off" })).toMatchObject({ on: false });
  });
  test("another address or port", () => {
    expect(lanSetting(file({ lan: { address: "10.0.0.2", port: 5200 } }), {})).toEqual({ on: true, address: "10.0.0.2", port: 5200 });
    expect(lanSetting(join(dir, "none.json"), { SHEPHERDR_LAN_ADDR: "10.0.0.3", SHEPHERDR_LAN_PORT: "5201" })).toEqual({ on: true, address: "10.0.0.3", port: 5201 });
  });
  test("never every address, loopback, or anything that isn't an IPv4 address", () => {
    expect(lanSetting(file({ lan: { address: "::" } }), {})).toMatchObject({ on: false });
    expect(lanSetting(file({ lan: { address: "0.0.0.0" } }), {})).toMatchObject({ on: false });
    expect(lanSetting(file({ lan: { address: "127.0.0.1" } }), {})).toMatchObject({ on: false });
    expect(lanSetting(join(dir, "none.json"), { SHEPHERDR_LAN_ADDR: "0.0.0.0" })).toMatchObject({ on: false });
    expect(lanSetting(file({ lan: { port: 70000 } }), {})).toMatchObject({ on: false });
  });
  test("the address must be on an interface here", () => {
    const nets: any = { enp6s0: [{ family: "IPv4", address: "192.168.50.36" }], wlo1: [{ family: "IPv4", address: "10.42.0.1" }] };
    expect(hasAddress("192.168.50.36", nets)).toBe(true);
    expect(hasAddress("192.168.50.37", nets)).toBe(false);
  });
  test("ipv4 reads only plain dotted addresses", () => {
    expect(ipv4("192.168.50.20")).toEqual([192, 168, 50, 20]);
    expect(ipv4("::ffff:192.168.50.20")).toBeNull();
  });
});
