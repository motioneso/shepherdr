import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { Window } from 'happy-dom'
import { act, type FC } from 'react'
import type { Root } from 'react-dom/client'

// New Inbox cards: the toast, the browser notification, and the count on the tab (title and icon).
const browser = new Window({ url: 'http://localhost/?place=p1&tab=tasks', width: 390, height: 844 })
const saved = new Map<string, PropertyDescriptor | undefined>()

// Minimal in-memory browser history that dispatches popstate on back(), matching real mobile/desktop browsers.
const stack: { state: unknown; url: string }[] = [{ state: null, url: 'http://localhost/?place=p1&tab=tasks' }]
let idx = 0
const fakeHistory = {
  get state() { return stack[idx]?.state ?? null },
  get length() { return stack.length },
  pushState(state: unknown, _title: string, url?: string | URL | null) {
    stack.splice(idx + 1)
    stack.push({ state, url: String(url ?? stack[idx]?.url ?? '/') })
    idx = stack.length - 1
  },
  replaceState(state: unknown, _title: string, url?: string | URL | null) {
    stack[idx] = { state, url: String(url ?? stack[idx]?.url ?? '/') }
  },
  back() {
    if (idx <= 0) return
    idx--
    const st = stack[idx].state
    setTimeout(() => {
      dispatchEvent(new PopStateEvent('popstate', { state: st }))
    }, 0)
  },
}

let lastSocket: FakeWebSocket | null = null
class FakeWebSocket {
  static OPEN = 1
  readyState = 1
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  constructor(_url: string | URL) { lastSocket = this }
  send() {}
  close() { this.readyState = 3 }
}

const globals = {
  window: browser,
  document: browser.document,
  navigator: browser.navigator,
  location: browser.location,
  history: fakeHistory,
  localStorage: browser.localStorage,
  WebSocket: FakeWebSocket,
  HTMLElement: browser.HTMLElement,
  HTMLIFrameElement: browser.HTMLIFrameElement,
  Element: browser.Element,
  Node: browser.Node,
  NodeFilter: browser.NodeFilter,
  Event: browser.Event,
  KeyboardEvent: browser.KeyboardEvent,
  PopStateEvent: browser.PopStateEvent,
  innerWidth: 390,
  innerHeight: 844,
  addEventListener: browser.addEventListener.bind(browser),
  removeEventListener: browser.removeEventListener.bind(browser),
  dispatchEvent: browser.dispatchEvent.bind(browser),
  getComputedStyle: browser.getComputedStyle.bind(browser),
  matchMedia: browser.matchMedia.bind(browser),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
}



const NOW = Date.now()
const card = (id: string, over: Record<string, unknown> = {}) => ({ id, kind: 'question', title: 'Pick a port', body: 'Which port?\nSecond line', terminal: 't1', task: 'GENE-20', options: [], created: NOW, state: 'open', reply: '', answered_at: 0, space: 'sp1', tab: 'tb1', ...over })
const snap = (cards: unknown[]) => ({
  name: 'Shepherdr', host: 'server', user: 'Ben', machines: [{ name: 'server', here: true, state: 'online' }],
  places: [{ id: 'p1', name: 'general', machine: 'server', store: { key: 's1', name: 'general' } }],
  sections: [], tasks: [], artifacts: [], settings: [], needs: [], alerts: [], inbox: { cards },
})

let root: Root
let createRoot: typeof import('react-dom/client').createRoot
let Toasts: FC
let showCount: (n: number) => void
let restoreMocks: (() => void)[] = []
const made: { title: string; options: { body: string; tag: string }; closed: boolean; onclick?: () => void }[] = []

class FakeNotification {
  static permission = 'granted'
  onclick?: () => void
  onclose?: () => void
  constructor(public title: string, public options: { body: string; tag: string }) { made.push(this as never) }
  closed = false
  close() { this.closed = true }
}

async function flush() { await act(async () => { await new Promise((r) => setTimeout(r, 20)) }) }
let kernel: typeof import('@client/kernel.ts')
const send = async (cards: unknown[]) => { await act(async () => { lastSocket?.onmessage?.({ data: JSON.stringify({ type: 'snapshot', snapshot: snap(cards) }) }) }); await flush() }
let focused = false

beforeAll(async () => {
  for (const [key, value] of Object.entries({ ...globals, Notification: FakeNotification })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  Object.defineProperty(browser.HTMLElement.prototype, 'animate', { value: () => ({ finished: Promise.resolve(), cancel() {} }), configurable: true })
  const focus = spyOn(document, 'hasFocus').mockImplementation(() => focused)
  const http = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async () => Response.json({}), { preconnect: globalThis.fetch.preconnect }))
  restoreMocks = [() => focus.mockRestore(), () => http.mockRestore()]
  kernel = await import('@client/kernel.ts')
  kernel.connect()
  lastSocket?.onopen?.()
  lastSocket?.onmessage?.({ data: JSON.stringify({ type: 'snapshot', snapshot: snap([]) }) })
  ;({ Toasts } = (await import('@plugins/alerts/toasts.tsx')) as never)
  ;({ showCount } = (await import('@plugins/alerts/client.tsx')) as never)
  ;({ createRoot } = await import('react-dom/client'))
})

afterAll(async () => {
  // the kernel is shared with the other test files: leave its screen as found
  kernel.setUI({ device: 'desktop', tab: 'tasks', side: 'tasks', sideShut: false, settings: null, inboxCard: null })
  await new Promise((r) => setTimeout(r, 650))
  lastSocket?.onmessage?.({ data: JSON.stringify({ type: 'snapshot', snapshot: null }) })
  lastSocket?.close()
  for (const fn of restoreMocks) fn()
  for (const [key, desc] of saved) {
    if (desc) Object.defineProperty(globalThis, key, desc)
    else delete (globalThis as Record<string, unknown>)[key]
  }
})

beforeEach(async () => {
  made.length = 0
  focused = false
  document.body.innerHTML = '<div id="root"></div>'
  root = createRoot(document.getElementById('root')!)
  await send([])
  await act(async () => { root.render(<Toasts />) })
  await flush()
})
afterEach(async () => { await act(async () => { root.unmount() }) })

test('a new card shows a toast and, with the app out of focus, a browser notification; both go when it is answered', async () => {
  await send([card('c1')])
  expect(document.body.textContent).toContain('GENE-20 · Pick a port')
  expect(document.body.textContent).toContain('Which port?')
  expect(made.map((n) => [n.title, n.options.body, n.options.tag])).toEqual([['GENE-20 · Pick a port', 'Which port?', 'card::c1']])
  await send([card('c1', { state: 'done', answered_at: NOW })])
  expect(document.body.textContent).not.toContain('Pick a port')
  expect(made[0].closed).toBe(true)
})

test('with the app in focus there is a toast and no browser notification', async () => {
  focused = true
  await send([card('c2')])
  expect(document.body.textContent).toContain('Pick a port')
  expect(made).toHaveLength(0)
})

test('without permission there is a toast and no browser notification', async () => {
  FakeNotification.permission = 'default'
  await send([card('c3')])
  FakeNotification.permission = 'granted'
  expect(document.body.textContent).toContain('Pick a port')
  expect(made).toHaveLength(0)
})

test('a card that was already open, and an old one that only now loaded, announce nothing', async () => {
  await send([card('old', { created: NOW - 10 * 60_000 })])
  expect(document.body.textContent).not.toContain('Pick a port')
  await send([card('old', { created: NOW - 10 * 60_000 }), card('c4')])
  await send([card('old', { created: NOW - 10 * 60_000 }), card('c4')])
  expect(made).toHaveLength(1)
})

test('the tab title counts what waits and clears at zero', () => {
  showCount(3)
  expect(document.title).toBe('(3) Bellwethr')
  showCount(2)
  expect(document.title).toBe('(2) Bellwethr')
  showCount(0)
  expect(document.title).toBe('Bellwethr')
})

test('opening a card from an alert shows it even with the side panel shut and Settings open', () => {
  kernel.setUI({ device: 'desktop', side: 'tasks', sideShut: true, settings: 'alerts' as never, inboxCard: null })
  kernel.openInboxCard('c9')
  const ui = kernel.getState().ui
  expect([ui.side, ui.sideShut, ui.settings, ui.inboxCard]).toEqual(['inbox', false, null, 'c9'])
})

test('a link with only a card (a service worker alert) opens that card', () => {
  kernel.setUI({ device: 'phone', tab: 'tasks', inboxCard: null })
  kernel.openLink('?card=c%2010')
  const ui = kernel.getState().ui
  expect([ui.tab, ui.inboxCard]).toEqual(['inbox', 'c 10'])
})
