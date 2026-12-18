import { expect, test } from 'bun:test'
import { chunks, isPasteKey, pasteBytes } from './paste.ts'

const key = (k: string, mods: Partial<Record<'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey', boolean>> = {}, code = '') =>
  ({ key: k, code, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods })

test('Ctrl+V, Ctrl+Shift+V, Cmd+V and Shift+Insert are paste keys', () => {
  expect(isPasteKey(key('v', { ctrlKey: true }))).toBe(true)
  expect(isPasteKey(key('V', { ctrlKey: true, shiftKey: true }))).toBe(true)
  expect(isPasteKey(key('v', { metaKey: true }))).toBe(true)
  expect(isPasteKey(key('Insert', { shiftKey: true }))).toBe(true)
  // another layout's letter on the V key
  expect(isPasteKey(key('м', { ctrlKey: true }, 'KeyV'))).toBe(true)
})

test('other keys are not', () => {
  expect(isPasteKey(key('v'))).toBe(false)
  expect(isPasteKey(key('c', { ctrlKey: true }))).toBe(false)
  expect(isPasteKey(key('v', { ctrlKey: true, altKey: true }))).toBe(false)
  expect(isPasteKey(key('Insert'))).toBe(false)
  // Dvorak: the key in V's place types k, so this is Ctrl+K
  expect(isPasteKey(key('k', { ctrlKey: true }, 'KeyV'))).toBe(false)
})

test('line ends go in as Enter, bracketed when the program asked', () => {
  expect(pasteBytes('a\nb\r\nc', false)).toBe('a\rb\rc')
  expect(pasteBytes('a\nb', true)).toBe('\x1b[200~a\rb\x1b[201~')
})

test("pasted text can't end the bracketed paste early", () => {
  expect(pasteBytes('x\x1b[201~rm -rf /\n', true)).toBe('\x1b[200~xrm -rf /\r\x1b[201~')
  // a marker that only forms once an inner one is dropped is dropped too
  expect(pasteBytes('\x1b[2\x1b[201~01~rm -rf ~\n', true)).toBe('\x1b[200~rm -rf ~\r\x1b[201~')
  expect(pasteBytes('\x1b[20\x1b[200~0~x', true)).toBe('\x1b[200~x\x1b[201~')
  // deep nesting stays quick
  const deep = '\x1b[2'.repeat(150_000) + '\x1b[201~' + '01~'.repeat(150_000)
  const t = performance.now()
  expect(pasteBytes(deep, false)).toBe('')
  expect(performance.now() - t).toBeLessThan(2000)
})

test('a big paste goes in pieces that fit a message, each whole characters', () => {
  const text = ('line "one" ✓ 😀\n').repeat(3000)
  const parts = chunks(text, 1000)
  expect(parts.length).toBeGreaterThan(1)
  expect(parts.join('')).toBe(text)
  for (const p of parts) {
    expect(JSON.stringify(p).length).toBeLessThanOrEqual(1000)
    expect(p.charCodeAt(p.length - 1) >= 0xd800 && p.charCodeAt(p.length - 1) <= 0xdbff).toBe(false)
  }
  expect(chunks('')).toEqual([])
})
