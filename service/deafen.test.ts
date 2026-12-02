import { expect, test } from 'bun:test'
import { Compat } from './compat.ts'

test('header snapshot follows guard capability, held count and external CLI toggles', () => {
  const compat = new Compat()
  let labels: Record<string, string> = { 'herdr.role': 'coordinator' }
  Object.assign(compat, { terminalsOf: () => ({ labels, status: { app: 'claude-code', state: 'idle' } }) })
  const input = { host: 'test', user: 'test', machines: [{ name: 'test', here: true, state: 'connected' }],
    sections: [], rows: [], spaces: [{ id: 'space', name: 'test', folder: '/tmp/test', machine: null,
      assistant: 'test-terminal', assistantStatus: 'idle', tabs: [] }] }
  const place = () => compat.snapshot(input).places[0]
  expect(place()).toMatchObject({ deafened: false, deafenGuard: false, deafenHeld: 0 })
  labels = { ...labels, 'herdr.deafen.guard': '1', 'herdr.deafened': '1', 'herdr.deafen.held': '2' }
  expect(place()).toMatchObject({ deafened: true, deafenGuard: true, deafenHeld: 2 })
  labels = { ...labels, 'herdr.deafened': '0', 'herdr.deafen.held': '0' }
  expect(place()).toMatchObject({ deafened: false, deafenGuard: true, deafenHeld: 0 })
})
