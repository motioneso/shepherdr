import * as U from '@core/usage.js'

// Web presentation: quota numbers always count upward. Money retains its unit.
// The compact Gemini reading follows GENE-139: its own weekly pool only.
export function parseFeed(text: string | null, now = Date.now()) {
  const feed = U.parseFeed(text, now)
  let rows: any[] = []
  try { rows = JSON.parse(text ?? '').rows ?? [] } catch { /* core reports missing/broken */ }
  for (const c of feed.cards) {
    const raw = rows.find((r: any) => r?.name === c.name)
    const rawWindows = Array.isArray(raw?.windows) ? raw.windows.filter((w: any) => w && typeof w === 'object') : []
    const agyClaude = c.provider === 'antigravity' && (c.name === 'Antigravity Claude' ||
      (rawWindows.length && rawWindows.every((w: any) => w.group === 'Claude & GPT')))
    if (agyClaude) {
      c.name = 'agy Claude/GPT'
      c.chip = null
    } else if (c.provider === 'antigravity' && c.kind !== 'nodata') {
      const w = rawWindows.find((w: any) => w.group === 'Gemini' && w.window_secs === 604800)
      const used = typeof w?.used_pct === 'number' && Number.isFinite(w.used_pct) ? w.used_pct : null
      const p = c.stale || used === null ? null : U.pace(w, now)
      c.chip = { text: used === null ? 'no reading' : `${Math.round(used)}%`, used,
        tone: used !== null && used >= 100 ? 'spent' : p?.tone ?? 'plain',
        expected: p?.expected ?? null, over: U.overshoot(used, p) }
    }
    if (!c.stale && /in deficit|in reserve|On pace/.test(c.status.text)) {
      const primary = c.windows.find((w: any) => w.primary)
      if (primary?.used !== null && primary?.used !== undefined) c.status.text = `${Math.round(primary.used)}% used`
    }
    for (const w of c.windows) {
      if (w.used !== null) w.pct += ' used'
      w.label = w.label.replace('Claude & GPT', 'agy Claude/GPT')
    }
    if (c.chip?.used !== null && c.chip?.used !== undefined) {
      c.chip.text = `${Math.round(c.chip.used)}% used`
    }
    // Keep last readings, but make their age visible even in the small badge.
    if (c.chip && c.stale) c.chip.text += ' · stale'
  }
  return { ...feed, state: feed.state as 'fresh' | 'stale' | 'missing' | 'broken' }
}
