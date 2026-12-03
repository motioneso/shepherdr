// A new Inbox card as a browser notification, when the person allowed notifications and is not looking at the app.
// The in-app toast (toasts.tsx) covers the case where they are.
import type { InboxCard } from '@shared/inbox.ts'
import { cardKey } from '@shared/inbox.ts'

const shown = new Map<string, Notification>()

/** the first line of a card's body, cut to fit one notification */
export const cardLine = (c: Pick<InboxCard, 'body'>, max = 140): string => {
  const line = (c.body ?? '').split('\n').find((l) => l.trim())?.trim() ?? ''
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

export function announceCard(c: InboxCard, go: () => void) {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
  if (document.visibilityState === 'visible' && document.hasFocus()) return
  const tag = `card:${cardKey(c)}`
  const title = c.task ? `${c.task} · ${c.title}` : c.title
  const options = { body: cardLine(c), tag }
  try {
    const n = new Notification(title, options)
    n.onclick = () => {
      window.focus()
      go()
      n.close()
    }
    n.onclose = () => void (shown.get(tag) === n && shown.delete(tag))
    shown.set(tag, n)
  } catch {
    // some mobile browsers only allow notifications from a service worker
    void navigator.serviceWorker?.getRegistration().then((r) => r?.showNotification(title, { ...options, data: { url: `?card=${encodeURIComponent(c.id)}` } }))
  }
}

/** closes the notifications of cards that are no longer open (answered, dismissed, or handled elsewhere) */
export function tidyCards(open: Set<string>) {
  for (const [tag, n] of shown) {
    if (open.has(tag)) continue
    n.close()
    shown.delete(tag)
  }
}
