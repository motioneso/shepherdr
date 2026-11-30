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
  const artifactsPlugin = (await import('../plugins/artifacts/client.tsx')).default
  const acceptMod = await import('./screens/Accept.tsx')
  AcceptCard = acceptMod.AcceptCard
  App = (await import('./App.tsx')).default
  const prevOverlays = kernel.registry.overlays.length
  const prevParts = kernel.registry.messageParts.length
  const prevFooter = kernel.registry.tasksFooter.length
  const prevViews = { ...kernel.registry.views }
  kernel.installPlugins([tasksPlugin, artifactsPlugin], ['tasks', 'artifacts'])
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
  kernel.setUI({ device: 'desktop', place: 'sp-alpha', side: 'tasks', task: null, viewer: null, archived: null })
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

test('All toggle switches between current space and all spaces, persists choice, and supports status + space filters in both modes', async () => {
  await renderApp()

  // Default: All is OFF -> only alpha-general tasks show, beta-general tasks are hidden
  const allBtn = findButton('All')!
  expect(allBtn).toBeTruthy()
  expect(allBtn.getAttribute('aria-pressed')).toBe('false')
  expect(document.body.textContent).toContain('Alpha ready task')
  expect(document.body.textContent).toContain('Alpha working task')
  expect(document.body.textContent).not.toContain('Beta ready task')
  expect(document.body.textContent).not.toContain('Beta working task')

  // Status filter works in single-space mode
  await pickStatus('Working')
  expect(document.body.textContent).toContain('Alpha working task')
  expect(document.body.textContent).not.toContain('Alpha ready task')
  expect(document.body.textContent).not.toContain('Beta working task')

  // Group by Space works in single-space mode too
  const allStatuses = findButton('All statuses')!
  await act(async () => { allStatuses.click() })
  await flush()
  const groupBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Group by"]')!
  await act(async () => { groupBtn.click() })
  await flush()
  const bySpace = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find((el) => (el.textContent ?? '').trim() === 'Space')!
  expect(bySpace).toBeTruthy()
  await act(async () => { bySpace.click() })
  await flush()
  expect(document.body.textContent).toContain('Alpha ready task')

  // Switch back to Group by Status
  await act(async () => { groupBtn.click() })
  await flush()
  const byStatus = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find((el) => (el.textContent ?? '').trim() === 'Status')!
  await act(async () => { byStatus.click() })
  await flush()

  // Toggle All ON -> tasks from both spaces show, choice is persisted in localStorage, and each task shows its space
  await act(async () => { findButton('All')!.click() })
  await flush()
  expect(findButton('All')!.getAttribute('aria-pressed')).toBe('true')
  expect(localStorage.getItem('shepherdr.tasksAllSpaces')).toBe('1')
  expect(document.body.textContent).toContain('Alpha ready task')
  expect(document.body.textContent).toContain('Beta ready task')
  expect(document.body.textContent).toContain('alpha-general')
  expect(document.body.textContent).toContain('beta-general')

  // By-space filter in All mode narrows to beta-general only
  const spacesBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Filter by space"]')!
  expect(spacesBtn).toBeTruthy()
  await act(async () => { spacesBtn.click() })
  await flush()
  const pickBeta = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"]')].find((el) => (el.textContent ?? '').includes('beta-general'))!
  expect(pickBeta).toBeTruthy()
  await act(async () => { pickBeta.click() })
  await flush()
  expect(document.body.textContent).toContain('Beta ready task')
  expect(document.body.textContent).toContain('Beta working task')
  expect(document.body.textContent).not.toContain('Alpha ready task')

  // Status filter also composes with space filter in All mode
  await pickStatus('Ready')
  expect(document.body.textContent).toContain('Beta ready task')
  expect(document.body.textContent).not.toContain('Beta working task')
  expect(document.body.textContent).not.toContain('Alpha ready task')
})

test('acting on another space task (colliding GENE-1) accepts and opens proof for that space only, never the current space', async () => {
  kernel.setTasksAll(true)
  await renderApp()

  // Both alpha-general:GENE-1 and beta-general:GENE-1 are visible in All mode
  const rows = [...document.querySelectorAll('li')]
  const betaRow = rows.find((li) => (li.textContent ?? '').includes('Beta ready task'))!
  expect(betaRow).toBeTruthy()
  expect(betaRow.textContent).toContain('GENE-1')
  expect(betaRow.textContent).toContain('beta-general')

  // Click Accept on Beta's GENE-1 (while current active space is sp-alpha)
  const betaAccept = [...betaRow.querySelectorAll<HTMLButtonElement>('button')].find((b) => (b.textContent ?? '').trim() === 'Accept')!
  expect(betaAccept).toBeTruthy()
  await act(async () => { betaAccept.click() })
  await flush(40)

  // Evidence fetched strictly for beta-general:GENE-1, never alpha-general:GENE-1
  const evCall = actionCalls.find((c) => c.type === 'evidence')
  expect(evCall).toEqual({ type: 'evidence', task: BETA_READY_ID })
  expect(document.body.textContent).toContain('Beta space summary')
  expect(document.body.textContent).not.toContain('Alpha space summary')

  // Full screen proof button (GENE-42) opens Beta's proof artifact over AcceptCard
  const fullBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => (b.textContent ?? '').includes('Full screen'))!
  expect(fullBtn).toBeTruthy()
  await act(async () => { fullBtn.click() })
  await flush(40)
  expect(document.body.textContent).toContain('Beta proof verified.')

  // Close viewer -> back to AcceptCard -> click Accept -> sends accept strictly for beta-general:GENE-1
  const viewerDialog = document.querySelector('[role="dialog"][aria-label*="Proof"]')!
  expect(viewerDialog).toBeTruthy()
  const closeBtn = viewerDialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!
  await act(async () => { closeBtn.click() })
  await flush()
  const dialog = document.querySelector('[role="alertdialog"]')!
  expect(dialog).toBeTruthy()
  const confirmAccept = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => (b.textContent ?? '').trim() === 'Accept')!
  await act(async () => { confirmAccept.click() })
  await flush()

  const acceptCall = actionCalls.find((c) => c.type === 'accept')
  expect(acceptCall).toEqual({ type: 'accept', task: BETA_READY_ID })
  expect(actionCalls.some((c) => c.task === ALPHA_READY_ID)).toBe(false)
})

test('groupTasks and listOf keep orphan tasks on another machine under that machine', async () => {
  const { groupTasks } = await import('./groups.ts')
  const multiSnap: any = {
    ...SNAP,
    machines: [
      { id: 'm:server', machine: 'server', name: 'This computer', ownName: 'This computer', here: true, status: 'idle' },
      { id: 'm:laptop', machine: 'laptop', name: 'Laptop', ownName: 'Laptop', here: false, status: 'idle' },
    ],
    tasks: [
      ...SNAP.tasks,
      { id: 'laptop:ORPH-1', name: 'Laptop orphan task', status: 'todo', place: '', listName: 'notes', age: '5m', state: 'todo', on: 'laptop', created: '' },
    ],
  }
  const byMachine = groupTasks(multiSnap.places, multiSnap.machines, multiSnap.tasks, 'machine', 0)
  const laptopGroup = byMachine.find((g) => g.label === 'Laptop')
  expect(laptopGroup).toBeTruthy()
  expect(laptopGroup!.tasks.map((t) => t.name)).toEqual(['Laptop orphan task'])

  // Even when only one machine has spaces, an orphan task on a second machine keeps level 0 (multi-machine)
  const view = kernel.listOf(multiSnap, ['sp-alpha', 'list:laptop|notes'])
  expect(view.level).toBe(0)
})
