import { afterAll, expect, test } from 'bun:test'
import { Window } from 'happy-dom'

const w = new Window({ url: 'http://localhost/', width: 1280, height: 800 })
const keys = ['window', 'localStorage', 'sessionStorage', 'document', 'location', 'history', 'navigator', 'addEventListener', 'removeEventListener', 'innerWidth', 'innerHeight', 'matchMedia'] as const
const saved = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
for (const k of keys) Object.defineProperty(globalThis, k, { value: k === 'window' ? w : (w as never)[k], configurable: true, writable: true })
const { terminalShown, setUI, getState, goPlace } = await import('./kernel.ts')

afterAll(async () => {
  for (const [k, d] of saved) d ? Object.defineProperty(globalThis, k, d) : Reflect.deleteProperty(globalThis, k)
  await w.happyDOM.close()
})

// Keys go to the terminal a person sees: a task's, in its task view's tab or in the side panel beside it.
const snap: any = { places: [], tasks: [{ id: 'T-1', agent: { chat: 't9', running: true } }] }
const ui = (over: object): any => ({ device: 'desktop', task: 'T-1', sheet: null, settings: null, sidebars: { panelOpen: false, item: 'chat' }, ...over })

test("a task's Terminal tab takes keys on a desktop, whatever the side panel last held", () => {
  expect(terminalShown(ui({ sheet: 'terminal' }), snap)).toBe(true)
  expect(terminalShown(ui({ sheet: 'terminal', sidebars: { panelOpen: true, item: 'files' } }), snap)).toBe(true)
})

test("the side panel's Terminal takes keys while the task view shows another tab", () => {
  expect(terminalShown(ui({ sheet: 'files', sidebars: { panelOpen: true, item: 'terminal' } }), snap)).toBe(true)
})

test('no terminal shown: none open, Settings over it, or no task', () => {
  expect(terminalShown(ui({}), snap)).toBe(false)
  expect(terminalShown(ui({ sheet: 'terminal', settings: 'all' }), snap)).toBe(false)
  expect(terminalShown(ui({ task: null, sheet: 'terminal' }), snap)).toBe(false)
  expect(terminalShown(ui({ sidebars: { panelOpen: false, item: 'terminal' } }), snap)).toBe(false)
  // its agent ended: the tab shows its chat again
  const ended: any = { places: [], tasks: [{ id: 'T-1', agent: { chat: 't9', running: false } }] }
  expect(terminalShown(ui({ sheet: 'terminal' }), ended)).toBe(false)
})

test('another space opens on its Coordinator, by any route, not on a tab picked in the last space', () => {
  setUI({ place: 'sp-a', term: 't:t1', task: null })
  goPlace('sp-a')
  expect(getState().ui.term).toBe('t:t1')
  goPlace('sp-b')
  expect(getState().ui.term).toBeNull()
  // a link sets the place directly
  setUI({ term: 't:t2' })
  setUI({ place: 'sp-a' })
  expect(getState().ui.term).toBeNull()
  // one that names its tab keeps it
  setUI({ place: 'sp-b', term: 't:t3' })
  expect(getState().ui.term).toBe('t:t3')
})

test("Back to another space opens on its Coordinator, not the last space's tab", async () => {
  // a step back the last test asked for lands, or gives up (600 ms), first
  await new Promise((r) => setTimeout(r, 700))
  // a space not stepped to before: a new history step, not a step back
  setUI({ place: 'sp-q', term: null, task: null })
  setUI({ term: 't:t4' })
  w.dispatchEvent(new w.PopStateEvent('popstate', { state: { shep: true, screen: { place: 'sp-z' } } }) as never)
  expect(getState().ui.place).toBe('sp-z')
  expect(getState().ui.term).toBeNull()
})
