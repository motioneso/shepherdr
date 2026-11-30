// Inbox cards for the web app (herdr-inbox): reads cards from ~/.herdr/inbox/cards on this machine
// and connected remote machines, keeps them fresh with fs.watch + polling, and sends replies back
// into the asking terminal (or its space's Coordinator/tab fallback) before marking the card done.
import { existsSync, readdirSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { HOME } from "./paths.ts";
import type { Hub } from "./hub.ts";
import { exec } from "./model.ts";
import {
  INBOX_GONE,
  addressOf,
  doneArgs,
  doneCards,
  fallbackTarget,
  openCards,
  replyLine,
  type FallbackAgent,
  type InboxCard,
  type InboxData,
} from "../web/shared/inbox.ts";

const CARD_ID = /^[\w.-]{1,120}$/;
const MACHINE = /^[\w.-]{1,64}$/;
const DEFAULT_CLI = [join(HOME, ".local", "bin", "herdr-inbox")].find(existsSync) ?? "herdr-inbox";
const REMOTE_LIST = 'if [ -x "$HOME/.local/bin/herdr-inbox" ]; then exec "$HOME/.local/bin/herdr-inbox" list --state all --json; fi';
const REMOTE_DONE = 'exec "$HOME/.local/bin/herdr-inbox" "$@"';

function normalizeCard(raw: any, machine: string | null): InboxCard | null {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !CARD_ID.test(raw.id)) return null;
  return {
    id: raw.id,
    kind: typeof raw.kind === "string" ? raw.kind : "question",
    title: typeof raw.title === "string" ? raw.title : "",
    body: typeof raw.body === "string" ? raw.body : "",
    terminal: typeof raw.terminal === "string" ? raw.terminal : "",
    task: typeof raw.task === "string" ? raw.task : "",
    options: Array.isArray(raw.options) ? raw.options.map((o: unknown) => String(o ?? "")) : [],
    created: Number(raw.created) || 0,
    state: typeof raw.state === "string" ? raw.state : "open",
    reply: typeof raw.reply === "string" ? raw.reply : "",
    answered_at: Number(raw.answered_at) || 0,
    space: typeof raw.space === "string" ? raw.space : "",
    tab: typeof raw.tab === "string" ? raw.tab : "",
    machine,
  };
}

export interface InboxOpts {
  dir?: string;
  cli?: string;
  send?: (addr: string, text: string) => Promise<{ code: number; stdout: string; stderr: string }>;
  execRemote?: (machine: string, argv: string[], timeout?: number) => Promise<{ code: number; stdout: string; stderr: string }>;
  runLocal?: (cli: string, args: string[], dir: string) => Promise<{ code: number; stdout: string; stderr: string }>;
}

async function defaultRunLocal(cli: string, args: string[], dir: string) {
  const p = Bun.spawn([cli, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    env: { ...process.env, HERDR_INBOX_DIR: dir },
  });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, stdout, stderr };
}

export class Inbox {
  private dir: string;
  private cli: string;
  private here: InboxCard[] = [];
  private there = new Map<string, InboxCard[]>();
  private down = new Set<string>();
  private snapshot: InboxData = { cards: [] };
  private listeners = new Set<() => void>();
  private watchTimer: ReturnType<typeof setTimeout> | null = null;
  private watcher: FSWatcher | null = null;
  private gen = 0;
  private inFlight = new Set<string>();
  private sendFn?: InboxOpts["send"];
  private execRemoteFn?: InboxOpts["execRemote"];
  private runLocalFn: NonNullable<InboxOpts["runLocal"]>;

  hub: Hub | null = null;
  machines: () => string[] = () => [];
  spaces: () => any[] = () => [];

  constructor(opts: InboxOpts = {}) {
    this.dir = opts.dir ?? (process.env.HERDR_INBOX_DIR || join(HOME, ".herdr", "inbox", "cards"));
    this.cli = opts.cli ?? DEFAULT_CLI;
    this.sendFn = opts.send;
    this.execRemoteFn = opts.execRemote;
    this.runLocalFn = opts.runLocal ?? defaultRunLocal;
  }

  on(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  data(): InboxData {
    return this.snapshot;
  }

  start() {
    this.attachWatch();
    setInterval(() => {
      this.attachWatch();
      this.readLocal();
    }, 4_000);
    setInterval(() => void this.readRemote(), 15_000);
    this.readLocal();
    setTimeout(() => void this.readRemote(), 3_000);
  }

  stop() {
    this.watcher?.close();
    this.watcher = null;
    if (this.watchTimer) {
      clearTimeout(this.watchTimer);
      this.watchTimer = null;
    }
  }

  private attachWatch() {
    if (this.watcher || !existsSync(this.dir)) return;
    try {
      this.watcher = watch(this.dir, () => {
        this.watchTimer ??= setTimeout(() => {
          this.watchTimer = null;
          this.readLocal();
        }, 150);
      });
      this.watcher.on("error", () => {
        this.watcher?.close();
        this.watcher = null;
      });
    } catch {
      this.watcher = null;
    }
  }

  private allCards(): InboxCard[] {
    return [...this.here, ...[...this.there.values()].flat()];
  }

  private publish() {
    const all = this.allCards();
    const cards = [...openCards(all), ...doneCards(all, 30)];
    const down = [...this.down].sort();
    const next: InboxData = down.length ? { cards, down } : { cards };
    if (JSON.stringify(next) === JSON.stringify(this.snapshot)) return;
    this.snapshot = next;
    for (const fn of this.listeners) fn();
  }

  readLocal() {
    if (!existsSync(this.dir)) {
      this.here = [];
      this.publish();
      return;
    }
    const found: InboxCard[] = [];
    try {
      for (const name of readdirSync(this.dir)) {
        if (!name.endsWith(".json")) continue;
        try {
          const parsed = JSON.parse(readFileSync(join(this.dir, name), "utf8"));
          const card = normalizeCard(parsed, null);
          if (card) found.push(card);
        } catch {
          // ignore malformed or half-written card files
        }
      }
    } catch {
      return;
    }
    this.here = found;
    this.publish();
  }

  async readRemote() {
    const gen = this.gen;
    const now = this.machines();
    for (const m of [...this.there.keys()]) {
      if (!now.includes(m)) {
        this.there.delete(m);
        this.down.delete(m);
      }
    }
    await Promise.all(
      now.map(async (m) => {
        try {
          const r = await this.execOn(m, ["sh", "-c", REMOTE_LIST, "x"], 20);
          if (r.code !== 0) {
            if (this.there.has(m)) this.down.add(m);
            return;
          }
          this.down.delete(m);
          const trimmed = r.stdout.trim();
          if (!trimmed) {
            if (gen === this.gen) this.there.set(m, []);
            return;
          }
          const parsed = JSON.parse(trimmed);
          const cards = (Array.isArray(parsed?.cards) ? parsed.cards : [])
            .map((c: any) => normalizeCard(c, m))
            .filter((c: InboxCard | null): c is InboxCard => c !== null);
          if (gen === this.gen) this.there.set(m, cards);
        } catch {
          if (this.there.has(m)) this.down.add(m);
        }
      }),
    );
    this.publish();
  }

  private async execOn(machine: string, argv: string[], timeout = 30) {
    if (this.execRemoteFn) return this.execRemoteFn(machine, argv, timeout);
    if (!this.hub) throw new Error("Not connected.");
    return exec(this.hub, argv, machine, timeout);
  }

  private async sendTo(addr: string, text: string) {
    if (this.sendFn) return this.sendFn(addr, text);
    if (!this.hub) return { code: 1, stdout: "", stderr: "Not connected." };
    return this.hub.send(addr, text);
  }

  private fallbackAgents(): FallbackAgent[] {
    const out: FallbackAgent[] = [];
    const seen = new Set<string>();
    const live = (addr: string) => !this.hub || this.hub.terminals.get(addr)?.state === "live";
    for (const s of this.spaces()) {
      if (s.assistant && live(s.assistant)) {
        seen.add(s.assistant);
        out.push({ address: s.assistant, space: s.id, tab: "", tab_name: "Coordinator" });
      }
      for (const t of s.tabs ?? []) {
        for (const addr of t.terminals ?? []) {
          if (!addr || seen.has(addr) || !live(addr)) continue;
          seen.add(addr);
          out.push({ address: addr, space: s.id, tab: t.id ?? "", tab_name: t.name ?? "" });
        }
      }
    }
    if (this.hub) {
      for (const k of this.hub.terminals.values()) {
        if (k.state !== "live" || seen.has(k.address)) continue;
        const labels = k.labels ?? {};
        const rawSpace = labels["herdr.space"] || labels["herdr.coordinator.space"] || "";
        if (!rawSpace) continue;
        const m = k.address.includes("/") ? k.address.split("/")[0] : null;
        const space = m && !rawSpace.includes("/") ? `${m}/${rawSpace}` : rawSpace;
        const rawTab = labels["herdr.tab"] || labels["herdr.coordinator.tab"] || "";
        const tab = rawTab && m && !rawTab.includes("/") ? `${m}/${rawTab}` : rawTab;
        const isCoord =
          labels["herdr.role"] === "coordinator" ||
          (k as any).template === "coordinator" ||
          (k as any).template === "assistant";
        out.push({ address: k.address, space, tab, tab_name: isCoord ? "Coordinator" : "" });
      }
    }
    return out;
  }

  private findCard(id: string, machine: string | null | undefined): InboxCard | null {
    if (!CARD_ID.test(id) || id === "." || id === "..") throw new Error("Bad card id.");
    if (machine != null && machine !== "" && !MACHINE.test(machine)) throw new Error("Bad machine.");
    const m = machine || null;
    const hit =
      machine !== undefined
        ? this.allCards().find((c) => c.id === id && (c.machine ?? null) === m)
        : this.here.find((c) => c.id === id) ?? this.allCards().find((c) => c.id === id);
    if (hit) return hit;
    if (!m) {
      const p = join(this.dir, `${id}.json`);
      if (existsSync(p)) {
        try {
          return normalizeCard(JSON.parse(readFileSync(p, "utf8")), null);
        } catch {}
      }
    }
    return null;
  }

  private closeLocal(card: InboxCard, reply: string) {
    this.gen++;
    const answered_at = Date.now();
    const updated: InboxCard = { ...card, state: "done", reply, answered_at };
    if (!card.machine) {
      const exists = this.here.some((c) => c.id === card.id);
      this.here = exists ? this.here.map((c) => (c.id === card.id ? updated : c)) : [updated, ...this.here];
    } else {
      const list = this.there.get(card.machine) ?? [];
      this.there.set(
        card.machine,
        list.map((c) => (c.id === card.id ? updated : c)),
      );
    }
    this.publish();
    return updated;
  }

  private async runDone(card: InboxCard, reply: string) {
    const args = doneArgs(card, reply);
    const r = card.machine
      ? await this.execOn(card.machine, ["sh", "-c", REMOTE_DONE, "x", ...args], 30)
      : await this.runLocalFn(this.cli, args, this.dir);
    if (r.code !== 0) {
      throw new Error((r.stderr || r.stdout).trim().split("\n").pop() || `exit ${r.code}`);
    }
  }

  async reply(id: string, rawText: string, machine?: string | null) {
    const text = String(rawText ?? "").trim();
    if (!text) throw new Error("Write a reply first.");
    const card = this.findCard(id, machine);
    if (!card) throw new Error("That card isn't here any more.");
    if (card.state !== "open") throw new Error("That card was already answered.");

    const key = `${card.machine ?? ""}:${card.id}`;
    if (this.inFlight.has(key)) throw new Error("Already sending a reply for this card.");
    this.inFlight.add(key);
    try {
      const line = replyLine(card, text);
      const addr = addressOf(card.machine, card);
      let sentTo: string | null = null;
      if (addr) {
        try {
          if ((await this.sendTo(addr, line)).code === 0) sentTo = addr;
        } catch {}
      }
      if (!sentTo) {
        const alt = fallbackTarget(this.fallbackAgents(), card.machine, card);
        if (alt && alt !== addr) {
          try {
            if ((await this.sendTo(alt, line)).code === 0) sentTo = alt;
          } catch {}
        }
      }
      if (!sentTo) throw new Error(INBOX_GONE);

      try {
        await this.runDone(card, text);
      } catch (e) {
        throw new Error(`Sent, but the card did not close. ${(e as Error).message}`.trim());
      }
      const updated = this.closeLocal(card, text);
      if (card.machine) void this.readRemote();
      else this.readLocal();
      return { ok: true, sentTo, card: updated };
    } finally {
      this.inFlight.delete(key);
    }
  }

  async dismiss(id: string, machine?: string | null) {
    const card = this.findCard(id, machine);
    if (!card) throw new Error("That card isn't here any more.");
    if (card.state !== "open") return { ok: true, card };

    const key = `${card.machine ?? ""}:${card.id}`;
    if (this.inFlight.has(key)) throw new Error("Already updating this card.");
    this.inFlight.add(key);
    try {
      try {
        await this.runDone(card, "");
      } catch (e) {
        throw new Error(`Couldn't dismiss it. ${(e as Error).message}`.trim());
      }
      const updated = this.closeLocal(card, "");
      if (card.machine) void this.readRemote();
      else this.readLocal();
      return { ok: true, card: updated };
    } finally {
      this.inFlight.delete(key);
    }
  }
}
