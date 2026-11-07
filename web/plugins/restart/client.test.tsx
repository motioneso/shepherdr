import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { Window } from 'happy-dom'
import { act, type FC } from 'react'
import type { Root } from 'react-dom/client'

// Render the real plugin, buttons and Dialog. Only the browser, clock and HTTP boundary are fake;
// these tests cannot reach hc, herdr-task, a phone notification or systemctl.
const browser = new Window({ url: 'http://localhost/', width: 390, height: 844 })
const saved = new Map<string, PropertyDescriptor | undefined>()
const globals = {
  window: browser, document: browser.document, navigator: browser.navigator,
  location: browser.location, history: browser.history, localStorage: browser.localStorage,
  HTMLElement: browser.HTMLElement, Element: browser.Element, Node: browser.Node,
  innerWidth: 390, innerHeight: 844,
  addEventListener: browser.addEventListener.bind(browser),
  removeEventListener: browser.removeEventListener.bind(browser),
  getComputedStyle: browser.getComputedStyle.bind(browser),
  matchMedia: browser.matchMedia.bind(browser),
  IS_REACT_ACT_ENVIRONMENT: true,
}
let root: Root
let Screens: FC
let Button: FC
let createRoot: typeof import('react-dom/client').createRoot
let run: Record<string, unknown>
let lastRun: Record<string, unknown>
let sequence = 0
let verbs: string[] = []
let beforeStatus: (() => Promise<void>) | undefined
const intervals = new Map<number, { tick: () => void; ms: number }>()
let timerId = 0
let restoreMocks: (() => void)[] = []

beforeAll(async () => {
  for (const [key, value] of Object.entries(globals)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  // Animations are decorative; suppress their disappearing copies, leaving the real Dialog mounted.
  Object.defineProperty(browser.HTMLElement.prototype, 'animate', {
    value: () => ({ finished: Promise.resolve(), cancel() {} }), configurable: true,
  })
  const timers = spyOn(globalThis, 'setInterval').mockImplementation(((tick: () => void, ms: number) => {
    intervals.set(++timerId, { tick, ms })
    return timerId
  }) as typeof setInterval)
  const clear = spyOn(globalThis, 'clearInterval').mockImplementation((id) => { intervals.delete(Number(id)) })
  const http = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (...[_url, init]: Parameters<typeof fetch>) => {
    const { type, verb } = JSON.parse(String(init?.body))
    if (type !== 'box-restart') throw new Error('Unexpected request')
    verbs.push(verb)
    if (verb === 'status') { await beforeStatus?.(); return Response.json(run) }
    if (verb === 'counts') return Response.json({ agents: 1, spaces: 1 })
    if (verb === 'cancel') { run = {}; return Response.json({ ok: true }) }
    if (verb === 'last') return Response.json(lastRun)
    throw new Error(`Unexpected restart command: ${verb}`)
  }, { preconnect: globalThis.fetch.preconnect }))
  restoreMocks = [() => http.mockRestore(), () => clear.mockRestore(), () => timers.mockRestore()]
  const { registry, installPlugins } = await import('@client/kernel.ts')
  const { default: plugin } = await import('./client.tsx')
  installPlugins([plugin], ['restart'])
  Screens = registry.overlays[0]
  Button = registry.sideFoot[0].View
  ;({ createRoot } = await import('react-dom/client'))
})

beforeEach(() => {
  verbs = []
  beforeStatus = undefined
  lastRun = {}
  run = { id: `run-${++sequence}`, phase: 'winding-down', stopped: 0, total: 1,
    agents: { t1: { address: 't1', where: 'Project / Agent', status: 'writing' } } }
  browser.document.body.innerHTML = '<div id="root"></div>'
  root = createRoot(document.getElementById('root')!)
})

afterEach(async () => {
  await act(async () => {
    browser.dispatchEvent(new browser.KeyboardEvent('keydown', { key: 'Escape' }))
    root.unmount()
  })
})

afterAll(async () => {
  restoreMocks.forEach((restore) => restore())
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
  await browser.happyDOM.close()
})

const dialog = () => browser.document.querySelector('[role="alertdialog"]')
const mount = () => act(async () => root.render(<><Button /><Screens /></>))
const clickButton = async (text: string) => {
  const button = [...browser.document.querySelectorAll('button')].find((b) => b.textContent === text)
  expect(button).toBeDefined()
  await act(async () => button!.click())
}
const refresh = async () => {
  const polling = [...intervals.values()].filter((t) => t.ms === 5000)
  expect(polling.length).toBeGreaterThan(0)
  await act(async () => polling.forEach((t) => t.tick()))
}

test('resuming shows Waiting on you for held agents without adding other rows', async () => {
  run = { ...run, phase: 'resuming', agents: {
    t1: { address: 't1', where: 'Project / Agent', status: 'held' },
    t2: { address: 't2', where: 'Already resumed', status: 'back' },
    t3: { address: 't3', where: 'Still launching', status: 'launching' },
  } }
  await mount()
  expect(dialog()?.textContent).toContain('Waking the agents from their notes')
  expect(dialog()?.textContent).toContain('Project · Agent')
  expect(dialog()?.textContent).toContain('Waiting on you')
  expect(dialog()?.textContent).not.toContain('Already resumed')
  expect(dialog()?.textContent).not.toContain('Still launching')
})

test('held agents show Waiting on you after the run finishes', async () => {
  lastRun = { ...run, phase: 'done', done_ms: 610001, agents: { t1: { address: 't1', where: 'Project / Agent', status: 'held' } } }
  run = {}
  await mount()
  expect(dialog()?.textContent).toContain('Back up at')
  expect(dialog()?.textContent).toContain('Project · Agent')
  expect(dialog()?.textContent).toContain('Waiting on you')
  expect(dialog()?.textContent).not.toContain('Did not come back')
})

for (const failed of [false, true]) {
  for (const close of ['shade', 'Escape']) {
    test(`${close} dismisses ${failed ? 'a failed reboot' : 'wind-down'} across refresh without cancelling`, async () => {
      if (failed) run = { ...run, phase: 'rebooting', reboot_failed: true }
      await mount()
      expect(dialog()).not.toBeNull()
      await act(async () => {
        if (close === 'shade') dialog()!.parentElement!.dispatchEvent(new browser.MouseEvent('click', { bubbles: true }))
        else browser.dispatchEvent(new browser.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      expect(verbs).not.toContain('cancel')
      expect(dialog()).toBeNull()
      await refresh()
      await refresh()
      expect(dialog()).toBeNull()
      expect(verbs).not.toContain('cancel')
    })
  }

  test(`Cancel still cancels ${failed ? 'a failed reboot' : 'wind-down'}`, async () => {
    if (failed) run = { ...run, phase: 'rebooting', reboot_failed: true }
    await mount()
    await clickButton('Cancel')
    expect(verbs.filter((v) => v === 'cancel')).toHaveLength(1)
    expect(dialog() === null).toBe(true)
  })
}

test('the sidebar foot button reopens the waiting sheet during a dismissed run', async () => {
  await mount()
  await act(async () => browser.dispatchEvent(new browser.KeyboardEvent('keydown', { key: 'Escape' })))
  expect(dialog()).toBeNull()
  await clickButton('Restart the box')
  expect(dialog()?.textContent).toContain('Winding down (0 of 1 stopped)')
  expect(dialog()?.textContent).not.toContain('Start wind-down')
  expect(verbs).not.toContain('cancel')
})

test('dismissing before the waiting sheet reads its run stays dismissed', async () => {
  let reads = 0
  let release!: () => void
  const pending = new Promise<void>((resolve) => { release = resolve })
  beforeStatus = () => ++reads === 2 ? pending : Promise.resolve()
  try {
    await mount()
    expect(dialog()).not.toBeNull()
    await act(async () => browser.dispatchEvent(new browser.KeyboardEvent('keydown', { key: 'Escape' })))
    expect(dialog()).toBeNull()
    await refresh()
    expect(dialog()).toBeNull()
    expect(verbs).not.toContain('cancel')
  } finally {
    await act(async () => release())
  }
})

test('a different run opens after the previous run was dismissed', async () => {
  await mount()
  await act(async () => browser.dispatchEvent(new browser.KeyboardEvent('keydown', { key: 'Escape' })))
  run = { ...run, id: 'next-run' }
  await refresh()
  expect(dialog()?.textContent).toContain('Winding down')
})

test('the sidebar foot button asks for confirmation when no run exists', async () => {
  run = {}
  await mount()
  await clickButton('Restart the box')
  expect(dialog()?.textContent).toContain('Start wind-down')
  expect(verbs).not.toContain('start')
})
