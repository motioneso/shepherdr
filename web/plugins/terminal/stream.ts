import { chunks, MAX_PASTE, PASTE_END, pasteBytes } from './paste.ts'

/** Only mounted visible panels own a socket. Typed input is never buffered or replayed; a paste is sent in pieces,
 *  each once the one before is acknowledged, and what is left of it is dropped if the link goes. */
type Input = { type: 'keys'; keys: string[] } | { type: 'text'; text: string }
const inputs = new Map<string, { input: (message: Input) => void; paste: (text: string) => void }>()
export function streamInput(chat: string, message: Input) {
  inputs.get(chat)?.input(message)
}
export function streamPaste(chat: string, text: string) {
  inputs.get(chat)?.paste(text)
}
export function connectTerminal(chat: string, output: (bytes: Uint8Array, done: () => void) => void,
  reset: () => void, size: (cols: number, rows: number) => void, status: (text: string) => void,
  bracketed: () => boolean = () => false) {
  let disposed = false, socket: WebSocket | undefined, retry: ReturnType<typeof setTimeout> | undefined
  let attempt = 0, queued = 0, serial = 0, acknowledged = 0, painting = 0, uncertain = false
  /** the paste's pieces still to send */
  let pasting: string[] = []
  /** what closes the paste being sent, if it is cut short: the bracketed-paste end marker, or nothing */
  let closing = ''
  const open = () => socket?.readyState === WebSocket.OPEN
  const send = (message: object) => {
    if (!open()) { status('Reconnecting… Input was not sent.'); return }
    if (pasting.length) {
      const stop = (message as Input).type === 'keys' && (message as { keys: string[] }).keys.includes('ctrl+c')
      if (!stop) { status('Still pasting. Input was not sent.'); return }

      // Ctrl+C stops the paste: the rest is dropped, and a bracketed paste is closed first so the program sees the key
      pasting = []
      if (closing) socket!.send(JSON.stringify({ type: 'text', text: closing, id: ++serial }))
      socket!.send(JSON.stringify({ ...message, id: ++serial }))
      status('Paste stopped. Part of it was sent.')
      return
    }
    if (socket!.bufferedAmount > 64 * 1024 || serial - acknowledged >= 64) { status('Terminal is catching up. Input was not sent.'); return }
    socket!.send(JSON.stringify({ ...message, id: ++serial }))
  }
  const pump = () => {
    while (pasting.length && open() && serial - acknowledged < 4 && socket!.bufferedAmount <= 64 * 1024)
      socket!.send(JSON.stringify({ type: 'text', text: pasting.shift(), id: ++serial }))
  }
  const paste = (text: string) => {
    if (!text) return
    if (!open()) { status('Reconnecting… Paste was not sent.'); return }
    if (pasting.length) { status('Still pasting. Paste was not sent.'); return }
    if (text.length > MAX_PASTE) { status('Too much to paste at once (over 1 MB). Paste was not sent.'); return }
    if (serial - acknowledged >= 64) { status('Terminal is catching up. Paste was not sent.'); return }
    closing = bracketed() ? PASTE_END : ''
    pasting = chunks(pasteBytes(text, closing !== ''))
    pump()
  }
  const entry = { input: (message: Input) => send(message), paste }
  inputs.set(chat, entry)
  const connect = () => {
    if (disposed) return
    const url = new URL('api/terminal', location.href)
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'; url.search = ''; url.searchParams.set('chat', chat)
    const ws = socket = new WebSocket(url); ws.binaryType = 'arraybuffer'
    const generation = ++painting
    ws.onopen = () => { serial = 0; acknowledged = 0; queued = 0; reset(); status(uncertain ? 'Reconnected. Last input may have arrived; check before typing it again.' : ''); send({ type: 'open' }); attempt = 0 }
    ws.onmessage = event => {
      if (socket !== ws || disposed) return
      if (typeof event.data === 'string') {
        try {
          const said = JSON.parse(event.data)
          if (said.type === 'ack' && Number.isSafeInteger(said.id)) { acknowledged = Math.max(acknowledged, said.id); pump() }
          else if (said.type === 'size' && Number.isInteger(said.cols) && Number.isInteger(said.rows)) size(said.cols, said.rows)
        } catch { ws.close() }
      } else {
        const bytes = new Uint8Array(event.data)
        queued += bytes.length
        if (queued > 1024 * 1024) { ws.close(); return }
        output(bytes, () => { if (painting === generation) queued -= bytes.length })
      }
    }
    ws.onclose = () => {
      if (disposed || socket !== ws) return
      const cut = pasting.length > 0
      pasting = []
      uncertain ||= serial > acknowledged || cut
      status(cut ? 'Disconnected mid-paste. Part of it may have arrived; check before pasting again.' : uncertain ? 'Disconnected. Last input may have arrived; check before typing it again.' : 'Reconnecting…')
      retry = setTimeout(connect, Math.min(5000, 250 * 2 ** Math.min(attempt++, 5)))
    }
    ws.onerror = () => ws.close()
  }
  connect()
  return {
    close() { disposed = true; clearTimeout(retry); pasting = []; if (inputs.get(chat) === entry) inputs.delete(chat); socket?.close() },
  }
}
