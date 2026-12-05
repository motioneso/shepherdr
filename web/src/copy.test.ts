import { afterEach, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { copyText } from './copy.ts'

const g = globalThis as Record<string, unknown>
const keep = { HTMLElement: g.HTMLElement, document: g.document, navigator: g.navigator, isSecureContext: g.isSecureContext, getSelection: g.getSelection }
afterEach(() => Object.assign(g, keep))

function page(exec: (cmd: string) => boolean, clipboard?: { writeText: (t: string) => Promise<void> }, secure = false) {
  const w = new Window({ url: 'http://example.test/' })
  Object.assign(g, { HTMLElement: w.HTMLElement, document: w.document, isSecureContext: secure, getSelection: () => w.getSelection(), navigator: { clipboard } })
  ;(w.document as unknown as { execCommand: unknown }).execCommand = exec
}

test('a plain http page copies the old way and says so', async () => {
  let called = ''
  page((c) => ((called = c), true))
  expect(await copyText('hi')).toBe(true)
  expect(called).toBe('copy')
})

test('says false when the old way fails', async () => {
  page(() => false)
  expect(await copyText('hi')).toBe(false)
})

test('says false when it throws', async () => {
  page(() => { throw new Error('no') })
  expect(await copyText('hi')).toBe(false)
})

test('uses the clipboard on a secure page, and falls back if it is refused', async () => {
  let got = ''
  page(() => true, { writeText: async (t) => void (got = t) }, true)
  expect(await copyText('a')).toBe(true)
  expect(got).toBe('a')
  page(() => true, { writeText: () => Promise.reject(new Error('denied')) }, true)
  expect(await copyText('b')).toBe(true)
  page(() => false, { writeText: () => Promise.reject(new Error('denied')) }, true)
  expect(await copyText('c')).toBe(false)
})
