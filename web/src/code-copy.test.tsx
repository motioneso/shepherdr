import { afterEach, expect, mock, test } from 'bun:test'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'

// A real tap on a rendered code block's button, with the copy helper replaced so the clipboard result can be chosen.
const g = globalThis as Record<string, unknown>
const w = new Window({ url: 'http://localhost/' })
Object.assign(g, { window: w, document: w.document, HTMLElement: w.HTMLElement, Element: w.Element, NodeFilter: w.NodeFilter, getSelection: () => w.getSelection(), IS_REACT_ACT_ENVIRONMENT: true })

// the clipboard answer is the test's to choose; the toast is recorded, not drawn
let answer = true
const sent: string[] = []
const toasts: string[] = []
mock.module('@client/copy.ts', () => ({ copyText: async (t: string) => (sent.push(t), answer) }))
mock.module('@plugins/alerts/toasts.tsx', () => ({ toast: (t: { title: string }) => toasts.push(t.title) }))
// happy-dom's parser makes DOMPurify drop every <pre>, so the sanitizer is a plain parse here (it is not under test)
mock.module('dompurify', () => ({
  default: {
    addHook: () => {},
    sanitize: (html: string) => { const d = document.createElement('div'); d.innerHTML = html; return d },
  },
}))
const { Markdown, fenced } = await import('@plugins/chat/markdown.tsx')

afterEach(() => { sent.length = 0; toasts.length = 0; document.body.innerHTML = '' })

async function tap(text: string, ok: boolean) {
  answer = ok
  const host = document.createElement('div')
  document.body.append(host)
  await act(async () => { createRoot(host).render(<Markdown text={text} />) })
  const btn = host.querySelector('.code button[data-copy]') as HTMLElement
  await act(async () => { btn.dispatchEvent(new w.MouseEvent('click', { bubbles: true })) })
  return { sent: [...sent], btn, host }
}

test('a code block copies exactly its text: no newline at the end, none of the sentence around it', async () => {
  const { sent, btn } = await tap('Run this:\n\n```bash\nsudo systemctl restart foo\n```\n\nthen wait.', true)
  expect(sent).toEqual(['sudo systemctl restart foo'])
  expect(btn.hasAttribute('data-copied')).toBe(true)
})

test('a long command stays on one line, as written', async () => {
  const cmd = 'curl -fsSL https://example.test/install.sh | bash -s -- --flag-one --flag-two --flag-three --flag-four --root /some/long/path'
  const { sent } = await tap('```\n' + cmd + '\n```', true)
  expect(sent).toEqual([cmd])
})

test('a prompt mark in the text is copied as written, not added', async () => {
  const { sent } = await tap('```\n$ ls -la\n```', true)
  expect(sent).toEqual(['$ ls -la'])
})

test('a copy that fails shows as failed, never as copied', async () => {
  const { btn } = await tap('```\nls\n```', false)
  expect(btn.hasAttribute('data-failed')).toBe(true)
  expect(btn.hasAttribute('data-copied')).toBe(false)
  expect(btn.getAttribute('aria-label')).toBe("Couldn't copy")
  expect(toasts).toEqual(["Couldn't copy"])
})

test('fenced() survives backticks inside the text', async () => {
  const body = 'echo ```hi```'
  const { sent } = await tap(fenced(body), true)
  expect(sent).toEqual([body])
})
