// The Accept card (Shepherdr 3's mods/accept-card), in 2.1's dialog: what the person approves before a Ready task
// merges. Its summary, then the comment box (when Ready), Proof, Changes (commits and files), Checks and folded Details, all from
// `herdr-task show --evidence`; Accept runs `herdr-task accept`, which merges first when there is something to merge.
// A task no longer Ready says where it is now, with only Close. On a phone it slides up as a sheet.
import clsx from 'clsx'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { act, closeArtifact, getState, openArtifact, taskOf, useStore, useUI } from '../kernel.ts'
import { Dialog } from '../rowmenu.tsx'
import { DownIcon, FitIcon, NextIcon, Primary, TextBox } from '../ui.tsx'
import { Markdown } from '@plugins/chat/markdown.tsx'
// the card's words, the summary's cut and the details as bullets: the window's own (core/accept.js)
import * as A from '@core/accept.js'

type Evidence = {
  summary?: string
  details?: string
  proof?: { id: string; title: string } | null
  tldr?: string | null
  git?: boolean
  slow?: string[]
  commits?: { count: number; list: { sha: string; subject: string }[] }
  diff?: { files: number; added: number; removed: number; list: { path: string; added: number; removed: number }[] } | null
  checks?: { state: 'passed' | 'failed' | 'running' | 'none' | 'unknown'; text: string }
}
type Shown = { ref: string; title: string; state: string; status_text?: string; accepted_at?: number; evidence?: Evidence }

// Which task's card is open (one at a time): a small store of its own, so any row or header can open it.
let open: string | null = null
const listeners = new Set<() => void>()
export const openAccept = (task: string) => { open = task; for (const f of listeners) f() }
const close = () => { open = null; for (const f of listeners) f() }
const useOpen = () => useSyncExternalStore((f) => { listeners.add(f); return () => listeners.delete(f) }, () => open)
export const useAcceptOpen = () => Boolean(useOpen())
// The tasks whose accept runs now from this screen: their row and header say "Accepting…" meanwhile, as the window's
// (its own accepts come in the snapshot: Task.accepting)
const accepting = new Set<string>()
const setAccepting = (task: string, on: boolean) => { if (on) accepting.add(task); else accepting.delete(task); for (const f of listeners) f() }
export const useAccepting = (task: string) => useSyncExternalStore((f) => { listeners.add(f); return () => listeners.delete(f) }, () => accepting.has(task))

const CHECK = { passed: 'bg-ready', failed: 'bg-need', running: 'bg-work', unknown: 'bg-need', none: '' } as const

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5 border-t border-line pt-3">
      <h3 className="text-[0.8125rem] font-medium text-fg3 phone:text-sm">{label}</h3>
      {children}
    </section>
  )
}

function Changes({ e }: { e: Evidence }) {
  if (e.git === false) return <p className="text-fg3">{A.ACCEPT.notGit}</p>
  if (e.slow?.includes('changes')) return <p className="text-fg3">{A.ACCEPT.slowChanges} Close this and open it again to retry.</p>
  const c = e.commits ?? { count: 0, list: [] }, d = e.diff
  if (!c.count && !d?.files) return <p className="text-fg3">{A.ACCEPT.noCommits}</p>
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <p className="flex flex-wrap items-center gap-x-2 tabular-nums">
        <span>{A.commitsLine(c.count)}</span>
        {d ? (
          <>
            <span className="text-fg3">·</span>
            <span>{A.filesLine(d.files)}</span>
            <span className="font-mono text-xs text-ready-fg tabular-nums">+{d.added}</span>
            <span className="font-mono text-xs text-need-fg tabular-nums">−{d.removed}</span>
          </>
        ) : <span className="text-need-fg">{A.ACCEPT.noFiles}</span>}
      </p>
      {c.list.length ? (
        <ul role="list" className="flex min-w-0 flex-col gap-0.5">
          {c.list.map((x) => (
            <li key={x.sha} className="flex min-w-0 gap-2">
              <span className="shrink-0 font-mono text-xs/5 text-fg3">{x.sha}</span>
              <span className="min-w-0 truncate">{x.subject}</span>
            </li>
          ))}
          {c.count > c.list.length ? <li className="text-xs text-fg3 tabular-nums">{A.moreLine(c.count - c.list.length)}</li> : null}
        </ul>
      ) : null}
      {d?.list?.length ? (
        <ul role="list" className="flex min-w-0 flex-col gap-0.5 font-mono text-xs/5 text-fg2">
          {d.list.map((f) => <li key={f.path} className="truncate">{f.path}</li>)}
          {d.files > d.list.length ? <li className="font-sans text-fg3 tabular-nums">{A.moreLine(d.files - d.list.length)}</li> : null}
        </ul>
      ) : null}
    </div>
  )
}

export function AcceptCard() {
  const task = useOpen()
  const viewerOpen = useUI((u) => Boolean(u.viewer))
  const named = useStore((s) => (task && s.snap ? taskOf(s.snap, task)?.name : undefined))
  const [t, setT] = useState<Shown | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [details, setDetails] = useState(false)
  // what the person is typing for the Coordinator, and what the last send said
  const [comment, setComment] = useState('')
  const [sent, setSent] = useState<string | null>(null)
  const [doing, setDoing] = useState<'accept' | 'reject' | 'comment' | null>(null)

  useEffect(() => {
    setT(null); setError(null); setBusy(false); setDetails(false); setComment(''); setSent(null); setDoing(null)
    if (!task) return
    let gone = false
    act({ type: 'evidence', task } as never).then((x) => !gone && setT(x as Shown), (e) => !gone && setError(String(e?.message ?? e)))
    return () => { gone = true }
  }, [task])

  if (!task) return null
  const ready = t?.state === 'ready'
  const e = t?.evidence ?? {}

  const words = comment.trim()
  // the comment goes to the Coordinator and the task stays Ready
  const send = async () => {
    if (!ready || busy || !words) return
    setBusy(true); setDoing('comment'); setError(null); setSent(null)
    try {
      await act({ type: 'task-comment', task, text: words } as never)
      setComment(''); setSent(A.ACCEPT.commentSent)
    } catch (err) {
      setError(String((err as Error)?.message ?? err))
    } finally { setBusy(false); setDoing(null) }
  }
  // back to Working, the comment as the reason; the card closes
  const reject = async () => {
    if (!ready || busy) return
    setBusy(true); setDoing('reject'); setError(null); setSent(null)
    try {
      await act({ type: 'task-reject', task, text: words } as never)
      close()
    } catch (err) {
      setError(String((err as Error)?.message ?? err))
      setBusy(false); setDoing(null)
    }
  }
  const accept = async () => {
    if (!ready || busy) return
    setBusy(true); setDoing('accept'); setError(null); setSent(null); setAccepting(task, true)
    try {
      await act({ type: 'accept', task, ...(words ? { comment: words } : {}) } as never)
      // done: the next snapshot moves it out of Ready; until then its row still says Accepting…
      setTimeout(() => setAccepting(task, false), 15000)
      close()
    } catch (err) {
      setAccepting(task, false)
      setError(String((err as Error)?.message ?? err))
      // accepted (or changed) from elsewhere meanwhile: show where it is now, not the refusal
      const now = (await act({ type: 'evidence', task } as never).catch(() => null)) as Shown | null
      if (now && now.state !== 'ready') { setT(now); setError(null) }
      setBusy(false); setDoing(null)
    }
  }

  // as the window's card: "Accept HERD-4?" while it can be accepted, only its ref once settled; its name under it
  const ref = t?.ref ?? task.slice(task.lastIndexOf(':') + 1)
  const settled = !!t && !ready
  const w = A.words(e) as { summary: string; details: string }
  // Escape over the proof (the viewer sits over this card) closes the proof, back to the card as it was
  const cancel = () => (getState().ui.viewer ? closeArtifact() : close())

  return (
    <Dialog title={settled ? ref : A.ACCEPT.title(ref)} sub={t?.title ?? named ?? ''} closer wide covered={viewerOpen} onCancel={cancel} safe
      cancel={settled ? A.ACCEPT.close : A.ACCEPT.cancel}
      foot={t && (error || settled) ? (
        <>
          {error ? <p role="alert" className="text-need-fg">{error}</p> : null}
          {settled ? (
            <p className="flex items-center gap-2 text-fg"><span className={clsx('size-[7px] shrink-0 rounded-full', t.state === 'done' ? 'bg-ready' : 'bg-fg3')} />{A.whereNow(t)}</p>
          ) : null}
        </>
      ) : null}
      // Accept shows while it is read too, not yet pressable; once settled only Close is left
      buttons={settled ? null : (
        <>
          <Primary soft disabled={!ready || busy} onClick={reject}>{doing === 'reject' ? A.ACCEPT.rejecting : A.ACCEPT.reject}</Primary>
          <Primary disabled={!ready || busy} onClick={accept}>{doing === 'accept' ? A.ACCEPT.accepting : A.ACCEPT.accept}</Primary>
        </>
      )}>
      <div className="flex max-h-[60dvh] min-w-0 flex-col gap-4 overflow-y-auto pt-2 pb-1 text-fg">
        {!t ? <p className={error ? 'text-need-fg' : 'text-fg3'} role={error ? 'alert' : undefined}>{error ?? A.ACCEPT.reading}</p> : (
          <>
            {e.tldr ? (
              <div data-testid="accept-tldr" data-selectable className="max-w-[560px]"><Markdown text={e.tldr} /></div>
            ) : (
              <p className={clsx('max-w-[560px] text-pretty', !w.summary && 'text-fg3')}>{w.summary || A.ACCEPT.noSummary}</p>
            )}
            {ready ? (
              <section className="flex flex-col gap-2 border-t border-line pt-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-[0.8125rem] font-medium text-fg3 phone:text-sm">{A.ACCEPT.commentLabel}</h3>
                  <Primary soft disabled={busy || !words} onClick={send} className="h-7 text-[0.8125rem] coarse:h-9 phone:h-9">{doing === 'comment' ? A.ACCEPT.sendingComment : A.ACCEPT.sendComment}</Primary>
                </div>
                <TextBox label={A.ACCEPT.commentLabel} value={comment} onChange={(v) => { setComment(v); setSent(null) }} placeholder={A.ACCEPT.commentPlaceholder}
                  className="min-h-[3.5rem] w-full rounded-[var(--row-radius)] bg-bg px-3 py-2 text-fg shadow-[inset_0_0_0_1px_var(--line2)] outline-none placeholder:text-fg3 focus:shadow-[inset_0_0_0_1px_var(--fg3)] phone:text-base" />
                {sent ? <p role="status" className="text-ready-fg">{sent}</p> : null}
              </section>
            ) : null}
            <Section label={A.ACCEPT.proof}>
              {e.proof ? (
                // the proof artifact opens full screen over this card; Close, Esc or phone Back lands right back here
                <button type="button" onClick={() => openArtifact(e.proof!.id)} className="press-dim flex h-9 w-full items-center gap-2 rounded-[var(--row-radius)] bg-well px-2.5 text-left shadow-soft hover:bg-hover phone:h-11">
                  <span className="min-w-0 flex-1 truncate">{A.proofTitle(e.proof.title)}</span>
                  <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-fg2 phone:text-[0.8125rem]">
                    <FitIcon className="size-3.5 shrink-0" />
                    {A.ACCEPT.fullScreen}
                  </span>
                </button>
              ) : <p className="text-fg3">{A.ACCEPT.noProof}</p>}
            </Section>
            <Section label={A.ACCEPT.changes}><Changes e={e} /></Section>
            <Section label={A.ACCEPT.checks}>
              <p className="flex items-center gap-2">
                {e.checks && e.checks.state !== 'none' ? <span className={clsx('size-[7px] shrink-0 rounded-full', CHECK[e.checks.state])} /> : null}
                <span className={clsx(!e.checks || e.checks.state === 'none' ? 'text-fg3' : '')}>{e.checks?.text ?? A.ACCEPT.noChecks}</span>
              </p>
            </Section>
            {w.details ? (
              <section className="flex flex-col gap-2 border-t border-line pt-3">
                <button type="button" aria-expanded={details} onClick={() => setDetails(!details)} className="flex items-center gap-1.5 self-start text-[0.8125rem] font-medium text-fg3 hover:text-fg phone:text-sm">
                  {details ? <DownIcon className="size-3.5 shrink-0" /> : <NextIcon className="size-3.5 shrink-0" />}
                  {A.ACCEPT.details}
                </button>
                {details ? <div data-selectable className="pl-5"><Markdown text={A.readable(w.details)} /></div> : null}
              </section>
            ) : null}
          </>
        )}
      </div>
    </Dialog>
  )
}

// A link straight to a task's card (a notification's Accept): #accept=<task id>
function fromLink(hash: string) {
  const m = /^#accept=(.+)$/.exec(hash)
  if (m) openAccept(decodeURIComponent(m[1]))
}
if (typeof window !== 'undefined') {
  // index.html keeps the first one, before the app writes its own address
  fromLink((window as { shepherdrLink?: string }).shepherdrLink ?? '')
  addEventListener('hashchange', () => fromLink(location.hash))
}
