import { describe, expect, test } from "bun:test";
import { gate, pageLoad, refusal, type Gate } from "./auth.ts";

const g: Gate = { owner: "me@example.com", dns: "box.tailnet.example", port: 7788, token: "secret-token" };
const tailnet = (init: { method?: string; headers?: Record<string, string> } = {}) =>
  new Request("http://box.tailnet.example/api/me", {
    method: init.method ?? "GET",
    headers: { host: "box.tailnet.example", "tailscale-user-login": "me@example.com", ...init.headers },
  });
const local = (headers: Record<string, string> = {}) =>
  new Request("http://127.0.0.1:7788/api/me", { headers: { host: "127.0.0.1:7788", ...headers } });

describe("through tailscale serve", () => {
  test("the owner reads", () => expect(gate(tailnet(), g, false, true)).toMatchObject({ ok: true, via: "tailnet" }));
  test("someone else on the tailnet is refused", () =>
    expect(gate(tailnet({ headers: { "tailscale-user-login": "other@example.com" } }), g, false, true)).toMatchObject({ ok: false, status: 403 }));
  test("the header from a connection Tailscale didn't open is refused", () =>
    expect(gate(tailnet(), g, false, false)).toMatchObject({ ok: false, status: 403 }));
  test("another host name is refused (DNS rebinding)", () =>
    expect(gate(tailnet({ headers: { host: "evil.example" } }), g, false, true)).toMatchObject({ ok: false, status: 421 }));
  test("without Tailscale running nobody gets in", () =>
    expect(gate(tailnet(), { ...g, owner: null }, false, true)).toMatchObject({ ok: false, status: 503 }));
  test("a write needs the page's own origin and the header", () => {
    const ok = tailnet({ method: "POST", headers: { origin: "https://box.tailnet.example", "x-shepherdr": "1" } });
    expect(gate(ok, g, false, true)).toMatchObject({ ok: true });
    const noHeader = tailnet({ method: "POST", headers: { origin: "https://box.tailnet.example" } });
    expect(gate(noHeader, g, false, true)).toMatchObject({ ok: false, status: 403 });
    const otherOrigin = tailnet({ method: "POST", headers: { origin: "https://evil.example", "x-shepherdr": "1" } });
    expect(gate(otherOrigin, g, false, true)).toMatchObject({ ok: false, status: 403 });
  });
  test("a socket from another site is refused", () => {
    expect(gate(tailnet({ headers: { origin: "https://evil.example" } }), g, true, true)).toMatchObject({ ok: false });
    expect(gate(tailnet({ headers: { origin: "https://box.tailnet.example" } }), g, true, true)).toMatchObject({ ok: true });
  });
  test("cross-site and preflight requests are refused", () => {
    expect(gate(tailnet({ headers: { "sec-fetch-site": "cross-site" } }), g, false, true)).toMatchObject({ ok: false });
    expect(gate(tailnet({ method: "OPTIONS" }), g, false, true)).toMatchObject({ ok: false });
  });
});

describe("on this machine", () => {
  test("the token gets in", () => expect(gate(local({ authorization: "Bearer secret-token" }), g)).toMatchObject({ ok: true, via: "local" }));
  test("no token, no entry", () => expect(gate(local(), g)).toMatchObject({ ok: false, status: 401 }));
  test("a wrong token is refused", () => expect(gate(local({ authorization: "Bearer nope" }), g)).toMatchObject({ ok: false, status: 401 }));
  test("a browser page on 127.0.0.1 is refused even with the token", () =>
    expect(gate(local({ authorization: "Bearer secret-token", origin: "http://127.0.0.1:7788" }), g)).toMatchObject({ ok: false }));
  test("another host name is refused", () =>
    expect(gate(new Request("http://x/api", { headers: { host: "evil.example", authorization: "Bearer secret-token" } }), g)).toMatchObject({ ok: false, status: 421 }));
});

test("macOS: the caller's side of the exact connection, from netstat -anv (Tailscale's extension runs as root)", async () => {
  const { darwinPids } = await import("./peer.ts");
  const text = [
    "Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)          rxbytes      txbytes  rhiwat  shiwat          process:pid    state  options",
    "tcp4       0      0  127.0.0.1.7788         127.0.0.1.56078        ESTABLISHED         4440          976  406272  146988              bun:87948  00102 00000004",
    "tcp4       0      0  127.0.0.1.56078        127.0.0.1.7788         ESTABLISHED         2160         2116  407552  146988 io.tailscale.ipn:3083   00182 00000008",
    "tcp4       0      0  127.0.0.1.56079        127.0.0.1.7788         TIME_WAIT           2160         2116  407552  146988 curl:4000   00182 00000008",
  ].join("\n");
  expect(darwinPids(56078, 7788, text)).toEqual([3083]);
  expect(darwinPids(56079, 7788, text)).toEqual([]);
  // a name made to look like a pid ("evil:1 x") still reads as its own pid, the last one netstat wrote
  const forged = "tcp4       0      0  127.0.0.1.56080        127.0.0.1.7788         ESTABLISHED         2160         2116  407552  146988 evil:1 x:4242   00182 00000008 000000000eb4b4f3 00000080 04000800      2      0 000000";
  expect(darwinPids(56080, 7788, forged)).toEqual([4242]);
});

describe("a page load opened from another site (a home-screen shortcut, a restored tab)", () => {
  const NAV = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
  const at = (path: string, init: { method?: string; headers?: Record<string, string> } = {}) =>
    new Request(`http://box.tailnet.example${path}`, {
      method: init.method ?? "GET",
      headers: { host: "box.tailnet.example", "tailscale-user-login": "me@example.com", ...NAV, ...init.headers },
    });
  test("the owner's page load gets in, with or without the /shepherdr prefix", () => {
    for (const p of ["/shepherdr/", "/", "/shepherdr/index.html"]) expect(gate(at(p), g, false, true)).toMatchObject({ ok: true });
    expect(gate(at("/shepherdr/", { method: "HEAD" }), g, false, true)).toMatchObject({ ok: true });
  });
  test("every other check still applies", () => {
    expect(gate(at("/shepherdr/", { headers: { "tailscale-user-login": "other@example.com" } }), g, false, true)).toMatchObject({ ok: false, status: 403 });
    expect(gate(at("/shepherdr/"), g, false, false)).toMatchObject({ ok: false, status: 403 });
    expect(gate(at("/shepherdr/", { headers: { host: "evil.example" } }), g, false, true)).toMatchObject({ ok: false, status: 421 });
  });
  test("the API, frames, writes and sockets from another site are still refused", () => {
    const refused = { ok: false, status: 403, why: "cross-site" };
    expect(gate(at("/shepherdr/api/state"), g, false, true)).toMatchObject(refused);
    expect(gate(at("/api/state"), g, false, true)).toMatchObject(refused);
    expect(gate(at("/shepherdr/", { headers: { "sec-fetch-dest": "iframe" } }), g, false, true)).toMatchObject(refused);
    expect(gate(at("/shepherdr/", { headers: { "sec-fetch-mode": "no-cors", "sec-fetch-dest": "script" } }), g, false, true)).toMatchObject(refused);
    expect(gate(at("/shepherdr/api/state", { headers: { "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" } }), g, false, true)).toMatchObject(refused);
    const post = at("/shepherdr/", { method: "POST", headers: { origin: "https://box.tailnet.example", "x-shepherdr": "1" } });
    expect(gate(post, g, false, true)).toMatchObject(refused);
    const sock = at("/shepherdr/api/ws", { headers: { "sec-fetch-mode": "websocket", "sec-fetch-dest": "websocket", origin: "https://box.tailnet.example" } });
    expect(gate(sock, g, true, true)).toMatchObject(refused);
    expect(gate(at("/shepherdr/"), g, true, true)).toMatchObject(refused);
  });
  test("pageLoad needs all of it: GET or HEAD, navigate, document, not the API, not a socket", () => {
    expect(pageLoad(at("/"))).toBe(true);
    expect(pageLoad(at("/", { method: "POST" }))).toBe(false);
    expect(pageLoad(at("/", { headers: { "sec-fetch-mode": "cors" } }))).toBe(false);
    expect(pageLoad(at("/", { headers: { "sec-fetch-dest": "embed" } }))).toBe(false);
    expect(pageLoad(at("/"), true)).toBe(false);
    expect(pageLoad(at("/shepherdr/api/me"))).toBe(false);
    // dot segments resolve before routing, so they can't reach the API past the check
    for (const p of ["/shepherdr/../api/state", "/shepherdr/%2e%2e/api/state", "/%2e/api/state", "/shepherdr/./api/state"])
      expect(pageLoad(at(p))).toBe(false);
  });
});

describe("what a refusal answers", () => {
  test("a page load gets a short page with a reload link and nothing from the request", async () => {
    const r = refusal(new Request("http://x/shepherdr/<script>", { headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } }),
      { status: 403, why: "cross-site" });
    expect(r.status).toBe(403);
    expect(r.headers.get("content-type")).toContain("text/html");
    expect(r.headers.get("x-frame-options")).toBe("DENY");
    const body = await r.text();
    expect(body).toContain("opened from another site");
    expect(body).toContain('<a href=""');
    expect(body).not.toContain("<script>");
  });
  test("anything else gets the bare reason, as before", async () => {
    const r = refusal(new Request("http://x/api/state", { headers: { "sec-fetch-mode": "cors" } }), { status: 403, why: "cross-site" });
    expect(r.headers.get("content-type") ?? "").not.toContain("html");
    expect(await r.text()).toBe("cross-site");
  });
});
