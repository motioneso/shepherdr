import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { Window } from 'happy-dom'
import { act } from 'react'
import type { Root } from 'react-dom/client'

// Verify 3 waiting question cards render with clickable answer buttons on both desktop and phone widths.
const browser = new Window({ url: 'http://localhost/?place=sp1', width: 1200, height: 800 })
const saved = new Map<string, PropertyDescriptor | undefined>()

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
let lastSocket: FakeWebSocket | null = null

class FakeRO {
  observe() {}
  disconnect() {}
}

const globals = {
  window: browser,
  document: browser.document,
  navigator: browser.navigator,
  location: browser.location,
  history: browser.history,
  localStorage: browser.localStorage,
  WebSocket: FakeWebSocket,
  ResizeObserver: FakeRO,
  IntersectionObserver: FakeRO,
  HTMLElement: browser.HTMLElement,
  HTMLIFrameElement: browser.HTMLIFrameElement,
  Element: browser.Element,
  Node: browser.Node,
  NodeFilter: browser.NodeFilter,
  Event: browser.Event,
  KeyboardEvent: browser.KeyboardEvent,
  PopStateEvent: browser.PopStateEvent,
  innerWidth: 1200,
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

const qCard = (id: string, title: string, opts: string[], at: number) => ({
  id: `ask:${id}`,
  who: 'agent' as const,
  at,
  question: {
    id,
    title,
    kind: 'Question' as const,
    to: 'p:sp1',
    other: true,
    choices: opts.map((label) => ({ label })),
  },
})

const SNAP = {
  name: 'Shepherdr', host: 'srv', user: 'Ben',
  machines: [{ id: 'm:srv', name: 'This computer', machine: 'srv', here: true, status: 'idle' }],
  places: [{ id: 'sp1', name: 'general', machine: 'srv', level: 0, status: 'idle', mode: 'regular', chat: 'p:sp1' }],
  sections: [], tasks: [], artifacts: [], settings: [],
  asks: {},
  needs: [
    { id: 't1.100.1', chat: 'p:sp1', place: 'sp1', at: 1700000100_000, question: qCard('t1.100.1', 'First waiting question?', ['Alpha', 'Beta'], 1700000100_000).question },
    { id: 't1.200.2', chat: 'p:sp1', place: 'sp1', at: 1700000200_000, question: qCard('t1.200.2', 'Second waiting question?', ['Gamma', 'Delta'], 1700000200_000).question },
    { id: 't1.300.3', chat: 'p:sp1', place: 'sp1', at: 1700000300_000, question: qCard('t1.300.3', 'Third waiting question?', ['One', 'Two'], 1700000300_000).question },
  ],
  last: {}, read: { '*': 0 }, off: [],
}

const CHAT = {
  key: 'p:sp1',
  cli: 'claude',
  top: true,
  messages: [
    { id: 'q0', who: 'agent' as const, at: 1700000050_000, text: 'Old answered question?', asked: 'parked' as const },
    qCard('t1.100.1', 'First waiting question?', ['Alpha', 'Beta'], 1700000100_000),
    qCard('t1.200.2', 'Second waiting question?', ['Gamma', 'Delta'], 1700000200_000),
    qCard('t1.300.3', 'Third waiting question?', ['One', 'Two'], 1700000300_000),
  ],
}

let root: Root
let createRoot: typeof import('react-dom/client').createRoot
let C: typeof import('@plugins/chat/client.tsx')
let N: typeof import('@plugins/needs/client.tsx')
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
  lastSocket?.onmessage?.({ data: JSON.stringify({ type: 'chat', key: 'p:sp1', chat: CHAT }) })
  C = await import('@plugins/chat/client.tsx')
  N = await import('@plugins/needs/client.tsx')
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
})

afterEach(async () => { await act(async () => { root.unmount() }) })

test('three waiting questions each render their own answerable card on desktop and phone, and answer independently', async () => {
  const cases = [
    { device: 'desktop' as const, cardIndex: 1, label: 'Delta', expected: { type: 'answer', chat: 'p:sp1', question: 't1.200.2', choice: 1 } },
    { device: 'phone' as const, cardIndex: 2, label: 'Two', expected: { type: 'answer', chat: 'p:sp1', question: 't1.300.3', choice: 1 } },
  ]
  for (const c of cases) {
    sent.length = 0
    setUI({ device: c.device, place: 'sp1', task: null })
    await act(async () => {
      root.render(
        <div>
          {CHAT.messages.filter((m) => 'question' in m && m.question).map((m: any) => (
            <C.QuestionCard key={m.id} q={m.question} chat={CHAT as never} msg={m.id} from="Claude" />
          ))}
        </div>,
      )
    })
    const cards = [...document.querySelectorAll('[data-card]')]
    expect(cards.length).toBe(3)
    expect(cards.map((el) => el.querySelector('[data-card-title]')?.textContent)).toEqual([
      'First waiting question?',
      'Second waiting question?',
      'Third waiting question?',
    ])
    const opt = [...cards[c.cardIndex].querySelectorAll<HTMLElement>('button, [role="button"]')].find((b) => b.textContent?.includes(c.label))!
    expect(opt).toBeTruthy()
    await act(async () => { opt.click() })
    await flush()
    expect(sent).toEqual([c.expected])
  }
})

test('NeedsList shows all three waiting questions as separate answerable cards', async () => {
  setUI({ device: 'phone', place: 'sp1', task: null })
  await act(async () => { root.render(<N.NeedsList />) })
  const needs = [...document.querySelectorAll('[data-need]')]
  expect(needs.length).toBe(3)
  expect(needs.map((el) => el.getAttribute('data-need'))).toEqual(['t1.100.1', 't1.200.2', 't1.300.3'])
  expect(document.querySelectorAll('[data-card]').length).toBe(3)
})

test('a drag-select on an option does not pick it, a tap does, and a `command` shows as a chip with a copy button', async () => {
  setUI({ device: 'desktop', place: 'sp1', task: null })
  const m: any = CHAT.messages.find((x: any) => 'question' in x && x.question)
  const q = { ...m.question, title: 'Run `herdr-secret set KEY` first?', choices: [{ label: 'Done', description: 'I ran `herdr-secret set KEY`' }, ...m.question.choices.slice(1)] }
  await act(async () => { root.render(<C.QuestionCard q={q} chat={CHAT as never} msg={m.id} from="Claude" />) })
  const chips = [...document.querySelectorAll('[data-chip]')]
  expect(chips.map((c) => c.textContent)).toEqual(['herdr-secret set KEY', 'herdr-secret set KEY'])
  expect(document.querySelector('[aria-label="Copy herdr-secret set KEY"]')).toBeTruthy()
  const opt = [...document.querySelectorAll('[role="button"]')].find((b) => b.textContent?.includes('Done')) as HTMLElement
  const real = window.getSelection
  sent.length = 0
  ;(window as any).getSelection = () => ({ toString: () => 'herdr-secret', anchorNode: opt.firstChild, focusNode: opt.lastChild })
  await act(async () => { opt.click() })
  await flush()
  expect(sent).toEqual([])
  ;(window as any).getSelection = () => ({ toString: () => '' })
  await act(async () => { opt.click() })
  await flush()
  expect(sent.length).toBe(1)
  ;(window as any).getSelection = real
})

test('a multi-select card takes several picks and sends them all (GENE-209)', async () => {
  setUI({ device: 'desktop', place: 'sp1', task: null })
  const m: any = CHAT.messages.find((x: any) => 'question' in x && x.question)
  const q = { ...m.question, title: 'Which ones?', multi: true, choices: [{ label: 'Red' }, { label: 'Green' }, { label: 'Blue' }] }
  await act(async () => { root.render(<C.QuestionCard q={q} chat={CHAT as never} msg={m.id} from="Claude" />) })
  const opt = (label: string) => [...document.querySelectorAll('[role="button"]')].find((b) => b.textContent === label) as HTMLElement
  const pressed = () => [...document.querySelectorAll('[role="button"][aria-pressed="true"]')].map((b) => b.textContent)
  sent.length = 0
  await act(async () => { opt('Red').click() })
  await act(async () => { opt('Blue').click() })
  expect(pressed()).toEqual(['Red', 'Blue'])
  expect(sent).toEqual([])
  const submit = [...document.querySelectorAll('button')].find((b) => /^(Submit|Send)$/.test(b.textContent ?? '')) as HTMLButtonElement
  expect(submit).toBeTruthy()
  await act(async () => { submit.click() })
  await flush()
  expect(sent.map((x) => x.choices)).toEqual([[0, 2]])
})

test('words selected elsewhere on the page do not block a pick (GENE-209)', async () => {
  setUI({ device: 'desktop', place: 'sp1', task: null })
  const m: any = CHAT.messages.find((x: any) => 'question' in x && x.question)
  const q = { ...m.question, title: 'Which ones?', multi: true, choices: [{ label: 'Red' }, { label: 'Green' }] }
  await act(async () => { root.render(<><p id="elsewhere">Some words in another message.</p><C.QuestionCard q={q} chat={CHAT as never} msg={m.id} from="Claude" /></>) })
  const opt = (label: string) => [...document.querySelectorAll('[role="button"]')].find((b) => b.textContent === label) as HTMLElement
  const pressed = () => [...document.querySelectorAll('[role="button"][aria-pressed="true"]')].map((b) => b.textContent)
  const words = document.getElementById('elsewhere')!.firstChild
  const real = window.getSelection
  // An option takes no selection (select-none), so a press on it leaves this one in place.
  ;(window as any).getSelection = () => ({ toString: () => 'Some words', anchorNode: words, focusNode: words })
  await act(async () => { opt('Red').click() })
  await act(async () => { opt('Green').click() })
  ;(window as any).getSelection = real
  expect(pressed()).toEqual(['Red', 'Green'])
})
