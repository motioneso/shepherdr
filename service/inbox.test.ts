import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

  test('reply with a screenshot sends its path after the words, copies it for another machine, and refuses other paths', async () => {
    const dir = makeDir()
    writeCard(dir, { id: 'c-pic', kind: 'question', title: 'Look', body: 'b', terminal: 't42', task: 'GENE-9', options: [], created: 1, state: 'open', reply: '', answered_at: 0, space: '', tab: '' })
    const att = join(process.env.HERDR_APP_HOME || join(require('node:os').homedir(), '.config', 'herdr-app'), 'data', 'chat-attach')
    mkdirSync(att, { recursive: true })
    const shot = join(att, 'web-abc-shot.png')
    writeFileSync(shot, 'x')
    const sent: { addr: string; text: string }[] = []
    const inbox = new Inbox({ dir, cli: HERDR_INBOX, send: async (addr, text) => (sent.push({ addr, text }), { code: 0, stdout: '{}', stderr: '' }) })
    inbox.readLocal()
    await expect(inbox.reply('c-pic', 'see', null, [join(att, '..')])).rejects.toThrow("isn't one sent from here")
    await expect(inbox.reply('c-pic', 'see', null, [join(att, 'nope.png')])).rejects.toThrow("isn't one sent from here")
    await expect(inbox.reply('c-pic', 'see', null, ['/etc/passwd'])).rejects.toThrow("isn't one sent from here")
    await expect(inbox.reply('c-pic', '', null, [])).rejects.toThrow('Write a reply first.')
    const res = await inbox.reply('c-pic', '', null, [shot])
    expect(res.ok).toBe(true)
    expect(sent).toEqual([{ addr: 't42', text: `Re: GENE-9 - (see the attached files)\n${shot}` }])
    expect(JSON.parse(readFileSync(join(dir, 'c-pic.json'), 'utf8')).reply).toBe('(attached: shot.png)')
  })

  test('reply to an agent on another machine copies the file there and sends the landed path', async () => {
    const dir = makeDir()
    writeCard(dir, { id: 'c-rem', kind: 'question', title: 'Look', body: 'b', terminal: 't7', task: '', options: [], created: 1, state: 'open', reply: '', answered_at: 0, space: '', tab: '' })
    const shot = join(process.env.HERDR_APP_HOME || join(require('node:os').homedir(), '.config', 'herdr-app'), 'data', 'chat-attach', 'web-abc-shot.png')
    writeFileSync(shot, 'x')
    const sent: string[] = []
    const inbox = new Inbox({ dir, cli: HERDR_INBOX, send: async (_a, text) => (sent.push(text), { code: 0, stdout: '{}', stderr: '' }), put: async (_a, p) => `/remote/${p.split('/').pop()}` })
    inbox.readLocal()
    // a card from a connected machine is addressed machine/terminal
    ;(inbox as any).findCard = () => ({ id: 'c-rem', machine: 'laptop', terminal: 't7', task: '', title: 'Look', state: 'open', space: '', tab: '', options: [] })
    ;(inbox as any).runDone = async () => {}
    ;(inbox as any).closeLocal = (c: any, r: string) => ({ ...c, reply: r })
    await inbox.reply('c-rem', 'here', 'laptop', [shot])
    expect(sent[0]).toContain('/remote/web-abc-shot.png')
    expect(sent[0]).not.toContain('chat-attach')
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

    const tried: { addr: string; text: string }[] = []
    const inbox = new Inbox({
      dir,
      cli: HERDR_INBOX,
      send: async (addr, text) => {
        tried.push({ addr, text })
        return addr === 't-coord' ? { code: 0, stdout: '{}', stderr: '' } : { code: 1, stdout: '', stderr: 'gone' }
      },
    })
    inbox.spaces = () => [{ id: 'sp1', name: 'Ranger', assistant: 't-coord', tabs: [] }]
    inbox.readLocal()

    const res = await inbox.reply('c-fb-1', 'Go')
    expect(res.sentTo).toBe('t-coord')
    expect(res.sentToLabel).toBe('Sent to the Ranger coordinator')
    expect(tried).toEqual([
      { addr: 't-dead', text: 'Re: Fallback card - Go' },
      { addr: 't-coord', text: 'Re: Fallback card - Go (sent to you because the agent that posted this has ended)' },
    ])
    const savedFb = JSON.parse(readFileSync(join(dir, 'c-fb-1.json'), 'utf8'))
    expect(savedFb.sent_to).toBe('Sent to the Ranger coordinator')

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
    // Path traversal and leading-dash ids are refused
    await expect(inbox.dismiss('../evil')).rejects.toThrow('Bad card id')
    await expect(inbox.dismiss('-flag')).rejects.toThrow('Bad card id')
  })

  test('fallbackAgents skips plain interactive shells and only targets live agent terminals', async () => {
    const dir = makeDir()
    writeCard(dir, {
      id: 'c-shell-only',
      kind: 'question',
      title: 'Shell only space',
      body: 'Do not type into bash',
      terminal: 't-dead',
      task: 'GENE-20',
      options: ['rm -rf /'],
      created: 1000,
      state: 'open',
      reply: '',
      answered_at: 0,
      space: 'sp1',
      tab: 'tb1',
    })

    const sent: string[] = []
    const inbox = new Inbox({
      dir,
      cli: HERDR_INBOX,
      send: async (addr) => {
        sent.push(addr)
        return addr === 't-dead' ? { code: 1, stdout: '', stderr: 'gone' } : { code: 0, stdout: '{}', stderr: '' }
      },
    })
    // Mock hub with a plain bash shell in the Coordinator tab
    inbox.hub = {
      terminals: new Map([
        ['t-bash', { address: 't-bash', state: 'live', foreground: { name: 'bash' }, labels: {} }],
      ]),
    } as any
    inbox.spaces = () => [{ id: 'sp1', assistant: null, tabs: [{ id: 'tb1', name: 'Coordinator', terminals: ['t-bash'] }] }]
    inbox.readLocal()

    await expect(inbox.reply('c-shell-only', 'rm -rf /')).rejects.toThrow(INBOX_GONE)
    expect(sent).toEqual(['t-dead'])

    // Now add a real agent after the shell in the same tab: fallback must pick the agent, never the shell
    ;(inbox.hub!.terminals as Map<string, any>).set('t-agent', {
      address: 't-agent',
      state: 'live',
      foreground: { name: 'claude' },
      labels: {},
    })
    inbox.spaces = () => [{ id: 'sp1', assistant: null, tabs: [{ id: 'tb1', name: 'Work', terminals: ['t-bash', 't-agent'] }] }]
    const res = await inbox.reply('c-shell-only', 'Go ahead')
    expect(res.sentTo).toBe('t-agent')
  })

  test('disconnected remote machine keeps cached cards and appears in down, and concurrent readRemote calls do not stack', async () => {
    const dir = makeDir()
    let calls = 0
    let releaseFirst: (() => void) | null = null
    const remoteCard = {
      id: 'c-rem-2',
      kind: 'question',
      title: 'Cached remote',
      body: 'Body',
      terminal: 't7',
      task: '',
      options: [],
      created: 4000,
      state: 'open',
      reply: '',
      answered_at: 0,
      space: '',
      tab: '',
    }
    const inbox = new Inbox({
      dir,
      cli: HERDR_INBOX,
      execRemote: async () => {
        calls++
        if (calls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve
          })
        }
        return { code: 0, stdout: JSON.stringify({ cards: [remoteCard] }), stderr: '' }
      },
    })
    let connected = ['abl10']
    inbox.machines = () => connected
    inbox.knownMachines = () => ['abl10']

    const p1 = inbox.readRemote()
    const p2 = inbox.readRemote()
    expect(calls).toBe(1)
    releaseFirst!()
    await Promise.all([p1, p2])
    expect(inbox.data().cards.map((c) => c.id)).toEqual(['c-rem-2'])
    expect(inbox.data().down).toBeUndefined()

    // Machine disconnects (still known, not connected): cached card stays and machine shows as down
    connected = []
    await inbox.readRemote()
    expect(inbox.data().cards.map((c) => c.id)).toEqual(['c-rem-2'])
    expect(inbox.data().down).toEqual(['abl10'])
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

  test('reroutes ended task agent reply to Ranger Coordinator tab, Claude Code by marker, resolves missing space from task, and never picks task workers or other spaces', async () => {
    const dir = makeDir()
    writeCard(dir, {
      id: 'c-ranger',
      kind: 'question',
      title: 'Decimate ranger?',
      body: 'Keep high poly?',
      terminal: 't-dead-r',
      task: 'RG-566',
      options: [],
      created: 1000,
      state: 'open',
      reply: '',
      answered_at: 0,
      space: '',
      tab: '',
    })
    writeCard(dir, {
      id: 'c-general',
      kind: 'question',
      title: 'Merge PR?',
      body: 'Ready?',
      terminal: 't-dead-g',
      task: 'GENE-12',
      options: [],
      created: 2000,
      state: 'open',
      reply: '',
      answered_at: 0,
      space: 'sp-gen',
      tab: 'tb-gone',
    })
    writeCard(dir, {
      id: 'c-workers-only',
      kind: 'question',
      title: 'No coord here',
      body: 'Only workers',
      terminal: 't-dead-m',
      task: 'JS-9',
      options: [],
      created: 3000,
      state: 'open',
      reply: '',
      answered_at: 0,
      space: 'sp-moss',
      tab: 'tb-moss',
    })

    const sent: { addr: string; text: string }[] = []
    const inbox = new Inbox({
      dir,
      cli: HERDR_INBOX,
      send: async (addr, text) => {
        sent.push({ addr, text })
        return addr.startsWith('t-dead') ? { code: 1, stdout: '', stderr: 'gone' } : { code: 0, stdout: '{}', stderr: '' }
      },
    })
    inbox.hub = {
      terminals: new Map<string, any>([
        ['t-ranger-coord', { address: 't-ranger-coord', state: 'live', foreground: { name: 'claude' }, labels: {} }],
        ['t-gen-worker', { address: 't-gen-worker', state: 'live', foreground: { name: 'claude' }, parent: 't-gen-coord', labels: { 'herdr.task': 'general#99' } }],
        ['t-gen-coord', { address: 't-gen-coord', state: 'live', foreground: { name: 'claude' }, template: 'assistant', labels: {} }],
        ['t-moss-worker', { address: 't-moss-worker', state: 'live', foreground: { name: 'claude' }, parent: 't-gone', labels: { 'herdr.task': 'jarvis#480' } }],
      ]),
    } as any
    inbox.spaces = () => [
      { id: 'sp-ranger', name: 'Ranger', folder: '/proj/ranger', assistant: null, tabs: [{ id: 'tb-rc', name: 'Ranger Coordinator', terminals: ['t-ranger-coord'] }] },
      { id: 'sp-gen', name: 'general', folder: '/proj/general', assistant: null, tabs: [{ id: 'tb-gc', name: 'Claude Code', terminals: ['t-gen-worker', 't-gen-coord'] }] },
      { id: 'sp-moss', name: 'Moss', folder: '/proj/moss', assistant: null, tabs: [{ id: 'tb-moss', name: 'Moss Coordinator', terminals: ['t-moss-worker'] }] },
    ]
    inbox.tasks = () => [
      { ref: 'RG-566', space: 'sp-ranger', folder: '/proj/ranger', machine: null },
    ]
    inbox.readLocal()

    // 1. Missing space resolved via task ref -> routed to "Ranger Coordinator" tab
    const r1 = await inbox.reply('c-ranger', 'Use a pill')
    expect(r1.sentTo).toBe('t-ranger-coord')
    expect(r1.sentToLabel).toBe('Sent to the Ranger coordinator')
    expect(sent[1]).toEqual({
      addr: 't-ranger-coord',
      text: 'Re: RG-566 - Use a pill (sent to you because the RG-566 agent has ended)',
    })

    // 2. "Claude Code" coordinator found by template="assistant" marker (skipping task worker listed before it)
    const r2 = await inbox.reply('c-general', 'Yes merge')
    expect(r2.sentTo).toBe('t-gen-coord')
    expect(r2.sentToLabel).toBe('Sent to the general coordinator')
    expect(sent[3]).toEqual({
      addr: 't-gen-coord',
      text: 'Re: GENE-12 - Yes merge (sent to you because the GENE-12 agent has ended)',
    })

    // 3. Space with only a task worker (even inside "Moss Coordinator" tab) keeps INBOX_GONE error and never picks another space
    await expect(inbox.reply('c-workers-only', 'Hello')).rejects.toThrow(INBOX_GONE)
  })

  test('preserves sent_to across readLocal when herdr-inbox lacks --sent-to, and resolves EXTRA_FOLDERS and unnamed spaces', async () => {
    const dir = makeDir()
    writeCard(dir, {
      id: 'c-old-cli',
      kind: 'question',
      title: 'Old CLI test',
      body: 'Check sent_to survival',
      terminal: 't-dead',
      task: 'RG-700',
      options: [],
      created: 1000,
      state: 'open',
      reply: '',
      answered_at: 0,
      space: '',
      tab: '',
    })

    const cliCalls: string[][] = []
    const inbox = new Inbox({
      dir,
      cli: HERDR_INBOX,
      send: async (addr) =>
        addr === 't-ranger' ? { code: 0, stdout: '{}', stderr: '' } : { code: 1, stdout: '', stderr: 'gone' },
      runLocal: async (_cli, args, d) => {
        cliCalls.push(args)
        if (args.some((a) => a.startsWith('--sent-to='))) {
          return { code: 2, stdout: '', stderr: 'herdr-inbox done: error: unrecognized arguments: --sent-to=...' }
        }
        // Simulate older herdr-inbox writing state=done + reply without sent_to
        const p = join(d, 'c-old-cli.json')
        const raw = JSON.parse(readFileSync(p, 'utf8'))
        raw.state = 'done'
        raw.reply = 'Ship it'
        raw.answered_at = Date.now()
        writeFileSync(p, JSON.stringify(raw))
        return { code: 0, stdout: '', stderr: '' }
      },
    })
    // Ranger space whose folder differs from EXTRA_FOLDERS (/mnt/unity-nvme/projects/ranger-game)
    inbox.spaces = () => [
      { id: 'sp-ranger', name: 'Ranger', folder: '/mnt/unity-nvme/projects/ranger-terrain-grass', assistant: 't-ranger', tabs: [] },
    ]
    inbox.tasks = () => [
      { ref: 'RG-700', space: null, folder: '/mnt/unity-nvme/projects/ranger-game', machine: null },
    ]
    inbox.readLocal()

    const res = await inbox.reply('c-old-cli', 'Ship it')
    expect(res.sentTo).toBe('t-ranger')
    expect(res.sentToLabel).toBe('Sent to the Ranger coordinator')
    // Retried without --sent-to, patched local JSON, and survived readLocal()
    expect(cliCalls).toHaveLength(2)
    expect(inbox.data().cards[0].sent_to).toBe('Sent to the Ranger coordinator')
    const saved = JSON.parse(readFileSync(join(dir, 'c-old-cli.json'), 'utf8'))
    expect(saved.sent_to).toBe('Sent to the Ranger coordinator')
  })

  test('a reply reaches a renamed space through its extra folders, whatever the name\'s case', async () => {
    const dir = makeDir()
    writeCard(dir, {
      id: 'c-lower', kind: 'question', title: 'Lowercase space', body: 'Reach ranger?', terminal: 't-dead', task: 'RG-701',
      options: [], created: 1000, state: 'open', reply: '', answered_at: 0, space: '', tab: '',
    })
    const inbox = new Inbox({
      dir,
      cli: HERDR_INBOX,
      send: async (addr) => (addr === 't-ranger' ? { code: 0, stdout: '{}', stderr: '' } : { code: 1, stdout: '', stderr: 'gone' }),
      runLocal: async () => ({ code: 0, stdout: '', stderr: '' }),
    })
    inbox.spaces = () => [
      { id: 'sp-ranger', name: 'ranger', folder: '/mnt/unity-nvme/projects/ranger-terrain-grass', assistant: 't-ranger', tabs: [] },
    ]
    inbox.tasks = () => [{ ref: 'RG-701', space: null, folder: '/mnt/unity-nvme/projects/ranger-game', machine: null }]
    inbox.readLocal()

    expect((await inbox.reply('c-lower', 'Ship it')).sentTo).toBe('t-ranger')
  })

  test('delivers a rerouted inbox reply straight to an asleep coordinator so it wakes', async () => {
    const dir = makeDir()
    writeCard(dir, {
      id: 'c-asleep',
      kind: 'question',
      title: 'Ended worker question',
      body: 'Proceed?',
      terminal: 't-dead',
      task: 'RG-800',
      space: 'sp-ranger',
      tab: 'tab-worker',
      created: 1000,
    })

    const sent: Array<[string, string]> = []
    const heldCalls: Array<[string, string[]]> = []
    const inbox = new Inbox({
      dir,
      cli: '/bin/fake-herdr-inbox',
      send: async (addr, text) => {
        if (addr === 't-dead') return { code: 1, stdout: '', stderr: 'not found' }
        sent.push([addr, text])
        return { code: 0, stdout: '', stderr: '' }
      },
      runLocal: async (cli, args) => {
        if (args[0] === 'hold') {
          heldCalls.push([cli, args])
          return { code: 0, stdout: JSON.stringify({ deafened: false, asleep: true, held: 1, reason: 'asleep' }), stderr: '' }
        }
        const p = join(dir, 'c-asleep.json')
        const raw = JSON.parse(readFileSync(p, 'utf8'))
        raw.state = 'done'
        raw.reply = 'Yes'
        const idx = args.indexOf('--sent-to')
        if (idx >= 0) raw.sent_to = args[idx + 1]
        writeFileSync(p, JSON.stringify(raw))
        return { code: 0, stdout: '{}', stderr: '' }
      },
    })
    inbox.hub = {
      terminals: new Map([
        ['t-ranger', {
          address: 't-ranger',
          state: 'live',
          status: { app: 'claude-code', state: 'idle' },
          labels: {
            'herdr.role': 'coordinator',
            'herdr.coordinator.space': 'sp-ranger',
            'herdr.asleep': '1',
            'herdr.deafen.guard': '1',
          },
        }],
      ]),
    } as any
    inbox.spaces = () => [
      { id: 'sp-ranger', name: 'Ranger', machine: null, assistant: 't-ranger', tabs: [] },
    ]
    inbox.readLocal()

    const res = await inbox.reply('c-asleep', 'Yes')
    expect(res.sentTo).toBe('t-ranger')
    expect(res.sentToLabel).toBe('Sent to the Ranger coordinator')
    expect(heldCalls).toHaveLength(0) // asleep is never held
    expect(sent).toHaveLength(1)
    expect(sent[0][0]).toBe('t-ranger')
    expect(sent[0][1]).toContain('Re: RG-800 - Yes')
  })

  test('fails closed and never delivers to a deafened coordinator when herdr-deafen hold fails', async () => {
    const dir = makeDir()
    writeCard(dir, {
      id: 'c-asleep-err',
      kind: 'question',
      title: 'Ended worker question',
      body: 'Proceed?',
      terminal: 't-dead',
      task: 'RG-801',
      space: 'sp-ranger',
      tab: 'tab-worker',
      created: 1000,
    })

    const sent: Array<[string, string]> = []
    const inbox = new Inbox({
      dir,
      cli: '/bin/fake-herdr-inbox',
      send: async (addr, text) => {
        if (addr === 't-dead') return { code: 1, stdout: '', stderr: 'not found' }
        sent.push([addr, text])
        return { code: 0, stdout: '', stderr: '' }
      },
      runLocal: async (_cli, args) => {
        if (args[0] === 'hold') return { code: 1, stdout: '', stderr: 'lock busy' }
        return { code: 0, stdout: '{}', stderr: '' }
      },
    })
    inbox.hub = {
      terminals: new Map([
        ['t-ranger', {
          address: 't-ranger',
          state: 'live',
          status: { app: 'claude-code', state: 'idle' },
          labels: {
            'herdr.role': 'coordinator',
            'herdr.coordinator.space': 'sp-ranger',
            'herdr.deafened': '1',
            'herdr.deafen.guard': '1',
          },
        }],
      ]),
    } as any
    inbox.spaces = () => [
      { id: 'sp-ranger', name: 'Ranger', machine: null, assistant: 't-ranger', tabs: [] },
    ]
    inbox.readLocal()

    await expect(inbox.reply('c-asleep-err', 'Yes')).rejects.toThrow(/Could not hold reply/)
    expect(sent).toHaveLength(0)
  })
})
