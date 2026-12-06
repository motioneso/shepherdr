// Who may use the service through 127.0.0.1. Two ways in, nothing else:
// - through tailscale serve: Tailscale's login header must be the machine owner's, on the machine's own name, on a
//   connection tailscaled (or the owner) opened (peer.ts: another user here can't just send the header);
// - on this machine (the Herdr window, the CLI): the token in ~/.herdr/shepherdr/token, on 127.0.0.1.
// Writes and sockets also need the page's own origin, and writes a header no plain form or link can send.
// Cross-site requests are refused, except a top-level page load of the app (pageLoad): a home-screen shortcut or a
// restored tab can send one. It reaches only the app's static files, never /api, and another site can't read or frame it.
// This listener is on 127.0.0.1 only, so the tailnet reaches it through tailscale serve alone. The home network has its
// own listener and its own gate (lan.ts).

export type Gate = { owner: string | null; dns: string | null; port: number; token: string };
export type Pass = { ok: true; who: string; via: "tailnet" | "local" | "lan" } | { ok: false; status: number; why: string };

const READS = new Set(["GET", "HEAD"]);

/** The path the service routes on: the same with or without tailscale serve's /shepherdr prefix. */
export const pathOf = (url: URL) => (url.pathname.startsWith("/shepherdr/") ? url.pathname.slice(10) : url.pathname);

/** A top-level page load of the app: a plain GET or HEAD of a page, in the tab itself (not a frame), never the API. */
export function pageLoad(req: Request, socket = false): boolean {
  const h = req.headers;
  return !socket && READS.has(req.method) && h.get("sec-fetch-mode") === "navigate" && h.get("sec-fetch-dest") === "document"
    && !pathOf(new URL(req.url)).startsWith("/api/");
}

/** Whether a refusal answers a page load: those get a short page with a reload link, everything else plain text. */
export const wantsPage = (req: Request) => req.headers.get("sec-fetch-mode") === "navigate" || req.headers.get("sec-fetch-dest") === "document";

/** The page a refused page load gets. Fixed text only: nothing from the request is echoed. */
export function refusedPage(status: number, why: string): Response {
  const say = why === "cross-site"
    ? "Bellwethr didn't load because the browser said this page was opened from another site."
    : `Bellwethr didn't load (${why}).`;
  const esc = (t: string) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Bellwethr didn't load</title>
<body style="font:16px system-ui,sans-serif;max-width:32em;margin:3em auto;padding:0 1em;line-height:1.5">
<h1 style="font-size:1.3em">Bellwethr didn't load</h1>
<p>${esc(say)}</p>
<p><a href="" style="font-size:1.1em">Reload</a></p>
</body>
`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
    "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer" } });
}

/** A gate's refusal as a response: the page above for a page load, the bare reason for anything else. */
export const refusal = (req: Request, p: { status: number; why: string }) =>
  wantsPage(req) ? refusedPage(p.status, p.why) : new Response(p.why, { status: p.status });

export function gate(req: Request, g: Gate, socket = false, peerTrusted = false): Pass {
  const h = req.headers;
  const host = (h.get("host") ?? "").toLowerCase();
  const login = h.get("tailscale-user-login");
  const write = socket || !READS.has(req.method);
  if (req.method === "OPTIONS") return { ok: false, status: 403, why: "no cross-site requests" };
  if (h.get("sec-fetch-site") === "cross-site" && !pageLoad(req, socket)) return { ok: false, status: 403, why: "cross-site" };

  if (login !== null) {
    if (!g.owner || !g.dns) return { ok: false, status: 503, why: "Tailscale isn't running here" };
    if (!peerTrusted) return { ok: false, status: 403, why: "not from Tailscale" };
    if (login !== g.owner) return { ok: false, status: 403, why: "only this machine's owner" };
    if (host !== g.dns && host !== `${g.dns}:443`) return { ok: false, status: 421, why: "wrong host" };
    if (write) {
      const origin = h.get("origin");
      if (origin !== `https://${g.dns}`) return { ok: false, status: 403, why: "wrong origin" };
      if (!socket && h.get("x-shepherdr") !== "1") return { ok: false, status: 403, why: "missing x-shepherdr" };
    }
    return { ok: true, who: login, via: "tailnet" };
  }

  if (host !== `127.0.0.1:${g.port}` && host !== `localhost:${g.port}`) return { ok: false, status: 421, why: "wrong host" };
  const auth = h.get("authorization") ?? "";
  const given = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!g.token || !same(given, g.token)) return { ok: false, status: 401, why: "no token" };
  if (h.get("origin")) return { ok: false, status: 403, why: "no browser pages on 127.0.0.1" };
  return { ok: true, who: "local", via: "local" };
}

function same(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
