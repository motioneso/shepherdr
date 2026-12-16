import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { Window } from 'happy-dom'
import { act } from 'react'

// Clicking a row for a card a space's Coordinator asked opens that Coordinator's chat, not the home space's.
const browser = new Window({ url: 'http://localhost/?place=sp-general&tab=tasks', width: 1200, height: 800 })
const saved = new Map<string, PropertyDescriptor | undefined>()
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
  window: browser, document: browser.document, navigator: browser.navigator, location: browser.location, history: browser.history,
  localStorage: browser.localStorage, WebSocket: FakeWebSocket, HTMLElement: browser.HTMLElement, Element: browser.Element, Node: browser.Node,
  Event: browser.Event, KeyboardEvent: browser.KeyboardEvent, PopStateEvent: browser.PopStateEvent, innerWidth: 1200, innerHeight: 800,
  addEventListener: browser.addEventListener.bind(browser), removeEventListener: browser.removeEventListener.bind(browser),
  dispatchEvent: browser.dispatchEvent.bind(browser), getComputedStyle: browser.getComputedStyle.bind(browser), matchMedia: browser.matchMedia.bind(browser),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0), cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
}
const place = (id: string, name: string) => ({ id, name, machine: 'server', chat: `p:${id}`, store: { key: id, name } })
const snap = {
  name: 'Shepherdr', host: 'server', user: 'Ben', machines: [{ name: 'server', here: true, state: 'online' }],
  places: [place('sp-general', 'general'), place('sp-moss', 'moss'), { ...place('box/sp-far', 'far'), chat: 'p:box:sp-far' }],
  sections: [], tasks: [], artifacts: [], settings: [], needs: [], alerts: [], inbox: { cards: [] },
}
let kernel: typeof import('@client/kernel.ts')
let restore: (() => void)[] = []

beforeAll(async () => {
  for (const [key, value] of Object.entries(globals)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  const http = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async () => Response.json({}), { preconnect: globalThis.fetch.preconnect }))
  restore = [() => http.mockRestore()]
  kernel = await import('@client/kernel.ts')
  kernel.connect()
  lastSocket?.onopen?.()
  await act(async () => { lastSocket?.onmessage?.({ data: JSON.stringify({ type: 'snapshot', snapshot: snap }) }); await new Promise((r) => setTimeout(r, 20)) })
})

afterAll(() => {
  kernel.setUI({ device: 'desktop', tab: 'tasks', side: 'tasks', sideShut: false, settings: null, inboxCard: null })
  restore.forEach((f) => f())
  for (const [key, d] of saved) d ? Object.defineProperty(globalThis, key, d) : delete (globalThis as never as Record<string, unknown>)[key]
})

test("goChat on a space's chat key opens that space, not the home space", () => {
  kernel.setUI({ place: 'sp-general' })
  kernel.goChat('p:sp-moss')
  const ui = kernel.getState().ui
  expect(kernel.placeOf(snap as never, ui.place).id).toBe('sp-moss')
})

test("goChat finds another machine's space, whose chat key swaps / for :", () => {
  kernel.setUI({ place: 'sp-general' })
  kernel.goChat('p:box:sp-far')
  expect(kernel.placeOf(snap as never, kernel.getState().ui.place).id).toBe('box/sp-far')
})
