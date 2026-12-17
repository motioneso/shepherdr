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

test('the service\'s own Needs you list makes one row per card, and the counts agree', async () => {
  const { Compat } = await import('../../service/compat.ts')
  const { attentionCounts } = await import('./attention.ts')
  const ask = (id: string, text: string) => ({ id, terminal: id.split('.')[0], at: 1000, req: {},
    words: { kind: 'questions', questions: [{ text, header: 'TEST', multi: false, options: [{ name: 'Yes' }, { name: 'No' }] }] } })
  const open = new Map([ask('tw1.1797480000.101', 'TEST Which colour?'), ask('tw1.1797480060.102', 'TEST Which size?'),
    ask('tc2.1797480120.103', 'TEST Ship it?')].map((a) => [a.id, a]))
  const compat = new Compat()
  compat.asks = { open, of: (t: string) => [...open.values()].filter((a) => a.terminal === t), endsOf: () => [] } as any
  const real = compat.snapshot({
    host: 'box', user: 'Ben', machines: [{ name: 'box', here: true, state: 'connected' }], sections: [],
    spaces: [
      { id: 'sp-general', name: 'general', folder: '/tmp/general', machine: null, assistant: 'tc1', assistantStatus: 'idle', tabs: [] },
      { id: 'sp-ranger', name: 'Ranger', folder: '/tmp/ranger', machine: null, assistant: 'tc2', assistantStatus: 'idle', tabs: [] },
    ],
    rows: [{ id: 5, ref: 'GENE-5', slug: 'general', folder: '/tmp/general', machine: null, key: ':/tmp/general#5',
      title: 'Fix the mixer', section: 'working', list: 'general', space: 'sp-general', worker: 'tw1' }],
  } as any)
  // the task is Working, not waiting: before, its two cards showed nowhere
  expect(real.tasks.find((t) => t.id === 'GENE-5')?.status).toBe('work')
  const rows = agentNeeds(real, ['sp-general'])
  expect(rows.map((r) => [r.who, r.why])).toEqual([
    ['Fix the mixer', 'TEST Which colour?'], ['Fix the mixer', 'TEST Which size?'], ['Coordinator', 'TEST Ship it?']])
  // the red badge counts every card; the Needs you chip adds these rows to the tasks that need you (none here)
  expect(attentionCounts(real, real.places.map((p) => p.id)).need).toBe(3)
  expect(real.tasks.filter((t) => t.status === 'need').length + rows.length).toBe(3)
})

test('the Tasks badge counts what the list shows: every card, and in-scope waits', async () => {
  const { panelNeeds } = await import('./attention.ts')
  // scoped to general: its two cards, the other space's card, not GENE-9's wait (another space's, no card)
  const other = { ...snap, needs: snap.needs.map((n: any) => (n.task === 'GENE-9' ? { ...n, place: 'sp-ranger' } : n)) }
  expect(panelNeeds(other, ['sp-general'])).toBe(3)
  expect(panelNeeds(snap, ['sp-general'])).toBe(4)
})

test('a task that needs you and has a card is listed and counted once, as its card', async () => {
  const { needTaskOf, dropCarded } = await import('../plugins/tasks/client.tsx')
  const t5 = { id: 'GENE-5', name: 'Fix the mixer', status: 'need', place: 'sp-general' } as any
  const t7 = { id: 'GENE-7', name: 'Waits with no card', status: 'need', place: 'sp-general' } as any
  const waiting = { ...snap, tasks: [t5, t7] }
  const asks = agentNeeds(waiting, ['sp-general'])
  const needTask = needTaskOf(asks)
  // the chip: GENE-7's own row, and the 3 card rows (two of them GENE-5's); GENE-5's own row is not counted again
  expect([t5, t7].filter(needTask).length + asks.length).toBe(4)
  const [need] = dropCarded([{ key: 'need', tasks: [t5, t7], count: 2 }], asks)
  expect(need.tasks.map((t) => t.id)).toEqual(['GENE-7'])
  expect(need.count + asks.length).toBe(4)
})

test('a held task\'s card is listed, marked on hold, and raises no push', async () => {
  const { Compat } = await import('../../service/compat.ts')
  const { alertsOf } = await import('../../service/push.ts')
  const open = new Map([['tw1.1797480000.101', { id: 'tw1.1797480000.101', terminal: 'tw1', at: 1000, req: {},
    words: { kind: 'questions', questions: [{ text: 'TEST Which colour?', header: 'TEST', multi: false, options: [{ name: 'Yes' }] }] } }]])
  const compat = new Compat()
  compat.asks = { open, of: (t: string) => [...open.values()].filter((a) => a.terminal === t), endsOf: () => [] } as any
  const real = compat.snapshot({
    host: 'box', user: 'Ben', machines: [{ name: 'box', here: true, state: 'connected' }], sections: [],
    spaces: [{ id: 'sp-general', name: 'general', folder: '/tmp/general', machine: null, assistant: 'tc1', assistantStatus: 'idle', tabs: [] }],
    rows: [{ id: 5, ref: 'GENE-5', slug: 'general', folder: '/tmp/general', machine: null, key: ':/tmp/general#5',
      title: 'Fix the mixer', section: 'hold', list: 'general', space: 'sp-general', worker: 'tw1' }],
  } as any)
  expect(real.tasks.find((t) => t.id === 'GENE-5')?.status).toBe('hold')
  expect(real.needs.filter((n) => n.question).map((n) => [n.id, n.held])).toEqual([['tw1.1797480000.101', true]])
  const rows = agentNeeds(real, ['sp-general'])
  expect(rows.map((r) => [r.who, r.held])).toEqual([['Fix the mixer', true]])
  expect([...alertsOf(real).keys()].filter((k) => k.startsWith('need:'))).toEqual([])
})
