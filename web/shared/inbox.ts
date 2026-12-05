// Pure card logic for the Inbox panel (mirrors ben/mods/inbox/cards.js). No host or Node/Bun imports.

export interface InboxCard {
  id: string
  kind: 'question' | 'answer' | string
  title: string
  body: string
  terminal: string
  task: string
  options: string[]
  created: number
  state: 'open' | 'done' | string
  reply: string
  answered_at: number
  space: string
  tab: string
  /** machine the card lives on (null/undefined: the server running the service) */
  machine?: string | null
}

export interface InboxData {
  cards: InboxCard[]
  /** machines that failed their last inbox load */
  down?: string[]
}

export interface FallbackAgent {
  address: string
  space?: string | null
  tab?: string | null
  tab_name?: string | null
}

export const INBOX_GONE = 'That agent is gone, and nobody else is in its space. Your reply was not sent.'

export const openCards = (cards: InboxCard[]): InboxCard[] =>
  cards.filter((c) => c.state === 'open').sort((a, b) => (b.created ?? 0) - (a.created ?? 0))

export const doneCards = (cards: InboxCard[], limit = 30): InboxCard[] =>
  cards.filter((c) => c.state === 'done').sort((a, b) => (b.answered_at ?? 0) - (a.answered_at ?? 0)).slice(0, limit)

/** a card's identity across machines (the desktop counts open cards by id, so one card seen twice counts once) */
export const cardKey = (c: Pick<InboxCard, 'id' | 'machine'>): string => `${c.machine ?? ''}:${c.id}`

/** open cards in `now` that `was` did not have, posted within `maxAge` ms. A machine whose cards load late would
 *  otherwise look like a burst of new ones. */
export function freshCards(was: InboxCard[], now: InboxCard[], at = Date.now(), maxAge = 2 * 60_000): InboxCard[] {
  const seen = new Set(was.map(cardKey))
  return openCards(now)
    .filter((c) => {
      const k = cardKey(c)
      if (seen.has(k) || (c.created && at - c.created > maxAge)) return false
      seen.add(k)
      return true
    })
    .reverse()
}

/** open cards, each counted once */
export const openCount = (cards: InboxCard[]): number => new Set(openCards(cards).map(cardKey)).size
export const badgeCount = openCount

export const replyLine = (card: Pick<InboxCard, 'task' | 'title'>, text: string): string =>
  `Re: ${card.task || card.title} - ${text}`

export const addressOf = (machine: string | null | undefined, card: Pick<InboxCard, 'terminal'>): string | null => {
  if (!card.terminal) return null
  return machine ? `${machine}/${card.terminal}` : card.terminal
}

// Where a reply goes when the posting agent has ended: the space's Coordinator tab, else the first
// agent in the card's tab. Agent spaces and tabs are "<machine>/<id>"; the card holds the bare id.
export const fallbackTarget = (
  agents: FallbackAgent[],
  machine: string | null | undefined,
  card: Pick<InboxCard, 'space' | 'tab'>,
): string | null => {
  if (!card.space) return null
  const bare = (x: string | null | undefined) => String(x ?? '').split('/').pop() ?? ''
  const here = (a: FallbackAgent) =>
    machine ? String(a.space ?? '').startsWith(`${machine}/`) : !String(a.space ?? '').includes('/')
  const inSpace = agents.filter((a) => a.space && here(a) && bare(a.space) === card.space)
  const assistant = inSpace.find((a) => a.tab_name === 'Coordinator' || a.tab_name === 'Assistant')
  const sameTab = card.tab ? inSpace.find((a) => a.tab && bare(a.tab) === card.tab) : null
  return (assistant ?? sameTab)?.address ?? null
}

// Arguments for herdr-inbox done. The reply is joined to its flag so a reply starting with "-"
// is not read as another option.
export const doneArgs = (card: Pick<InboxCard, 'id'>, reply: string): string[] =>
  ['done', card.id, ...(reply ? [`--reply=${reply}`] : [])]

// Turns bare http(s):// URLs into markdown links so markdown renders them clickable,
// leaving code (fenced blocks and `spans`, whose text must stay exactly as written), existing [label](url) links and
// <url> autolinks alone.
export const linkify = (text: string): string =>
  String(text ?? '').replace(/((`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[`~]*[ \t]*(?=\n|$)|$)|`[^`\n]*`|\[[^\]]*\]\([^)]*\)|<https?:\/\/[^>]+>)|(https?:\/\/[^\s<>()]+)/g, (m, keep, _fence, url) => {
    if (keep) return keep
    let clean: string = url
    let tail = ''
    while (clean.length && /[.,;:!?]$/.test(clean)) {
      tail = clean.slice(-1) + tail
      clean = clean.slice(0, -1)
    }
    return `[${clean}](${clean})${tail}`
  })

/** Where a card's task name leads: that task's chat, else its space's coordinator chat, else nowhere. */
export const chatDestination = (
  card: Pick<InboxCard, 'task' | 'space' | 'machine'>,
  tasks: { id: string; ref?: string; place?: string }[],
  places: { id: string; machine?: string }[],
): { task: string } | { place: string } | null => {
  const bare = (x: string) => x.split('/').pop() ?? ''
  const named = card.task ? tasks.filter((t) => t.ref === card.task || t.id === card.task) : []
  const t = named.find((x) => x.place && bare(x.place) === card.space) ?? named[0]
  if (t) return { task: t.id }
  if (!card.space) return null
  const here = (p: { machine?: string }) => (card.machine ? p.machine === card.machine : !p.machine || p.machine === 'local')
  const p =
    places.find((x) => x.id === card.space || x.id === `${card.machine}/${card.space}`) ??
    places.find((x) => bare(x.id) === card.space && here(x))
  return p ? { place: p.id } : null
}
