import { expect, test } from 'bun:test'
import { parseFeed } from './feed.ts'
const now = Date.now()
const window = (group: string, used_pct: number | null, window_secs = 604800) => ({ group, label: `${group} · ${window_secs === 604800 ? 'Weekly' : '5h'}`, used_pct, window_secs, reset_at: new Date(now + 1000000).toISOString() })
const row = (name: string, windows: any[], extra = {}) => ({ name, provider_id: 'antigravity', kind: 'usage', used_pct: 40, windows, ...extra })
const feed = (rows: any[], age = 0) => JSON.stringify({ written_at: new Date(now - age * 1000).toISOString(), rows })
test('Gemini badge ignores busier agy Claude/GPT pools, including when Gemini is full', () => {
  for (const used of [0, 40, 100]) {
    const cards = parseFeed(feed([row('Google AI Pro', [window('Gemini', used), window('Claude & GPT', 85, 18000)]), row('Antigravity Claude', [window('Claude & GPT', 85, 18000)])]), now).cards
    expect(cards.find((c: any) => c.name === 'Google AI Pro')!.chip).toMatchObject({ text: `${used}% used`, used })
    expect(cards.find((c: any) => c.name === 'agy Claude/GPT')!.chip).toBeNull()
    expect(cards.find((c: any) => c.name === 'agy Claude/GPT')!.windows[0].label).toContain('agy Claude/GPT')
  }
})
test('percent labels and bars count up together, including a spent plan', () => {
  for (const used of [0, 25, 100]) {
    const c = parseFeed(feed([row('Claude Max', [window('', used)], { provider_id: 'claude', used_pct: used })]), now).cards[0]
    expect(c.chip).toMatchObject({ used, text: `${used}% used` })
    expect(c.windows[0]).toMatchObject({ used, pct: `${used}% used` })
  }
})
test('missing Gemini weekly data never borrows its five-hour quota or becomes zero', () => {
  const c = parseFeed(feed([row('Google AI Pro', [window('Gemini', null), window('Claude & GPT', 85, 18000)])]), now).cards[0]
  expect(c.chip).toMatchObject({ used: null, text: 'no reading' })
  expect(parseFeed(null, now).state).toBe('missing')
})
test('stale data keeps its last number and says stale', () => {
  const c = parseFeed(feed([row('Google AI Pro', [window('Gemini', 40)])], 1000), now).cards[0]
  expect(c.stale).toBe(true)
  expect(c.chip).toMatchObject({ used: 40, text: '40% used · stale' })
})

test('invalid raw window entries are skipped without hiding any plan', () => {
  const cards = parseFeed(feed([row('Google AI Pro', [null, 1, 'bad', window('Gemini', 40)]), row('Antigravity Claude', [null, window('Claude & GPT', 85, 18000)])]), now).cards
  expect(cards).toHaveLength(2)
  expect(cards.find((c: any) => c.name === 'Google AI Pro')!.chip).toMatchObject({ used: 40, text: '40% used' })
  expect(cards.find((c: any) => c.name === 'agy Claude/GPT')!.chip).toBeNull()
})
