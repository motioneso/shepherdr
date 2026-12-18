// Pasting into a live terminal: the browser's own paste event (clipboardData) carries the text, so it works on
// plain http too, where the async Clipboard API is missing.

/** the most a paste sends; more is refused, not cut short */
export const MAX_PASTE = 1024 * 1024

/** one input message's text, as JSON: the service closes the socket on a message over 32 KB */
const CHUNK = 16_000

const START = '\x1b[200~'
export const PASTE_END = '\x1b[201~'
const END = PASTE_END

/** Ctrl+V, Ctrl+Shift+V, Cmd+V or Shift+Insert: left to the browser, which then fires paste */
export function isPasteKey(e: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>) {
  if (e.altKey) return false
  if (e.key === 'Insert') return e.shiftKey && !e.ctrlKey && !e.metaKey

  // the V key by place only when it types no Latin letter (Cyrillic and the like); Dvorak's Ctrl+K stays Ctrl+K
  const v = e.key === 'v' || e.key === 'V' || (e.code === 'KeyV' && !/^[a-z]$/i.test(e.key))
  return v && (e.ctrlKey || e.metaKey)
}

/** The bytes a terminal gets for pasted text, as xterm.js sends them: line ends as Enter (\r), and wrapped in
 *  bracketed-paste markers when the program asked for them. Markers inside the text are dropped until none is left,
 *  so it can't end the paste early and have the rest run as typed. */
export function pasteBytes(text: string, bracketed: boolean) {
  // one pass: a marker is cut the moment the output ends in one, so none can form from the pieces around it
  const out: string[] = []
  for (const ch of text) {
    out.push(ch)
    if (ch === '~' && out.length >= START.length) {
      const tail = out.slice(-START.length).join('')
      if (tail === START || tail === END) out.length -= START.length
    }
  }
  const body = out.join('').replace(/\r?\n/g, '\r')
  return bracketed ? START + body + END : body
}

/** text in pieces whose JSON stays under the limit, never splitting a character */
export function chunks(text: string, limit = CHUNK): string[] {
  const out: string[] = []
  let piece = '', size = 2
  for (const ch of text) {
    const cost = JSON.stringify(ch).length - 2
    if (piece && size + cost > limit) {
      out.push(piece)
      piece = ''
      size = 2
    }
    piece += ch
    size += cost
  }
  if (piece) out.push(piece)
  return out
}
