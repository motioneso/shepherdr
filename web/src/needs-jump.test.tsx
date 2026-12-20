import { afterAll, beforeAll, expect, test } from 'bun:test'
import { Window } from 'happy-dom'

// The web app reads the page's address, size and storage as it loads, so it needs a page first.
const page = new Window({ url: 'http://localhost/', width: 1280, height: 800 })
const globals = {
  window: page, document: page.document, navigator: page.navigator, location: page.location,
  history: page.history, localStorage: page.localStorage, HTMLElement: page.HTMLElement, Element: page.Element, Node: page.Node,
  Event: page.Event, CustomEvent: page.CustomEvent, innerWidth: 1280, innerHeight: 800,
  CSS: { escape: (x: string) => x }, addEventListener: page.addEventListener.bind(page), removeEventListener: page.removeEventListener.bind(page),
  dispatchEvent: page.dispatchEvent.bind(page), matchMedia: page.matchMedia.bind(page),
}
const saved = new Map<string, PropertyDescriptor | undefined>()
let agentNeeds: (typeof import('../plugins/tasks/client.tsx'))['agentNeeds']
let jumpMsg: (typeof import('../plugins/chat/reply.ts'))['jumpMsg']
let jumpTo: (typeof import('../plugins/chat/reply.ts'))['jumpTo']
let kernel: typeof import('./kernel.ts')

beforeAll(async () => {
  for (const [k, v] of Object.entries(globals)) {
    saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k))
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })
  }
  ;({ agentNeeds } = await import('../plugins/tasks/client.tsx'))
  ;({ jumpMsg, jumpTo } = await import('../plugins/chat/reply.ts'))
  kernel = await import('./kernel.ts')
})

afterAll(() => {
  for (const [k, d] of saved) {
    if (d) Object.defineProperty(globalThis, k, d)
    else delete (globalThis as Record<string, unknown>)[k]
  }
})

// A Needs you row opens its chat at its card: the id the row carries must be the one the chat looks its card up by.
// The needs and messages are shaped as service/compat.ts makes them: a question's message is "ask:<id>" with the
// question's id the need's, a secret's message id is the need's.
const question = (id: string, title: string) => ({ id, kind: 'Question', title, choices: [] }) as any
const secret = { name: 'TEST_KEY', why: 'TEST', levels: [] } as any
const snap = {
  host: 'box',
  machines: [],
  places: [{ id: 'sp-general', name: 'general', machine: 'box', chat: 'sp-general', tabs: [] }],
  tasks: [{ id: 'GENE-5', name: 'Fix the mixer', status: 'work', place: 'sp-general' }],
  needs: [
    { id: 'tw1.1797480000.101', chat: 'GENE-5/worker', place: 'sp-general', task: 'GENE-5', at: 1, question: question('tw1.1797480000.101', 'TEST Which colour?') },
    { id: 'secret:tc2:TEST_KEY', chat: 'sp-general', place: 'sp-general', at: 2, secret },
  ],
} as any
const messages = {
  'GENE-5/worker': [
    { id: 'm1', who: 'agent', text: 'hello' },
    { id: 'ask:tw1.1797480000.101', who: 'agent', question: question('tw1.1797480000.101', 'TEST Which colour?') },
    { id: 'm2', who: 'agent', text: 'later' },
  ],
  'sp-general': [
    { id: 'm3', who: 'agent', text: 'hello' },
    { id: 'secret:tc2:TEST_KEY', who: 'agent', secret },
  ],
} as any

test('each card row carries an id its chat finds as a card: a question and a secret', () => {
  const rows = agentNeeds(snap, ['sp-general'])
  expect(rows.map((r) => r.card)).toEqual(['tw1.1797480000.101', 'secret:tc2:TEST_KEY'])
  for (const r of rows) {
    const hit = jumpMsg(messages[r.chat!], r.card!)
    expect(hit?.card).toBe(true)
  }
  expect(jumpMsg(messages['GENE-5/worker'], rows[0].card!)?.m.id).toBe('ask:tw1.1797480000.101')
  expect(jumpMsg(messages['sp-general'], rows[1].card!)?.m.id).toBe('secret:tc2:TEST_KEY')
})

test('opening a card\'s chat asks that chat alone to show the card', () => {
  kernel.goChat('sp-general', 'secret:tc2:TEST_KEY')
  expect([kernel.getState().ui.jump, kernel.getState().ui.jumpChat]).toEqual(['secret:tc2:TEST_KEY', 'sp-general'])
  kernel.goChat('sp-general')
  // a plain open leaves an earlier jump alone (it times out); a new card replaces it
  kernel.showCard('GENE-5/worker', 'tw1.1797480000.101')
  expect([kernel.getState().ui.jump, kernel.getState().ui.jumpChat]).toEqual(['tw1.1797480000.101', 'GENE-5/worker'])
})

// The card of a question is shown from its top edge when it fills most of the chat, never from its bottom.
const cardIn = (chat: string, id: string, height: number, room: number) => {
  document.body.innerHTML = `<div id="scroller"><div data-kb><div data-msg="${id}" data-chat="${chat}"><div data-whole="${id}" data-chat="${chat}"><div data-card></div></div></div></div></div>`
  const scroller = document.getElementById('scroller') as any
  const card = document.querySelector('[data-card]') as any
  Object.defineProperty(scroller, 'clientHeight', { value: room, configurable: true })
  Object.defineProperty(card, 'offsetHeight', { value: height, configurable: true })
  const calls: any[] = []
  card.scrollIntoView = (o: any) => calls.push(o)
  return calls
}

test('a card taller than most of the chat is scrolled to by its top edge', () => {
  const calls = cardIn('c', 'ask:q1', 650, 700)
  expect(jumpTo('c', 'ask:q1', { card: true })).toBe(true)
  expect(calls.map((c) => c.block)).toEqual(['start'])
})

test('a card that fits is centred', () => {
  const calls = cardIn('c', 'ask:q2', 300, 700)
  expect(jumpTo('c', 'ask:q2', { card: true })).toBe(true)
  expect(calls.map((c) => c.block)).toEqual(['center'])
})

test('a card exactly at 70% of the chat still centres; just over goes to its top', () => {
  const at = cardIn('c', 'ask:q5', 490, 700)
  jumpTo('c', 'ask:q5', { card: true })
  const over = cardIn('c', 'ask:q6', 491, 700)
  jumpTo('c', 'ask:q6', { card: true })
  expect([at[0].block, over[0].block]).toEqual(['center', 'start'])
})
