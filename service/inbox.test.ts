import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Inbox } from './inbox.ts'
import { INBOX_GONE } from '../web/shared/inbox.ts'

const HERDR_INBOX = join(import.meta.dir, '..', 'ben', 'bin', 'herdr-inbox')
const dirs: string[] = []

function makeDir() {
  const d = mkdtempSync(join(tmpdir(), 'shepherdr-inbox-test-'))
  dirs.push(d)
  return d
}

function writeCard(dir: string, card: Record<string, unknown>) {
  writeFileSync(join(dir, `${card.id}.json`), JSON.stringify(card))
}

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

describe('service/inbox', () => {
  test('reads local cards in desktop order (open newest first, done newest answered_at first, skipping bad files)', () => {
    const dir = makeDir()
    writeCard(dir, { id: 'c-old', kind: 'question', title: 'Old', body: 'b', terminal: 't1', task: '', options: [], created: 100, state: 'open', reply: '', answered_at: 0, space: '', tab: '' })
    writeCard(dir, { id: 'c-new', kind: 'answer', title: 'New', body: 'b', terminal: 't2', task: 'GENE-1', options: [], created: 500, state: 'open', reply: '', answered_at: 0, space: '', tab: '' })
    writeCard(dir, { id: 'c-d1', kind: 'question', title: 'Done1', body: 'b', terminal: 't3', task: '', options: [], created: 50, state: 'done', reply: 'ok', answered_at: 200, space: '', tab: '' })
    writeCard(dir, { id: 'c-d2', kind: 'question', title: 'Done2', body: 'b', terminal: 't4', task: '', options: [], created: 60, state: 'done', reply: 'yes', answered_at: 400, space: '', tab: '' })
    writeFileSync(join(dir, 'broken.json'), '{not json')
    writeFileSync(join(dir, 'c-tmp.json.tmp.123'), '{}')

    const inbox = new Inbox({ dir, cli: HERDR_INBOX })
    inbox.readLocal()
    expect(inbox.data().cards.map((c) => c.id)).toEqual(['c-new', 'c-old', 'c-d2', 'c-d1'])
  })

  test('reply sends formatted line to posting terminal and marks card done on disk via herdr-inbox', async () => {
    const dir = makeDir()
    writeCard(dir, {
      id: 'c-reply-1',
      kind: 'question',
      title: 'Deploy?',
      body: 'Ready to ship?',
      terminal: 't42',
      task: 'GENE-20',
      options: ['Ship it', '-hold'],
      created: 1000,
      state: 'open',
      reply: '',
      answered_at: 0,
      space: 'sp1',
      tab: 'tb1',
    })

    const sent: { addr: string; text: string }[] = []
    const inbox = new Inbox({
      dir,
      cli: HERDR_INBOX,
      send: async (addr, text) => {
        sent.push({ addr, text })
        return { code: 0, stdout: '{}', stderr: '' }
      },
    })
    inbox.readLocal()

    const res = await inbox.reply('c-reply-1', '-hold')
    expect(res.ok).toBe(true)
    expect(res.sentTo).toBe('t42')
    expect(sent).toEqual([{ addr: 't42', text: 'Re: GENE-20 - -hold' }])

    const saved = JSON.parse(readFileSync(join(dir, 'c-reply-1.json'), 'utf8'))
    expect(saved.state).toBe('done')
    expect(saved.reply).toBe('-hold')
    expect(saved.answered_at).toBeGreaterThan(0)
    expect(inbox.data().cards[0].state).toBe('done')
    expect(inbox.data().cards[0].reply).toBe('-hold')
  })

  test('reply falls back to space Coordinator when posting terminal is gone, and fails with INBOX_GONE when nobody is reachable', async () => {
    const dir = makeDir()
    writeCard(dir, {
      id: 'c-fb-1',
      kind: 'question',
      title: 'Fallback card',
      body: 'Hello',
      terminal: 't-dead',
      task: '',
      options: ['Go'],
      created: 1000,
      state: 'open',
      reply: '',
      answered_at: 0,
      space: 'sp1',
      tab: 'tb1',
    })

    const tried: string[] = []
    const inbox = new Inbox({
      dir,
      cli: HERDR_INBOX,
      send: async (addr) => {
        tried.push(addr)
        return addr === 't-coord' ? { code: 0, stdout: '{}', stderr: '' } : { code: 1, stdout: '', stderr: 'gone' }
      },
    })
    inbox.spaces = () => [{ id: 'sp1', assistant: 't-coord', tabs: [] }]
    inbox.readLocal()

    const res = await inbox.reply('c-fb-1', 'Go')
    expect(res.sentTo).toBe('t-coord')
    expect(tried).toEqual(['t-dead', 't-coord'])

    // Card with no live terminal and no space fallback fails cleanly without closing the card
    writeCard(dir, {
      id: 'c-gone',
      kind: 'question',
      title: 'Orphan',
      body: 'Nobody home',
      terminal: 't-dead',
      task: '',
      options: [],
      created: 2000,
      state: 'open',
      reply: '',
      answered_at: 0,
      space: 'sp-missing',
      tab: '',
    })
    inbox.readLocal()
    await expect(inbox.reply('c-gone', 'Hi')).rejects.toThrow(INBOX_GONE)
    const stillOpen = JSON.parse(readFileSync(join(dir, 'c-gone.json'), 'utf8'))
    expect(stillOpen.state).toBe('open')
  })

  test('dismiss marks an answer card read with empty reply and rejects invalid ids', async () => {
    const dir = makeDir()
    writeCard(dir, {
      id: 'c-ans-1',
      kind: 'answer',
      title: 'Build finished',
      body: 'All checks passed.',
      terminal: '',
      task: 'GENE-20',
      options: [],
      created: 1000,
      state: 'open',
      reply: '',
      answered_at: 0,
      space: '',
      tab: '',
    })

    const inbox = new Inbox({ dir, cli: HERDR_INBOX })
    inbox.readLocal()
    const res = await inbox.dismiss('c-ans-1')
    expect(res.ok).toBe(true)

    const saved = JSON.parse(readFileSync(join(dir, 'c-ans-1.json'), 'utf8'))
    expect(saved.state).toBe('done')
    expect(saved.reply).toBe('')
    expect(saved.answered_at).toBeGreaterThan(0)

    // Dismissing an already-done card is idempotent
    expect((await inbox.dismiss('c-ans-1')).ok).toBe(true)
    // Replying to a done card is refused
    await expect(inbox.reply('c-ans-1', 'late')).rejects.toThrow('already answered')
    // Path traversal id is refused
    await expect(inbox.dismiss('../evil')).rejects.toThrow('Bad card id')
  })

  test('reads remote machine cards and routes remote reply with machine prefix', async () => {
    const dir = makeDir()
    const remoteCalls: { machine: string; argv: string[] }[] = []
    const sent: { addr: string; text: string }[] = []
    const remoteCard = {
      id: 'c-rem-1',
      kind: 'question',
      title: 'Remote question',
      body: 'From abl10',
      terminal: 't7',
      task: 'REM-3',
      options: ['Yes'],
      created: 3000,
      state: 'open',
      reply: '',
      answered_at: 0,
      space: 'sp9',
      tab: 'tb1',
    }
    const inbox = new Inbox({
      dir,
      cli: HERDR_INBOX,
      send: async (addr, text) => {
        sent.push({ addr, text })
        return { code: 0, stdout: '{}', stderr: '' }
      },
      execRemote: async (machine, argv) => {
        remoteCalls.push({ machine, argv })
        if (argv.some((a) => a.includes('list'))) {
          return { code: 0, stdout: JSON.stringify({ cards: [remoteCard] }), stderr: '' }
        }
        return { code: 0, stdout: '', stderr: '' }
      },
    })
    inbox.machines = () => ['abl10']
    await inbox.readRemote()
    expect(inbox.data().cards).toHaveLength(1)
    expect(inbox.data().cards[0].machine).toBe('abl10')

    const res = await inbox.reply('c-rem-1', 'Yes', 'abl10')
    expect(res.sentTo).toBe('abl10/t7')
    expect(sent).toEqual([{ addr: 'abl10/t7', text: 'Re: REM-3 - Yes' }])
    expect(remoteCalls.some((c) => c.machine === 'abl10' && c.argv.includes('--reply=Yes'))).toBe(true)
  })
})
