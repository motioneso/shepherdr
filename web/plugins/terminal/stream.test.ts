import { afterEach, beforeEach, expect, test } from 'bun:test'
import { connectTerminal, streamInput, streamPaste } from './stream.ts'

// A fake socket: records what the page sends; the test plays the service's acks.
class Socket {
  static OPEN = 1
  static last: Socket
  readyState = 0
  bufferedAmount = 0
  sent: any[] = []
  binaryType = ''
  onopen?: () => void
  onmessage?: (e: { data: unknown }) => void
  onclose?: () => void
  onerror?: () => void
  constructor() { Socket.last = this }
  send(data: string) { this.sent.push(JSON.parse(data)) }
  close() { this.readyState = 3; this.onclose?.() }
  open() { this.readyState = 1; this.onopen?.() }
  ack(id: number) { this.onmessage?.({ data: JSON.stringify({ type: 'ack', id }) }) }
}

const saved = new Map(['WebSocket', 'location'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
let said: string[]
let close: () => void
const connect = (bracketed: boolean) => {
  said = []
  close = connectTerminal('t:x', () => {}, () => {}, () => {}, (s) => said.push(s), () => bracketed).close
  Socket.last.open()
  Socket.last.ack(1)
  return Socket.last
}
const texts = (s: Socket) => s.sent.filter((m) => m.type === 'text')

beforeEach(() => {
  Object.assign(globalThis, { WebSocket: Socket, location: new URL('http://192.168.50.36:5198/') })
})
afterEach(() => {
  close?.()
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
})

test('a short paste goes in as one bracketed message when the program asked for it', () => {
  const s = connect(true)
  streamPaste('t:x', 'echo a\necho b\n')
  expect(texts(s).map((m) => m.text)).toEqual(['\x1b[200~echo a\recho b\r\x1b[201~'])
})

test('without the mode it goes in plain, line ends as Enter', () => {
  const s = connect(false)
  streamPaste('t:x', 'a\nb')
  expect(texts(s).map((m) => m.text)).toEqual(['a\rb'])
})

test('a big paste goes in pieces, each sent as the service takes the last, all in order', () => {
  const s = connect(true)
  const text = 'x'.repeat(100_000)
  streamPaste('t:x', text)
  // only a few at a time ride unacknowledged
  expect(texts(s).length).toBe(4)
  for (let i = 0; i < 20 && texts(s).length < 7; i++) s.ack(s.sent.at(-1).id)
  const all = texts(s)
  for (const m of all) expect(JSON.stringify(m).length).toBeLessThan(32_768)
  expect(all.map((m) => m.text).join('')).toBe('\x1b[200~' + text + '\x1b[201~')
})

test('typing while a paste is still going is refused, not mixed into it', () => {
  const s = connect(false)
  streamPaste('t:x', 'y'.repeat(100_000))
  streamInput('t:x', { type: 'text', text: 'z' })
  expect(s.sent.some((m) => m.text === 'z')).toBe(false)
  expect(said.at(-1)).toBe('Still pasting. Input was not sent.')
})

test('Ctrl+C stops a paste: the rest is dropped, the paste is closed, then the key goes in', () => {
  const s = connect(true)
  streamPaste('t:x', 'y'.repeat(100_000))
  streamInput('t:x', { type: 'keys', keys: ['ctrl+c'] })
  const tail = s.sent.slice(-2)
  expect(tail[0]).toMatchObject({ type: 'text', text: '\x1b[201~' })
  expect(tail[1]).toMatchObject({ type: 'keys', keys: ['ctrl+c'] })
  expect(said.at(-1)).toBe('Paste stopped. Part of it was sent.')
  const before = s.sent.length
  for (const m of s.sent) if (m.id) s.ack(m.id)
  expect(s.sent.length).toBe(before)
  streamInput('t:x', { type: 'text', text: 'z' })
  expect(s.sent.at(-1)).toMatchObject({ type: 'text', text: 'z' })
})

test('a link lost mid-paste drops the rest and says so', () => {
  const s = connect(true)
  streamPaste('t:x', 'y'.repeat(100_000))
  const before = texts(s).length
  s.close()
  expect(said.at(-1)).toContain('Disconnected mid-paste')
  s.ack(99)
  expect(texts(s).length).toBe(before)
})

test('more than 1 MB is refused whole', () => {
  const s = connect(false)
  streamPaste('t:x', 'y'.repeat(1024 * 1024 + 1))
  expect(texts(s)).toEqual([])
  expect(said.at(-1)).toContain('Too much to paste')
})
