import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Window } from 'happy-dom'
import { act, type FC } from 'react'
import type { Root } from 'react-dom/client'

// Render the real plugin (status-bar readings, phone header button, Plan usage sheet) in happy-dom. Only the browser,
// the interval clock and the HTTP boundary are fake; the feed and picker text go through the real core/usage.js.
const browser = new Window({ url: 'http://localhost/', width: 1280, height: 800 })
const saved = new Map<string, PropertyDescriptor | undefined>()
const globals = {
  window: browser, document: browser.document, navigator: browser.navigator,
  location: browser.location, history: browser.history, localStorage: browser.localStorage,
  HTMLElement: browser.HTMLElement, Element: browser.Element, Node: browser.Node,
  innerWidth: 1280, innerHeight: 800,
  addEventListener: browser.addEventListener.bind(browser),
  removeEventListener: browser.removeEventListener.bind(browser),
  getComputedStyle: browser.getComputedStyle.bind(browser),
  matchMedia: browser.matchMedia.bind(browser),
  requestAnimationFrame: (f: FrameRequestCallback) => setTimeout(() => f(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
}

const iso = (secs: number) => new Date(Date.now() + secs * 1000).toISOString()
const WEEK = 604800
const row = (over: Record<string, unknown>) => ({
  name: 'Claude Max', kind: 'pace', taken_at: iso(-30), used_pct: 76, window_secs: WEEK, reset_at: iso(211260),
  detail: '', amount: null, reason: null, stale_secs: 0, five_hour_pct: null, provider_id: 'claude', plan_label: 'Max',
  windows: [{ label: 'Weekly', used_pct: 76, window_secs: WEEK, reset_at: iso(211260), group: '' }], credits: null, ...over,
})
let FEED = JSON.stringify({
  written_at: iso(-30),
  rows: [
    row({}),
    row({ name: 'ChatGPT Pro', provider_id: 'codex', plan_label: 'Pro 5x', used_pct: 22, windows: [{ label: 'Weekly', used_pct: 22, window_secs: WEEK, reset_at: iso(500000), group: '' }] }),
  ],
})
const PICKS = JSON.stringify({
  source: 'feed',
  order: ['build', 'review'],
  tasks: {
    build: { entries: [{ model: 'Sonnet 5.5', plan: 'Claude Max', effort: 'medium' }, { model: 'gpt-6.1-sol', plan: 'ChatGPT Pro', hint: 'codex -m gpt-6.1-sol' }], left_out: [{ model: 'Go Pro', plan: 'OpenCode Go', reason: 'monthly window 100% used' }] },
    review: { entries: [{ model: 'Opus 5.5', plan: 'Claude Max', effort: 'high' }] },
  },
})

let root: Root
let host: HTMLElement
let createRoot: typeof import('react-dom/client').createRoot
let setUI: typeof import('@client/kernel.ts').setUI
let Overlay: FC
let Button: FC<{ place: any }>
let Chips: FC
let openPlanUsage: (on?: boolean) => void
let reads: boolean[] = []
const intervals = new Map<number, number>()
let timerId = 0
let restore: (() => void)[] = []

beforeAll(async () => {
  for (const [key, value] of Object.entries(globals)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  Object.defineProperty(browser.HTMLElement.prototype, 'animate', { value: () => ({ finished: Promise.resolve(), cancel() {} }), configurable: true })
  const timers = spyOn(globalThis, 'setInterval').mockImplementation(((_tick: () => void, ms: number) => {
    intervals.set(++timerId, ms)
    return timerId
  }) as unknown as typeof setInterval)
  const clear = spyOn(globalThis, 'clearInterval').mockImplementation((id) => void intervals.delete(Number(id)))
  const http = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (...[, init]: Parameters<typeof fetch>) => {
    const a = JSON.parse(String(init?.body))
    if (a.type !== 'plan-usage') throw new Error(`Unexpected request ${a.type}`)
    reads.push(!!a.picks)
    return Response.json({ ok: true, on: null, feed: FEED, picks: a.picks ? PICKS : null })
  }, { preconnect: globalThis.fetch.preconnect }))
  restore = [() => http.mockRestore(), () => clear.mockRestore(), () => timers.mockRestore()]
  const kernel = await import('@client/kernel.ts')
  setUI = kernel.setUI
  const mod = await import('./client.tsx')
  kernel.installPlugins([mod.default], ['plan-usage'])
  openPlanUsage = mod.openPlanUsage
  // the registry is shared with other test files' plugins: pick this plugin's parts out by name
  const { registry } = kernel
  Overlay = registry.overlays.find((v) => v.name === 'PlanUsage')!
  Button = registry.placeHeader.find((h) => h.View.name === 'UsageButton')!.View
  Chips = registry.statusBar.find((h) => h.View.name === 'UsageChips')!.View
  ;({ createRoot } = await import('react-dom/client'))
})

afterEach(async () => {
  await act(async () => {
    openPlanUsage(false)
    root?.unmount()
  })
  host?.remove()
  reads = []
})

afterAll(() => {
  for (const r of restore) r()
  for (const [key, d] of saved) {
    if (d) Object.defineProperty(globalThis, key, d)
    else delete (globalThis as Record<string, unknown>)[key]
  }
})

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)) })

async function show(device: 'phone' | 'desktop') {
  await act(async () => setUI({ device }))
  host = document.createElement('div')
  host.dataset.device = device
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root.render(<><Button place={{ id: 'p' }} /><footer><Chips /></footer><Overlay /></>))
  await settle()
}

test('wider than a phone, the status bar shows each plan reading and opens Plan usage', async () => {
  await show('desktop')
  const chips = host.querySelector('footer button')!
  expect(chips.getAttribute('aria-label')).toBe('Plan usage: Codex 22% used, Claude 76% used')
  expect(chips.textContent).toContain('Claude')
  expect(chips.textContent).toContain('76%')
  // the header button is the phone's way in; the status bar is the wider screens'
  expect(host.querySelectorAll('button').length).toBe(1)
  await act(async () => (chips as HTMLElement).click())
  await settle()
  expect(host.querySelector('[role=dialog]')?.getAttribute('aria-label')).toBe('Plan usage')
  expect(host.querySelector('[role=dialog]')!.textContent).toContain('ChatGPT Pro')
})

test('a plan past its pace tick draws the overshoot red, in the panel, the status bar and the phone header', async () => {
  // Claude's tick sits at 65.1% (393540 of 604800 s gone) under a 76% reading; Codex's at 17.3% under 22%
  const spans = (el: Element) => [...el.querySelectorAll<HTMLElement>('[data-over]')]
  const near = (v: string, want: number) => expect(parseFloat(v)).toBeCloseTo(want, 0)
  await show('desktop')
  const chips = spans(host.querySelector('footer')!)
  expect(chips.length).toBe(2)
  near(chips[1].style.left, 65.1)
  near(chips[1].style.width, 10.9)
  expect(chips[1].style.background).toBe('var(--need)')
  await act(async () => openPlanUsage(true))
  await settle()
  const bars = spans(host.querySelector('[role=dialog]')!)
  // the phone list and the desktop columns are both in the page; CSS shows one
  expect(bars.map((b) => Math.round(parseFloat(b.style.left)))).toEqual([17, 65, 17, 65])
  near(bars[1].style.width, 10.9)
  await act(async () => { openPlanUsage(false); root.unmount() })
  host.remove()

  await show('phone')
  const phone = spans(host.querySelector('button[aria-label^="Plan usage"]')!)
  expect(phone.length).toBe(2)
  near(phone[1].style.bottom, 65.1)
  near(phone[1].style.height, 10.9)
})

test('the status bar and header button share one read a minute, stopped once neither shows', async () => {
  await show('phone')
  expect([...intervals.values()].filter((ms) => ms === 60_000).length).toBe(1)
  await act(async () => root.unmount())
  expect([...intervals.values()].filter((ms) => ms === 60_000).length).toBe(0)
})

test('on a phone the header button carries the readings, and the picker lists each top model with its runners-up', async () => {
  await show('phone')
  const button = host.querySelector('button[aria-label^="Plan usage"]') as HTMLElement
  expect(button.getAttribute('aria-label')).toBe('Plan usage: Codex 22% used, Claude 76% used')
  await act(async () => button.click())
  await settle()
  const dialog = host.querySelector('[role=dialog]')!
  const pickerTab = [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Model picker')!
  await act(async () => pickerTab.click())
  await settle()
  expect(reads).toContain(true)
  const rows = [...dialog.querySelectorAll('button[aria-expanded]')]
  expect(rows.map((r) => r.firstElementChild!.textContent)).toEqual(['build', 'review'])
  // the top model sits on its own line under the task on a phone, where the task column left it no width
  const model = rows[0].children[1]
  expect(model.textContent).toBe('Sonnet 5.5Claude Maxmedium')
  expect(model.className).toContain('phone:basis-full')
  await act(async () => (rows[0] as HTMLElement).click())
  expect(dialog.textContent).toContain('gpt-6.1-sol')
  expect(dialog.textContent).toContain('monthly window 100% used')
})

test('the sheet never outgrows a short desktop window', async () => {
  await show('desktop')
  await act(async () => openPlanUsage(true))
  await settle()
  const panel = host.querySelector('[role=dialog]')!
  expect(panel.className).toContain('desktop:max-h-[min(640px,100%)]')
  expect(panel.className).not.toMatch(/desktop:max-h-\[640px\]/)
})

test('the page adds the slash tailscale serve drops, and its theme script still runs', () => {
  // the whole first inline script, as the browser runs it: a redirect line must not swallow what follows it
  const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8')
  const script = html.match(/<script>([\s\S]*?)<\/script>/)![1]
  const go = (pathname: string, search = '', hash = '') => {
    const went: string[] = []
    const meta = { content: '' }
    const doc = { documentElement: { dataset: {} as Record<string, string> }, querySelector: () => meta }
    const win: Record<string, unknown> = {}
    new Function('location', 'document', 'localStorage', 'matchMedia', 'window', script)(
      { pathname, search, hash, replace: (u: string) => went.push(u) },
      doc,
      { getItem: () => 'dark' },
      () => ({ matches: false }),
      win,
    )
    expect(doc.documentElement.dataset.theme).toBe('dark')
    expect(meta.content).toBe('#0b0b0d')
    return went
  }
  expect(go('/shepherdr', '?place=all', '#accept=GENE-1')).toEqual(['/shepherdr/?place=all#accept=GENE-1'])
  expect(go('/shepherdr/')).toEqual([])
  expect(go('/')).toEqual([])
  expect(go('/shepherdr/index.html', '?place=all')).toEqual([])
})

test('a plan with a spent window reads as used up, in red, in the status bar and the panel', async () => {
  const before = FEED
  FEED = JSON.stringify({ written_at: iso(-30), rows: [row({ name: 'OpenCode Go', provider_id: 'opencodego', plan_label: '', used_pct: 0, windows: [
    { label: 'Weekly', used_pct: 0, window_secs: WEEK, reset_at: iso(320000), group: '' },
    { label: 'Monthly', used_pct: 100, window_secs: 2592000, reset_at: iso(950400), group: '' },
  ] })] })
  try {
    await show('desktop')
    await act(async () => openPlanUsage(true))
    await settle()
    const chips = host.querySelector('footer button')!
    expect(chips.getAttribute('aria-label')).toBe('Plan usage: Go 100% used')
    const reading = [...chips.querySelectorAll<HTMLElement>('span')].find((s) => s.textContent === '100% used')!
    expect(reading.style.color).toBe('#f05252')
    const plans = [...host.querySelectorAll<HTMLElement>('[role=dialog] button')].find((b) => b.textContent === 'Plans')!
    await act(async () => plans.click())
    await settle()
    const head = [...host.querySelectorAll<HTMLElement>('[role=dialog] section span')].find((s) => s.textContent?.startsWith('Monthly limit used up'))!
    expect(head.textContent).toMatch(/^Monthly limit used up · resets [A-Z][a-z]{2} \d{1,2}$/)
    expect(head.style.color).toBe('#f05252')
    expect(host.querySelector('[role=dialog]')!.textContent).not.toContain('Lasts until reset')
  } finally {
    FEED = before
  }
})

test('the Gemini card lists the hidden Claude & GPT pool under its own heading, and the status bar does not', async () => {
  const saved = FEED
  const w = (label: string, used: number, group: string) => ({ label, used_pct: used, window_secs: WEEK, reset_at: iso(300000), group })
  FEED = JSON.stringify({
    written_at: iso(-30),
    rows: [
      row({ name: 'Google AI Pro', provider_id: 'antigravity', plan_label: 'Gemini', used_pct: 43, windows: [w('Gemini · Weekly', 43, 'Gemini')] }),
      row({ name: 'Antigravity Claude', provider_id: 'antigravity', hidden: true, used_pct: 79, windows: [w('Claude & GPT · Weekly', 79, 'Claude & GPT')] }),
      row({ name: 'Meta Muse', provider_id: 'muse', kind: 'nodata', hidden: true, windows: [] }),
    ],
  })
  try {
    await show('desktop')
    await act(async () => (host.querySelector('footer button') as HTMLElement).click())
    await settle()
    expect(host.querySelector('footer')!.textContent).toContain('Gemini')
    expect(host.querySelector('footer')!.textContent).not.toContain('79%')
    const sheet = host.querySelector('[role=dialog]')!.textContent!
    expect(sheet).toContain('Claude & GPT')
    expect(sheet).toContain('79%')
    expect(sheet).toContain('43%')
    expect(sheet).not.toContain('Meta Muse')
  } finally {
    FEED = saved
  }
})
