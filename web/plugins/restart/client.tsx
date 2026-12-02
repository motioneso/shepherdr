// The restart button on the phone: the window's three screens (confirm, waiting, after) with the same words
// (mods/coordinator/main.js RESTART). The shown space chooses the machine, pinned until the run ends.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { act, definePlugin, getState, useUI } from '@client/kernel.ts'
import { Dialog } from '@client/rowmenu.tsx'
import { FootButton, Primary, RestartIcon } from '@client/ui.tsx'

const WORDS = {
  confirmTitle: 'Restart or shut down the box?',
  shutdownNote: 'Shut down does the same, then turns the box off. It stays off until someone switches it on.',
  restart: 'Restart',
  starting: 'Starting...',
  shutDown: 'Shut down',
  goBack: 'Go back',
  shutdownTitle: 'Shut down the box?',
  shutdownConfirm: (m: number, k: number) => `This asks all ${m} agents in ${k} ${k === 1 ? 'space' : 'spaces'} to finish what they're running, write down where they are, and stop. Nothing gets killed. When every agent has stopped, the box turns itself OFF and stays off until someone switches it on by hand. Once it is back on, each agent wakes from its notes.`,
  confirm: (m: number, k: number) => `This asks all ${m} agents in ${k} ${k === 1 ? 'space' : 'spaces'} to finish what they're running, write down where they are, and stop. Nothing gets killed. When every agent has stopped, the box restarts by itself, logs back in, and wakes each agent from its notes.`,
  notNow: 'Not now',
  waiting: (n: number, m: number) => `Winding down (${n} of ${m} stopped)`,
  running: (runs: string, min: number) => `Waiting on ${runs}, ${min} min so far`,
  writing: 'Writing notes',
  stopped: 'Stopped',
  silent: 'Not answering',
  cancel: 'Cancel',
  force: 'Restart now anyway',
  rebooting: 'Restarting the box',
  resuming: 'Waking the agents from their notes',
  rebootFailed: "Reboot didn't happen",
  rebootFailedBody: 'The box did not restart. Try again, or cancel and the agents carry on where they stopped.',
  tryAgain: 'Try again',
  forceTitle: 'Restart now anyway?',
  forceBack: 'Go back',
  forceGo: 'Restart now',
  forceBody: 'These agents have not stopped. Restarting now ends whatever they are still running.',
  forceIdle: 'Has not stopped yet',
  backAt: (t: string) => `Back up at ${t}`,
  restartedAt: (t: string, n: number) => `Restarted at ${t}. ${n} ${n === 1 ? 'agent' : 'agents'} woke from their notes.`,
  back: 'Working again',
  failed: 'Did not come back',
  held: 'Waiting on you',
  blocked: 'Was waiting on you, still is',
  done: 'Done',
}

interface AgentRec { where?: string; address: string; status: string; runs?: string[]; since_ms?: number; blocked?: boolean }
interface Run { id?: string; phase?: string; power_off?: boolean; stopped?: number; total?: number; reboot_failed?: boolean; reboot_ms?: number; done_ms?: number; agents?: Record<string, AgentRec> }
type View = null | 'confirm' | 'shutdown' | 'wait' | 'force' | 'after'

/** the run closed by hand; true means it was closed before its first status read finished */
let dismissed: string | true | undefined
const SEEN = 'shepherdr.restart.seen'
const clock = (ms: number) => new Date(ms).toTimeString().slice(0, 5)
const label = (r: AgentRec) => String(r.where ?? r.address).replace(' / ', ' · ')
/** the words that change when the run ends in a power-off */
const OFF = {
  rebooting: 'Shutting the box down',
  rebootFailed: "Shut down didn't happen",
  rebootFailedBody: 'The box did not shut down. Try again, or cancel and the agents carry on where they stopped.',
  force: 'Shut down now anyway',
  forceTitle: 'Shut down now anyway?',
  forceGo: 'Shut down now',
  forceBody: 'These agents have not stopped. Shutting down now ends whatever they are still running.',
  restartedAt: (t: string, n: number) => `Shut down at ${t}, then switched on again. ${n} ${n === 1 ? 'agent' : 'agents'} woke from their notes.`,
}
const words = (run: Run | null): typeof WORDS => (run?.power_off ? { ...WORDS, ...OFF } : WORDS)
const windText = (r: AgentRec) =>
  r.status === 'running' ? WORDS.running((r.runs ?? []).join(', '), Math.max(0, Math.floor((Date.now() - (r.since_ms ?? Date.now())) / 60000))) : r.status === 'stopped' ? WORDS.stopped : r.status === 'silent' ? WORDS.silent : WORDS.writing
type Machine = string | null
const TARGET = 'shepherdr.restart.machine'
// undefined follows the shown space; null deliberately pins the service's own machine.
let target: Machine | undefined
try {
  const saved = localStorage.getItem(TARGET)
  if (saved !== null) target = JSON.parse(saved).machine
} catch { /* no remembered run */ }
const machineOf = (space: string): Machine => space.includes('/') ? space.split('/')[0] : null
const chosen = (space: string) => target === undefined ? machineOf(space) : target
const pin = (machine: Machine, remember = false) => {
  target = machine
  if (remember) localStorage.setItem(TARGET, JSON.stringify({ machine }))
}
const release = () => { target = undefined; localStorage.removeItem(TARGET) }
const seenKey = (machine: Machine) => `${SEEN}:${machine ?? ''}`
const runKey = (machine: Machine, id: string) => `${machine ?? ''}/${id}`
const call = (verb: 'status' | 'last' | 'counts' | 'start' | 'shutdown' | 'cancel' | 'force' | 'retry', machine: Machine) =>
  act({ type: 'box-restart', verb, machine }) as Promise<Record<string, unknown>>

// which screen is open: shared by the foot button and the overlay
let view: View = null
let revision = 0
const listeners = new Set<() => void>()
const show = (v: View) => { view = v; revision++; listeners.forEach((f) => f()) }
const useView = () => {
  useSyncExternalStore((f) => (listeners.add(f), () => void listeners.delete(f)), () => revision)
  return view
}

function Rows({ rows }: { rows: [string, string, boolean][] }) {
  return (
    <div data-restart-rows className="mt-3 flex max-h-[50vh] flex-col gap-2 overflow-y-auto text-sm">
      {rows.map(([name, text, dim], i) => (
        <div key={i} className={`flex items-start justify-between gap-3 ${dim ? 'text-fg3' : 'text-fg'}`}>
          <span className="min-w-0 flex-1 truncate">{name}</span>
          <span className="max-w-[55%] shrink-0 text-right">{text}</span>
        </div>
      ))}
    </div>
  )
}

/** runs a command; a refusal shows in the screen's note */
function useDo(setNote: (s: string) => void, machine: Machine) {
  const [busy, setBusy] = useState(false)
  // The ref blocks a second press before the state has rendered.
  const going = useRef(false)
  const doit = useCallback(async (verb: Parameters<typeof call>[0], then?: () => void) => {
    if (going.current) return
    going.current = true
    setBusy(true)
    setNote('')
    try {
      // Persist before dispatch: the box may reboot before the response reaches this page.
      if (verb === 'start' || verb === 'shutdown') pin(machine, true)
      await call(verb, machine)
      then?.()
    } catch (e) {
      setNote((e as Error).message)
    }
    going.current = false
    setBusy(false)
  }, [setNote, machine])
  return [doit, busy] as const
}

function Note({ text }: { text: string }) {
  return text ? <p role="alert" className="mt-3 text-sm text-need-fg">{text}</p> : null
}

function Confirm({ machine }: { machine: Machine }) {
  const [n, setN] = useState<{ agents: number; spaces: number } | null>(null)
  const [note, setNote] = useState('')
  const [run, busy] = useDo(setNote, machine)
  useEffect(() => {
    let gone = false
    void call('status', machine).then(async (r) => {
      if (gone) return
      if (r.id) { pin(machine, true); show('wait'); return }
      const c = await call('counts', machine)
      if (!gone) setN(c as never)
    }).catch((e) => { if (!gone) setNote((e as Error).message) })
    return () => { gone = true }
  }, [machine])
  return (
    <Dialog title={machine ? `Restart or shut down ${machine}?` : WORDS.confirmTitle} cancel={WORDS.notNow} safe onCancel={() => { release(); show(null) }}
      buttons={<>
        <Primary soft disabled={!n || busy} onClick={() => show('shutdown')}>{WORDS.shutDown}</Primary>
        <Primary disabled={!n || busy} onClick={() => run('start', () => show('wait'))}>{busy ? WORDS.starting : WORDS.restart}</Primary>
      </>}>
      {n ? WORDS.confirm(n.agents, n.spaces) : ''}
      {n ? <p className="mt-2">{WORDS.shutdownNote}</p> : null}
      <Note text={note} />
    </Dialog>
  )
}

/** the second look before a power-off; it starts nothing until its own button is pressed */
function ConfirmShutdown({ machine }: { machine: Machine }) {
  const [n, setN] = useState<{ agents: number; spaces: number } | null>(null)
  const [note, setNote] = useState('')
  const [run, busy] = useDo(setNote, machine)
  useEffect(() => {
    let gone = false
    void call('counts', machine).then((c) => { if (!gone) setN(c as never) }).catch((e) => { if (!gone) setNote((e as Error).message) })
    return () => { gone = true }
  }, [machine])
  return (
    <Dialog title={machine ? `Shut down ${machine}?` : WORDS.shutdownTitle} cancel={WORDS.goBack} safe onCancel={() => show('confirm')}
      buttons={<Primary disabled={!n || busy} onClick={() => run('shutdown', () => show('wait'))}>{busy ? WORDS.starting : WORDS.shutDown}</Primary>}>
      {n ? WORDS.shutdownConfirm(n.agents, n.spaces) : ''}
      <Note text={note} />
    </Dialog>
  )
}

/** the unfinished run, read every 2 s while a screen shows it. A failed read keeps what was shown. */
function useRun(machine: Machine): Run | null {
  const [run, setRun] = useState<Run | null>(null)
  useEffect(() => {
    let gone = false
    const tick = async () => {
      try {
        const r = (await call('status', machine)) as Run
        if (gone) return
        if (!r.id) return endOfRun(machine, () => !gone)
        setRun(r)
      } catch { /* keep the last read */ }
    }
    void tick()
    const t = setInterval(tick, 2000)
    return () => { gone = true; clearInterval(t) }
  }, [machine])
  return run
}

/** the run has ended: a finished one opens the After screen once, a cancelled one just closes */
async function endOfRun(machine: Machine, live: () => boolean) {
  await after(machine, live, true)
}

async function after(machine: Machine, live: () => boolean = () => true, ended = false) {
  try {
    const last = (await call('last', machine)) as Run
    if (!live()) return
    if (last.id && last.phase === 'done' && localStorage.getItem(seenKey(machine)) !== last.id) {
      pin(machine, true)
      show('after')
    } else if (ended || target !== undefined) {
      release()
      show(null)
    }
  } catch { /* keep this machine and try again */ }
}

function Wait({ machine }: { machine: Machine }) {
  const run = useRun(machine)
  const [note, setNote] = useState('')
  const [go] = useDo(setNote, machine)
  const failed = run?.phase === 'rebooting' && run.reboot_failed
  const winding = !run || run.phase === 'winding-down'
  const order: Record<string, number> = { running: 0, silent: 1, asked: 2, writing: 2, stopped: 3 }
  const rows = Object.values(run?.agents ?? {}).filter((r) => winding || r.status === 'held').sort((a, b) => (order[a.status] ?? 2) - (order[b.status] ?? 2)).map((r): [string, string, boolean] => [label(r), winding ? windText(r) : WORDS.held, r.status === 'stopped'])
  const w = words(run)
  const title = failed ? w.rebootFailed : !run ? w.waiting(0, 0) : winding ? w.waiting(run.stopped ?? 0, run.total ?? 0) : run.phase === 'rebooting' ? w.rebooting : w.resuming
  const cancel = () => go('cancel', () => { release(); show(null) })
  const close = () => { dismissed = run?.id ? runKey(machine, run.id) : true; show(null) }
  return (
    <Dialog title={title} cancel={failed || winding ? WORDS.cancel : 'Close'} onCancel={failed || winding ? cancel : close} onDismiss={close}
      buttons={failed
        ? <Primary onClick={() => go('retry')}>{WORDS.tryAgain}</Primary>
        : winding ? <Primary disabled={!run} onClick={() => show('force')}>{w.force}</Primary> : <span />}>
      {failed ? w.rebootFailedBody : <Rows rows={winding || run?.phase === 'resuming' ? rows : []} />}
      <Note text={note} />
    </Dialog>
  )
}

function Force({ machine }: { machine: Machine }) {
  const run = useRun(machine)
  const [note, setNote] = useState('')
  const [go] = useDo(setNote, machine)
  const rows = Object.values(run?.agents ?? {}).filter((r) => r.status !== 'stopped').map((r): [string, string, boolean] => [label(r), (r.runs ?? []).join(', ') || WORDS.forceIdle, false])
  const w = words(run)
  return (
    <Dialog title={w.forceTitle} cancel={w.forceBack} safe onCancel={() => show('wait')}
      buttons={<Primary disabled={!run} onClick={() => go('force', () => show('wait'))}>{w.forceGo}</Primary>}>
      {w.forceBody}
      <Rows rows={rows} />
      <Note text={note} />
    </Dialog>
  )
}

function After({ machine }: { machine: Machine }) {
  const [run, setRun] = useState<Run | null>(null)
  useEffect(() => {
    let gone = false
    call('last', machine).then((r) => {
      if (gone) return
      setRun(r as Run)
      if ((r as Run).id) localStorage.setItem(seenKey(machine), (r as Run).id!)
    }, () => undefined)
    return () => { gone = true }
  }, [machine])
  const recs = Object.values(run?.agents ?? {})
  const back = recs.filter((r) => r.status === 'back').length
  const text = (r: AgentRec) => (r.status === 'back' ? (r.blocked ? WORDS.blocked : WORDS.back) : r.status === 'failed' ? WORDS.failed : r.status === 'held' ? WORDS.held : WORDS.done)
  return (
    <Dialog title={run?.done_ms ? WORDS.backAt(clock(run.done_ms)) : ''} cancel={WORDS.done} safe onCancel={() => { release(); show(null) }} buttons={<span />}>
      {run?.reboot_ms ? words(run).restartedAt(clock(run.reboot_ms), back) : ''}
      <Rows rows={recs.map((r): [string, string, boolean] => [label(r), text(r), false])} />
    </Dialog>
  )
}

const SCREENS = { confirm: Confirm, shutdown: ConfirmShutdown, wait: Wait, force: Force, after: After }

function Screens() {
  const v = useView()
  const place = useUI((u) => u.place)
  const machine = chosen(place)
  // while no screen is open, every 5 s: a run started elsewhere shows its waiting screen, a finished one not yet seen the
  // After screen. A failed read tries again.
  useEffect(() => {
    if (v) return
    let gone = false
    const look = () => call('status', machine).then((r) => {
      if (gone || view !== null || chosen(getState().ui.place) !== machine) return
      if ((r as Run).id) {
        pin(machine, true)
        const key = runKey(machine, String(r.id))
        if (dismissed === true) dismissed = key
        return key === dismissed ? undefined : show('wait')
      }
      if (dismissed === true) dismissed = undefined
      return after(machine, () => !gone)
    }, () => undefined)
    void look()
    const t = setInterval(look, 5000)
    return () => { gone = true; clearInterval(t) }
  }, [v, machine])
  const S = v ? SCREENS[v] : null
  return S ? <S machine={machine} /> : null
}

function RestartButton() {
  return (
    <FootButton aria-label="Restart or shut down the box" onClick={() => {
      pin(machineOf(getState().ui.place))
      show('confirm')
    }}>
      <RestartIcon className="size-4 shrink-0 text-fg3 coarse:text-fg2 phone:size-5 phone:text-fg2" />
      <span className="sr-only">Restart or shut down the box</span>
    </FootButton>
  )
}

export default definePlugin({
  name: 'restart',
  setup(reg) {
    reg.sideFoot.push({ order: 80, View: RestartButton })
    reg.overlays.push(Screens)
  },
})
