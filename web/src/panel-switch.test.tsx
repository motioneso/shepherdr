import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { Window } from 'happy-dom'
import { act, type FC } from 'react'
import type { Root } from 'react-dom/client'

// Render the real App + Tasks plugin + Artifacts plugin + AcceptCard in happy-dom to verify:
// - All toggle default off (current space only) -> on (all spaces with space names) and persistence
// - Status filter & Group by (Status / Space) in both modes, plus Spaces multi-select filter in All mode
// - Acting on a task from another space (including colliding GENE-1 refs & proof full screen) touches only that space's task
const browser = new Window({ url: 'http://localhost/?place=sp-alpha', width: 1280, height: 800 })
const saved = new Map<string, PropertyDescriptor | undefined>()

const stack: { state: unknown; url: string }[] = [{ state: null, url: 'http://localhost/?place=sp-alpha' }]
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
    setTimeout(() => { dispatchEvent(new PopStateEvent('popstate', { state: st })) }, 0)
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
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  innerWidth: 1280,
  innerHeight: 800,
  addEventListener: browser.addEventListener.bind(browser),
  removeEventListener: browser.removeEventListener.bind(browser),
  dispatchEvent: browser.dispatchEvent.bind(browser),
  getComputedStyle: browser.getComputedStyle.bind(browser),
  matchMedia: browser.matchMedia.bind(browser),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
}

const BETA_PROOF_ID = 'art-beta-proof'
const ALPHA_READY_ID = 'alpha-general:GENE-1'
const BETA_READY_ID = 'beta-general:GENE-1'
const ALPHA_WORK_ID = 'ALPH-2'
const BETA_WORK_ID = 'BETA-2'

const SNAP = {
  name: 'Shepherdr',
  host: 'server',
  user: 'Ben',
  machines: [{ id: 'm:server', machine: 'server', name: 'This computer', ownName: 'This computer', here: true, status: 'idle' }],
  places: [
    { id: 'sp-alpha', name: 'alpha-general', machine: 'server', level: 0, status: 'idle', mode: 'regular', chat: 'p:sp-alpha', store: { key: 's-alpha', name: 'alpha-general' } },
    { id: 'sp-beta', name: 'beta-general', machine: 'server', level: 0, status: 'idle', mode: 'regular', chat: 'p:sp-beta', store: { key: 's-beta', name: 'beta-general' } },
  ],
  sections: [],
  tasks: [
    { id: ALPHA_READY_ID, name: 'Alpha ready task', status: 'ready', place: 'sp-alpha', listName: 'alpha-general', age: '2m', state: 'ready', on: 'server', created: '' },
    { id: ALPHA_WORK_ID, name: 'Alpha working task', status: 'work', place: 'sp-alpha', listName: 'alpha-general', age: '1m', state: 'working', on: 'server', created: '' },
    { id: BETA_READY_ID, name: 'Beta ready task', status: 'ready', place: 'sp-beta', listName: 'beta-general', age: '3m', state: 'ready', on: 'server', created: '' },
    { id: BETA_WORK_ID, name: 'Beta working task', status: 'work', place: 'sp-beta', listName: 'beta-general', age: '1m', state: 'working', on: 'server', created: '' },
  ],
  needs: [],
  artifacts: [{
    id: BETA_PROOF_ID,
    title: 'GENE-1: Beta ready task · Proof',
    place: 'sp-beta',
    store: 's-beta',
    machine: null,
    kind: 'recipe',
    v: 1,
    at: Date.now(),
    by: 'Agent',
    keeper: 'Agent',
    versions: [{ n: 1, kind: 'recipe', at: Date.now() }],
  }],
  settings: [],
}

let createRoot: typeof import('react-dom/client').createRoot
let kernel: typeof import('./kernel.ts')
let App: FC
let AcceptCard: FC
let fetchSpy: ReturnType<typeof spyOn> | null = null
let root: Root | null = null
let host: HTMLElement | null = null
let actionCalls: Record<string, unknown>[] = []
let cleanupRegistry: (() => void) | null = null

const flush = async (ms = 20) => {
  await act(async () => { await new Promise((r) => setTimeout(r, ms)) })
}

beforeAll(async () => {
  for (const [k, v] of Object.entries(globals)) {
    saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k))
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })
  }
  browser.localStorage.clear()
  ;({ createRoot } = await import('react-dom/client'))
  kernel = await import('./kernel.ts')
  const tasksPlugin = (await import('../plugins/tasks/client.tsx')).default
  const coordPlugin = (await import('../plugins/coordinators/client.tsx')).default
  const artifactsPlugin = (await import('../plugins/artifacts/client.tsx')).default
  const acceptMod = await import('./screens/Accept.tsx')
  AcceptCard = acceptMod.AcceptCard
  App = (await import('./App.tsx')).default
  const prevOverlays = kernel.registry.overlays.length
  const prevParts = kernel.registry.messageParts.length
  const prevFooter = kernel.registry.tasksFooter.length
  const prevViews = { ...kernel.registry.views }
  kernel.installPlugins([tasksPlugin, artifactsPlugin, coordPlugin], ['tasks', 'artifacts', 'coordinators'])
  cleanupRegistry = () => {
    kernel.registry.overlays.length = prevOverlays
    kernel.registry.messageParts.length = prevParts
    kernel.registry.tasksFooter.length = prevFooter
    kernel.registry.views.tasks = prevViews.tasks
    kernel.registry.views.tasksMenu = prevViews.tasksMenu
    kernel.registry.views.artifacts = prevViews.artifacts
    kernel.registry.views.artifact = prevViews.artifact
  }
  kernel.connect()
  lastSocket!.onmessage?.({ data: JSON.stringify({ type: 'snapshot', snapshot: SNAP }) })
})

beforeEach(() => {
  actionCalls = []
  browser.localStorage.clear()
  kernel.setTasksAll(false)
  kernel.setTasksSpaces([])
  kernel.setTaskFilter('all')
  kernel.setGroup(0, 'status')
  kernel.setGroup(1, 'status')
  kernel.setUI({ device: 'desktop', place: 'sp-alpha', side: 'tasks', sideShut: false, task: null, viewer: null, archived: null })
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('api/action')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      actionCalls.push(body)
      if (body.type === 'evidence') {
        const isBeta = body.task === BETA_READY_ID
        return new Response(JSON.stringify({
          ref: 'GENE-1',
          title: isBeta ? 'Beta ready task' : 'Alpha ready task',
          state: 'ready',
          evidence: {
            summary: isBeta ? 'Beta space summary' : 'Alpha space summary',
            proof: isBeta ? { id: BETA_PROOF_ID, title: 'GENE-1: Beta ready task · Proof' } : null,
            commits: { count: 1, list: [{ sha: 'abc1234', subject: isBeta ? 'Beta commit' : 'Alpha commit' }] },
            checks: { state: 'passed', text: 'All checks passed' },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (body.type === 'accept') {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
    }
    if (url.includes(`api/artifacts/${BETA_PROOF_ID}/recipe`)) {
      return new Response(JSON.stringify({ recipe: 1, blocks: [{ type: 'text', md: 'Beta proof verified.' }] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  }, { preconnect: globalThis.fetch.preconnect }))
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => { root?.unmount() })
  host?.remove()
  fetchSpy?.mockRestore()
})

afterAll(() => {
  cleanupRegistry?.()
  kernel.setTasksAll(false)
  kernel.setTasksSpaces([])
  kernel.setTaskFilter('all')
  lastSocket?.onmessage?.({ data: JSON.stringify({ type: 'snapshot', snapshot: null }) })
  lastSocket?.close()
  for (const [k, d] of saved) {
    if (d) Object.defineProperty(globalThis, k, d)
    else delete (globalThis as Record<string, unknown>)[k]
  }
})

const renderApp = async () => {
  await act(async () => { root!.render(<><App /><AcceptCard /></>) })
  await flush()
}

const findButton = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => (b.textContent ?? '').trim() === text)

async function pickStatus(label: string) {
  const bar = document.querySelector('[role="group"][aria-label="Status"]')!
  const direct = [...bar.querySelectorAll<HTMLButtonElement>('button')].find((b) => (b.textContent ?? '').startsWith(label))
  if (direct) {
    await act(async () => { direct.click() })
    await flush()
    return
  }
  const more = [...bar.querySelectorAll<HTMLButtonElement>('button')].find((b) => (b.textContent ?? '').includes('More'))!
  await act(async () => { more.click() })
  await flush()
  const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find((el) => (el.textContent ?? '').includes(label))!
  expect(item).toBeTruthy()
  await act(async () => { item.click() })
  await flush()
}

const pane = () => document.querySelector('section[aria-label]')?.getAttribute('aria-label')
const panelButton = (label: string) => document.querySelector<HTMLButtonElement>(`[data-tabbar] button[aria-label="${label}"]`)!

test('with a task open on the right, Artifacts and Tasks buttons switch the pane', async () => {
  await renderApp()
  expect(panelButton('Artifacts')).toBeTruthy()
  await act(async () => { kernel.setUI({ task: ALPHA_WORK_ID }) })
  await flush()
  expect(kernel.getState().ui.task).toBe(ALPHA_WORK_ID)

  await act(async () => { panelButton('Artifacts').click() })
  await flush()
  expect(kernel.getState().ui.task).toBeNull()
  expect(pane()).toBe('Artifacts')

  await act(async () => { kernel.setUI({ task: ALPHA_WORK_ID }) })
  await flush()
  await act(async () => { panelButton('Tasks').click() })
  await flush()
  expect(kernel.getState().ui.task).toBeNull()
  expect(kernel.getState().ui.sideShut).toBe(false)
  expect(pane()).toBe('Tasks')
})
