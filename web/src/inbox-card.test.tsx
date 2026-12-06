import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { Window } from 'happy-dom'
import { act, type FC } from 'react'
import type { Root } from 'react-dom/client'

// Render the real AcceptCard, Dialog, Viewer, Recipe renderer and PanelArtifact with a real browser history stack.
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

const CARD = { id: 'c-1', kind: 'question', title: 'Which port?', body: 'Pick one', terminal: 'w1', task: 'GENE-9', options: [], created: Date.now(), state: 'open', reply: '', answered_at: 0, space: 'sp1', tab: '', machine: null }
const DONE_CARD = { id: 'c-2', kind: 'question', title: 'Old task', body: 'Done?', terminal: 'w-gone', task: 'RG-12', options: [], created: Date.now() - 60_000, state: 'done', reply: 'Ship it', answered_at: Date.now(), space: 'sp2', tab: '', sent_to: 'Sent to the Ranger coordinator', machine: null }
const SNAP = {
  name: 'Shepherdr', host: 'server', user: 'Ben',
  machines: [{ name: 'server', here: true, state: 'online' }],
  places: [{ id: 'p1', name: 'general', machine: 'server' }],
  sections: [],
  tasks: [{ id: 'p1:GENE-9', ref: 'GENE-9', place: 'p1', name: 'A task', status: 'working' }],
  artifacts: [],
  settings: [],
  inbox: { cards: [CARD, DONE_CARD] },
}

let root: Root
let createRoot: typeof import('react-dom/client').createRoot
let InboxDetail: FC<{ cardId: string; inline?: boolean }>
let getState: typeof import('@client/kernel.ts').getState
let setUI: typeof import('@client/kernel.ts').setUI
let restoreMocks: (() => void)[] = []
const sent: Record<string, unknown>[] = []

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20))
  })
}

beforeAll(async () => {
  for (const [key, value] of Object.entries(globals)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  Object.defineProperty(browser.HTMLElement.prototype, 'animate', { value: () => ({ finished: Promise.resolve(), cancel() {} }), configurable: true })
  const http = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes('api/action')) {
      const body = JSON.parse(String(init?.body ?? '{}'))
      if (body.type === 'inbox-reply') { sent.push(body); return Response.json({ ok: true }) }
    }
    return Response.json({})
  }, { preconnect: globalThis.fetch.preconnect }))
  restoreMocks = [() => http.mockRestore()]
  const kernel = await import('@client/kernel.ts')
  getState = kernel.getState
  setUI = kernel.setUI
  kernel.connect()
  lastSocket?.onopen?.()
  lastSocket?.onmessage?.({ data: JSON.stringify({ type: 'snapshot', snapshot: SNAP }) })
  ;({ InboxDetail } = await import('@plugins/inbox/client.tsx'))
  ;({ createRoot } = await import('react-dom/client'))
})

afterAll(() => {
  lastSocket?.onmessage?.({ data: JSON.stringify({ type: 'snapshot', snapshot: null }) })
  lastSocket?.close()
  for (const fn of restoreMocks) fn()
  for (const [key, desc] of saved) {
    if (desc) Object.defineProperty(globalThis, key, desc)
    else delete (globalThis as Record<string, unknown>)[key]
  }
})

beforeEach(async () => {
  sent.length = 0
  document.body.innerHTML = '<div id="root"></div>'
  root = createRoot(document.getElementById('root')!)
  setUI({ device: 'desktop', place: 'p1', task: null, inboxCard: 'c-1' })
  await act(async () => { root.render(<InboxDetail cardId="c-1" inline />) })
})

afterEach(async () => {
  await act(async () => { root.unmount() })
})

function key(el: Element, init: KeyboardEventInit) {
  el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
}

test('the task name opens that task\'s chat', async () => {
  const btn = document.querySelector('[data-inbox-task]') as HTMLElement
  expect(btn.textContent).toBe('GENE-9')
  await act(async () => { btn.click() })
  expect(getState().ui.task).toBe('p1:GENE-9')
  expect(getState().ui.inboxCard).toBeNull()
})

test('Enter sends the reply, Shift+Enter does not, an empty box sends nothing', async () => {
  const box = document.querySelector('textarea') as HTMLTextAreaElement
  await act(async () => { key(box, { key: 'Enter' }) })
  await flush()
  expect(sent.length).toBe(0)
  const set = Object.getOwnPropertyDescriptor(browser.HTMLTextAreaElement.prototype, 'value')!.set!
  await act(async () => { set.call(box, 'port 5190'); box.dispatchEvent(new browser.Event('input', { bubbles: true }) as unknown as Event) })
  await act(async () => { key(box, { key: 'Enter', shiftKey: true }) })
  await flush()
  expect(sent.length).toBe(0)
  await act(async () => { key(box, { key: 'Enter' }) })
  await flush()
  expect(sent.length).toBe(1)
  expect(sent[0].text).toBe('port 5190')
})

test('an answered rerouted card shows where the reply went', async () => {
  setUI({ device: 'desktop', place: 'p1', task: null, inboxCard: 'c-2' })
  await act(async () => { root.render(<InboxDetail cardId="c-2" inline />) })
  const el = document.querySelector('[data-inbox-sent-to]') as HTMLElement
  expect(el).not.toBeNull()
  expect(el.textContent).toBe('Sent to the Ranger coordinator')
})
