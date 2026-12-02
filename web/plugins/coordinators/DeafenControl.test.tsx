import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { Window, type HTMLButtonElement } from 'happy-dom'
import { act, type ComponentType } from 'react'
import type { Root } from 'react-dom/client'

const browser = new Window({ url: 'http://localhost/' })
const saved = new Map<string, PropertyDescriptor | undefined>()
let root: Root
let Control: ComponentType<{ deafened: boolean; held?: number; unavailable?: string; change: (on: boolean) => Promise<void> }>
let createRoot: typeof import('react-dom/client').createRoot
beforeAll(async () => {
  const globals = { window: browser, document: browser.document, navigator: browser.navigator,
    location: browser.location, history: browser.history, localStorage: browser.localStorage,
    HTMLElement: browser.HTMLElement, Element: browser.Element, Node: browser.Node,
    addEventListener: browser.addEventListener.bind(browser), matchMedia: browser.matchMedia.bind(browser),
    innerWidth: 1280, innerHeight: 800,
    removeEventListener: browser.removeEventListener.bind(browser),
    getComputedStyle: browser.getComputedStyle.bind(browser), IS_REACT_ACT_ENVIRONMENT: true }
  for (const [key, value] of Object.entries(globals)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  ;({ DeafenControl: Control } = await import('./DeafenControl.tsx'))
  ;({ createRoot } = await import('react-dom/client'))
})
beforeEach(() => {
  browser.document.body.innerHTML = '<div id="root"></div>'
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => { await act(async () => root.unmount()) })
afterAll(async () => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
  await browser.happyDOM.close()
})
const toggle = () => browser.document.querySelector<HTMLButtonElement>('[role="switch"]')!

test('switch flips immediately, prevents duplicate requests and follows held count and CLI updates', async () => {
  let finish!: () => void
  const requests: boolean[] = []
  const change = (on: boolean) => { requests.push(on); return new Promise<void>((r) => { finish = r }) }
  await act(async () => root.render(<Control deafened={false} change={change} />))
  expect(toggle().getAttribute('aria-label')).toBe('Deafen')
  await act(async () => toggle().click())
  expect(requests).toEqual([true])
  expect(toggle().getAttribute('aria-checked')).toBe('true')
  expect(toggle().disabled).toBe(true)
  toggle().click()
  expect(requests).toEqual([true])
  await act(async () => { finish(); root.render(<Control deafened held={3} change={change} />) })
  expect(toggle().disabled).toBe(false)
  expect(browser.document.body.textContent).toContain('3 held')
  await act(async () => root.render(<Control deafened={false} held={0} change={change} />))
  expect(toggle().getAttribute('aria-checked')).toBe('false')
  expect(browser.document.body.textContent).not.toContain('held')
})

test('a refused toggle goes back and explains the error', async () => {
  await act(async () => root.render(<Control deafened={false} change={async () => { throw new Error('Could not save') }} />))
  await act(async () => toggle().click())
  expect(toggle().getAttribute('aria-checked')).toBe('false')
  expect(toggle().disabled).toBe(false)
  expect(browser.document.querySelector('[role="alert"]')?.textContent).toBe('Could not save')
})

test('unguarded coordinator keeps a visible disabled switch and reason', async () => {
  let changed = false
  await act(async () => root.render(<Control deafened={false} unavailable="Restart to use Deafen" change={async () => { changed = true }} />))
  expect(toggle().disabled).toBe(true)
  expect(browser.document.body.textContent).toContain('Restart to use Deafen')
  await act(async () => toggle().click())
  expect(changed).toBe(false)
})
