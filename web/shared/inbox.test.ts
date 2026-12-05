import { describe, expect, test } from 'bun:test'
import { addressOf, chatDestination, badgeCount, doneArgs, doneCards, fallbackTarget, freshCards, linkify, openCount, openCards, replyLine, type InboxCard } from './inbox.ts'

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

  test('replyLine uses task ref when present, else title', () => {
    expect(replyLine(card({ task: 'GENE-20', title: 'Foo' }), 'Yes')).toBe('Re: GENE-20 - Yes')
    expect(replyLine(card({ task: '', title: 'Foo' }), 'Yes')).toBe('Re: Foo - Yes')
  })

  test('addressOf prefixes remote machine and returns null without terminal', () => {
    expect(addressOf(null, card({ terminal: 't2bc' }))).toBe('t2bc')
    expect(addressOf('xbmx-1', card({ terminal: 't2bc' }))).toBe('xbmx-1/t2bc')
    expect(addressOf('xbmx-1', card({ terminal: '' }))).toBeNull()
  })

  test('fallbackTarget prefers Coordinator/Assistant in same space, then same tab', () => {
    const agents = [
      { address: 't-other', space: 'sp2', tab: 'tb1', tab_name: 'Coordinator' },
      { address: 't-tab', space: 'sp1', tab: 'tb1', tab_name: 'Shell' },
      { address: 't-coord', space: 'sp1', tab: 'tb0', tab_name: 'Coordinator' },
    ]
    expect(fallbackTarget(agents, null, card({ space: 'sp1', tab: 'tb1' }))).toBe('t-coord')
    expect(
      fallbackTarget(
        agents.filter((a) => a.address !== 't-coord'),
        null,
        card({ space: 'sp1', tab: 'tb1' }),
      ),
    ).toBe('t-tab')
    expect(
      fallbackTarget(
        [{ address: 'm1/t9', space: 'm1/sp1', tab: 'm1/tb2', tab_name: 'Assistant' }],
        'm1',
        card({ space: 'sp1', tab: 'tb1' }),
      ),
    ).toBe('m1/t9')
    expect(fallbackTarget(agents, 'm1', card({ space: 'sp1', tab: 'tb1' }))).toBeNull()
  })

  test('doneArgs joins reply to --reply= so leading dashes work', () => {
    expect(doneArgs(card({ id: 'c-1' }), '')).toEqual(['done', 'c-1'])
    expect(doneArgs(card({ id: 'c-1' }), '-no-wait')).toEqual(['done', 'c-1', '--reply=-no-wait'])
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

test('linkify leaves a URL inside a code block or code span exactly as written', () => {
  const block = '```bash\ncurl -fsSL https://example.test/install.sh | bash\n```'
  expect(linkify(block)).toBe(block)
  expect(linkify('run `curl https://example.test/x` now')).toBe('run `curl https://example.test/x` now')
  expect(linkify('see https://a.test/b.\n\n' + block)).toBe('see [https://a.test/b](https://a.test/b).\n\n' + block)
  expect(linkify('```\nunclosed https://a.test')).toBe('```\nunclosed https://a.test')
})
