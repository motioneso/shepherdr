import { afterAll, afterEach, beforeAll, expect, mock, test } from 'bun:test'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'

// A real tap on a rendered code block's button. The clipboard is a stand-in whose answer the test chooses, and the
// toast is read off the page.
const browser = new Window({ url: 'http://localhost/', width: 390, height: 844 })
const saved = new Map<string, PropertyDescriptor | undefined>()
const sent: string[] = []
let clipboardOk = true

class FakeWebSocket {
  static OPEN = 1
  readyState = 1
  send() {}
  close() {}
}

const globals: Record<string, unknown> = {
  window: browser,
  document: browser.document,
  navigator: { clipboard: { writeText: async (t: string) => { sent.push(t); if (!clipboardOk) throw new Error('refused') } } },
  isSecureContext: true,
  location: browser.location,
  history: browser.history,
  localStorage: browser.localStorage,
  WebSocket: FakeWebSocket,
  HTMLElement: browser.HTMLElement,
  Element: browser.Element,
  Node: browser.Node,
  NodeFilter: browser.NodeFilter,
  Event: browser.Event,
  innerWidth: 390,
  innerHeight: 844,
  addEventListener: browser.addEventListener.bind(browser),
  removeEventListener: browser.removeEventListener.bind(browser),
  dispatchEvent: browser.dispatchEvent.bind(browser),
  getComputedStyle: browser.getComputedStyle.bind(browser),
  getSelection: () => browser.getSelection(),
  matchMedia: browser.matchMedia.bind(browser),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
}

let Markdown: typeof import('@plugins/chat/markdown.tsx').Markdown
let fenced: typeof import('@plugins/chat/markdown.tsx').fenced
let realPurify: unknown

beforeAll(async () => {
  for (const [key, value] of Object.entries(globals)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  // happy-dom's parser makes DOMPurify drop every <pre>, so the sanitizer is a plain parse here (it is not under test)
  realPurify = await import('dompurify')
  mock.module('dompurify', () => ({
    default: {
      addHook: () => {},
      sanitize: (html: string) => { const d = document.createElement('div'); d.innerHTML = html; return d },
    },
  }))
  ;({ Markdown, fenced } = await import('@plugins/chat/markdown.tsx'))
})

afterEach(() => { sent.length = 0; document.body.innerHTML = '' })

afterAll(() => {
  // mock.module outlasts this file
  mock.module('dompurify', () => realPurify as object)
  for (const [key, was] of saved) {
    if (was) Object.defineProperty(globalThis, key, was)
    else delete (globalThis as Record<string, unknown>)[key]
  }
})

async function tap(text: string, ok: boolean) {
  clipboardOk = ok
  const host = document.createElement('div')
  document.body.append(host)
  await act(async () => { createRoot(host).render(<Markdown text={text} />) })
  const btn = host.querySelector('.code button[data-copy]') as HTMLElement
  await act(async () => { btn.dispatchEvent(new browser.MouseEvent('click', { bubbles: true }) as unknown as Event) })
  return btn
}

test('a code block copies exactly its text: no newline at the end, none of the sentence around it', async () => {
  const btn = await tap('Run this:\n\n```bash\nsudo systemctl restart foo\n```\n\nthen wait.', true)
  expect(sent).toEqual(['sudo systemctl restart foo'])
  expect(btn.hasAttribute('data-copied')).toBe(true)
})

test('a long command stays on one line, as written', async () => {
  const cmd = 'curl -fsSL https://example.test/install.sh | bash -s -- --flag-one --flag-two --flag-three --flag-four --root /some/long/path'
  await tap('```\n' + cmd + '\n```', true)
  expect(sent).toEqual([cmd])
})

test('a prompt mark in the text is copied as written, not added', async () => {
  await tap('```\n$ ls -la\n```', true)
  expect(sent).toEqual(['$ ls -la'])
})

test('a copy that fails shows as failed, never as copied', async () => {
  const btn = await tap('```\nls\n```', false)
  await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
  expect(btn.hasAttribute('data-failed')).toBe(true)
  expect(btn.hasAttribute('data-copied')).toBe(false)
  expect(btn.getAttribute('aria-label')).toBe("Couldn't copy")
})

test('fenced() survives backticks inside the text', async () => {
  const body = 'echo ```hi```'
  await tap(fenced(body), true)
  expect(sent).toEqual([body])
})

test('a web address inside a block is copied as written, never turned into a link', async () => {
  const cmd = 'curl -fsSL https://example.test/install.sh | bash'
  await tap('See https://example.test/docs.\n\n```bash\n' + cmd + '\n```', true)
  expect(sent).toEqual([cmd])
})
