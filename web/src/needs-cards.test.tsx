import { afterAll, beforeAll, expect, test } from 'bun:test'
import { Window } from 'happy-dom'

// The web app reads the page's address, size and storage as it loads, so it needs a page first.
const page = new Window({ url: 'http://localhost/', width: 1280, height: 800 })
const globals = {
  window: page, document: page.document, navigator: page.navigator, location: page.location,
  history: page.history, localStorage: page.localStorage, HTMLElement: page.HTMLElement, Element: page.Element, Node: page.Node,
  Event: page.Event, innerWidth: 1280, innerHeight: 800,
  addEventListener: page.addEventListener.bind(page), removeEventListener: page.removeEventListener.bind(page),
  dispatchEvent: page.dispatchEvent.bind(page), matchMedia: page.matchMedia.bind(page),
}
const saved = new Map<string, PropertyDescriptor | undefined>()
let agentNeeds: (typeof import('../plugins/tasks/client.tsx'))['agentNeeds']

beforeAll(async () => {
  for (const [k, v] of Object.entries(globals)) {
    saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k))
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })
  }
  ;({ agentNeeds } = await import('../plugins/tasks/client.tsx'))
})

afterAll(() => {
  for (const [k, d] of saved) {
    if (d) Object.defineProperty(globalThis, k, d)
    else delete (globalThis as Record<string, unknown>)[k]
  }
})

// The web Tasks panel's Needs you rows beside the tasks that need you: every waiting card, one row each, a task
// worker's too while its task is Working, and from every space whatever the space chips say.
const question = (title: string) => ({ kind: 'Questions', title, choices: [] }) as any
const snap = {
  host: 'box',
  machines: [],
  places: [
    { id: 'sp-general', name: 'general', machine: 'box', chat: 'sp-general', tabs: [] },
    { id: 'sp-ranger', name: 'Ranger', machine: 'box', chat: 'sp-ranger', tabs: [] },
  ],
  tasks: [{ id: 'GENE-5', name: 'Fix the mixer', status: 'work', place: 'sp-general' }],
  needs: [
    { id: 'tw1.1797480000.101', chat: 'GENE-5/worker', place: 'sp-general', task: 'GENE-5', at: 1, question: question('TEST Which colour?') },
    { id: 'tw1.1797480060.102', chat: 'GENE-5/worker', place: 'sp-general', task: 'GENE-5', at: 2, question: question('TEST Which size?') },
    { id: 'tc2.1797480120.103', chat: 'sp-ranger', place: 'sp-ranger', at: 3, question: question('TEST Ship it?') },
    // a task's agent waiting with no card: its task row says so, no row of its own
    { id: 'attention', chat: 'GENE-9/worker', place: 'sp-general', task: 'GENE-9', at: 4, text: 'Waits' },
  ],
} as any

test('every waiting card is a row, a Working task worker\'s and another space\'s coordinator\'s too', () => {
  const rows = agentNeeds(snap, ['sp-general'])
  expect(rows.map((r) => [r.who, r.why, r.chat])).toEqual([
    ['Fix the mixer', 'TEST Which colour?', 'GENE-5/worker'],
    ['Fix the mixer', 'TEST Which size?', 'GENE-5/worker'],
    ['Coordinator', 'TEST Ship it?', 'sp-ranger'],
  ])
  expect(rows[0].ref).toBe('GENE-5')
  expect(new Set(rows.map((r) => r.id)).size).toBe(3)
})

test('an answered or dismissed card leaves the list', () => {
  expect(agentNeeds({ ...snap, needs: snap.needs.slice(1, 2) }, []).map((r) => r.why)).toEqual(['TEST Which size?'])
})
