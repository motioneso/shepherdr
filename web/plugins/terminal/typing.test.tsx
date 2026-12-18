import { afterAll, beforeAll, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { act, type FC } from 'react'

// A space's terminal tab, drawn by the real plugin: what a person types with is on the page at each width.
const browser = new Window({ url: 'http://localhost/', width: 900, height: 800 })
const saved = new Map<string, PropertyDescriptor | undefined>()
const globals = {
  window: browser, document: browser.document, navigator: browser.navigator,
  location: browser.location, history: browser.history, localStorage: browser.localStorage,
  HTMLElement: browser.HTMLElement, Element: browser.Element, Node: browser.Node,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  fetch: async () => new Response('{}'),
  CSS: { escape: (s: string) => s.replace(/[^\w-]/g, (c) => '\\' + c) },
  WebSocket: class { readyState = 0; send() {} close() {} },
  innerWidth: 900, innerHeight: 800,
  addEventListener: browser.addEventListener.bind(browser),
  removeEventListener: browser.removeEventListener.bind(browser),
  getComputedStyle: browser.getComputedStyle.bind(browser),
  matchMedia: browser.matchMedia.bind(browser),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
}
let Body: FC<{ chatKey: string }>
let setUI: typeof import('@client/kernel.ts').setUI
let kernel: typeof import('@client/kernel.ts')
let root: import('react-dom/client').Root

beforeAll(async () => {
  for (const [key, value] of Object.entries(globals)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  kernel = await import('@client/kernel.ts')
  setUI = kernel.setUI
  const { default: plugin } = await import('./client.tsx')
  kernel.installPlugins([plugin], ['terminal'])
  Body = kernel.registry.chatBody.find((b) => b.when({ ...kernel.getState().ui, term: 't:t9', tabView: {} } as never, 'x'))!.View as never
  const { createRoot } = await import('react-dom/client')
  browser.document.body.innerHTML = '<div id="root"></div>'
  root = createRoot(document.getElementById('root')!)
})

afterAll(async () => {
  await act(async () => root.unmount())
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
  await browser.happyDOM.close()
})

const box = () => browser.document.querySelector('textarea[name="terminal-input"]')

test("a space's terminal tab on a tablet-width window has a box to type in", async () => {
  await act(async () => { setUI({ device: 'tablet', term: 't:t9', tabView: {} }); root.render(<Body chatKey="t:t9" />) })
  expect(box()).not.toBeNull()
})

test('on a desktop it has none: the keys go straight to the terminal', async () => {
  await act(async () => { setUI({ device: 'desktop', term: 't:t9', tabView: {} }); root.render(<Body chatKey="t:t9" />) })
  expect(box()).toBeNull()
})

/** a key pressed in the shown terminal, through the plugin's own key handler: whether it kept the browser's action */
function press(init: { key: string; code: string; ctrlKey?: boolean; shiftKey?: boolean; metaKey?: boolean }) {
  const e = new browser.KeyboardEvent('keydown', { cancelable: true, ...init }) as unknown as KeyboardEvent
  const ui = kernel.getState().ui
  for (const k of kernel.registry.keys) if (k.handle({ e, ui, snap: { places: [], tasks: [] } as never })) break
  return e.defaultPrevented
}

test("on a desktop the paste keys are left to the browser, so it fires paste; other keys still go in", async () => {
  await act(async () => { setUI({ device: 'desktop', term: 't:t9', tabView: {} }); root.render(<Body chatKey="t:t9" />) })
  expect(press({ key: 'v', code: 'KeyV', ctrlKey: true })).toBe(false)
  expect(press({ key: 'V', code: 'KeyV', ctrlKey: true, shiftKey: true })).toBe(false)
  expect(press({ key: 'v', code: 'KeyV', metaKey: true })).toBe(false)
  expect(press({ key: 'c', code: 'KeyC', ctrlKey: true })).toBe(true)
  expect(press({ key: 'a', code: 'KeyA' })).toBe(true)
})

test('a phone has a Paste key; where the clipboard is out of reach it opens a field to long-press', async () => {
  await act(async () => { setUI({ device: 'phone', term: 't:t9', tabView: {} }); root.render(<Body chatKey="t:t9" />) })
  const paste = [...browser.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Paste')
  expect(paste).toBeDefined()
  expect(browser.document.querySelector('textarea[name="terminal-paste"]')).toBeNull()
  await act(async () => { (paste as unknown as HTMLElement).click(); await new Promise((r) => setTimeout(r, 0)) })
  expect(browser.document.querySelector('textarea[name="terminal-paste"]')?.getAttribute('placeholder')).toBe('Long-press here and pick Paste')
})
