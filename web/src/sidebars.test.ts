import { expect, test } from 'bun:test'
import { BASE, showPanel, canDock } from './sidebars.ts'

test('showing the panel on a narrow window does not take focus', () => {
  const sb = showPanel(BASE, true, 900)
  expect(sb.panelOpen).toBe(true)
  expect(sb.focus).toBe(false)
})

test('hiding the panel clears an automatic focus and the widened state', () => {
  const sb = showPanel({ ...BASE, panelOpen: true, wide: true, focus: true, focusAuto: true }, false, 900)
  expect(sb).toMatchObject({ panelOpen: false, wide: false, focus: false, focusAuto: false })
})

test('an open panel takes no width from the docked columns', () => {
  const open = { ...BASE, panelOpen: true }
  expect(canDock(open, 1200)).toBe(canDock(BASE, 1200))
})
