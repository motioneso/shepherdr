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
let requests: { verb: string; machine?: string | null }[] = []
let setUI: typeof import('@client/kernel.ts').setUI
let statusError: string | undefined
let beforeStart: (() => void) | undefined
let startGate: Promise<void> | undefined
let startError: string | undefined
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
    const { type, verb, machine } = JSON.parse(String(init?.body))
    if (type !== 'box-restart') throw new Error('Unexpected request')
    verbs.push(verb)
    requests.push({ verb, machine })
    if (verb === 'status') { await beforeStatus?.(); return statusError ? Response.json({ error: statusError }, { status: 400 }) : Response.json(run) }
    if (verb === 'start') { beforeStart?.(); await startGate; if (startError) return Response.json({ error: startError }, { status: 400 }); run = { id: `started-${sequence}`, phase: 'winding-down' }; return Response.json({ ok: true }) }
    if (verb === 'shutdown') { run = { id: `off-${sequence}`, phase: 'winding-down', power_off: true, stopped: 0, total: 1, agents: { t1: { address: 't1', where: 'Project / Agent', status: 'writing' } } }; return Response.json({ ok: true }) }
    if (verb === 'force' || verb === 'retry') return Response.json({ ok: true })
    if (verb === 'counts') return Response.json({ agents: 1, spaces: 1 })
    if (verb === 'cancel') { run = {}; return Response.json({ ok: true }) }
    if (verb === 'last') return Response.json(lastRun)
    throw new Error(`Unexpected restart command: ${verb}`)
  }, { preconnect: globalThis.fetch.preconnect }))
  restoreMocks = [() => http.mockRestore(), () => clear.mockRestore(), () => timers.mockRestore()]
  const kernel = await import('@client/kernel.ts')
  const { registry, installPlugins } = kernel
  setUI = kernel.setUI
  const { default: plugin } = await import('./client.tsx')
  installPlugins([plugin], ['restart'])
  Screens = registry.overlays[0]
  Button = registry.sideFoot[0].View
  ;({ createRoot } = await import('react-dom/client'))
})

beforeEach(() => {
  verbs = []
  requests = []
  statusError = undefined
  beforeStart = undefined
  startGate = undefined
  startError = undefined
  setUI({ place: 'local-space' })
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
    run = {}
    lastRun = {}
    statusError = undefined
    for (const t of intervals.values()) if (t.ms === 5000) t.tick()
  })
  await act(async () => {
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
  await clickButton('Restart or shut down the box')
  expect(dialog()?.textContent).toContain('Winding down (0 of 1 stopped)')
  expect(dialog()?.textContent).not.toContain('Not now')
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
  await clickButton('Restart or shut down the box')
  expect(dialog()?.textContent).toContain('Restart')
  expect(verbs).not.toContain('start')
})

test('confirm offers Restart and Shut down; Shut down needs its own confirmation before anything starts', async () => {
  run = {}
  await mount()
  await clickButton('Restart or shut down the box')
  const names = [...browser.document.querySelectorAll('button')].map((b) => b.textContent)
  expect(names).toContain('Restart')
  expect(names).toContain('Shut down')
  await clickButton('Shut down')
  expect(dialog()?.textContent).toContain('Shut down the box?')
  expect(dialog()?.textContent).toContain('turns itself OFF')
  expect(verbs).not.toContain('start')
  expect(verbs).not.toContain('shutdown')
  await clickButton('Go back')
  expect(dialog()?.textContent).toContain('Restart or shut down the box?')
  await clickButton('Shut down')
  await clickButton('Shut down')
  expect(verbs).toContain('shutdown')
  expect(verbs).not.toContain('start')
  expect(dialog()?.textContent).toContain('Winding down')
  expect(dialog()?.textContent).toContain('Shut down now anyway')
})

const buttonNamed = (text: string) => [...browser.document.querySelectorAll('button')].find((b) => b.textContent === text) as HTMLButtonElement | undefined

test('pressing Restart twice sends one start; the button shows Starting... and is disabled meanwhile', async () => {
  run = {}
  let release!: () => void
  startGate = new Promise<void>((r) => { release = r })
  await mount()
  await clickButton('Restart or shut down the box')
  await clickButton('Restart')
  const busy = buttonNamed('Starting...')
  expect(busy).toBeDefined()
  expect(busy!.disabled).toBe(true)
  await act(async () => busy!.click())
  await act(async () => busy!.click())
  await act(async () => release())
  expect(verbs.filter((v) => v === 'start')).toHaveLength(1)
})

test('pressing the final Shut down twice sends one shutdown', async () => {
  run = {}
  await mount()
  await clickButton('Restart or shut down the box')
  await clickButton('Shut down')
  const button = buttonNamed('Shut down')!
  await act(async () => { button.click(); button.click() })
  expect(verbs.filter((v) => v === 'shutdown')).toHaveLength(1)
})

test('a refused start puts the Restart button back and shows why', async () => {
  run = {}
  startError = 'A restart is already running'
  await mount()
  await clickButton('Restart or shut down the box')
  await clickButton('Restart')
  expect(buttonNamed('Restart')?.disabled).toBe(false)
  expect(dialog()?.textContent).toContain('A restart is already running')
})

test('a shut down run that did not happen says so in shut down words', async () => {
  run = { ...run, power_off: true, phase: 'rebooting', reboot_failed: true }
  await mount()
  expect(dialog()?.textContent).toContain("Shut down didn't happen")
  expect(dialog()?.textContent).toContain('The box did not shut down')
})

test('a restart run keeps the restart words', async () => {
  await mount()
  expect(dialog()?.textContent).toContain('Restart now anyway')
  expect(dialog()?.textContent).not.toContain('Shut down now anyway')
})

const move = (place: string) => act(async () => setUI({ place }))

test('remote confirmation names the shown space machine and routes all actions there', async () => {
  run = {}
  await move('vm-a/project')
  await mount()
  await clickButton('Restart or shut down the box')
  expect(dialog()?.textContent).toContain('Restart or shut down vm-a?')
  await move('local-space')
  await clickButton('Restart')
  expect(dialog()?.textContent).toContain('Winding down')
  await clickButton('Restart now anyway')
  await clickButton('Restart now')
  await clickButton('Cancel')
  expect(requests.filter((r) => ['counts', 'start', 'force', 'cancel'].includes(r.verb)).every((r) => r.machine === 'vm-a')).toBe(true)
  expect(requests.some((r) => r.machine === undefined)).toBe(false)
})

test('waiting, dismissed polling and after keep their machine when the space changes', async () => {
  await move('vm-a/project')
  await mount()
  await move('vm-b/other')
  await act(async () => browser.dispatchEvent(new browser.KeyboardEvent('keydown', { key: 'Escape' })))
  await refresh()
  expect(requests.every((r) => r.machine === 'vm-a')).toBe(true)
  lastRun = { ...run, phase: 'done', done_ms: 610001 }
  run = {}
  await refresh()
  expect(dialog()?.textContent).toContain('Back up at')
  expect(requests.every((r) => r.machine === 'vm-a')).toBe(true)
  lastRun = {} // the other machine has no finished run
  await clickButton('Done')
  requests = []
  await refresh()
  expect(requests.every((r) => r.machine === 'vm-b')).toBe(true)
})

test('a failed reboot read keeps the waiting screen and retries the same machine', async () => {
  await move('vm-a/project')
  await mount()
  statusError = 'Machine offline'
  await move('local-space')
  const poll = [...intervals.values()].filter((t) => t.ms === 2000).at(-1)!
  await act(async () => poll.tick())
  expect(dialog()?.textContent).toContain('Winding down')
  statusError = undefined
  run = { ...run, phase: 'rebooting', reboot_failed: true }
  await act(async () => poll.tick())
  await clickButton('Try again')
  expect(requests.every((r) => r.machine === 'vm-a')).toBe(true)
})

test('missing restart command refuses plainly and cannot start', async () => {
  run = {}
  statusError = 'vm-a does not have the restart button installed yet'
  await move('vm-a/project')
  await mount()
  await clickButton('Restart or shut down the box')
  expect(dialog()?.textContent).toContain(statusError)
  const start = [...browser.document.querySelectorAll('button')].find((b) => b.textContent === 'Restart')!
  expect(start.disabled).toBe(true)
  expect(verbs).not.toContain('start')
})

test('plain space ids confirm on the service machine', async () => {
  run = {}
  await mount()
  await clickButton('Restart or shut down the box')
  expect(dialog()?.textContent).toContain('Restart or shut down the box?')
  expect(requests.every((r) => r.machine === null)).toBe(true)
})

test('a local run stays local after selecting a remote space', async () => {
  await mount()
  expect(JSON.parse(localStorage.getItem('shepherdr.restart.machine')!)).toEqual({ machine: null })
  await move('vm-a/project')
  await clickButton('Cancel')
  expect(requests.find((r) => r.verb === 'cancel')?.machine).toBe(null)
})

test('the selected machine survives unmount and remount during a run', async () => {
  await move('vm-a/project')
  await mount()
  expect(JSON.parse(localStorage.getItem('shepherdr.restart.machine')!)).toEqual({ machine: 'vm-a' })
  await act(async () => root.unmount())
  await move('vm-b/other')
  root = createRoot(document.getElementById('root')!)
  requests = []
  await mount()
  expect(requests.every((r) => r.machine === 'vm-a')).toBe(true)
  await clickButton('Cancel')
})

test('a dismissed run cancelled elsewhere releases its machine for later polling', async () => {
  await move('vm-a/project')
  await mount()
  await act(async () => browser.dispatchEvent(new browser.KeyboardEvent('keydown', { key: 'Escape' })))
  await move('vm-b/other')
  run = {}
  await refresh()
  requests = []
  await refresh()
  expect(requests.length).toBeGreaterThan(0)
  expect(requests.every((r) => r.machine === 'vm-b')).toBe(true)
})

test('a new press on another space chooses that machine after dismissing a run', async () => {
  await move('vm-a/project')
  await mount()
  await act(async () => browser.dispatchEvent(new browser.KeyboardEvent('keydown', { key: 'Escape' })))
  await move('vm-b/other')
  run = {}
  requests = []
  await clickButton('Restart or shut down the box')
  expect(dialog()?.textContent).toContain('Restart or shut down vm-b?')
  expect(requests.every((r) => r.machine === 'vm-b')).toBe(true)
})

test('the target is saved before Start is dispatched, even if its reply is lost', async () => {
  run = {}
  await move('vm-a/project')
  await mount()
  await clickButton('Restart or shut down the box')
  let savedAtDispatch: string | null = null
  beforeStart = () => { savedAtDispatch = localStorage.getItem('shepherdr.restart.machine') }
  await clickButton('Restart')
  expect(JSON.parse(savedAtDispatch!)).toEqual({ machine: 'vm-a' })
})
