import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { act, type FC } from 'react'
import type { Root } from 'react-dom/client'

// Settings › Appearance: the pick is kept on this device and put on the page.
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



let root: Root
let createRoot: typeof import('react-dom/client').createRoot
let AppearancePage: FC<{ phone: boolean }>

beforeAll(async () => {
  for (const [key, value] of Object.entries(globals)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  browser.localStorage.setItem('shepherdr.appearance', 'dark')
  ;({ AppearancePage } = await import('./screens/Appearance.tsx'))
  ;({ createRoot } = await import('react-dom/client'))
})
afterAll(() => {
  for (const [key, desc] of saved) {
    if (desc) Object.defineProperty(globalThis, key, desc)
    else delete (globalThis as Record<string, unknown>)[key]
  }
})
beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>'
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => { await act(async () => { root.unmount() }) })

const pressed = () => [...document.querySelectorAll('button[aria-pressed="true"]')].map((x) => x.textContent)
const press = async (label: string) => {
  const b = [...document.querySelectorAll('button')].find((x) => x.textContent === label) as HTMLElement
  await act(async () => { b.click() })
}

test('a pick kept from before shows as picked and is on the page', async () => {
  await act(async () => { root.render(<AppearancePage phone={false} />) })
  expect(pressed()).toEqual(['Dark'])
  expect(document.documentElement.dataset.theme).toBe('dark')
})

test('picking Light, Dark and System keeps and applies each', async () => {
  await act(async () => { root.render(<AppearancePage phone />) })
  await press('Light')
  expect(pressed()).toEqual(['Light'])
  expect(document.documentElement.dataset.theme).toBe('light')
  expect(browser.localStorage.getItem('shepherdr.appearance')).toBe('light')
  await press('Dark')
  expect(document.documentElement.dataset.theme).toBe('dark')
  expect(browser.localStorage.getItem('shepherdr.appearance')).toBe('dark')
  await press('System')
  expect(pressed()).toEqual(['System'])
  expect(browser.localStorage.getItem('shepherdr.appearance')).toBeNull()
})
