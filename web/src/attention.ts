import type { Snapshot, Task } from '@shared/types.ts'
import * as ND from '@core/needs.js'

/** What waits on you at these places, each number what its own list shows: need is the Needs you view's cards here,
 *  ready the Ready tasks of Tasks. */
export function attentionCounts(snap: Snapshot, places: string[]) {
  const ids = new Set(places)
  return { need: snap.needs.filter((n) => ids.has(n.place)).length, ready: snap.tasks.filter((t) => ids.has(t.place) && !t.archived && t.status === 'ready').length }
}

/** What the Tasks panel's Needs you holds for these places: every waiting card from any space (a question, a secret),
 *  the rest only here. The same rule as the list (core/needs.js shownNeeds), so the badge and the list agree. */
export function panelNeeds(snap: Snapshot, places: string[]) {
  const ids = new Set(places)
  const shown = ND.shownNeeds as <T>(list: T[], o: { isCard: (x: T) => boolean; inScope: (x: T) => boolean }) => T[]
  return shown(snap.needs, { isCard: (n) => !!(n.question || n.secret), inScope: (n) => ids.has(n.place) }).length
}

export const actionable = (t: Task) => t.status === 'need' || t.status === 'ready'
