import { useState } from 'react'

/** Used by the coordinator header; the queue remains on the coordinator's machine. */
export function DeafenControl({ deafened, change }: { deafened: boolean; change: (on: boolean) => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return <span className="flex shrink-0 items-center gap-2 text-[0.8125rem]">
    <button type="button" aria-pressed={deafened} disabled={busy}
      className="press-dim rounded-full border border-input px-3 py-1 font-medium hover:bg-hover disabled:opacity-50"
      onClick={async () => {
        setBusy(true); setError('')
        try { await change(!deafened) } catch (e) { setError((e as Error).message) }
        finally { setBusy(false) }
      }}>{busy ? 'Saving…' : deafened ? 'Deafened · Undeafen' : 'Deafen'}</button>
    {error ? <span role="alert" className="text-bad">{error}</span> : null}
  </span>
}
