import { expect, test } from 'bun:test'
import { Window } from 'happy-dom'

const w = new Window({ url: 'http://localhost/', width: 1280, height: 800 })
for (const k of ['window', 'localStorage', 'sessionStorage', 'document', 'location', 'history', 'navigator', 'addEventListener', 'removeEventListener', 'innerWidth', 'innerHeight', 'matchMedia'] as const)
  Object.defineProperty(globalThis, k, { value: k === 'window' ? w : (w as never)[k], configurable: true, writable: true })
const { shownItem } = await import('./kernel.ts')

// The task view's tab is the one keys go to: its Terminal tab takes typing on a desktop too.
const snap: any = { places: [], tasks: [{ id: 'T-1', agent: { chat: 't9' } }] }
const ui = (over: object): any => ({ device: 'desktop', task: 'T-1', sheet: null, settings: false, sidebars: { panelOpen: true, item: 'chat' }, ...over })

test("a task's open tab is the shown one on a desktop, whatever the side panel last held", () => {
  expect(shownItem(ui({ sheet: 'terminal' }), snap)).toBe('terminal')
  expect(shownItem(ui({ sheet: 'terminal', sidebars: { panelOpen: false, item: 'chat' } }), snap)).toBe('terminal')
})

test('with no tab chosen the open side panel item shows, and nothing without a task', () => {
  expect(shownItem(ui({}), snap)).toBe('chat')
  expect(shownItem(ui({ sidebars: { panelOpen: false, item: 'chat' } }), snap)).toBeNull()
  expect(shownItem(ui({ task: null, sheet: 'terminal' }), snap)).toBeNull()
})

test("another space opens on its Coordinator, not on a tab picked in the last space", async () => {
  const { setUI, getState, goPlace, goChat } = await import('./kernel.ts')
  setUI({ place: 'sp-a', term: 't:t1', task: null })
  goPlace('sp-a')
  expect(getState().ui.term).toBe('t:t1')
  goPlace('sp-b')
  expect(getState().ui.term).toBeNull()
  setUI({ term: 't:t2' })
  goChat('sp-a')
  expect(getState().ui.term).toBeNull()
})
