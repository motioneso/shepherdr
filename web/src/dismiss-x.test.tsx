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
const SNAP = {
  name: 'Shepherdr', host: 'server', user: 'Ben',
  machines: [{ name: 'server', here: true, state: 'online' }],
  places: [{ id: 'p1', name: 'general', machine: 'server' }],
  sections: [], tasks: [], artifacts: [], settings: [],
  inbox: { cards: [CARD] },
}
const Q = { id: 't5.100.1', title: 'Run: npm test', kind: 'Question', to: 'p:sp1', choices: [{ label: 'Allow' }, { label: 'Deny' }] }
const SECRET = { id: 'sec1', name: 'LASTFM_KEY', why: 'to read scrobbles', levels: [{ id: 'all', label: 'Everywhere' }] }

let root: Root
let createRoot: typeof import('react-dom/client').createRoot
let C: typeof import('@plugins/chat/client.tsx')
let I: typeof import('@plugins/inbox/client.tsx')
let setUI: typeof import('@client/kernel.ts').setUI
let restoreMocks: (() => void)[] = []
const sent: Record<string, unknown>[] = []

async function flush() {
  await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
}

beforeAll(async () => {
  for (const [key, value] of Object.entries(globals)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  Object.defineProperty(browser.HTMLElement.prototype, 'animate', { value: () => ({ finished: Promise.resolve(), cancel() {} }), configurable: true })
  const http = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes('api/action')) { sent.push(JSON.parse(String(init?.body ?? '{}'))); return Response.json({ ok: true }) }
    return Response.json({})
  }, { preconnect: globalThis.fetch.preconnect }))
  restoreMocks = [() => http.mockRestore()]
  const kernel = await import('@client/kernel.ts')
  setUI = kernel.setUI
  kernel.connect()
  lastSocket?.onopen?.()
  lastSocket?.onmessage?.({ data: JSON.stringify({ type: 'snapshot', snapshot: SNAP }) })
  C = await import('@plugins/chat/client.tsx')
  I = await import('@plugins/inbox/client.tsx')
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

beforeEach(() => {
  sent.length = 0
  document.body.innerHTML = '<div id="root"></div>'
  root = createRoot(document.getElementById('root')!)
  setUI({ device: 'desktop', place: 'p1', task: null })
})

afterEach(async () => { await act(async () => { root.unmount() }) })

const x = () => document.querySelector('[data-dismiss]') as HTMLElement | null

test('a question card has an x that shows on hover, focus and touch, and dismissing sends a dismiss, not an answer', async () => {
  await act(async () => { root.render(<C.QuestionCard q={Q as never} chat={{ key: 'p:sp1', cli: 'claude', messages: [] }} msg="m1" from="Claude" />) })
  const b = x()!
  expect(b).not.toBeNull()
  expect(b.className).toContain('group-hover/card:opacity-100')
  expect(b.className).toContain('group-focus-within/card:opacity-100')
  expect(b.className).toContain('[@media(hover:none)]:opacity-100')
  await act(async () => { b.click() })
  await flush()
  expect(sent).toEqual([{ type: 'answer', chat: 'p:sp1', question: 't5.100.1', dismiss: true }])
})

test('a CLI start screen card has no x: nothing waits on it', async () => {
  await act(async () => { root.render(<C.QuestionCard q={{ ...Q, id: 'scr-1' } as never} chat={{ key: 'p:sp1', cli: 'claude', messages: [] }} msg="m1" from="Claude" />) })
  expect(x()).toBeNull()
})

test('a secret card has an x that sends a dismiss with no value', async () => {
  await act(async () => { root.render(<C.SecretCard ask={SECRET as never} chat={{ key: 'p:sp1', cli: 'claude', messages: [] }} />) })
  await act(async () => { x()!.click() })
  await flush()
  expect(sent).toEqual([{ type: 'secret', level: 'all', name: 'LASTFM_KEY', value: null, dismiss: true, card: { chat: 'p:sp1', id: 'sec1' } }])
})

test('an open inbox card has an x that marks it done; it does not open the card', async () => {
  await act(async () => { root.render(<I.InboxList />) })
  await flush()
  const b = x()!
  expect(b).not.toBeNull()
  await act(async () => { b.click() })
  await flush()
  expect(sent).toEqual([{ type: 'inbox-dismiss', id: 'c-1', machine: null }])
})
