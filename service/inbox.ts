// Inbox cards for the web app (herdr-inbox): reads cards from ~/.herdr/inbox/cards on this machine
// and connected remote machines, keeps them fresh with fs.watch + polling, and sends replies back
// into the asking terminal (or its space's Coordinator/tab agent fallback) before marking the card done.
import { existsSync, readdirSync, readFileSync, renameSync, statSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { HOME } from "./paths.ts";
import type { Hub } from "./hub.ts";
import { exec } from "./model.ts";
import { EXTRA_FOLDERS } from "./compat.ts";
import { extrasOf } from "../core/tasks.js";
import { kindOf } from "../core/chat-reader.js";
import * as S from "../core/spaces.js";
const { spaceName } = S as any;
import {
  INBOX_GONE,
  addressOf,
  doneArgs,
  doneCards,
  fallbackAgent,
  heldLabel,
  openCards,
  replyLine,
  reroutedLabel,
  reroutedReplyLine,
  type FallbackAgent,
  type InboxCard,
  type InboxData,
} from "../web/shared/inbox.ts";

/** where uploaded files wait (same folder as the chat's /api/upload) */
const ATTACH = join(process.env.HERDR_APP_HOME || join(homedir(), ".config", "herdr-app"), "data", "chat-attach");

// Must start with an alphanumeric or underscore: rejects ".", "..", and leading "-" flag injection.
const CARD_ID = /^[A-Za-z0-9_][\w.-]{0,119}$/;
const MACHINE = /^[\w.-]{1,64}$/;
const SHELL = /^(ba|z|fi|da|k|tc|c)?sh$|^nu$|^pwsh$/;
const DEFAULT_CLI = [join(HOME, ".local", "bin", "herdr-inbox")].find(existsSync) ?? "herdr-inbox";
const DEFAULT_DEAFEN_CLI = [join(HOME, ".local", "bin", "herdr-deafen")].find(existsSync) ?? "herdr-deafen";
const REMOTE_LIST = 'if [ -x "$HOME/.local/bin/herdr-inbox" ]; then exec "$HOME/.local/bin/herdr-inbox" list --state all --json; fi';
const REMOTE_DONE = 'exec "$HOME/.local/bin/herdr-inbox" "$@"';
const REMOTE_DEAFEN = 'exec "$HOME/.local/bin/herdr-deafen" "$@"';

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
    ...(typeof raw.sent_to === "string" && raw.sent_to ? { sent_to: raw.sent_to } : {}),
    machine,
  };
}

/** True when a live terminal runs an AI agent rather than a plain interactive shell. */
function isAgentTerminal(k: any): boolean {
  if (!k || k.state !== "live") return false;
  if (kindOf(k)) return true;
  const fg = String(k.foreground?.name ?? "");
  if (SHELL.test(fg)) return false;
  const labels = k.labels ?? {};
  if (labels["herdr.agent"] || labels["herdr.role"] === "coordinator" || labels["herdr.role"] === "worker") return true;
  if (k.template === "coordinator" || k.template === "assistant") return true;
  const st = typeof k.status === "object" ? k.status?.state : null;
  return Boolean(st);
}

export interface InboxOpts {
  dir?: string;
  cli?: string;
  send?: (addr: string, text: string) => Promise<{ code: number; stdout: string; stderr: string }>;
  execRemote?: (machine: string, argv: string[], timeout?: number) => Promise<{ code: number; stdout: string; stderr: string }>;
  /** copies a file to another machine's agent; resolves to the path it landed at there */
  put?: (addr: string, path: string) => Promise<string>;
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
  private localTimer: ReturnType<typeof setInterval> | null = null;
  private remoteTimer: ReturnType<typeof setInterval> | null = null;
  private remoteStartTimer: ReturnType<typeof setTimeout> | null = null;
  private watcher: FSWatcher | null = null;
  private gen = 0;
  private remoteReading: Promise<void> | null = null;
  private inFlight = new Set<string>();
  private sentToCache = new Map<string, string>();
  private sendFn?: InboxOpts["send"];
  private execRemoteFn?: InboxOpts["execRemote"];
  private putFn?: InboxOpts["put"];
  private runLocalFn: NonNullable<InboxOpts["runLocal"]>;

  hub: Hub | null = null;
  machines: () => string[] = () => [];
  knownMachines: () => string[] = () => this.machines();
  spaces: () => any[] = () => [];
  tasks: () => { ref?: string; space?: string | null; folder?: string | null; machine?: string | null }[] = () => [];

  constructor(opts: InboxOpts = {}) {
    this.dir = opts.dir ?? (process.env.HERDR_INBOX_DIR || join(HOME, ".herdr", "inbox", "cards"));
    this.cli = opts.cli ?? DEFAULT_CLI;
    this.sendFn = opts.send;
    this.execRemoteFn = opts.execRemote;
    this.putFn = opts.put;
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
    this.localTimer = setInterval(() => {
      this.attachWatch();
      this.readLocal();
    }, 4_000);
    this.remoteTimer = setInterval(() => void this.readRemote(), 15_000);
    this.readLocal();
    this.remoteStartTimer = setTimeout(() => {
      this.remoteStartTimer = null;
      void this.readRemote();
    }, 3_000);
  }

  stop() {
    this.watcher?.close();
    this.watcher = null;
    if (this.watchTimer) {
      clearTimeout(this.watchTimer);
      this.watchTimer = null;
    }
    if (this.localTimer) {
      clearInterval(this.localTimer);
      this.localTimer = null;
    }
    if (this.remoteTimer) {
      clearInterval(this.remoteTimer);
      this.remoteTimer = null;
    }
    if (this.remoteStartTimer) {
      clearTimeout(this.remoteStartTimer);
      this.remoteStartTimer = null;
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

  private applySentTo(card: InboxCard): InboxCard {
    if (card.sent_to) return card;
    const cached = this.sentToCache.get(`${card.machine ?? ""}:${card.id}`);
    return cached ? { ...card, sent_to: cached } : card;
  }

  private allCards(): InboxCard[] {
    return [...this.here, ...[...this.there.values()].flat()].map((c) => this.applySentTo(c));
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

  /** Reads connected remote machines once at a time (skipWhileRunning parity); disconnected known
   *  machines keep their last cached cards and show in `down`. */
  readRemote(): Promise<void> {
    if (this.remoteReading) return this.remoteReading;
    this.remoteReading = this.readRemoteNow().finally(() => {
      this.remoteReading = null;
    });
    return this.remoteReading;
  }

  private async readRemoteNow() {
    const gen = this.gen;
    const connected = this.machines();
    const connectedSet = new Set(connected);
    const knownSet = new Set([...connected, ...this.knownMachines()]);

    for (const m of [...this.there.keys()]) {
      if (!knownSet.has(m)) {
        this.there.delete(m);
        this.down.delete(m);
      } else if (!connectedSet.has(m)) {
        // Known machine went offline: keep last cached cards and mark it down.
        this.down.add(m);
      }
    }

    await Promise.all(
      connected.map(async (m) => {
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

  /** The reply line with each file's path after it, copied first when the agent is on another machine. */
  private async withFiles(addr: string, line: string, files: string[]): Promise<string> {
    if (!files.length) return line;
    const paths = await Promise.all(files.map((p) => (addr.includes("/") ? this.put(addr, p) : p)));
    return [line, ...paths].join("\n");
  }

  private async put(addr: string, path: string): Promise<string> {
    if (this.putFn) return this.putFn(addr, path);
    const { hc } = await import("./actions.ts");
    const r = await hc(["put", addr, path, "--json"]);
    let landed: string | null = null;
    try { landed = JSON.parse(r.stdout || "{}").path ?? null; } catch {}
    if (r.code !== 0 || !landed) throw new Error("A file didn't reach that machine.");
    return landed;
  }

  /** If the target coordinator is deafened, hold the reply in its queue.
   *  An asleep coordinator is not held: the reply goes straight in and its input guard wakes it.
   *  Fails closed ("error") if the label says deafened but the hold command fails. */
  private async holdIfQuiet(addr: string, text: string): Promise<"deafened" | "asleep" | "error" | null> {
    const labels = this.hub?.terminals.get(addr)?.labels;
    if (!labels || labels["herdr.deafened"] !== "1") return null;
    const parts = addr.split("/");
    const target = parts.pop()!;
    const machine = parts.length ? parts.join("/") : null;
    try {
      const r = machine
        ? await this.execOn(machine, ["sh", "-c", REMOTE_DEAFEN, "deafen", "hold", target, text], 15)
        : await this.runLocalFn(DEFAULT_DEAFEN_CLI, ["hold", target, text], this.dir);
      if (r.code !== 0) return "error";
      const out = JSON.parse(r.stdout);
      if (out?.deafened) return "deafened";
      if (out?.asleep) return "asleep";
      return null;
    } catch {
      return "error";
    }
  }

  private displaySpaceName(s: any): string {
    if (!s) return "";
    const named = Boolean(s.name && s.name !== "~");
    return String(spaceName(s, { home: s.machine ? null : HOME, repo: s.git?.name ?? null, named }) ?? "").trim();
  }

  /** Live agent terminals only (never plain interactive shells), matching desktop `agents()`. */
  private fallbackAgents(): FallbackAgent[] {
    const out: FallbackAgent[] = [];
    const seen = new Set<string>();
    const eligible = (addr: string) => (!this.hub ? true : isAgentTerminal(this.hub.terminals.get(addr)));
    const spaceNames = new Map<string, string>();
    for (const s of this.spaces()) {
      const name = this.displaySpaceName(s);
      if (s.id && name) spaceNames.set(s.id, name);
      if (s.assistant && eligible(s.assistant)) {
        const k = this.hub?.terminals.get(s.assistant);
        const labels = k?.labels ?? {};
        seen.add(s.assistant);
        out.push({
          address: s.assistant,
          space: s.id,
          tab: labels["herdr.coordinator.tab"] ?? "",
          tab_name: "Coordinator",
          role: "coordinator",
          template: (k as any)?.template ?? null,
          task: labels["herdr.task"] ?? null,
          parent: (k as any)?.parent ?? null,
          space_name: name,
        });
      }
      for (const t of s.tabs ?? []) {
        for (const addr of t.terminals ?? []) {
          if (!addr || seen.has(addr) || !eligible(addr)) continue;
          const k = this.hub?.terminals.get(addr);
          const labels = k?.labels ?? {};
          seen.add(addr);
          out.push({
            address: addr,
            space: s.id,
            tab: t.id ?? "",
            tab_name: t.name ?? "",
            role: labels["herdr.role"] ?? null,
            template: (k as any)?.template ?? null,
            task: labels["herdr.task"] ?? null,
            parent: (k as any)?.parent ?? null,
            space_name: name,
          });
        }
      }
    }
    if (this.hub) {
      for (const k of this.hub.terminals.values()) {
        if (seen.has(k.address) || !isAgentTerminal(k)) continue;
        const labels = k.labels ?? {};
        const rawSpace = labels["herdr.coordinator.space"] || labels["herdr.space"] || labels["herdr.task.space"] || "";
        if (!rawSpace) continue;
        const m = k.address.includes("/") ? k.address.split("/")[0] : null;
        const space = m && !rawSpace.includes("/") ? `${m}/${rawSpace}` : rawSpace;
        const rawTab = labels["herdr.coordinator.tab"] || labels["herdr.tab"] || "";
        const tab = rawTab && m && !rawTab.includes("/") ? `${m}/${rawTab}` : rawTab;
        const where = typeof labels.where === "string" && labels.where.includes(" / ") ? labels.where : "";
        const whereSpace = where ? where.split(" / ")[0] : "";
        const whereTab = where ? where.split(" / ").slice(1).join(" / ") : "";
        out.push({
          address: k.address,
          space,
          tab,
          tab_name: whereTab,
          role: labels["herdr.role"] ?? null,
          template: (k as any).template ?? null,
          task: labels["herdr.task"] ?? null,
          parent: (k as any).parent ?? null,
          space_name: spaceNames.get(space) ?? whereSpace,
        });
      }
    }
    return out;
  }

  /** Resolves a card's bare space id when the card was posted without one (e.g. older herdr-inbox). */
  private resolveSpace(card: InboxCard, addr: string | null): string {
    if (card.space) return card.space;
    if (addr && this.hub) {
      const k = this.hub.terminals.get(addr);
      const labels = k?.labels ?? {};
      const raw = labels["herdr.space"] || labels["herdr.task.space"] || labels["herdr.coordinator.space"] || "";
      if (raw) return String(raw).split("/").pop() ?? "";
    }
    if (card.task) {
      const m = card.machine ?? null;
      const hit = this.tasks().find((t) => t.ref === card.task && (t.machine ?? null) === m);
      if (hit?.space) return String(hit.space).split("/").pop() ?? "";
      if (hit?.folder) {
        const sp = this.spaces().find(
          (s) =>
            (s.machine ?? null) === m &&
            (s.folder === hit.folder || extrasOf(EXTRA_FOLDERS, s.name).includes(hit.folder!)),
        );
        if (sp?.id) return String(sp.id).split("/").pop() ?? "";
      }
    }
    return "";
  }

  private spaceNameFor(machine: string | null | undefined, bareSpace: string): string {
    if (!bareSpace) return "";
    const m = machine ?? null;
    const hit = this.spaces().find((s) => {
      const sm = s.machine ?? (String(s.id ?? "").includes("/") ? String(s.id).split("/")[0] : null);
      return sm === m && String(s.id ?? "").split("/").pop() === bareSpace;
    });
    return this.displaySpaceName(hit);
  }

  private findCard(id: string, machine: string | null | undefined): InboxCard | null {
    if (!CARD_ID.test(id)) throw new Error("Bad card id.");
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

  private closeLocal(card: InboxCard, reply: string, sentTo = "") {
    this.gen++;
    const answered_at = Date.now();
    const updated: InboxCard = { ...card, state: "done", reply, answered_at, ...(sentTo ? { sent_to: sentTo } : {}) };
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

  private patchLocalSentTo(cardId: string, sentTo: string) {
    const final = join(this.dir, `${cardId}.json`);
    try {
      const raw = JSON.parse(readFileSync(final, "utf8"));
      raw.sent_to = sentTo;
      const tmp = `${final}.tmp.${process.pid}`;
      writeFileSync(tmp, JSON.stringify(raw));
      renameSync(tmp, final);
    } catch {}
  }

  private async runDone(card: InboxCard, reply: string, sentTo = "") {
    const run = (args: string[]) =>
      card.machine
        ? this.execOn(card.machine, ["sh", "-c", REMOTE_DONE, "x", ...args], 30)
        : this.runLocalFn(this.cli, args, this.dir);
    let r = await run(doneArgs(card, reply, sentTo));
    // Older herdr-inbox may not know --sent-to yet: retry without it and persist sent_to locally if applicable.
    let droppedSentTo = false;
    if (r.code !== 0 && sentTo && /--sent-to|unrecognized arguments/i.test(`${r.stderr}\n${r.stdout}`)) {
      r = await run(doneArgs(card, reply));
      droppedSentTo = true;
    }
    if (r.code !== 0) {
      throw new Error((r.stderr || r.stdout).trim().split("\n").pop() || `exit ${r.code}`);
    }
    if (sentTo) {
      this.sentToCache.set(`${card.machine ?? ""}:${card.id}`, sentTo);
      if (droppedSentTo && !card.machine) this.patchLocalSentTo(card.id, sentTo);
    }
  }

  async reply(id: string, rawText: string, machine?: string | null, attachments: unknown = []) {
    const files: string[] = Array.isArray(attachments) ? attachments : [];
    if (files.length > 20) throw new Error("At most 20 files in one reply.");
    for (const p of files) if (typeof p !== "string" || dirname(resolve(p)) !== ATTACH || basename(p).startsWith(".") || !statSync(p, { throwIfNoEntry: false })?.isFile()) throw new Error("That file isn't one sent from here.");
    const typed = String(rawText ?? "").trim();
    if (!typed && !files.length) throw new Error("Write a reply first.");
    // the agent gets the words and the files' paths; the card keeps the words and the files' names
    const text = typed || "(see the attached files)";
    const saved = files.length ? [typed, `(attached: ${files.map((p) => basename(p).replace(/^web-[a-z0-9]+-/, "")).join(", ")})`].filter(Boolean).join("\n") : typed;
    const card = this.findCard(id, machine);
    if (!card) throw new Error("That card isn't here any more.");
    if (card.state !== "open") throw new Error("That card was already answered.");

    const key = `${card.machine ?? ""}:${card.id}`;
    if (this.inFlight.has(key)) throw new Error("Already sending a reply for this card.");
    this.inFlight.add(key);
    try {
      const addr = addressOf(card.machine, card);
      let sentTo: string | null = null;
      let sentToLabel = "";
      if (addr) {
        const line = await this.withFiles(addr, replyLine(card, text), files);
        const held = await this.holdIfQuiet(addr, line);
        if (held === "error") {
          throw new Error("Could not hold reply for deafened coordinator; try again.");
        }
        if (held) {
          sentTo = addr;
          const space = this.resolveSpace(card, addr);
          sentToLabel = heldLabel(this.spaceNameFor(card.machine, space), held);
        } else {
          try {
            if ((await this.sendTo(addr, line)).code === 0) sentTo = addr;
          } catch {}
        }
      }
      if (!sentTo) {
        const space = this.resolveSpace(card, addr);
        const alt = fallbackAgent(this.fallbackAgents(), card.machine, { ...card, space });
        if (alt && alt.address !== addr) {
          const line = await this.withFiles(alt.address, reroutedReplyLine(card, text), files);
          const spaceName = alt.space_name || this.spaceNameFor(card.machine, space);
          const held = await this.holdIfQuiet(alt.address, line);
          if (held === "error") {
            throw new Error("Could not hold reply for deafened coordinator; try again.");
          }
          if (held) {
            sentTo = alt.address;
            sentToLabel = heldLabel(spaceName, held);
          } else {
            try {
              if ((await this.sendTo(alt.address, line)).code === 0) {
                sentTo = alt.address;
                sentToLabel = reroutedLabel(spaceName);
              }
            } catch {}
          }
        }
      }
      if (!sentTo) throw new Error(INBOX_GONE);

      try {
        await this.runDone(card, saved, sentToLabel);
      } catch (e) {
        throw new Error(`Sent, but the card did not close. ${(e as Error).message}`.trim());
      }
      const updated = this.closeLocal(card, saved, sentToLabel);
      if (card.machine) void this.readRemote();
      else this.readLocal();
      return { ok: true, sentTo, ...(sentToLabel ? { sentToLabel } : {}), card: updated };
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
