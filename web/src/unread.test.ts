import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { Window } from 'happy-dom'

const w = new Window({ url: 'http://localhost/' })
for (const k of ['localStorage', 'sessionStorage', 'document', 'location', 'history', 'navigator', 'addEventListener', 'removeEventListener', 'innerWidth', 'innerHeight', 'matchMedia'] as const)
  Object.defineProperty(globalThis, k, { value: (w as never)[k], configurable: true, writable: true })
const { markRead, forgetAsked } = await import('./unread.ts')

const snap = (read = 0) => ({ last: { c1: 100 }, read: { c1: read } }) as never
let calls: string[] = []
let ok = true
let fetchSpy: ReturnType<typeof spyOn>
beforeEach(() => {
  calls = []
  ok = true
  forgetAsked()
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (_u: unknown, init: RequestInit) => {
    calls.push(String(init.body))
    return ok ? new Response('{}') : new Response('nope', { status: 500 })
  }) as never)
})
afterEach(() => fetchSpy.mockRestore())

test('an unread chat is marked read once while the mark is out', async () => {
  markRead(snap(), ['c1'])
  markRead(snap(), ['c1'])
  await Promise.resolve()
  expect(calls).toEqual([JSON.stringify({ type: 'read', chats: { c1: 100 } })])
})

test('a mark that failed is sent again, so the space does not stay bold', async () => {
  ok = false
  markRead(snap(), ['c1'])
  await new Promise((r) => setTimeout(r, 10))
  ok = true
  markRead(snap(), ['c1'])
  await new Promise((r) => setTimeout(r, 10))
  expect(calls.length).toBe(2)
})

test('a chat already read sends nothing', () => {
  markRead(snap(100), ['c1'])
  expect(calls).toEqual([])
})
