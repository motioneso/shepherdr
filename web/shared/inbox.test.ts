import { describe, expect, test } from 'bun:test'
import {
  addressOf,
  badgeCount,
  chatDestination,
  doneArgs,
  doneCards,
  fallbackAgent,
  fallbackTarget,
  freshCards,
  linkify,
  openCards,
  openCount,
  replyLine,
  reroutedLabel,
  reroutedReplyLine,
  type FallbackAgent,
  type InboxCard,
} from './inbox.ts'

const card = (over: Partial<InboxCard> = {}): InboxCard => ({
  id: 'c-1',
  kind: 'question',
  title: 'Pick a branch',
  body: 'Which branch?',
  terminal: 't1',
  task: 'GENE-20',
  options: ['A', 'B'],
  created: 1000,
  state: 'open',
  reply: '',
  answered_at: 0,
  space: 'sp1',
  tab: 'tb1',
  ...over,
})

describe('shared/inbox pure card helpers', () => {
  test('openCards returns open cards newest created first', () => {
    const out = openCards([
      card({ id: 'old', created: 100 }),
      card({ id: 'done', state: 'done', created: 999 }),
      card({ id: 'new', created: 500 }),
    ])
    expect(out.map((c) => c.id)).toEqual(['new', 'old'])
  })

  test('doneCards returns done cards newest answered_at first, capped at limit', () => {
    const many = Array.from({ length: 35 }, (_, i) =>
      card({ id: `d-${i}`, state: 'done', answered_at: i * 100 }),
    )
    const out = doneCards([card({ id: 'open', state: 'open' }), ...many])
    expect(out).toHaveLength(30)
    expect(out[0].id).toBe('d-34')
    expect(out[29].id).toBe('d-5')
  })

  test('badgeCount counts only open cards', () => {
    expect(badgeCount([card({ id: 'a' }), card({ id: 'b', state: 'done' }), card({ id: 'c' })])).toBe(2)
  })

  test('replyLine and reroutedReplyLine format direct and rerouted replies', () => {
    expect(replyLine(card({ task: 'GENE-20', title: 'Foo' }), 'Yes')).toBe('Re: GENE-20 - Yes')
    expect(replyLine(card({ task: '', title: 'Foo' }), 'Yes')).toBe('Re: Foo - Yes')
    expect(reroutedReplyLine(card({ task: 'GENE-12', title: 'Foo' }), 'Ship it')).toBe(
      'Re: GENE-12 - Ship it (sent to you because the GENE-12 agent has ended)',
    )
    expect(reroutedReplyLine(card({ task: '', title: 'Deploy?' }), 'Go')).toBe(
      'Re: Deploy? - Go (sent to you because the agent that posted this has ended)',
    )
    expect(reroutedLabel('Ranger')).toBe('Sent to the Ranger coordinator')
    expect(reroutedLabel('')).toBe('Sent to the space coordinator')
  })

  test('addressOf prefixes remote machine and returns null without terminal', () => {
    expect(addressOf(null, card({ terminal: 't2bc' }))).toBe('t2bc')
    expect(addressOf('xbmx-1', card({ terminal: 't2bc' }))).toBe('xbmx-1/t2bc')
    expect(addressOf('xbmx-1', card({ terminal: '' }))).toBeNull()
  })

  test('fallbackTarget finds coordinator by marker, tab name like Ranger Coordinator, or long-lived non-worker agent, never task workers or other spaces', () => {
    // Tab named "Ranger Coordinator" found even without role/template marker
    const ranger: FallbackAgent[] = [
      { address: 't-other', space: 'sp-other', tab: 'tb0', tab_name: 'Moss Coordinator', role: 'coordinator' },
      { address: 't-ranger', space: 'sp-ranger', tab: 'tb1', tab_name: 'Ranger Coordinator', space_name: 'Ranger' },
    ]
    expect(fallbackTarget(ranger, null, card({ space: 'sp-ranger', tab: 'tb-gone' }))).toBe('t-ranger')
    expect(fallbackAgent(ranger, null, card({ space: 'sp-ranger', tab: 'tb-gone' }))?.space_name).toBe('Ranger')

    // "Claude Code" coordinator found by reliable marker (role=coordinator or template=assistant)
    const general: FallbackAgent[] = [
      { address: 't-worker', space: 'sp-gen', tab: 'tb-w', tab_name: 'Claude Code', task: 'general#125', parent: 't-coord' },
      { address: 't-coord-role', space: 'sp-gen', tab: 'tb-c', tab_name: 'Claude Code', role: 'coordinator', space_name: 'general' },
    ]
    expect(fallbackTarget(general, null, card({ space: 'sp-gen', tab: 'tb-w' }))).toBe('t-coord-role')

    const byTemplate: FallbackAgent[] = [
      { address: 't-other-agent', space: 'sp-gen', tab: 'tb-a', tab_name: 'Work' },
      { address: 't-coord-tpl', space: 'sp-gen', tab: 'tb-c', tab_name: 'Claude Code', template: 'assistant' },
    ]
    expect(fallbackTarget(byTemplate, null, card({ space: 'sp-gen', tab: 'tb-a' }))).toBe('t-coord-tpl')

    // Task workers and reviewers are NEVER chosen as coordinator, even in a Coordinator tab or the card's own tab
    const onlyWorkers: FallbackAgent[] = [
      { address: 't-w1', space: 'sp-moss', tab: 'tb-c', tab_name: 'Moss Coordinator', task: 'jarvis#480', parent: 't-dead' },
      { address: 't-w2', space: 'sp-moss', tab: 'tb1', tab_name: 'Coordinator', role: 'worker' },
      { address: 't-w3', space: 'sp-moss', tab: 'tb1', tab_name: 'Work', parent: 't-dead' },
      { address: 't-w4', space: 'sp-moss', tab: 'tb1', tab_name: 'Coordinator', role: 'reviewer' },
      { address: 't-other-coord', space: 'sp-other', tab: 'tb0', tab_name: 'Ranger Coordinator', role: 'coordinator' },
    ]
    expect(fallbackTarget(onlyWorkers, null, card({ space: 'sp-moss', tab: 'tb1' }))).toBeNull()

    // A coordinator with a parent terminal (no task label) is still recognized as coordinator
    expect(
      fallbackTarget(
        [{ address: 't-coord-parent', space: 'sp-gen', tab: 'tb-c', tab_name: 'Claude Code', role: 'coordinator', parent: 't-root' }],
        null,
        card({ space: 'sp-gen', tab: 'tb-gone' }),
      ),
    ).toBe('t-coord-parent')

    // Fallback to long-lived non-worker agent in the same space when no marker or Coordinator tab exists
    const noMarker: FallbackAgent[] = [
      { address: 't-worker', space: 'sp1', tab: 'tb1', tab_name: 'Work', task: 'GENE-1', parent: 't-long' },
      { address: 't-long', space: 'sp1', tab: 'tb2', tab_name: 'Claude Code' },
    ]
    expect(fallbackTarget(noMarker, null, card({ space: 'sp1', tab: 'tb1' }))).toBe('t-long')

    // Remote machine scoping: other machines are never chosen
    expect(
      fallbackTarget(
        [{ address: 'm1/t9', space: 'm1/sp1', tab: 'm1/tb2', tab_name: 'Assistant' }],
        'm1',
        card({ space: 'sp1', tab: 'tb1' }),
      ),
    ).toBe('m1/t9')
    expect(fallbackTarget(ranger, 'm1', card({ space: 'sp-ranger', tab: 'tb1' }))).toBeNull()
  })

  test('doneArgs joins reply and sent-to to flags so leading dashes work', () => {
    expect(doneArgs(card({ id: 'c-1' }), '')).toEqual(['done', 'c-1'])
    expect(doneArgs(card({ id: 'c-1' }), '-no-wait')).toEqual(['done', 'c-1', '--reply=-no-wait'])
    expect(doneArgs(card({ id: 'c-1' }), 'Yes', 'Sent to the Ranger coordinator')).toEqual([
      'done',
      'c-1',
      '--reply=Yes',
      '--sent-to=Sent to the Ranger coordinator',
    ])
  })

  test('linkify turns bare URLs into markdown links while preserving existing links and trailing punctuation', () => {
    expect(linkify('See https://example.com/a, ok.')).toBe('See [https://example.com/a](https://example.com/a), ok.')
    expect(linkify('Already [here](https://example.com) and <https://a.test>')).toBe(
      'Already [here](https://example.com) and <https://a.test>',
    )
  })
})

describe('chatDestination', () => {
  const places = [{ id: 'sp1', machine: 'local' }, { id: 'vm/sp9', machine: 'vm' }]
  test('a known task opens its chat', () => {
    expect(chatDestination({ task: 'GENE-1', space: 'sp1', machine: null }, [{ id: 'sp1:GENE-1', ref: 'GENE-1', place: 'sp1' }, { id: 'sp2:GENE-1', ref: 'GENE-1', place: 'sp2' }], places)).toEqual({ task: 'sp1:GENE-1' })
  })
  test('a card with no task opens its space coordinator', () => {
    expect(chatDestination({ task: '', space: 'sp1', machine: null }, [], places)).toEqual({ place: 'sp1' })
    expect(chatDestination({ task: '', space: 'sp9', machine: 'vm' }, [], places)).toEqual({ place: 'vm/sp9' })
  })
  test('nowhere when nothing matches', () => {
    expect(chatDestination({ task: 'X-1', space: '', machine: null }, [], places)).toBeNull()
  })
})

describe('new cards and the open count', () => {
  const at = 100_000
  test('freshCards returns only open cards the earlier list did not have, oldest first', () => {
    const was = [card({ id: 'a', created: at - 5000 })]
    const now = [card({ id: 'a', created: at - 5000 }), card({ id: 'c', created: at - 1000 }), card({ id: 'b', created: at - 3000 }), card({ id: 'd', state: 'done', created: at - 500 })]
    expect(freshCards(was, now, at).map((c) => c.id)).toEqual(['b', 'c'])
  })
  test('a card from another machine with the same id is a different card', () => {
    const was = [card({ id: 'a', created: at - 1000 })]
    expect(freshCards(was, [...was, card({ id: 'a', machine: 'vm', created: at - 1000 })], at)).toHaveLength(1)
  })
  test('the same card listed twice is announced once', () => {
    const a = card({ id: 'a', created: at - 1000 })
    expect(freshCards([], [a, { ...a }], at)).toHaveLength(1)
  })
  test('an old card that only now loaded (a late machine) is not announced', () => {
    expect(freshCards([], [card({ id: 'x', created: at - 10 * 60_000 })], at)).toHaveLength(0)
  })
  test('openCount counts open cards once, drops when one is answered, and is zero when none are open', () => {
    const a = card({ id: 'a' }), b = card({ id: 'b' })
    expect(openCount([a, b, { ...a }])).toBe(2)
    expect(openCount([a, { ...b, state: 'done' }])).toBe(1)
    expect(openCount([{ ...a, state: 'done' }])).toBe(0)
  })
})
