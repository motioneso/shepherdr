import { expect, test } from 'bun:test'
import { Compat } from './compat.ts'

// A restarted Coordinator (hc restart, mods/coordinator/restart.sh) keeps its tab, whose chat block can still name the
// agent it replaced (here with the machine's tailnet name before it). Its tab is the Coordinator's, shown once.
test("a restarted Coordinator's tab shows once, as the Coordinator's", () => {
  const compat = new Compat()
  const terms: Record<string, any> = {
    t2w4: { labels: { 'herdr.role': 'coordinator', 'herdr.coordinator.tab': 'tbA' }, status: { app: 'claude-code', state: 'working' } },
    t9: { labels: {}, foreground: { name: 'bash' } },
  }
  Object.assign(compat, { terminalsOf: (a: string) => terms[a] ?? null })
  const input = { host: 'test', user: 'test', machines: [{ name: 'test', here: true, state: 'connected' }], sections: [], rows: [],
    spaces: [{ id: 'sp1', name: 'home-assistant', folder: '/tmp/ha', machine: null, assistant: 't2w4', assistantStatus: 'working',
      tabs: [{ id: 'tbA', name: 'HA Coordinator', terminals: ['xbmx-1/t2rm'] }, { id: 'tbB', name: 'Shell', terminals: ['t9'] }] }] }
  const place: any = compat.snapshot(input as any).places[0]
  expect(place.assistantTab).toMatchObject({ id: 'tbA', name: 'HA Coordinator', live: true })
  expect(place.tabs.map((t: any) => t.id)).toEqual(['tbB'])
})
