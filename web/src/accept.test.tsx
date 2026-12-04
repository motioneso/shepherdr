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

const PROOF_ID = 'art-proof-42'
const TASK_ID = 'p1:GENE-42'

const SNAP = {
  name: 'Shepherdr',
  host: 'server',
  user: 'Ben',
  machines: [{ name: 'server', here: true, state: 'online' }],
  places: [{ id: 'p1', name: 'general', machine: 'server', store: { key: 's1', name: 'general' } }],
  sections: [],
  tasks: [{ id: TASK_ID, ref: 'GENE-42', place: 'p1', name: 'Open artifacts full screen', status: 'ready' }],
  artifacts: [{
    id: PROOF_ID,
    title: 'GENE-42: Open artifacts full screen · Proof',
    place: 'p1',
    store: 's1',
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

const EVIDENCE = {
  ref: 'GENE-42',
  title: 'Open artifacts full screen',
  state: 'ready',
  evidence: {
    summary: 'Added a full-screen button on proof artifacts.',
    commits: { count: 1, list: [{ sha: 'abc1234', subject: 'Full-screen proof viewer' }] },
    diff: { files: 2, added: 30, removed: 4, list: [{ path: 'mods/accept-card/main.js', added: 20, removed: 4 }] },
    checks: { state: 'passed', text: 'All checks passed' },
    proof: { id: PROOF_ID, title: 'GENE-42: Open artifacts full screen · Proof' },
  },
}

const RECIPE = {
  recipe: 1,
  blocks: [
    { type: 'text', md: 'Real proof content rendered by Recipe.' },
    { type: 'heading', level: 2, text: 'Not proven' },
    { type: 'list', items: ['Nothing skipped'] },
  ],
}

let evidenceNow: typeof EVIDENCE = EVIDENCE
// every action the card sent, in order
let posted: Record<string, unknown>[] = []
let root: Root
let createRoot: typeof import('react-dom/client').createRoot
let AcceptCard: FC
let openAccept: (task: string) => void
let Viewer: FC
let ArtifactList: FC<{ placeId: string }>
let getState: typeof import('@client/kernel.ts').getState
let setUI: typeof import('@client/kernel.ts').setUI
let cleanupRegistry: (() => void) | null = null
let restoreMocks: (() => void)[] = []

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
  Object.defineProperty(browser.HTMLElement.prototype, 'animate', {
    value: () => ({ finished: Promise.resolve(), cancel() {} }),
    configurable: true,
  })
  const http = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/api/artifacts/') || url.startsWith('api/artifacts/')) return Response.json(RECIPE)
    if (url.includes('api/action')) {
      const body = JSON.parse(String(init?.body ?? '{}'))
      if (body.type !== 'evidence') posted.push(body)
      if (body.type === 'evidence') return Response.json(evidenceNow)
      if (body.type === 'accept' || body.type === 'task-comment' || body.type === 'task-reject') return Response.json({ ok: true })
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

  const { default: artifactsPlugin } = await import('@plugins/artifacts/client.tsx')
  const { default: keyboardPlugin } = await import('@plugins/keyboard/client.tsx')
  const prevOverlays = kernel.registry.overlays.length
  const prevParts = kernel.registry.messageParts.length
  const prevKeys = kernel.registry.keys.length
  const prevArtsView = kernel.registry.views.artifacts
  const prevArtView = kernel.registry.views.artifact
  const prevSearchView = kernel.registry.views.search
  kernel.installPlugins([artifactsPlugin, keyboardPlugin], ['artifacts', 'keyboard'])
  Viewer = kernel.registry.overlays[prevOverlays]
  ArtifactList = kernel.registry.views.artifacts!
  // Register App.tsx's real useKeyboard bubble listener before Viewer mounts so Escape order matches production
  const onKey = (e: KeyboardEvent) => {
    const s = kernel.getState()
    if (!s.snap) return
    for (const k of kernel.registry.keys) if (k.handle({ e, ui: s.ui, snap: s.snap })) return
  }
  addEventListener('keydown', onKey)
  cleanupRegistry = () => {
    removeEventListener('keydown', onKey)
    kernel.registry.overlays.length = prevOverlays
    kernel.registry.messageParts.length = prevParts
    kernel.registry.keys.length = prevKeys
    kernel.registry.views.artifacts = prevArtsView
    kernel.registry.views.artifact = prevArtView
    kernel.registry.views.search = prevSearchView
  }
  const acceptMod = await import('./screens/Accept.tsx')
  AcceptCard = acceptMod.AcceptCard
  openAccept = acceptMod.openAccept
  ;({ createRoot } = await import('react-dom/client'))
})

afterAll(() => {
  cleanupRegistry?.()
  // Reset kernel snapshot to null so later test files (e.g. restart/client.test.tsx) see a clean store.
  lastSocket?.onmessage?.({ data: JSON.stringify({ type: 'snapshot', snapshot: null }) })
  lastSocket?.close()
  for (const fn of restoreMocks) fn()
  for (const [key, desc] of saved) {
    if (desc) Object.defineProperty(globalThis, key, desc)
    else delete (globalThis as Record<string, unknown>)[key]
  }
})

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>'
  root = createRoot(document.getElementById('root')!)
  setUI({ device: 'phone', place: 'p1', tab: 'tasks', viewer: null })
})

afterEach(async () => {
  evidenceNow = EVIDENCE
  posted = []
  await act(async () => {
    root.unmount()
  })
})

function AppHarness() {
  return (
    <>
      <AcceptCard />
      <Viewer />
    </>
  )
}

test('AcceptCard lists comments above Proof, Proof above Changes, then Checks', async () => {
  await act(async () => {
    root.render(<AppHarness />)
    openAccept(TASK_ID)
  })
  await flush()

  const heads = [...document.querySelectorAll('[role="alertdialog"] section h3')].map((h) => h.textContent ?? '')
  const at = (re: RegExp) => heads.findIndex((h) => re.test(h))
  expect(at(/comment|say|note/i)).toBeGreaterThanOrEqual(0)
  expect(at(/comment|say|note/i)).toBeLessThan(at(/proof/i))
  expect(at(/proof/i)).toBeGreaterThanOrEqual(0)
  expect(at(/proof/i)).toBeLessThan(at(/changes/i))
  expect(at(/changes/i)).toBeLessThan(at(/checks/i))
})

test('phone AcceptCard opens proof full screen via Recipe renderer; Close, Escape and phone Back preserve scroll and Accept', async () => {
  await act(async () => {
    root.render(<AppHarness />)
    openAccept(TASK_ID)
  })
  await flush()

  const proofBtn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Full screen'))
  expect(proofBtn).toBeTruthy()
  expect(proofBtn?.textContent).toContain('Open artifacts full screen · Proof')

  // Simulate user scrolling the Accept card body before opening proof
  const scroller = document.querySelector<HTMLElement>('[role="alertdialog"] .overflow-y-auto')!
  expect(scroller).toBeTruthy()
  scroller.scrollTop = 140

  // 1. Open full screen -> renders full-viewport dialog with real Recipe content and visible Close button
  await act(async () => { proofBtn!.click() })
  await flush()

  expect(getState().ui.viewer?.artifact).toBe(PROOF_ID)
  const viewerDialog = document.querySelector('[role="dialog"]')
  expect(viewerDialog).toBeTruthy()
  expect(viewerDialog?.className).toContain('fixed inset-0')
  expect(viewerDialog?.textContent).toContain('Real proof content rendered by Recipe.')

  // Close via visible Close button -> lands right back on AcceptCard, scrolled to 140, Accept enabled
  const closeBtn = viewerDialog!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!
  expect(closeBtn).toBeTruthy()
  await act(async () => { closeBtn.click() })
  await flush()

  expect(getState().ui.viewer).toBeNull()
  expect(document.querySelector('[role="alertdialog"]')).toBeTruthy()
  expect(scroller.scrollTop).toBe(140)
  const acceptBtn = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Accept')!
  expect(acceptBtn).toBeTruthy()
  expect(acceptBtn.disabled).toBe(false)

  // 2. Open again -> Escape closes Viewer only, preserving AcceptCard and scroll
  await act(async () => { proofBtn!.click() })
  await flush()
  expect(getState().ui.viewer?.artifact).toBe(PROOF_ID)

  await act(async () => {
    dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })
  await flush()

  expect(getState().ui.viewer).toBeNull()
  expect(document.querySelector('[role="alertdialog"]')).toBeTruthy()
  expect(scroller.scrollTop).toBe(140)

  // 3. Open again -> Phone back gesture (history.back -> popstate) closes Viewer only, preserving AcceptCard and scroll
  await act(async () => { proofBtn!.click() })
  await flush()
  expect(getState().ui.viewer?.artifact).toBe(PROOF_ID)

  await act(async () => { fakeHistory.back() })
  await flush()

  expect(getState().ui.viewer).toBeNull()
  expect(document.querySelector('[role="alertdialog"]')).toBeTruthy()
  expect(scroller.scrollTop).toBe(140)

  // 4. Second Escape closes AcceptCard itself
  await act(async () => {
    dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })
  await flush()
  expect(document.querySelector('[role="alertdialog"]')).toBeNull()
})

test('desktop AcceptCard proof viewer hides Open in sidebar and lets Mark up own Escape first', async () => {
  setUI({ device: 'desktop' })
  await act(async () => {
    root.render(<AppHarness />)
    openAccept(TASK_ID)
  })
  await flush()

  const proofBtn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Full screen'))
  expect(proofBtn).toBeTruthy()

  await act(async () => { proofBtn!.click() })
  await flush()

  const viewerDialog = document.querySelector('[role="dialog"]')!
  expect(viewerDialog).toBeTruthy()
  // Open in sidebar is hidden because AcceptCard covers the sidebar behind it
  expect(viewerDialog.querySelector('button[aria-label="Open in sidebar"]')).toBeNull()

  // Turn on Mark up -> Escape exits Mark up without keyboard or Viewer closing Viewer
  const markupBtn = viewerDialog.querySelector<HTMLButtonElement>('button[aria-label="Mark up"]')!
  expect(markupBtn).toBeTruthy()
  await act(async () => { markupBtn.click() })
  await flush()

  const noteBox = viewerDialog.querySelector<HTMLTextAreaElement>('textarea')!
  expect(noteBox).toBeTruthy()
  await act(async () => {
    noteBox.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })
  await flush()

  // Viewer is still open, Mark up closed
  expect(getState().ui.viewer?.artifact).toBe(PROOF_ID)
  expect(document.querySelector('[role="dialog"] textarea')).toBeNull()

  // Even if a lower layer (settings) is open behind AcceptCard + Viewer, Escape closes Viewer first
  setUI({ settings: { section: 0 } })
  await act(async () => {
    dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })
  await flush()
  expect(getState().ui.viewer).toBeNull()
  expect(getState().ui.settings).toEqual({ section: 0 })
  setUI({ settings: null })

  // Next Escape closes AcceptCard
  await act(async () => {
    dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })
  await flush()
  expect(document.querySelector('[role="alertdialog"]')).toBeNull()
})

test('Artifacts sidebar panel also exposes a Full screen button that opens the full-screen viewer', async () => {
  setUI({ device: 'desktop' })
  await act(async () => {
    root.render(
      <>
        <ArtifactList placeId="p1" />
        <Viewer />
      </>,
    )
  })
  await flush()

  // Click the artifact row in the list to open PanelArtifact
  const rowBtn = [...document.querySelectorAll<HTMLElement>('li, button, [role="button"]')].find((b) => b.textContent?.includes('Open artifacts full screen · Proof'))
  expect(rowBtn).toBeTruthy()
  await act(async () => { rowBtn!.click() })
  await flush()

  const fullBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Full screen"]')!
  expect(fullBtn).toBeTruthy()
  await act(async () => { fullBtn.click() })
  await flush()

  expect(getState().ui.viewer?.artifact).toBe(PROOF_ID)
  const viewerDialog = document.querySelector('[role="dialog"]')!
  expect(viewerDialog).toBeTruthy()
  // Not over AcceptCard, so Open in sidebar is available on desktop
  expect(viewerDialog.querySelector('button[aria-label="Open in sidebar"]')).toBeTruthy()
})

test('AcceptCard shows the proof TL;DR in place of the summary, unboxed, and the summary when the proof has none', async () => {
  evidenceNow = { ...EVIDENCE, evidence: { ...EVIDENCE.evidence, tldr: '**Done:** the button works.\n\n**Proven:** tests pass.' } as never }
  await act(async () => { root.render(<AppHarness />); openAccept(TASK_ID) })
  await flush()
  const box = document.querySelector('[data-testid="accept-tldr"]')
  expect(box).toBeTruthy()
  expect(box?.textContent).not.toContain('TL;DR')
  expect(box?.textContent).toContain('the button works.')
  expect(box?.textContent).toContain('tests pass.')
  expect(document.querySelector('[role="alertdialog"]')?.textContent).not.toContain('Added a full-screen button')
  await act(async () => { root.unmount() })

  evidenceNow = EVIDENCE
  document.body.innerHTML = '<div id="root"></div>'
  root = createRoot(document.getElementById('root')!)
  await act(async () => { root.render(<AppHarness />); openAccept(TASK_ID) })
  await flush()
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('Added a full-screen button')
  expect(document.querySelector('[data-testid="accept-tldr"]')).toBeNull()
})

// types into the card's comment box the way a keyboard does (React reads the native value setter)
async function typeComment(text: string) {
  const box = document.querySelector('textarea') as HTMLTextAreaElement
  const set = Object.getOwnPropertyDescriptor(browser.HTMLTextAreaElement.prototype, 'value')!.set!
  await act(async () => { set.call(box, text); box.dispatchEvent(new browser.Event('input', { bubbles: true }) as never) })
}
const press = async (label: string) => {
  const b = [...document.querySelectorAll('button')].find((x) => x.textContent?.trim() === label) as HTMLButtonElement
  expect(b).toBeTruthy()
  await act(async () => { b.click() })
  await flush()
}

test('AcceptCard sends a comment to the Coordinator, keeps the card open and clears the box', async () => {
  await act(async () => { root.render(<AppHarness />); openAccept(TASK_ID) })
  await flush()
  expect(document.body.textContent).toContain('Comment for Coordinator')
  // nothing typed yet: Send comment waits
  expect([...document.querySelectorAll('button')].find((x) => x.textContent === 'Send comment')?.hasAttribute('disabled')).toBe(true)
  await typeComment('  please add a test  ')
  await press('Send comment')
  expect(posted).toEqual([{ type: 'task-comment', task: TASK_ID, text: 'please add a test' }])
  expect(document.body.textContent).toContain('Sent to Coordinator.')
  expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe('')
  expect(document.querySelector('[role="alertdialog"]')).toBeTruthy()
})

test('AcceptCard Reject sends the typed reason and closes; Accept sends the comment with it', async () => {
  await act(async () => { root.render(<AppHarness />); openAccept(TASK_ID) })
  await flush()
  await typeComment('wrong colour')
  await press('Reject')
  expect(posted).toEqual([{ type: 'task-reject', task: TASK_ID, text: 'wrong colour' }])
  expect(document.querySelector('[role="alertdialog"]')).toBeNull()

  posted = []
  await act(async () => { openAccept(TASK_ID) })
  await flush()
  await typeComment('ship it')
  await press('Accept')
  expect(posted).toEqual([{ type: 'accept', task: TASK_ID, comment: 'ship it' }])
  expect(document.querySelector('[role="alertdialog"]')).toBeNull()
})

test('AcceptCard Accept with no comment sends none', async () => {
  await act(async () => { root.render(<AppHarness />); openAccept(TASK_ID) })
  await flush()
  await press('Accept')
  expect(posted).toEqual([{ type: 'accept', task: TASK_ID }])
})
