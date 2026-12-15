// Inbox: cards agents post for the person (herdr-inbox — questions with options to pick, and
// answers to read). Lists open cards newest first, then a collapsible Done list (newest 30),
// matching the desktop Inbox panel (ben/mods/inbox). Replies go back into the posting agent's
// terminal as "Re: <task or title> - <reply>" before the card is marked done.
import clsx from 'clsx'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { act, definePlugin, goPlace, openTask, setUI, useSnap, useUI } from '@client/kernel.ts'
import { BackIcon, CheckIcon, Empty, FileIcon, Ghost, Head, InboxIcon, PhoneTop, Primary, RoundButton, TextBox, XIcon, field, ic } from '@client/ui.tsx'
import { Markdown } from '@plugins/chat/markdown.tsx'
import { DismissX } from '@plugins/chat/client.tsx'
import { toast } from '@plugins/alerts/toasts.tsx'
import { draggingFiles, dropped, pasted } from '@plugins/chat/paste.ts'
import { chatDestination, doneCards, openCards, type InboxCard } from '@shared/inbox.ts'

const KIND: Record<string, string> = { question: 'Question', answer: 'Answer' }

/** a file picked, pasted or dropped on a reply: it uploads at once (the same upload the chat uses) and goes as its path */
type Pending = { id: string; name: string; path?: string; url?: string; failed?: boolean }

function isPicture(name: string) {
  return /\.(png|jpe?g|gif|webp|avif|heic|heif|bmp|svg)$/i.test(name)
}

function ago(ms: number) {
  if (!ms) return ''
  const m = Math.floor((Date.now() - ms) / 60000)
  if (m < 1) return 'just now'
  return m < 60 ? `${m}m ago` : m < 1440 ? `${Math.floor(m / 60)}h ago` : `${Math.floor(m / 1440)}d ago`
}

/** Brief confirmation banner shown at the top of the list right after a reply or mark-read lands. */
type Notice = { id: number; title: string; detail?: string }
let notice: Notice | null = null
let noticeTimer: ReturnType<typeof setTimeout> | null = null
const noticeListeners = new Set<() => void>()
function showNotice(title: string, detail?: string) {
  if (noticeTimer) clearTimeout(noticeTimer)
  notice = { id: Date.now(), title, detail }
  noticeListeners.forEach((f) => f())
  noticeTimer = setTimeout(() => {
    notice = null
    noticeTimer = null
    noticeListeners.forEach((f) => f())
  }, 6000)
}
function clearNotice() {
  if (noticeTimer) clearTimeout(noticeTimer)
  noticeTimer = null
  notice = null
  noticeListeners.forEach((f) => f())
}
const useNotice = () =>
  useSyncExternalStore(
    (f) => {
      noticeListeners.add(f)
      return () => void noticeListeners.delete(f)
    },
    () => notice,
  )

/** Re-renders relative timestamps once a minute, as the desktop panel does. */
function useMinuteTick() {
  const [, setTick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 60_000)
    return () => clearInterval(t)
  }, [])
}

function errorWords(e: unknown) {
  if (e instanceof TypeError) return "That didn't go through: Bellwethr can't be reached."
  if (e instanceof Error && e.message) return e.message
  return "That didn't go through."
}

/** the x on an open row: marks the card done with no reply, and nothing is sent to the agent */
async function dismissRow(card: InboxCard) {
  try {
    const r = (await act({ type: 'inbox-dismiss', id: card.id, machine: card.machine ?? null })) as { ok?: boolean; error?: string }
    if (r?.ok === false) toast({ title: "Couldn't dismiss it", body: r.error ?? 'Try again.', level: 'alert' })
  } catch (e) {
    toast({ title: "Couldn't dismiss it", body: errorWords(e), level: 'alert' })
  }
}

function CardRow({ card, isDone, onOpen }: { card: InboxCard; isDone: boolean; onOpen: () => void }) {
  const kind = KIND[card.kind] ?? card.kind
  const when = ago(isDone ? card.answered_at : card.created)
  const opts = !isDone && card.options.length > 0 ? `${card.options.length} option${card.options.length === 1 ? '' : 's'}` : ''
  const meta = [card.task, card.machine, opts, isDone ? (card.reply ? 'Answered' : card.kind === 'answer' ? 'Read' : 'Dismissed') : '']
    .filter(Boolean)
    .join(' · ')
  return (
    <div className="group/card relative min-w-0">
    {isDone ? null : <DismissX onClick={() => void dismissRow(card)} label="Dismiss card" className="absolute top-2 right-2 z-10 phone:top-3 phone:right-2.5" />}
    <button
      type="button"
      data-inbox-card={card.id}
      data-inbox-state={isDone ? 'done' : 'open'}
      onClick={onOpen}
      className={clsx(
        'press flex min-h-12 w-full min-w-0 flex-col gap-1 rounded-row px-3 py-2.5 text-left transition-colors hover:bg-hover active:bg-hover phone:min-h-[60px] phone:px-3.5 phone:py-3',
        // room for the x, 8px clear of the time beside it
        !isDone && 'pr-10 phone:pr-11',
      )}
    >
      <div className="flex w-full min-w-0 items-baseline gap-2">
        <span
          className={clsx(
            'shrink-0 text-xs font-medium phone:text-[0.8125rem]',
            isDone ? 'text-fg3' : card.kind === 'question' ? 'text-accent' : 'text-fg2',
          )}
        >
          {kind}
        </span>
        <span
          className={clsx(
            'min-w-0 flex-1 font-medium break-words phone:line-clamp-2 desktop:truncate',
            isDone ? 'text-fg2' : 'text-fg',
          )}
        >
          {card.title}
        </span>
        {when ? <span className="shrink-0 text-xs text-fg3 tabular-nums phone:text-[0.8125rem]">{when}</span> : null}
      </div>
      {meta ? (
        <div className="flex min-w-0 items-center gap-1.5 text-xs text-fg3 phone:text-[0.8125rem]">
          {card.task ? <span className="shrink-0 font-mono">{card.task}</span> : null}
          {card.task && meta.length > card.task.length ? <span aria-hidden>·</span> : null}
          <span className="min-w-0 truncate">
            {[card.machine, opts, isDone ? (card.reply ? `You: ${card.reply}` : card.kind === 'answer' ? 'Read' : 'Dismissed') : '']
              .filter(Boolean)
              .join(' · ')}
          </span>
        </div>
      ) : null}
    </button>
    </div>
  )
}

export function InboxList() {
  const snap = useSnap()!
  const [showDone, setShowDone] = useState(false)
  const sent = useNotice()
  useMinuteTick()

  const cards = snap.inbox?.cards ?? []
  const down = snap.inbox?.down ?? []
  const open = openCards(cards)
  const done = doneCards(cards)

  const openCard = (c: InboxCard) => {
    clearNotice()
    setUI({ inboxCard: c.id })
  }

  return (
    <div data-inbox-list className="flex min-w-0 flex-col gap-1 p-2 phone:p-3">
      {sent ? (
        <div
          role="status"
          data-inbox-sent
          className="mb-1 flex items-center gap-2 rounded-xl border border-line bg-well py-2 pr-1.5 pl-3 text-[0.8125rem] text-ready-fg phone:py-1.5 phone:pr-1 phone:text-sm"
        >
          <CheckIcon className="size-4 shrink-0" />
          <div className="min-w-0 flex-1 break-words">
            <span className="font-medium">{sent.title}</span>
            {sent.detail ? <span className="text-fg2"> · {sent.detail}</span> : null}
          </div>
          <button
            type="button"
            aria-label="Dismiss notice"
            onClick={clearNotice}
            className="hit grid size-7 shrink-0 place-items-center rounded-full text-fg3 hover:bg-hover hover:text-fg phone:size-11"
          >
            <XIcon className="size-4" />
          </button>
        </div>
      ) : null}
      {down.map((m) => (
        <div
          key={m}
          className="mb-1 rounded-xl border border-line bg-well px-3 py-2.5 text-xs text-fg2 phone:text-sm"
        >
          Can&apos;t reach {m}. Showing what it last sent.
        </div>
      ))}
      {!open.length ? (
        <div className="flex flex-col items-center gap-2 px-5 py-10 text-center">
          <InboxIcon className="size-6 text-fg3" />
          <p className="pt-1 font-medium text-fg">Nothing waiting on you.</p>
          <p className="max-w-[260px] text-[0.8125rem] text-fg2 phone:text-sm">
            Questions and answers from agents show here.
          </p>
        </div>
      ) : (
        <div className="flex min-w-0 flex-col gap-0.5">
          {open.map((c) => (
            <CardRow key={`${c.machine ?? ''}:${c.id}`} card={c} isDone={false} onOpen={() => openCard(c)} />
          ))}
        </div>
      )}
      {done.length > 0 ? (
        <div className="mt-2 flex min-w-0 flex-col gap-0.5 border-t border-line pt-2">
          <button
            type="button"
            data-inbox-done-toggle
            aria-expanded={showDone}
            onClick={() => setShowDone((v) => !v)}
            className="press flex min-h-10 w-full items-center gap-1.5 rounded-row px-3 text-left text-[0.8125rem] font-medium text-fg2 hover:bg-hover hover:text-fg phone:min-h-11 phone:text-sm"
          >
            <span aria-hidden>{showDone ? '▾' : '▸'}</span>
            <span>Done ({done.length})</span>
          </button>
          {showDone
            ? done.map((c) => (
                <CardRow key={`${c.machine ?? ''}:${c.id}`} card={c} isDone onOpen={() => openCard(c)} />
              ))
            : null}
        </div>
      ) : null}
    </div>
  )
}

export function InboxDetail({ cardId, inline = false }: { cardId: string; inline?: boolean }) {
  const snap = useSnap()!
  const device = useUI((u) => u.device)
  const keyboard = useUI((u) => u.keyboard)
  const phone = device === 'phone' && !inline
  useMinuteTick()

  const card = (snap.inbox?.cards ?? []).find((c) => c.id === cardId) ?? null
  const [reply, setReply] = useState('')
  const [busy, setBusy] = useState<string | null>(null) // 'send' | 'dismiss' | `opt:${i}` | null
  const [note, setNote] = useState<string | null>(null)
  const [files, setFiles] = useState<Pending[]>([])
  const [over, setOver] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const boxRef = useRef<HTMLTextAreaElement>(null)
  const busyRef = useRef<string | null>(null)
  const activeIdRef = useRef(cardId)
  const mountedRef = useRef(true)

  activeIdRef.current = cardId
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    busyRef.current = null
    setReply('')
    setFiles([])
    setBusy(null)
    setNote(null)
  }, [cardId])

  const attach = (list: File[]) => {
    for (const f of list) {
      const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      const url = isPicture(f.name) ? URL.createObjectURL(f) : undefined
      setFiles((all) => [...all, { id, name: f.name, url }])
      const body = new FormData()
      body.append('file', f)
      fetch('api/upload', { method: 'POST', body, headers: { 'x-shepherdr': '1' } })
        .then((x) => x.json())
        .then((r) => r?.path as string | undefined, () => undefined)
        .then((path) => setFiles((all) => all.map((x) => (x.id === id ? { ...x, path, failed: !path } : x))))
    }
  }
  const drop = (id: string) =>
    setFiles((all) => {
      const gone = all.find((x) => x.id === id)
      if (gone?.url) URL.revokeObjectURL(gone.url)
      return all.filter((x) => x.id !== id)
    })
  const uploading = files.some((f) => !f.path && !f.failed)
  const failed = files.some((f) => f.failed)
  const ready = files.filter((f) => f.path)

  const back = () => setUI({ inboxCard: null })
  const stillViewing = (id: string) => mountedRef.current && activeIdRef.current === id

  const send = async (text: string, tag: string) => {
    const clean = text.trim()
    const attachments = ready.map((f) => f.path!)
    if (!card || (!clean && !attachments.length) || busyRef.current || uploading || failed) return
    const targetId = card.id
    const targetMachine = card.machine ?? null
    busyRef.current = tag
    setBusy(tag)
    setNote(null)
    try {
      const r = (await act({
        type: 'inbox-reply',
        id: targetId,
        text: clean,
        machine: targetMachine,
        ...(attachments.length ? { attachments } : {}),
      })) as { ok?: boolean; error?: string; sentTo?: string; sentToLabel?: string }
      if (r?.ok === false) {
        if (stillViewing(targetId)) setNote(r.error || "That didn't go through.")
        return
      }
      const shown = clean || ready.map((f) => f.name).join(', ')
      const summary = shown.length > 60 ? `${shown.slice(0, 59)}…` : shown
      const title = r?.sentToLabel || 'Reply sent'
      if (stillViewing(targetId)) {
        setReply('')
        setFiles([])
        showNotice(title, summary)
        back()
      } else {
        // User already navigated away while sending: notify via toast without hijacking navigation.
        toast({ title, body: summary, level: 'success' })
      }
    } catch (e) {
      if (stillViewing(targetId)) setNote(errorWords(e))
    } finally {
      if (stillViewing(targetId)) {
        busyRef.current = null
        setBusy(null)
      }
    }
  }

  const dismiss = async () => {
    if (!card || busyRef.current) return
    const targetId = card.id
    const targetTitle = card.title
    const targetLabel = card.kind === 'answer' ? 'Marked read' : 'Dismissed'
    const targetMachine = card.machine ?? null
    busyRef.current = 'dismiss'
    setBusy('dismiss')
    setNote(null)
    try {
      const r = (await act({
        type: 'inbox-dismiss',
        id: targetId,
        machine: targetMachine,
      })) as { ok?: boolean; error?: string }
      if (r?.ok === false) {
        if (stillViewing(targetId)) setNote(r.error || "Couldn't dismiss it.")
        return
      }
      if (stillViewing(targetId)) {
        showNotice(targetLabel, targetTitle)
        back()
      } else {
        toast({ title: targetLabel, body: targetTitle, level: 'success' })
      }
    } catch (e) {
      if (stillViewing(targetId)) setNote(errorWords(e))
    } finally {
      if (stillViewing(targetId)) {
        busyRef.current = null
        setBusy(null)
      }
    }
  }

  const header = phone ? (
    <PhoneTop
      left={
        <RoundButton label="Back to Inbox" onClick={back}>
          <BackIcon className={ic} />
        </RoundButton>
      }
      name={card ? card.title : 'Inbox'}
      expandName={Boolean(card)}
      expandLabel="card title"
      kind={
        card
          ? [KIND[card.kind] ?? card.kind, card.task, card.machine].filter(Boolean).join(' · ')
          : undefined
      }
    />
  ) : (
    <Head className="gap-1.5!">
      <button
        type="button"
        onClick={back}
        className="press-dim inline-flex h-7 shrink-0 items-center gap-0.5 rounded-full pr-2.5 pl-1.5 text-[0.8125rem] text-fg2 hover:bg-hover hover:text-fg"
      >
        <BackIcon className={ic} />
        Inbox
      </button>
      <h2 className="min-w-0 flex-1 truncate font-semibold">{card ? card.title : 'Inbox'}</h2>
    </Head>
  )

  if (!card) {
    return (
      <section data-inbox-detail className="flex min-h-0 min-w-0 flex-1 flex-col bg-bg">
        {header}
        <Empty>This card is gone.</Empty>
      </section>
    )
  }

  const isOpen = card.state === 'open'
  const dismissLabel = card.kind === 'answer' ? 'Mark read' : 'Dismiss'
  const dest = chatDestination(card, snap.tasks, snap.places)
  const openChat = () => {
    if (!dest) return
    if ('task' in dest) openTask(dest.task)
    else goPlace(dest.place)
  }
  const kindWord = KIND[card.kind] ?? card.kind
  const metaLine = [dest ? null : card.task, card.machine, ago(card.created)].filter(Boolean).join(' · ')
  const errorBanner = note ? (
    <div
      role="alert"
      data-inbox-error
      className="rounded-xl border border-need/30 bg-need/8 px-3.5 py-2.5 text-[0.8125rem] text-need-fg break-words phone:text-sm"
    >
      {note}
    </div>
  ) : null

  return (
    <section data-inbox-detail data-inbox-card-id={card.id} className="flex min-h-0 min-w-0 flex-1 flex-col bg-bg">
      {header}
      <div className="min-h-0 flex-1 touch-pan-y overflow-x-hidden overflow-y-auto overscroll-contain px-4 py-3.5 phone:px-4 phone:py-4">
        <div className="flex min-w-0 flex-col gap-3.5">
          <p className="text-xs text-fg3 phone:text-[0.8125rem]">
            {kindWord}
            {' · '}
            {dest ? (
              <button
                type="button"
                data-inbox-task
                onClick={openChat}
                className="press-dim rounded font-medium text-fg2 underline decoration-line2 underline-offset-2 hover:text-fg"
              >
                {card.task || 'Open chat'}
              </button>
            ) : null}
            {dest ? ' · ' : null}
            {metaLine}
          </p>

          <div className="prose-reply min-w-0 text-sm/6 text-fg break-words phone:text-[0.9375rem]/6">
            <Markdown text={card.body || ' '} />
          </div>

          {isOpen && card.options.length > 0 ? (
            <div data-inbox-options className="flex min-w-0 flex-col gap-2 pt-1 phone:gap-2.5">
              {card.options.map((opt, i) => {
                const tag = `opt:${i}`
                return (
                  <button
                    key={i}
                    type="button"
                    data-inbox-option={i}
                    disabled={busy !== null || uploading || failed}
                    onClick={() => void send(opt, tag)}
                    className={clsx(
                      'press flex min-h-10 w-full min-w-0 items-center justify-between gap-2 rounded-xl bg-well px-3.5 py-2.5 text-left text-sm font-medium text-fg shadow-[inset_0_0_0_1px_var(--line2)] transition-colors enabled:hover:bg-hover enabled:active:bg-hover disabled:cursor-default disabled:opacity-50 phone:min-h-12 phone:px-4 phone:py-3 phone:text-[0.9375rem]',
                    )}
                  >
                    <span className="min-w-0 flex-1 break-words">{busy === tag ? 'Sending…' : opt}</span>
                  </button>
                )
              })}
            </div>
          ) : null}

          {!isOpen ? (
            <>
              {errorBanner}
              <div
                data-inbox-answered
                className="rounded-xl border border-line bg-well px-3.5 py-3 text-[0.8125rem] text-fg2 phone:text-sm"
              >
                {card.reply ? (
                  <div className="flex min-w-0 flex-col gap-1">
                    <div className="flex items-center gap-1.5 font-medium text-ready-fg">
                      <CheckIcon className="size-4 shrink-0" />
                      <span>You answered{card.answered_at ? ` · ${ago(card.answered_at)}` : ''}</span>
                    </div>
                    {card.sent_to ? (
                      <p data-inbox-sent-to className="text-xs text-fg3">
                        {card.sent_to}
                      </p>
                    ) : null}
                    <div className="prose-reply min-w-0 text-fg break-words">
                      <Markdown text={card.reply} />
                    </div>
                  </div>
                ) : (
                  <span>{card.kind === 'answer' ? 'Marked read.' : 'Dismissed.'}</span>
                )}
              </div>
            </>
          ) : null}
        </div>
      </div>

      {isOpen ? (
        <div
          data-kb
          data-inbox-composer
          onDragOver={(e) => draggingFiles(e.dataTransfer) && (e.preventDefault(), !over && setOver(true))}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            if (!draggingFiles(e.dataTransfer)) return
            e.preventDefault()
            setOver(false)
            attach(dropped(e.dataTransfer))
          }}
          className={clsx(
            'flex shrink-0 flex-col gap-2.5 border-t border-line bg-bg px-3.5 pt-2.5',
            over && 'shadow-[inset_0_0_0_1.5px_var(--focus)]',
            phone && !keyboard ? 'pb-[max(env(safe-area-inset-bottom),--spacing(3.5))]' : 'pb-3',
          )}
        >
          {errorBanner}
          {files.length ? (
            <div data-inbox-files className="flex flex-wrap gap-2">
              {files.map((f) => (
                <div
                  key={f.id}
                  data-inbox-file={f.name}
                  className={clsx(
                    'relative flex h-14 max-w-48 min-w-0 items-center gap-1.5 rounded-lg bg-well pr-6 pl-1.5 text-xs text-fg2 shadow-[inset_0_0_0_1px_var(--line2)]',
                    !f.path && !f.failed && 'opacity-60',
                    f.failed && 'text-need-fg',
                  )}
                >
                  {f.url ? <img src={f.url} alt="" className="size-11 shrink-0 rounded object-cover" /> : <FileIcon className={ic} />}
                  <span className="min-w-0 truncate">{f.failed ? `${f.name} didn't upload` : f.name}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${f.name}`}
                    onClick={() => drop(f.id)}
                    className="absolute top-0.5 right-0.5 grid size-5 place-items-center rounded-full text-fg3 hover:bg-hover hover:text-fg"
                  >
                    <XIcon className="size-3.5" />
                  </button>
                </div>
              ))}
            </div>
          ) : null}
          <input
            ref={picker}
            type="file"
            name="file"
            data-inbox-picker
            multiple
            hidden
            onChange={(e) => {
              attach(Array.from(e.target.files ?? []))
              e.target.value = ''
            }}
          />
          <TextBox
            ref={boxRef}
            onPaste={(e) => {
              // a screenshot or a copied file attaches; text pastes as text
              const list = pasted(e.clipboardData)
              if (!list.length) return
              e.preventDefault()
              attach(list)
            }}
            label="Your reply"
            value={reply}
            onChange={setReply}
            disabled={busy !== null}
            placeholder="Your reply"
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && (e.metaKey || e.ctrlKey || device === 'desktop')) {
                e.preventDefault()
                void send(reply, 'send')
              }
            }}
            className={clsx(
              field,
              'max-h-32 w-full min-w-0 overflow-y-auto! rounded-xl bg-well px-3.5 py-2.5 text-sm/5 text-fg placeholder:text-fg3 phone:text-base/6',
            )}
          />
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <Ghost
                data-inbox-dismiss
                disabled={busy !== null}
                onClick={() => void dismiss()}
                className="phone:min-h-11 phone:px-4"
              >
                {busy === 'dismiss' ? 'Saving…' : dismissLabel}
              </Ghost>
              <Ghost
                data-inbox-attach
                disabled={busy !== null}
                onClick={() => picker.current?.click()}
                className="phone:min-h-11 phone:px-4"
              >
                Attach
              </Ghost>
            </div>
            <Primary
              data-inbox-send
              disabled={busy !== null || uploading || failed || (!reply.trim() && !ready.length)}
              onClick={() => void send(reply, 'send')}
              className="phone:min-h-11 phone:px-5"
            >
              {busy === 'send' ? 'Sending…' : 'Send'}
            </Primary>
          </div>
        </div>
      ) : null}
    </section>
  )
}

/** Side-panel Inbox view (wide screens) and PhoneHome list view (phone pushes InboxDetail on tap). */
function InboxView() {
  const device = useUI((u) => u.device)
  const inboxCard = useUI((u) => u.inboxCard)
  if (device !== 'phone' && inboxCard) {
    return <InboxDetail cardId={inboxCard} inline />
  }
  return (
    <div className="min-h-0 flex-1 touch-pan-y overflow-x-hidden overflow-y-auto overscroll-contain">
      <InboxList />
    </div>
  )
}

export default definePlugin({
  name: 'inbox',
  setup(reg) {
    reg.views.inbox = InboxView
    reg.views.inboxDetail = InboxDetail
  },
})
