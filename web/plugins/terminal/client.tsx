// Terminal: an agent's live herdr terminal. A task's is an item of its side panel (a tab beside its chat on a desktop,
// a sheet from the task header's ⋯ on a phone); a coordinator's flips its chat, from the Terminal row of its top-right
// menu. Ctrl+` opens either on a desktop. Every key goes in, Esc too: in a coordinator's while it shows, in a task's
// while its screen has the focus (a click puts it there); Ctrl+` goes back to the chat. A phone gets a key row.
// Ctrl+V, Ctrl+Shift+V, Cmd+V and a right-click's Paste paste through the browser's paste event (plain http too); a
// phone has a Paste key.
import clsx from 'clsx'
import { useEffect, useMemo, useRef, useState, type HTMLAttributes } from 'react'
import type { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { act, agentChat, definePlugin, getState, openItem, placeOf, setUI, terminalShown, useStore, useUI } from '@client/kernel.ts'
import { CTRL, ic, MenuItem, MenuSeparator, MenuSetting, ModelIcon, shortcut, Small, Tab, Tabs, TermIcon } from '@client/ui.tsx'
import type { Place, TermScreen } from '@shared/types.ts'
import { connectTerminal, streamInput, streamPaste } from './stream.ts'
import { isPasteKey, pasteBytes } from './paste.ts'
import { colsOf, fitFont, foldShown, frame, LINE, MAX, MIN, PAD, ZOOM } from './screen.ts'

const KEYMAP: Record<string, string> = {
  Enter: 'enter',
  Escape: 'esc',
  Tab: 'tab',
  Backspace: 'backspace',
  Delete: 'delete',
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  Home: 'home',
  End: 'end',
  PageUp: 'pageup',
  PageDown: 'pagedown',
}

/** a browser key event as herdr's key name, or text to type */
export function toKey(e: KeyboardEvent): { keys?: string[]; text?: string } | null {
  if (KEYMAP[e.key]) return { keys: [(e.shiftKey && e.key === 'Tab' ? 'shift+' : '') + KEYMAP[e.key]] }
  if (e.ctrlKey && e.key.length === 1) return { keys: [`ctrl+${e.key.toLowerCase()}`] }
  if (e.altKey && e.key.length === 1) return { keys: [`alt+${e.key.toLowerCase()}`] }
  if (e.key.length === 1 && !e.metaKey) return { text: e.key }
  return null
}

function terminalInput(chat: string, message: Parameters<typeof streamInput>[1]) {
  if (getState().snap?.terminalTransport === 'core') streamInput(chat, message)
  else act({ ...message, chat })
}

function terminalPaste(chat: string, text: string) {
  if (getState().snap?.terminalTransport === 'core') streamPaste(chat, text)
  else if (text) act({ type: 'text', text: pasteBytes(text, false), chat })
}

/** A paste key leaves the browser to paste, into the terminal's own input box: a page with no editable focus gets
 *  no paste event in some browsers (Safari). */
function catchPaste(chat: string) {
  const box = document.querySelector<HTMLTextAreaElement>(`[data-term-chat="${CSS.escape(chat)}"] .xterm-helper-textarea`)
  if (box && document.activeElement !== box) box.focus()
}

/** the task terminal's screen in the side panel: focused, every key goes into it */
const SCREEN = '[data-term-screen]'

/** one cell's width per px of font size, for the monospace font */
let cellRatio = 0
function cellOf(family: string) {
  if (cellRatio) return cellRatio
  const c = document.createElement('canvas').getContext('2d')
  if (!c) return 0.6
  c.font = `100px ${family}`
  return (cellRatio = c.measureText('M'.repeat(20)).width / 2000 || 0.6)
}

const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim()

/** The CLI's screen drawn by a real terminal (xterm.js), read only, at the pane's own columns: nothing wraps. The view
 *  fits the terminal, never the other way round: the agent draws for its own size whoever watches, so opening or
 *  resizing a view disturbs nobody. The font scales so the width fits; too small, it stops at MIN and the screen pans
 *  sideways. A pinch (or Ctrl and the wheel) zooms. */
function Screen({ screen, stream, chat, editable, className, ...p }: { screen: TermScreen | undefined; stream?: string; chat: string; editable: boolean } & HTMLAttributes<HTMLDivElement>) {
  const box = useRef<HTMLDivElement>(null)
  const host = useRef<HTMLDivElement>(null)
  const [term, setTerm] = useState<Terminal | null>(null)
  const [width, setWidth] = useState(0)
  const [zoom, setZoom] = useState<number | null>(null)
  /** following the newest line: scrolled to the bottom (and kept there as lines come in) */
  const stuck = useRef(true)
  const [streamStatus, setStreamStatus] = useState('Reading the terminal…')
  /** the live terminal's own columns, as the server says them */
  const [streamCols, setStreamCols] = useState<number | null>(null)
  const cols = stream ? streamCols ?? 80 : screen ? colsOf(screen) : 80
  const family = useMemo(() => css('--font-mono') || 'monospace', [])
  const whole = width ? fitFont(width, cols, cellOf(family)) : MAX
  const font = zoom ?? Math.min(MAX, Math.max(MIN, whole))
  // the font a pinch started from, and the fingers' distance then
  const pinch = useRef<{ d: number; font: number } | null>(null)
  // the pinch handlers read the size now, and zoom from the whole width up to ZOOM
  const fontRef = useRef(font)
  fontRef.current = font
  const low = useRef(MIN)
  low.current = Math.min(MIN, whole)
  const zoomTo = (f: number) => setZoom(Math.round(Math.min(ZOOM, Math.max(low.current, f)) * 4) / 4)

  useEffect(() => {
    let gone = false
    let made: Terminal | null = null
    Promise.all([import('@xterm/xterm'), import('@xterm/addon-unicode11')]).then(([{ Terminal }, { Unicode11Addon }]) => {
      if (gone || !host.current) return
      const ansi = ['0', '1', '2', '3', '4', '5', '6', '7'].map((n) => css(`--ansi-${n}`))
      const bright = ['0', '1', '2', '3', '4', '5', '6', '7'].map((n) => css(`--ansi-${n}b`))
      const [black, red, green, yellow, blue, magenta, cyan, white] = ansi
      const [brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite] = bright
      made = new Terminal({
        cols: 80,
        rows: stream ? 24 : 1,
        scrollback: stream ? 2000 : 0,
        disableStdin: true,
        cursorBlink: false,
        fontFamily: family,
        fontSize: MAX,
        lineHeight: LINE,
        allowProposedApi: true,
        theme: {
          background: css('--term'),
          foreground: css('--term-fg'),
          selectionBackground: 'rgb(255 255 255 / 0.25)',
          black, red, green, yellow, blue, magenta, cyan, white,
          brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite,
        },
      })
      made.loadAddon(new Unicode11Addon())
      made.unicode.activeVersion = '11'
      // keys go to herdr by Shepherdr's own handler; the terminal only draws
      made.attachCustomKeyEventHandler(() => false)
      // and the wheel scrolls (or, with Ctrl, zooms) the box around it: left to xterm, it would turn into arrow keys
      made.attachCustomWheelEventHandler(() => false)
      made.open(host.current)
      if (made.textarea) made.textarea.tabIndex = -1
      setTerm(made)
    })
    return () => {
      gone = true
      made?.dispose()
    }
  }, [family, stream])

  // its own input box takes pastes on a desktop (a right-click moves it under the pointer, so the menu has Paste);
  // never the keyboard on a phone, which types through the key row's box
  useEffect(() => {
    const ta = term?.textarea, el = box.current
    if (!ta || !el) return
    ta.readOnly = !editable
    if (!editable) return
    // xterm moves its box under a right-click on its rows; on the blank screen below them this does, fixed to the
    // pointer since the rows' frame clips it
    const back = () => {
      if (ta.style.position === 'fixed') Object.assign(ta.style, { position: '', left: '', top: '', width: '', height: '', zIndex: '' })
    }
    const under = (e: MouseEvent) => {
      if (e.type === 'mousedown' && e.button !== 2) return
      if (term.element?.contains(e.target as Node)) return back()
      Object.assign(ta.style, { position: 'fixed', left: `${e.clientX - 10}px`, top: `${e.clientY - 10}px`, width: '20px', height: '20px', zIndex: '1000' })
      ta.focus()
    }
    el.addEventListener('mousedown', under, true)
    el.addEventListener('contextmenu', under, true)
    ta.addEventListener('blur', back)
    return () => {
      el.removeEventListener('mousedown', under, true)
      el.removeEventListener('contextmenu', under, true)
      ta.removeEventListener('blur', back)
      back()
    }
  }, [term, editable])

  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setWidth(el.clientWidth))
    ro.observe(el)
    const onScroll = () => (stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 4)
    el.addEventListener('scroll', onScroll, { passive: true })
    // two fingers zoom; the page itself never does
    const dist = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY)
    const start = (e: TouchEvent) => {
      if (e.touches.length === 2) pinch.current = { d: dist(e.touches), font: fontRef.current }
    }
    const move = (e: TouchEvent) => {
      if (e.touches.length !== 2 || !pinch.current) return
      e.preventDefault()
      zoomTo(pinch.current.font * (dist(e.touches) / pinch.current.d))
    }
    const end = (e: TouchEvent) => {
      if (e.touches.length < 2) pinch.current = null
    }
    // a trackpad's pinch comes as Ctrl and the wheel
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return
      e.preventDefault()
      zoomTo(fontRef.current * Math.exp(-e.deltaY / 100))
    }
    el.addEventListener('touchstart', start, { passive: true })
    el.addEventListener('touchmove', move, { passive: false })
    el.addEventListener('touchend', end, { passive: true })
    el.addEventListener('touchcancel', end, { passive: true })
    el.addEventListener('wheel', wheel, { passive: false })
    return () => {
      ro.disconnect()
      el.removeEventListener('scroll', onScroll)
      el.removeEventListener('touchstart', start)
      el.removeEventListener('touchmove', move)
      el.removeEventListener('touchend', end)
      el.removeEventListener('touchcancel', end)
      el.removeEventListener('wheel', wheel)
    }
  }, [])

  const bottom = () => {
    if (stuck.current && box.current) box.current.scrollTop = box.current.scrollHeight
  }
  /** a live terminal's blank rows fold away, its rows staying where it drew them, and the view follows its last line */
  const fit = (t: Terminal) => {
    const rows = t.element?.querySelectorAll<HTMLElement>('.xterm-rows > div'), drawn = t.element?.querySelector<HTMLElement>('.xterm-screen')
    if (host.current && rows?.length && drawn) host.current.style.height = `${(drawn.offsetHeight / t.rows) * foldShown(t, rows)}px`
    bottom()
  }
  useEffect(() => {
    if (!term) return
    term.options.fontSize = font
    requestAnimationFrame(() => (stream ? fit(term) : bottom()))
  }, [term, font, stream])
  useEffect(() => {
    if (!term || !screen || stream) return
    const { rows, data } = frame(screen.ansi)
    if (term.cols !== cols || term.rows !== rows) term.resize(cols, rows)
    term.write(data, () => requestAnimationFrame(bottom))
  }, [term, screen, cols, stream])

  useEffect(() => {
    if (!term || !stream) return
    // every draw: new output, or the history scrolled to
    const drawn = term.onRender(() => fit(term))
    const connection = connectTerminal(stream, (bytes, done) => term.write(bytes, done), () => term.reset(), (cols, rows) => {
      // in turn with what was written before it: a first paint at this size comes next
      term.write('', () => { term.reset(); term.resize(cols, rows); setStreamCols(cols) })
    }, setStreamStatus, () => term.modes.bracketedPasteMode)
    return () => { drawn.dispose(); connection.close() }
  }, [term, stream])

  return (
    <div
      ref={box}
      {...p}
      data-cols={cols}
      data-font={font}
      data-term-chat={chat}
      onPasteCapture={(e) => {
        // ahead of xterm's own handler, which only types into a terminal that takes input
        e.preventDefault()
        e.stopPropagation()
        terminalPaste(chat, e.clipboardData.getData('text/plain'))
      }}
      className={clsx('term-screen min-h-0 flex-1 touch-pan-x touch-pan-y overflow-auto bg-term', className)}
      style={{ padding: PAD }}
    >
      <div ref={host} className="w-max overflow-hidden" />
      {stream ? (streamStatus ? <div className="text-[0.75rem] text-(--ansi-0b)">{streamStatus}</div> : null) : screen ? null : <div className="text-[0.75rem] text-(--ansi-0b) phone:text-[0.8125rem]">Reading the terminal…</div>}
    </div>
  )
}

function TerminalView({ chatKey, panel }: { chatKey: string; panel?: boolean }) {
  const ui = useUI()
  const screen = useStore((s) => s.terms[chatKey])
  const streaming = useStore((s) => s.snap?.terminalTransport === 'core')
  const input = useRef<HTMLTextAreaElement>(null)
  // on a desktop a task's terminal takes keys while its screen has the focus, a space's from anywhere (the keys
  // handler); a phone or tablet types through the hidden box
  const typed = panel && ui.device === 'desktop'
  const touch = ui.device !== 'desktop'
  const keys = (keys: string[]) => terminalInput(chatKey, { type: 'keys', keys })
  /** the phone's paste field, for a long-press Paste where the clipboard can't be read (plain http) */
  const [pasteField, setPasteField] = useState(false)
  const pasteKey = async () => {
    try {
      const text = await navigator.clipboard?.readText?.()
      if (text) return terminalPaste(chatKey, text)
    } catch {
      /* not allowed here: the field takes a long-press Paste */
    }
    setPasteField(true)
  }
  return (
    <>
      <Screen
        key={chatKey}
        screen={screen}
        stream={streaming ? chatKey : undefined}
        chat={chatKey}
        editable={!touch}
        role="log"
        aria-label="Terminal"
        tabIndex={typed ? 0 : undefined}
        data-term-screen={typed ? chatKey : undefined}
        onClick={(e) => (touch ? input.current?.focus() : typed && (e.currentTarget as HTMLElement).focus())}
        className={clsx(typed && 'cursor-text focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-line2')}
      />
      {touch ? (
        <>
          <textarea
            ref={input}
            name="terminal-input"
            aria-label="Type into the terminal"
            autoCapitalize="off"
            autoCorrect="off"
            className="pointer-events-none absolute size-px opacity-0"
            value=""
            // a keyboard's clipboard suggestion comes as typed text: with a line break it goes in as a paste. A lone
            // line break is Enter from a keyboard that sends no key code, so it stays typing.
            onChange={(e) => {
              const text = e.target.value
              if (text.length > 1 && text.includes('\n')) terminalPaste(chatKey, text)
              else if (text) terminalInput(chatKey, { type: 'text', text })
            }}
            onPaste={(e) => {
              e.preventDefault()
              terminalPaste(chatKey, e.clipboardData.getData('text/plain'))
            }}
            onKeyDown={(e) => {
              if (isPasteKey(e.nativeEvent)) return
              // a tablet's keyboard: Ctrl keys go in as on a desktop (Alt alone, or AltGr's Ctrl+Alt, types its character)
              if (e.ctrlKey && !e.altKey) {
                const t = toKey(e.nativeEvent)
                if (t?.keys) {
                  e.preventDefault()
                  keys(t.keys)
                }
                return
              }
              const k = KEYMAP[e.key]
              if (k) {
                e.preventDefault()
                keys([k])
              }
            }}
          />
          {/* a bar of keys, as the browser's keyboard bar */}
          <div className="flex flex-wrap gap-1.5 border-t border-line px-3 py-2">
            {(
              [
                ['Esc', 'esc'],
                ['Tab', 'tab'],
                ['↑', 'up'],
                ['↓', 'down'],
                ['Ctrl-C', 'ctrl+c'],
                ['Enter', 'enter'],
              ] as const
            ).map(([l, k]) => (
              <button key={l} type="button" onClick={() => keys([k])} className="press-dim h-11 min-w-12 rounded-full bg-bubble px-3 text-[0.875rem] font-medium">
                {l}
              </button>
            ))}
            <button type="button" onClick={pasteKey} className="press-dim h-11 min-w-12 rounded-full bg-bubble px-3 text-[0.875rem] font-medium">
              Paste
            </button>
          </div>
          {pasteField ? (
            <div className="flex items-center gap-2 px-3 pb-2">
              <textarea
                name="terminal-paste"
                aria-label="Paste into the terminal"
                placeholder="Long-press here and pick Paste"
                autoCapitalize="off"
                autoCorrect="off"
                rows={1}
                value=""
                className="h-11 min-w-0 flex-1 resize-none rounded-xl border border-line bg-bg px-3 py-2.5 text-[0.875rem]"
                onPaste={(e) => {
                  e.preventDefault()
                  terminalPaste(chatKey, e.clipboardData.getData('text/plain'))
                  setPasteField(false)
                }}
                onChange={(e) => {
                  if (!e.target.value) return
                  terminalPaste(chatKey, e.target.value)
                  setPasteField(false)
                }}
              />
              <button type="button" onClick={() => setPasteField(false)} className="press-dim h-11 rounded-full px-3 text-[0.875rem] font-medium text-fg2">
                Cancel
              </button>
            </div>
          ) : null}
        </>
      ) : null}
      <Small className={clsx('truncate px-4 pb-3 text-fg3', touch ? 'pt-0.5' : 'pt-2')}>
        {touch ? 'Tap to type · pinch to zoom' : `${typed ? 'Click to type' : 'Keys go to the terminal'} · ${shortcut(CTRL, '`')} back to the chat`}
      </Small>
    </>
  )
}

/** A phone has no room for 3.0's tab bar: its ⋯ lists the space's tabs (the Coordinator's first, the shown one ticked),
 *  then Chat or Terminal, which a wider header shows as its own switch. Wider, the tab bar has the tabs. */
function PlaceTerm({ place }: { place: Place }) {
  const ui = useUI()
  const tabsShown = useStore((s) => s.snap?.look?.tabs !== false)
  if (ui.device !== 'phone') return null
  const other = !!ui.term?.startsWith('t:') && (place.tabs ?? []).some((t) => t.term === ui.term)
  const on = ui.term === place.chat
  const go = (term: string | null) => setUI({ term, arts: null, menu: false, plus: null, pick: null })
  const tabs = [{ term: null as string | null, name: place.assistantTab?.name ?? 'Coordinator', cli: place.assistantTab?.cli }, ...(place.tabs ?? [])]
  return (
    <>
      {/* Settings › Window › Show tabs off: the space's tabs aren't listed */}
      {tabsShown && tabs.length > 1
        ? tabs.map((t) => {
            const shown = t.term ? ui.term === t.term : !other
            return (
              <MenuItem key={t.term ?? 'assistant'} role="menuitemradio" aria-checked={shown} icon={t.cli ? <ModelIcon className={ic} /> : <TermIcon className={ic} />} hint={shown ? '✓' : undefined} onClick={() => go(t.term ?? (on ? place.chat : null))}>
                {t.name}
              </MenuItem>
            )
          })
        : null}
      {/* the shown tab's Chat | Terminal, as the same two choices (another tab's: Claude Code's and Codex's) */}
      {other ? (
        ['claude', 'codex', 'agy', 'opencode'].includes(place.tabs?.find((t) => t.term === ui.term)?.cli ?? '') ? (
          <MenuSetting name="Show" icon={<TermIcon className={ic} />} choices={(['chat', 'terminal'] as const).map((v) => ({
            label: v === 'chat' ? 'Chat' : 'Terminal', on: (ui.tabView?.[ui.term!] ?? 'terminal') === v,
            onClick: () => setUI((u) => ({ tabView: { ...u.tabView, [u.term!]: v }, menu: false })),
          }))} />
        ) : null
      ) : (
        <MenuSetting name="Show" icon={<TermIcon className={ic} />} choices={[
          { label: 'Chat', on: !on, onClick: () => go(null) },
          { label: 'Terminal', on, onClick: () => go(place.chat) },
        ]} />
      )}
      <MenuSeparator />
    </>
  )
}

/** 3.0's Chat | Terminal in the Coordinator's header (a desktop's or tablet's) */
function ChatOrTerminal({ place }: { place: Place }) {
  const device = useUI((u) => u.device)
  const term = useUI((u) => u.term === place.chat)
  const shown = useUI((u) => (u.term?.startsWith('t:') ? u.term : null))
  const view = useUI((u) => (shown ? u.tabView?.[shown] : undefined))
  if (device === 'phone') return null
  if (shown) {
    // another tab: Claude Code's and Codex's have it too (3.0's pane header: a chat reads their own session logs)
    const tab = place.tabs?.find((t) => t.term === shown)
    if (!tab || !['claude', 'codex', 'agy', 'opencode'].includes(tab.cli ?? '')) return null
    const chat = view === 'chat'
    const pick = (v: 'chat' | 'terminal') => setUI((ui) => ({ tabView: { ...ui.tabView, [shown]: v }, menu: false, pick: null }))
    return (
      <Tabs label="Chat or terminal" className="shrink-0">
        <Tab on={chat} onClick={() => pick('chat')}>Chat</Tab>
        <Tab on={!chat} onClick={() => pick('terminal')}>Terminal</Tab>
      </Tabs>
    )
  }
  const go = (t: boolean) => setUI({ term: t ? place.chat : null, arts: null, menu: false, plus: null, pick: null })
  return (
    <Tabs label="Chat or terminal" className="shrink-0">
      <Tab on={!term} onClick={() => go(false)}>Chat</Tab>
      <Tab on={term} title={shortcut(CTRL, '`')} onClick={() => go(true)}>Terminal</Tab>
    </Tabs>
  )
}

/** back to the task's chat from its terminal: its message box takes the focus */
function toChat(chat: string) {
  ;(document.activeElement as HTMLElement | null)?.blur()
  requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(`textarea[name=message][data-chat="${CSS.escape(chat)}"]`)?.focus())
}

export default definePlugin({
  name: 'terminal',
  setup(reg) {
    reg.placeMenu.push({ order: 60, View: PlaceTerm })
    reg.placeHeader.push({ order: 15, View: ChatOrTerminal })
    reg.taskPanel.push({ id: 'terminal', order: 10, label: 'Terminal', Icon: TermIcon, View: ({ chatKey }) => <TerminalView chatKey={chatKey} panel /> })
    reg.chatBody.push({ when: (ui, key) => ui.term === key, View: TerminalView })
    // Shepherdr 3: one of the space's other tabs, in place of its chat (t:<terminal>)
    reg.chatBody.push({ when: (ui) => !!ui.term?.startsWith('t:') && ui.tabView?.[ui.term] !== 'chat', View: ({ chatKey: _ }: { chatKey: string }) => <TerminalView chatKey={useUI((u) => u.term!)} /> })
    reg.keys.push({
      order: 0,
      handle: ({ e, ui, snap }) => {
        if (ui.device !== 'desktop') return false
        const task = agentChat(ui, snap)?.chat
        const focused = (e.target as HTMLElement | null)?.closest?.<HTMLElement>(SCREEN)?.dataset.termScreen
        if (e.ctrlKey && e.key === '`') {
          e.preventDefault()
          // a task's: its panel opens on the terminal, which takes the focus; pressed in it, back to the chat
          if (task && !ui.term) {
            if (focused) return toChat(task), true
            openItem('terminal')
            requestAnimationFrame(() => document.querySelector<HTMLElement>(SCREEN)?.focus())
            return true
          }
          const c = placeOf(snap, ui.place).chat
          setUI({ term: ui.term === c ? null : c, arts: null, kb: true })
          return true
        }
        if (focused && terminalShown(getState().ui, snap)) {
          if (isPasteKey(e)) return catchPaste(focused), true
          const k = toKey(e)
          if (!k) return true
          e.preventDefault()
          if (k.keys) terminalInput(focused, { type: 'keys', keys: k.keys })
          else if (k.text) terminalInput(focused, { type: 'text', text: k.text })
          return true
        }
        if (!ui.term) return false
        if (isPasteKey(e)) return catchPaste(ui.term), true
        const k = toKey(e)
        if (!k) return true
        e.preventDefault()
        if (k.keys) terminalInput(ui.term, { type: 'keys', keys: k.keys })
        else if (k.text) terminalInput(ui.term, { type: 'text', text: k.text })
        return true
      },
    })
  },
})
