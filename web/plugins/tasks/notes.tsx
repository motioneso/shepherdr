// A task's Description tab, as the window's (ben/mods/task-description): its description, which the person can edit,
// and under it the task's notes (the comments the person and its agents left), oldest first, with a box to add one.
// `herdr-task show` reads it, `edit --prompt` and `note` write it, so the window and the web app see the same words.
import clsx from 'clsx'
import { useCallback, useEffect, useRef, useState } from 'react'
import { act } from '@client/kernel.ts'
import { Ghost, Primary, Small, TextBox } from '@client/ui.tsx'
import type { Task } from '@shared/types.ts'
import * as TK from '@core/tasks.js'

type Note = { at: number | null; by: string | null; text: string }
type Shown = { title: string; prompt: string; state: string; held: boolean; holdWhy: string | null; notes: Note[] }

const NOTE_MAX = 1000
const day = TK.day as (ms: number) => string

const box =
  'w-full rounded-[var(--row-radius)] bg-bg px-3 py-2 text-fg shadow-[inset_0_0_0_1px_var(--line2)] outline-none placeholder:text-fg3 focus:shadow-[inset_0_0_0_1px_var(--fg3)] phone:text-base'

const message = (e: unknown) => String((e as Error)?.message ?? e)

/** what a task says about itself, read again every 15 s while it shows and after each change */
function useShown(task: string) {
  const [shown, setShown] = useState<Shown | null>(null)
  const [error, setError] = useState<string | null>(null)
  // the task a read was for; a late answer for another task is dropped
  const current = useRef(task)
  const read = useCallback(async () => {
    try {
      const got = (await act({ type: 'task-show', task })) as Shown
      if (current.current !== task) return
      setShown(got)
      setError(null)
    } catch (e) {
      if (current.current === task) setError(message(e))
    }
  }, [task])
  useEffect(() => {
    current.current = task
    setShown(null)
    setError(null)
    void read()
    const t = setInterval(() => document.visibilityState === 'visible' && void read(), 15_000)
    return () => clearInterval(t)
  }, [read, task])
  return { shown, error, read }
}

export function NotesView({ task }: { task: Task }) {
  const { shown, error, read } = useShown(task.id)
  const [text, setText] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState<'save' | 'note' | null>(null)
  const [fail, setFail] = useState<string | null>(null)
  useEffect(() => { setText(null); setNote(''); setFail(null) }, [task.id])

  if (!shown) {
    return (
      <div className="grid flex-1 place-items-center px-6 text-center">
        <Small className={clsx('text-pretty', error ? 'text-need-fg' : 'text-fg3')}>{error ? `Couldn't read the task: ${error}` : 'Reading the task…'}</Small>
      </div>
    )
  }
  // editing starts at the saved words; an edit is dirty while it differs from them
  const saved = shown.prompt.trim()
  const dirty = text !== null && text.trim() !== saved
  const archived = !!task.archived || shown.state === 'done'

  const save = async () => {
    if (!dirty || !text?.trim()) return
    setBusy('save'); setFail(null)
    try {
      await act({ type: 'task-edit', task: task.id, text })
      setText(null)
      await read()
    } catch (e) { setFail(message(e)) } finally { setBusy(null) }
  }
  const add = async () => {
    if (!note.trim()) return
    setBusy('note'); setFail(null)
    try {
      await act({ type: 'task-note', task: task.id, text: note })
      setNote('')
      await read()
    } catch (e) { setFail(message(e)) } finally { setBusy(null) }
  }

  return (
    <div className="min-h-0 flex-1 touch-pan-y overflow-y-auto overscroll-contain" data-testid="task-notes">
      <div className="flex flex-col gap-5 p-4 phone:p-5">
        <section className="flex flex-col gap-2">
          <div className="flex min-h-7 items-center justify-between gap-2">
            <h3 className="text-[0.8125rem] font-medium text-fg3 phone:text-sm">{dirty ? 'Description (unsaved)' : 'Description'}</h3>
            {dirty ? (
              <div className="flex items-center gap-2">
                <Ghost disabled={busy === 'save'} onClick={() => { setText(null); setFail(null) }} className="coarse:h-9 phone:h-9 phone:text-sm!">Revert</Ghost>
                <Primary disabled={busy === 'save' || !text?.trim()} onClick={save} className="h-7 text-[0.8125rem] coarse:h-9 phone:h-9">{busy === 'save' ? 'Saving…' : 'Save'}</Primary>
              </div>
            ) : null}
          </div>
          <TextBox label="Description" value={text ?? shown.prompt} onChange={setText} placeholder="What this task is for" disabled={archived} className={clsx(box, 'min-h-[5rem]')} />
        </section>
        <section className="flex flex-col gap-2">
          <h3 className="text-[0.8125rem] font-medium text-fg3 phone:text-sm">Notes</h3>
          {shown.notes.length ? (
            <ul role="list" className="flex flex-col gap-2">
              {shown.notes.map((n, i) => (
                <li key={i} className="flex flex-col gap-0.5 rounded-[var(--row-radius)] px-3 py-2 shadow-[inset_0_0_0_1px_var(--line)]">
                  <span className="text-xs text-fg3 tabular-nums">{[n.at ? day(n.at) : '', n.by || 'person'].filter(Boolean).join(' · ')}</span>
                  <span data-selectable className="text-pretty break-words whitespace-pre-wrap text-fg">{n.text}</span>
                </li>
              ))}
            </ul>
          ) : <Small className="text-fg3">No notes yet.</Small>}
          {!archived ? (
            <div className="flex flex-col gap-2">
              <TextBox label="Add a note" value={note} onChange={setNote} maxLength={NOTE_MAX} placeholder="Add a note…" className={clsx(box, 'min-h-[3.5rem]')} />
              <div className="flex justify-end">
                <Primary soft disabled={busy === 'note' || !note.trim()} onClick={add} className="h-7 text-[0.8125rem] coarse:h-9 phone:h-9">{busy === 'note' ? 'Adding…' : 'Add note'}</Primary>
              </div>
            </div>
          ) : null}
        </section>
        {fail ? <p role="alert" className="text-need-fg">{fail}</p> : null}
      </div>
    </div>
  )
}
