// Pure card logic for the Inbox panel. No host calls.

export const openCards = (cards) =>
  cards.filter((c) => c.state === "open").sort((a, b) => b.created - a.created);

// Merges cards from local (null) and remote machines without duplicates: local comes first so
// a remote space pointing at this box never double-lists the same card id.
export const mergeCards = (machines, lists) => {
  const ordered = [...machines].sort((a, b) => (a == null ? -1 : b == null ? 1 : 0));
  const seen = new Set();
  const out = [];
  for (const m of ordered) {
    const list = lists instanceof Map ? lists.get(m ?? "") : lists?.[m ?? ""];
    for (const c of list ?? []) {
      if (!c || (c.id && seen.has(c.id))) continue;
      if (c.id) seen.add(c.id);
      out.push({ ...c, machine: m ?? null });
    }
  }
  return out;
};

export const doneCards = (cards, limit = 30) =>
  cards.filter((c) => c.state === "done").sort((a, b) => b.answered_at - a.answered_at).slice(0, limit);

export const badgeCount = (cards) => cards.filter((c) => c.state === "open").length;

export const replyLine = (card, text) => `Re: ${card.task || card.title} - ${text}`;

export const addressOf = (machine, card) => {
  if (!card.terminal) return null;
  return machine ? `${machine}/${card.terminal}` : card.terminal;
};

// Where a reply goes when the posting agent has ended: the space's Coordinator tab, else the first
// agent in the card's tab. Agent spaces and tabs are "<machine>/<id>"; the card holds the bare id.
export const fallbackTarget = (agents, machine, card) => {
  if (!card.space) return null;
  const bare = (x) => String(x).split("/").pop();
  const here = (a) => (machine ? String(a.space).startsWith(`${machine}/`) : !String(a.space).includes("/"));
  const inSpace = agents.filter((a) => here(a) && bare(a.space) === card.space);
  const assistant = inSpace.find((a) => a.tab_name === "Coordinator" || a.tab_name === "Assistant");
  const sameTab = card.tab ? inSpace.find((a) => bare(a.tab) === card.tab) : null;
  return (assistant ?? sameTab)?.address ?? null;
};

// Arguments for herdr-inbox done. The reply is joined to its flag so a reply starting with "-"
// is not read as another option.
export const doneArgs = (card, reply) => ["done", card.id, ...(reply ? [`--reply=${reply}`] : [])];

// Wraps an async function so a call made while the last is still running is dropped.
export const skipWhileRunning = (fn) => {
  let running = false;
  return async (...args) => {
    if (running) return;
    running = true;
    try { return await fn(...args); } finally { running = false; }
  };
};

// Turns bare http(s):// URLs into markdown links so TextView.markdown renders them clickable,
// leaving existing [label](url) links and <url> autolinks alone.
export const linkify = (text) =>
  String(text ?? "").replace(/(\[[^\]]*\]\([^)]*\)|<https?:\/\/[^>]+>)|(https?:\/\/[^\s<>()]+)/g, (m, keep, url) => {
    if (keep) return keep;
    let clean = url, tail = "";
    while (clean.length && /[.,;:!?]$/.test(clean)) { tail = clean.slice(-1) + tail; clean = clean.slice(0, -1); }
    return `[${clean}](${clean})${tail}`;
  });

// Where a card's task name leads. `terminals` is herdr's terminal list. A task worker opens in
// the Tasks panel's task view ("task"), a coordinator or other agent in its own chat ("agent"),
// and a card whose agent has ended opens the Tasks list ("list") when it names a task, else
// nothing (null).
export const chatTarget = (card, terminals) => {
  const address = addressOf(card.machine, card);
  const k = address ? (terminals ?? []).find((x) => x.address === address) : null;
  if (k) return { kind: k.labels?.["herdr.task"] ? "task" : "agent", address, terminal: k };
  return card.task ? { kind: "list", address: null, terminal: null } : null;
};

// Rows a reply box needs for `textH` px of wrapped words at `lineH` px a line, capped at `cap`.
export const boxRows = (textH, lineH, cap = 8) =>
  lineH && textH ? Math.min(cap, Math.max(1, Math.round(textH / lineH))) : 1;
