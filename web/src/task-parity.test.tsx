import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { Window } from 'happy-dom'
import { act, type FC } from 'react'
import type { Root } from 'react-dom/client'

// Render the web's task parity pieces (row menu, Description tab, Add task) over a real browser history stack.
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


const TODO = { id: 'p1:GENE-7', name: 'Second job', status: 'todo', place: 'p1', slot: { at: 2, of: 3 }, age: '', state: 'todo', on: 'server', created: '' }
const HELD = { ...TODO, id: 'p1:GENE-8', status: 'hold', slot: undefined }
const DONE = { ...TODO, id: 'p1:GENE-9', status: 'done', slot: undefined }
const SNAP = {
  name: 'Shepherdr', host: 'server', user: 'Ben', machines: [{ name: 'server', here: true, state: 'online' }],
  places: [{ id: 'p1', name: 'general', machine: 'server', store: { key: 's1', name: 'general' } }],
  sections: [], tasks: [TODO, HELD, DONE], artifacts: [], settings: [],
}

let posted: Record<string, unknown>[] = []
let notes = [{ at: 1_700_000_000_000, by: 'person', text: 'Comment: please add a test' }]
let root: Root
let createRoot: typeof import('react-dom/client').createRoot
let TaskActions: FC<{ task: never; close: () => void }>
let NotesView: FC<{ task: never }>
let AddTaskDialog: FC
let openAddTask: (p: string | null) => void
let restoreMocks: (() => void)[] = []

async function flush() { await act(async () => { await new Promise((r) => setTimeout(r, 20)) }) }

beforeAll(async () => {
  for (const [key, value] of Object.entries(globals)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  Object.defineProperty(browser.HTMLElement.prototype, 'animate', { value: () => ({ finished: Promise.resolve(), cancel() {} }), configurable: true })
  const http = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes('api/action')) {
      const body = JSON.parse(String(init?.body ?? '{}'))
      if (body.type === 'task-show') return Response.json({ title: 'Second job', prompt: 'Do the second job', state: 'todo', held: false, holdWhy: null, notes })
      posted.push(body)
      if (body.type === 'task-note') notes = [...notes, { at: 1_700_000_100_000, by: 'person', text: body.text }]
      return Response.json({ ok: true })
    }
    return Response.json({})
  }, { preconnect: globalThis.fetch.preconnect }))
  restoreMocks = [() => http.mockRestore()]
  const kernel = await import('@client/kernel.ts')
  kernel.connect()
  lastSocket?.onopen?.()
  lastSocket?.onmessage?.({ data: JSON.stringify({ type: 'snapshot', snapshot: SNAP }) })
  ;({ TaskActions } = (await import('@plugins/tasks/client.tsx')) as never)
  ;({ NotesView } = (await import('@plugins/tasks/notes.tsx')) as never)
  ;({ AddTaskDialog, openAddTask } = await import('@plugins/tasks/add.tsx'))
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
  document.body.innerHTML = '<div id="root"></div>'
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => { posted = []; await act(async () => { root.unmount() }) })

const labels = () => [...document.querySelectorAll('button, [role="menuitem"]')].map((x) => x.textContent?.trim())
const press = async (label: string) => {
  const b = [...document.querySelectorAll('button, [role="menuitem"]')].find((x) => x.textContent?.trim() === label) as HTMLElement
  expect(b).toBeTruthy()
  await act(async () => { b.click() })
  await flush()
}
async function type(el: Element, text: string) {
  const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!
  await act(async () => { set.call(el, text); el.dispatchEvent(new browser.Event('input', { bubbles: true }) as never) })
}

test('a To do row in the middle offers every Move, and Hold', async () => {
  await act(async () => { root.render(<TaskActions task={TODO as never} close={() => {}} />) })
  expect(labels()).toEqual(['Pin', 'Move to top', 'Move up', 'Move down', 'Move to bottom', 'Hold'])
  await press('Move up')
  expect(posted).toEqual([{ type: 'task-move', task: 'p1:GENE-7', to: 1 }])
  await press('Move to bottom')
  expect(posted.at(-1)).toEqual({ type: 'task-move', task: 'p1:GENE-7', to: 'last' })
  await press('Hold')
  expect(posted.at(-1)).toEqual({ type: 'task-hold', task: 'p1:GENE-7', on: true })
})

test('a held task offers Take off hold; a done one offers no hold', async () => {
  await act(async () => { root.render(<TaskActions task={HELD as never} close={() => {}} />) })
  expect(labels()).toEqual(['Pin', 'Take off hold'])
  await press('Take off hold')
  expect(posted).toEqual([{ type: 'task-hold', task: 'p1:GENE-8', on: false }])
  await act(async () => { root.render(<TaskActions task={DONE as never} close={() => {}} />) })
  expect(labels()).toEqual(['Pin'])
})

test('the Description tab shows the description and notes, saves an edit and adds a note', async () => {
  await act(async () => { root.render(<NotesView task={TODO as never} />) })
  await flush()
  const [desc, add] = [...document.querySelectorAll('textarea')]
  expect((desc as HTMLTextAreaElement).value).toBe('Do the second job')
  expect(document.body.textContent).toContain('Comment: please add a test')
  expect(document.body.textContent).toContain('person')
  expect(labels()).not.toContain('Save')
  await type(desc, 'Do the second job well')
  expect(document.body.textContent).toContain('Description (unsaved)')
  await press('Save')
  expect(posted).toEqual([{ type: 'task-edit', task: 'p1:GENE-7', text: 'Do the second job well' }])
  await type(add, 'waiting on infra')
  await press('Add note')
  expect(posted.at(-1)).toEqual({ type: 'task-note', task: 'p1:GENE-7', text: 'waiting on infra' })
  expect(document.body.textContent).toContain('waiting on infra')
})

test('Add task needs a title, then adds in the space shown and closes', async () => {
  await act(async () => { root.render(<AddTaskDialog />); openAddTask('p1') })
  await flush()
  expect([...document.querySelectorAll('button')].find((x) => x.textContent === 'Add task')?.hasAttribute('disabled')).toBe(true)
  await type(document.querySelector('input[aria-label="Title"]')!, 'Write the docs')
  await type(document.querySelector('textarea')!, 'For the web app')
  await press('Add task')
  expect(posted).toEqual([{ type: 'task-add', place: 'p1', title: 'Write the docs', prompt: 'For the web app' }])
  expect(document.querySelector('[role="alertdialog"]')).toBeNull()
})
