import { useEffect, useState } from 'react'
import { Switch } from '@client/Settings.tsx'

/** The header uses the same switch as Autopilot; the queue stays on the coordinator's machine. */
export function DeafenControl({ deafened, asleep = false, held = 0, unavailable, change }: {
  deafened: boolean
  asleep?: boolean
  held?: number
  unavailable?: string
  change: (on: boolean) => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const [want, setWant] = useState<boolean | null>(null)
  const [error, setError] = useState('')
  useEffect(() => { if (want === deafened) setWant(null) }, [deafened, want])
  const on = want ?? deafened
  const flip = async () => {
    if (busy || unavailable) return
    setBusy(true); setWant(!on); setError('')
    try { await change(!on) } catch (e) { setWant(null); setError((e as Error).message) }
    finally { setBusy(false) }
  }
  return <span data-deafen className="flex shrink-0 items-center gap-2 text-[0.8125rem]">
    <Switch label="Deafen" on={on} disabled={busy || !!unavailable} onChange={() => void flip()} />
    <button type="button" tabIndex={-1} aria-hidden="true" disabled={busy || !!unavailable}
      onClick={() => void flip()} className={`shrink-0 font-medium ${on ? 'text-fg' : 'text-fg2'} ${unavailable ? '' : '@max-[30rem]/place:hidden phone:hidden'}`}>
      Deafen
    </button>
    {unavailable ? <span className="text-fg3">{unavailable}</span>
      : asleep && !on ? <span className="text-fg3 tabular-nums">Asleep{held > 0 ? ` · ${held} held` : ''}</span>
      : held > 0 ? <span className="text-fg3 tabular-nums">{held} held</span> : null}
    {error ? <span role="alert" className="text-bad">{error}</span> : null}
  </span>
}
