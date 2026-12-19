// Plan usage, as the window's (mods/plan-usage, opened from its status bar's chips): each AI plan's usage as cards,
// and the model picker's choice per task type with its runners-up and the models it left out. The service reads the
// usage window's feed and llm-pick (service/usage.ts); the shared core (core/usage.js) words both, as the window's.
// Wider than a phone, the status bar shows each plan's reading, as the window's chips; on a phone, whose status bar is
// gone, a button in the coordinator's header shows each plan's use as a small bar. Either opens it.
import { useEffect, useState, useSyncExternalStore } from 'react'
import { act, definePlugin, useUI } from '@client/kernel.ts'
import type { Place } from '@shared/types.ts'
import { Sheet, SheetClose } from '@client/Stack.tsx'
import { Tab, Tabs } from '@client/ui.tsx'
import clsx from 'clsx'
import * as U from '@core/usage.js'
import { parseFeed } from './feed.ts'

const { parsePicks, feedLine, picksLine, formatAge, TONES } = U as any

type Feed = { state: 'fresh' | 'stale' | 'missing' | 'broken'; cards: any[]; age: number | null }
type Data = { rawFeed: string | null; on: string | null; feed: Feed; picks: any | null; at: number }

/* what was last read, shared by the header button and the sheet */
let data: Data | null = null
let open = false
let reading = false
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l))

async function read(withPicks: boolean) {
  if (reading) return
  reading = true
  try {
    const r = await act({ type: 'plan-usage', picks: withPicks })
    const feed = parseFeed(r.feed ?? null)
    const picks = withPicks ? (r.picks ? parsePicks(r.picks) : parsePicks('')) : (data?.picks ?? null)
    data = { rawFeed: r.feed ?? null, on: r.on ?? null, feed, picks, at: withPicks ? Date.now() : (data?.at ?? 0) }
  } catch {
    // Keep the last real reading while allowing its stale age to advance.
    if (data) data = { ...data, feed: parseFeed(data.rawFeed) }
  } finally {
    reading = false
    emit()
  }
}

export function openPlanUsage(on = true) {
  open = on
  if (on) void read(true)
  emit()
}

/* one minute's read for everything that shows the feed, however many of them are on screen */
let users = 0
let timer: ReturnType<typeof setInterval> | null = null

function useUsage() {
  const d = useSyncExternalStore(subscribe, () => data)
  useEffect(() => {
    if (!data) void read(false)
    if (users++ === 0) timer = setInterval(() => void read(false), 60_000)
    return () => {
      if (--users === 0 && timer !== null) {
        clearInterval(timer)
        timer = null
      }
    }
  }, [])
  return d
}

const chipColor = (c: any) => (c.stale ? 'var(--fg3)' : c.chip.used >= 98 ? 'var(--need)' : c.color)
const readingsLabel = (cards: any[]) => `Plan usage: ${cards.map((c: any) => `${c.short} ${c.chip.text}${c.stale ? ' (stale)' : ''}`).join(', ')}`

/** The window's status-bar chips: per plan its colour, name, a small bar and its headline reading, coloured by pace */
function UsageChips() {
  const d = useUsage()
  const f = d?.feed
  if (!f) return null
  const cards = f.cards.filter((c: any) => c.chip)
  const cls = 'hit press-dim -mx-1.5 flex h-5 min-w-0 items-center gap-3 overflow-hidden rounded px-1.5 hover:bg-hover'
  if (f.state === 'missing' || f.state === 'broken' || !cards.length) {
    return (
      <button type="button" title="Open Plan usage" onClick={() => openPlanUsage(!open)} className={cls}>
        {f.state === 'broken' ? 'Usage feed unreadable' : 'No usage data'}
      </button>
    )
  }
  const stale = cards.filter((c: any) => c.stale).length
  return (
    <button type="button" aria-label={readingsLabel(cards)} onClick={() => openPlanUsage(!open)} className={cls}
      title={stale ? `${stale} of ${cards.length} plans have no fresh reading. Open Plan usage` : 'Open Plan usage'}>
      {cards.map((c: any) => (
        <span key={c.name} className="flex shrink-0 items-center gap-1">
          <span className="size-1.5 shrink-0 rounded-full" style={{ background: c.color }} />
          <span>{c.short}</span>
          {c.chip.used !== null ? (
            <span className="relative h-1 w-6 shrink-0 overflow-hidden rounded-full bg-line2">
              {c.chip.used > 0 ? <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${Math.min(100, c.chip.used)}%`, background: chipColor(c) }} /> : null}
              <Over over={c.chip.over} className="absolute inset-y-0 rounded-r-full" />
            </span>
          ) : null}
          <span className="text-fg tabular-nums" style={{ color: c.stale ? TONES.stale : TONES[c.chip.tone] ?? undefined }}>{c.chip.text}</span>
        </span>
      ))}
    </button>
  )
}

/** On a phone, the chips as one header button: a small bar per plan filled to its reading, amber when any is stale */
function UsageButton({ place }: { place: Place }) {
  const phone = useUI((u) => u.device === 'phone')
  const d = useUsage()
  void place
  if (!phone) return null
  const cards = (d?.feed.cards ?? []).filter((c: any) => c.chip)
  const stale = d?.feed.state === 'missing' || d?.feed.state === 'broken' || cards.some((c: any) => c.stale)
  return (
    <button type="button" aria-label={cards.length ? readingsLabel(cards) : 'Plan usage'} title={stale ? 'Plan usage (some readings are stale)' : 'Plan usage'}
      onClick={() => openPlanUsage(!open)}
      className="hit press-dim inline-flex h-11 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[0.8125rem] text-fg2 hover:bg-hover">
      <span className="flex items-end gap-[3px]">
        {cards.slice(0, 6).map((c: any) => c.chip.used === null
          ? <span key={c.name} className="mb-px size-1.5 rounded-full" style={{ background: c.color }} />
          : (
            <span key={c.name} className="relative h-3.5 w-1.5 overflow-hidden rounded-[2px]" style={{ background: `color-mix(in srgb, ${c.color} 25%, transparent)` }}>
              <span className="absolute inset-x-0 bottom-0" style={{ height: `${Math.min(100, Math.max(0, c.chip.used))}%`, background: chipColor(c) }} />
              {c.chip.over ? <span data-over className="absolute inset-x-0" style={{ bottom: `${c.chip.over.from}%`, height: `${c.chip.over.to - c.chip.over.from}%`, background: 'var(--need)' }} /> : null}
            </span>
          ))}
      </span>
      <span className={stale ? 'text-work' : undefined}>Usage</span>
    </button>
  )
}

type Span = { from: number; to: number } | null

/** The red stretch past the pace tick, over a bar's fill */
const Over = ({ over, className }: { over: Span; className: string }) =>
  over ? <span data-over className={className} style={{ left: `${over.from}%`, width: `${over.to - over.from}%`, background: 'var(--need)' }} /> : null

function Bar({ used, color, expected, over }: { used: number | null; color: string; expected: number | null; over: Span }) {
  return (
    <div className="relative h-1.5 min-w-0 flex-1 rounded-full bg-line2">
      {used ? <div className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${Math.min(100, used)}%`, background: color }} /> : null}
      <Over over={over} className="absolute inset-y-0 rounded-r-full" />
      {expected !== null ? <div className="absolute -top-0.5 h-2.5 w-0.5 bg-fg opacity-50" style={{ left: `${expected}%` }} /> : null}
    </div>
  )
}

function Card({ c }: { c: any }) {
  const tone = (k: string) => TONES[k] ?? undefined
  return (
    <section className="flex flex-col gap-2.5 rounded-lg p-3 shadow-[inset_0_0_0_1px_var(--line2)]">
      <div className="flex items-center gap-2">
        <span className="size-2 shrink-0 rounded-full" style={{ background: c.color }} />
        <h3 className="min-w-0 truncate font-medium">{c.name}</h3>
        {c.plan ? <span className="shrink-0 rounded-full bg-hover px-1.5 text-[0.6875rem] text-fg2">{c.plan}</span> : null}
        <span className="flex-1" />
        {c.stale
          ? <span title={c.status.was ? `Last reading: ${c.status.was}` : 'No fresh reading'} className="shrink-0 rounded-full bg-work px-2 text-[0.6875rem] font-medium text-black">{c.status.text}</span>
          : <span className={c.status.bold ? 'shrink-0 font-semibold' : 'shrink-0 text-[0.75rem]'} style={{ color: tone(c.status.tone) }}>{c.status.text}</span>}
      </div>
      {c.windows.length ? (
        <div className={c.stale ? 'flex flex-col gap-2 opacity-55' : 'flex flex-col gap-2'}>
          {c.windows.map((w: any, j: number) => {
            const pace = w.pace?.right ?? ''
            return (
              <div key={`${w.pool ?? ''}${w.label}`} className={w.stale ? 'flex flex-col gap-0.5 opacity-55' : 'flex flex-col gap-0.5'}>
                {w.pool && w.pool !== c.windows[j - 1]?.pool ? <p className="pt-1 text-[0.75rem] font-medium text-fg2">{w.pool}</p> : null}
                <div className="flex items-center gap-2 text-[0.75rem]">
                  <span className="w-[90px] shrink-0 text-fg2">{w.label}</span>
                  <Bar used={w.used} color={c.stale ? 'var(--fg3)' : w.full ? 'var(--need)' : c.color} expected={w.expected} over={w.over} />
                  <span className={w.used === null ? 'w-[72px] shrink-0 text-right text-fg3' : 'w-[72px] shrink-0 text-right'}>{w.pct}</span>
                </div>
                <div className="flex gap-2 pl-[98px] text-[0.6875rem] text-fg3">
                  <span className="min-w-0 truncate">{w.reset}</span>
                  <span className="flex-1" />
                  {pace ? <span className="shrink-0" style={w.primary ? undefined : { color: TONES[w.pace.tone] }}>{pace}</span> : null}
                </div>
              </div>
            )
          })}
        </div>
      ) : null}
      {c.footer.map((l: any, i: number) => <p key={i} className={l.warn ? 'text-[0.6875rem] text-work' : 'text-[0.6875rem] text-fg3'}>{l.text}</p>)}
    </section>
  )
}

/* a runner-up or left-out line; on a phone its reason wraps on its own line under the model */
const row = 'flex flex-wrap gap-x-2 phone:py-0.5'
const why = 'min-w-0 flex-1 truncate phone:basis-full phone:pl-6 phone:whitespace-normal'

function Picker({ picks }: { picks: any }) {
  const [shown, setShown] = useState<Record<string, boolean>>({})
  if (!picks.ok || !picks.tasks.length) return <p className="py-10 text-center text-fg2">{picksLine(picks)}</p>
  return (
    <div className="flex flex-col gap-0.5">
      {picks.tasks.map((k: any) => {
        const on = !!shown[k.task]
        const more = [k.ranked.length > 1 ? `${k.ranked.length - 1} more` : '', k.leftOut.length ? `${k.leftOut.length} left out` : ''].filter(Boolean).join(' · ')
        return (
          <div key={k.task} className={on ? 'rounded-md bg-hover' : 'rounded-md'}>
            <button type="button" aria-expanded={on} onClick={() => setShown({ ...shown, [k.task]: !on })}
              className="flex min-h-8 w-full flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md px-2.5 text-left hover:bg-hover phone:py-2">
              <span className="w-[110px] shrink-0 truncate font-medium phone:w-auto phone:min-w-0 phone:flex-1">{k.task}</span>
              {k.top ? (
                <span className="flex min-w-0 items-center gap-2 phone:order-last phone:basis-full">
                  <span className="min-w-0 truncate">{k.top.model}</span>
                  {k.top.plan ? <span className="shrink-0 text-[0.75rem] text-fg3">{k.top.plan}</span> : null}
                  {k.top.effort ? <span className="shrink-0 rounded-full bg-hover px-1.5 text-[0.6875rem] text-fg2">{k.top.effort}</span> : null}
                </span>
              ) : <span className="text-need phone:order-last phone:basis-full">Nothing fits right now</span>}
              <span className="flex-1 phone:hidden" />
              {more ? <span className="shrink-0 text-[0.75rem] text-fg3">{on ? 'Hide' : more}</span> : null}
            </button>
            {on ? (
              <div className="flex flex-col gap-0.5 pr-2.5 pb-2.5 pl-[120px] text-[0.75rem] phone:pl-4">
                {k.ranked.slice(1).map((e: any, i: number) => (
                  <p key={`r${i}`} className={row}><span className="w-4 shrink-0 text-right text-fg3">{i + 2}.</span><span className="shrink-0">{e.model}</span><span className="shrink-0 text-fg3">{e.plan}</span><span className={why + ' text-fg2'}>{e.hint || e.reason}</span></p>
                ))}
                {k.leftOut.length ? <p className="pt-1.5 text-[0.6875rem] font-medium text-fg3">Left out</p> : null}
                {k.leftOut.map((e: any, i: number) => (
                  <p key={`l${i}`} className={row}><span className="w-4 shrink-0" /><span className="shrink-0">{e.model}</span><span className="shrink-0 text-fg3">{e.plan}</span><span className={why + ' text-work'}>{e.reason}</span></p>
                ))}
              </div>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

function PlanUsage() {
  const isOpen = useSyncExternalStore(subscribe, () => open)
  const d = useSyncExternalStore(subscribe, () => data)
  const [tab, setTab] = useState<'plans' | 'picker'>('plans')
  useEffect(() => {
    if (!isOpen) return
    // llm-pick rewrites a stale feed from a direct read of every plan, so the timer runs it only while the feed is fresh
    const t = setInterval(() => void read(data?.feed.state === 'fresh' && Date.now() - (data?.at ?? 0) >= 120_000), 30_000)
    return () => clearInterval(t)
  }, [isOpen])
  if (!isOpen) return null
  const close = () => openPlanUsage(false)
  const feed = d?.feed
  const where = d?.on ?? ''
  const line = !d ? 'Loading...' : tab === 'plans' ? feedLine(feed, where) : d.picks ? `${picksLine(d.picks)} · ${formatAge((Date.now() - d.at) / 1000)}` : 'Asking the model picker...'
  const warn = tab === 'plans' ? !!feed && feed.state !== 'fresh' : !!d?.picks && !d.picks.ok
  const cols: any[][] = [[], []]
  ;(feed?.cards ?? []).forEach((c: any, i: number) => cols[i % 2].push(c))
  return (
    <Sheet label="Plan usage" onClose={close} panel="max-w-[900px] desktop:max-h-[min(640px,100%)]">
      <div className="flex shrink-0 flex-wrap items-center gap-2 px-4 pt-3.5 pb-2">
        <h2 className="text-base font-semibold">Plan usage</h2>
        <Tabs label="Show" className="ml-2">
          <Tab on={tab === 'plans'} onClick={() => setTab('plans')}>Plans</Tab>
          <Tab on={tab === 'picker'} onClick={() => setTab('picker')}>Model picker</Tab>
        </Tabs>
        <span className="flex-1" />
        <span className={clsx('min-w-0 truncate text-[0.75rem] phone:order-last phone:basis-full', warn ? 'text-work' : 'text-fg2')}>{line}</span>
        <SheetClose onClose={close} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-4">
        {!d ? null : tab === 'picker' ? (d.picks ? <Picker picks={d.picks} /> : null)
          : feed!.state === 'missing' || feed!.state === 'broken' || !feed!.cards.length
            ? <p className="py-10 text-center text-fg2">{feedLine(feed, where)}</p>
            : (
              <>
                <div className="flex flex-col gap-3 phone:flex desktop:hidden">{feed!.cards.map((c: any) => <Card key={c.name} c={c} />)}</div>
                <div className="hidden items-start gap-3 desktop:flex">
                  {cols.map((col, i) => <div key={i} className="flex min-w-0 flex-1 flex-col gap-3">{col.map((c) => <Card key={c.name} c={c} />)}</div>)}
                </div>
              </>
            )}
      </div>
    </Sheet>
  )
}

export default definePlugin({
  name: 'plan-usage',
  setup(reg) {
    reg.overlays.push(PlanUsage)
    reg.placeHeader.push({ order: 11, View: UsageButton })
    reg.statusBar.push({ order: 10, View: UsageChips })
  },
})
