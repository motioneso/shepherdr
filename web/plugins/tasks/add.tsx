// Add task, as the window's header form (mods/tasks addForm): a title and a description for the space shown. It runs
// `herdr-task add` in that space's folder (on its machine), so the new task joins the To do list the window shows.
import clsx from 'clsx'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { act } from '@client/kernel.ts'
import { Dialog } from '@client/rowmenu.tsx'
import { Primary, TextBox } from '@client/ui.tsx'

// which space's form is open (one at a time): a small store of its own, so any header's + can open it
let open: string | null = null
const listeners = new Set<() => void>()
export const openAddTask = (place: string | null) => { open = place; for (const f of listeners) f() }
const useOpen = () => useSyncExternalStore((f) => { listeners.add(f); return () => listeners.delete(f) }, () => open)

const field =
  'w-full rounded-[var(--row-radius)] bg-bg px-3 py-2 text-fg shadow-[inset_0_0_0_1px_var(--line2)] outline-none placeholder:text-fg3 focus:shadow-[inset_0_0_0_1px_var(--fg3)] phone:text-base'

export function AddTaskDialog() {
  const place = useOpen()
  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => { setTitle(''); setPrompt(''); setBusy(false); setError(null) }, [place])
  if (!place) return null

  const add = async () => {
    if (busy || !title.trim()) return
    setBusy(true); setError(null)
    try {
      await act({ type: 'task-add', place, title: title.trim(), ...(prompt.trim() ? { prompt: prompt.trim() } : {}) })
      openAddTask(null)
    } catch (e) {
      setError(String((e as Error)?.message ?? e))
      setBusy(false)
    }
  }
  return (
    <Dialog title="Add task" cancel="Cancel" onCancel={() => openAddTask(null)}
      foot={error ? <p role="alert" className="text-need-fg">{error}</p> : null}
      buttons={<Primary disabled={busy || !title.trim()} onClick={() => void add()}>{busy ? 'Adding…' : 'Add task'}</Primary>}>
      <div className="mt-2 flex flex-col gap-2">
        <input aria-label="Title" autoFocus value={title} placeholder="Task title" maxLength={300} onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && void add()} className={clsx(field, 'h-10')} />
        <TextBox label="Description" value={prompt} onChange={setPrompt} placeholder="Description (optional)" className={clsx(field, 'min-h-[5rem]')} />
      </div>
    </Dialog>
  )
}
