import { expect, mock, test } from 'claude-code/testing'

import { newPost, POST_PREFIX } from '../hooks/outbox'
import { addRequest, LOCK_KEY, STATE_KEY } from '../hooks/store'
import type { Lock } from '../hooks/types'
import {
  command, desk, gate, item, lock, memoryKv, MIN, prNode, record, searchPage, startSession, storeOver, T0, watchState,
} from './support'

const K7 = 'github.com/acme/api#7'
const K8 = 'github.com/acme/api#8'
const VIEW_MS = 15_000

const lockOf = (kv: ReturnType<typeof memoryKv>) => kv.peek(LOCK_KEY) as Lock

test('register: session.start registers /pr-watch and the view timer sets the status line', async ($, on) => {
  mock.clock(on, { now: T0 })
  // The kit's own store, so the plugin's $.store adapter meets the engine's answers.
  mock.store(on, {
    [STATE_KEY]: watchState([record(), record({ number: 8 })], [item(K7)]),
    [LOCK_KEY]: lock({ heartbeat: T0 - MIN }),
  })
  const d = desk(on)
  await startSession($)

  expect(d.commands).toEqual(['pr-watch'])
  expect(d.lastStatus()).toBe('PR watch: 1 need you · 1 waiting')
  expect(await command($, 'status')).toBe('PR watch: 1 need you · 1 waiting')
  expect(d.opened).toEqual(['pr-watch'])
})

test('register: the view timer follows the store', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const kv = memoryKv()
  kv.seed(STATE_KEY, watchState([record()], []))
  kv.seed(LOCK_KEY, lock({ heartbeat: T0 }))
  storeOver(on, kv)
  const d = desk(on)
  await startSession($)
  expect(d.lastStatus()).toBe('PR watch: 0 need you · 1 waiting')

  kv.seed(STATE_KEY, watchState([record()], [item(K7)], { lastPoll: T0 + 10_000 }))
  kv.seed(LOCK_KEY, lock({ heartbeat: T0 + 10_000 }))
  await clock.advance(VIEW_MS)
  expect(d.lastStatus()).toBe('PR watch: 1 need you · 0 waiting')
})

test('register: the status line updates when the view cannot be saved', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  // $.state refuses the view, as it might for a value over a size limit it does not document.
  on('state.set', async (_$, e, next) => (e.key === 'view' ? { deny: 'value too large' } : next(e)))
  const kv = memoryKv()
  kv.seed(STATE_KEY, watchState([record()], []))
  kv.seed(LOCK_KEY, lock({ heartbeat: T0 }))
  storeOver(on, kv)
  const d = desk(on)
  await startSession($)
  expect(d.lastStatus()).toBe('PR watch: 0 need you · 1 waiting')

  kv.seed(STATE_KEY, watchState([record()], [item(K7)], { lastPoll: T0 + 10_000 }))
  kv.seed(LOCK_KEY, lock({ heartbeat: T0 + 10_000 }))
  await clock.advance(VIEW_MS)
  expect(d.lastStatus()).toBe('PR watch: 1 need you · 0 waiting')
})

test('register: a viewer shows a stalled watcher', { options: { pollMinutes: 5 } }, async ($, on) => {
  mock.clock(on, { now: T0 })
  const kv = memoryKv()
  kv.seed(STATE_KEY, watchState([record()], [item(K7)], { lastPoll: T0 - 15 * MIN }))
  kv.seed(LOCK_KEY, lock({ heartbeat: T0 - MIN, startedAt: T0 - 60 * MIN }))
  storeOver(on, kv)
  const d = desk(on)
  await startSession($)
  expect(d.lastStatus()).toBe('PR watch: watcher stalled, last poll 15 min ago')
})

test('register: openPanel does not open on load, only when the count grows', { options: { openPanel: 'all' } }, async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const kv = memoryKv()
  kv.seed(STATE_KEY, watchState([record(), record({ number: 8 })], [item(K7)]))
  kv.seed(LOCK_KEY, lock({ heartbeat: T0 }))
  storeOver(on, kv)
  const d = desk(on)
  await startSession($)
  await clock.advance(VIEW_MS)
  expect(d.opened).toEqual([])

  kv.seed(STATE_KEY, watchState([record(), record({ number: 8 })], [item(K7), item(K8)]))
  await clock.advance(VIEW_MS)
  expect(d.opened).toEqual(['pr-watch'])
  await clock.advance(VIEW_MS)
  expect(d.opened).toEqual(['pr-watch'])

  kv.seed(STATE_KEY, watchState([record(), record({ number: 8 })], [item(K8)]))
  await clock.advance(VIEW_MS)
  kv.seed(STATE_KEY, watchState([record(), record({ number: 8 })], [item(K7), item(K8)]))
  await clock.advance(VIEW_MS)
  expect(d.opened).toEqual(['pr-watch', 'pr-watch'])
})

test('register: openPanel watcher does not open in a viewer session', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const kv = memoryKv()
  kv.seed(STATE_KEY, watchState([record(), record({ number: 8 })], []))
  kv.seed(LOCK_KEY, lock({ heartbeat: T0 }))
  storeOver(on, kv)
  const d = desk(on)
  await startSession($)
  kv.seed(STATE_KEY, watchState([record(), record({ number: 8 })], [item(K7), item(K8)]))
  await clock.advance(VIEW_MS)
  expect(d.opened).toEqual([])
})

test('register: openPanel watcher opens in the watcher session when the count grows', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const kv = memoryKv()
  storeOver(on, kv)
  const d = desk(on)
  await startSession($)
  await command($, 'start')
  await clock.advance(VIEW_MS)
  expect(d.opened).toEqual([])

  // The watcher's next poll is minutes away, so this stands until the view reads it.
  kv.seed(STATE_KEY, watchState([record()], [item(K7)], { lastPoll: T0 }))
  await clock.advance(VIEW_MS)
  expect(d.opened).toEqual(['pr-watch'])
})

test('register: a health fact from the watcher survives the view timer', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const kv = memoryKv()
  storeOver(on, kv)
  const d = desk(on)
  await startSession($)
  // The lock may be taken; every state write is refused.
  const set = kv.set.bind(kv)
  kv.set = async (key, value, ifVersion) => {
    if (key === STATE_KEY) throw new Error('store: full')
    return set(key, value, ifVersion)
  }
  expect(await command($, 'start')).toBe('Watching github.com; the first poll is running.')
  await clock.advance(VIEW_MS)
  expect(d.lastStatus()).toBe("PR watch: can't save state")
  await clock.advance(VIEW_MS)
  expect(d.lastStatus()).toBe("PR watch: can't save state")
})

test('register: session.end for clear keeps the lock; for exit releases it', async ($, on) => {
  mock.clock(on, { now: T0 })
  const kv = memoryKv()
  storeOver(on, kv)
  desk(on)
  await startSession($)
  await command($, 'start')
  expect(lockOf(kv).released).toBe(false)

  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  expect(lockOf(kv).released).toBe(false)
  await $.session.end({ reason: 'resume', sessionId: 's2', resume: { id: 's2' } })
  expect(lockOf(kv).released).toBe(false)
  await $.session.end({ reason: 'prompt_input_exit', sessionId: 's3', resume: { id: 's3' } })
  expect(lockOf(kv).released).toBe(true)
})

// $.state is the session's: /clear starts a new session with none of it, while the
// module goes on in memory. A reload after that must still find the holder.
function holderWrites(on: Parameters<typeof storeOver>[0]) {
  const writes: string[] = []
  let wiped = false
  on('state.get', async (_$, e, next) => (e.key === 'holder' && wiped ? { value: { value: undefined, version: 0 } } : next(e)))
  on('state.set', async (_$, e, next) => {
    if (e.key !== 'holder') return next(e)
    const value = (e.value as { value: string }).value
    // A wiped slot stands at version 0, as a new session's does: a write at 0 lands there.
    if (wiped) {
      if (e.ifVersion !== undefined && e.ifVersion !== 0) return { value: { isSet: false, version: 0 } }
      writes.push(value)
      wiped = false
      return { value: { isSet: true, version: 1 } }
    }
    const r = await next(e)
    if ((r as { value?: { isSet?: boolean } }).value?.isSet === true) writes.push(value)
    return r
  })
  return { writes, wipe: () => (wiped = true) }
}

// The session.load hook writes it at once, but the kit has no core for session.load,
// so these drive the refresh that backs it up: any /pr-watch command, or the view timer.
test('register: after /clear a command puts the holder into the new session', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const kv = memoryKv()
  storeOver(on, kv)
  desk(on)
  const h = holderWrites(on)
  await startSession($)
  await command($, 'start')
  const holder = lockOf(kv).holder
  expect(h.writes).toEqual([holder])

  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  h.wipe()
  await command($, 'status')
  await clock.settle()
  expect(h.writes).toEqual([holder, holder])
})

test('register: the view timer puts back a holder the session lost', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const kv = memoryKv()
  storeOver(on, kv)
  desk(on)
  const h = holderWrites(on)
  await startSession($)
  await command($, 'start')
  const holder = lockOf(kv).holder
  h.wipe()
  await clock.advance(VIEW_MS)
  expect(h.writes).toEqual([holder, holder])
  // Present again: no further writes.
  await clock.advance(VIEW_MS)
  expect(h.writes).toEqual([holder, holder])
})

test('register: a reload resumes the lock with the same holder', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const holder = '0123456789abcdef'
  // What the previous load kept in $.state: the holder, under its shape tag.
  on('state.get', async (_$, e, next) => {
    if (e.key === 'holder') return { value: { value: { shape: 'holder-1', value: holder }, version: 1 } }
    return next(e)
  })
  const kv = memoryKv()
  kv.seed(LOCK_KEY, lock({ holder, generation: 3, sessionId: 's-old', heartbeat: T0 - 2 * MIN }))
  storeOver(on, kv)
  desk(on, { sessionId: 's-new' })
  await startSession($)
  await clock.settle()

  expect(lockOf(kv)).toMatchObject({ holder, generation: 4, sessionId: 's-new', machine: 'box-1', released: false })
})

// The watcher session from start to cleared: gh answers a PR with failing checks.
function failingChecks(on: Parameters<typeof storeOver>[0]) {
  const kv = memoryKv()
  storeOver(on, kv)
  const d = desk(on, {
    platform: 'linux',
    run: (argv) => {
      if (argv[0] === 'notify-send') return { exitCode: 0 }
      if (argv[0] === 'gh' && argv.some((a) => a.startsWith('q='))) return { stdout: searchPage([prNode({ rollup: 'FAILURE' })], null) }
      return undefined
    },
  })
  const toasts = () => d.runs.filter((a) => a[0] === 'notify-send')
  return { kv, d, toasts }
}

test('register: end to end, failing checks are raised, notified, dismissed in the session and stay cleared', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const { d, toasts } = failingChecks(on)
  await startSession($)
  expect(await command($, 'start')).toBe('Watching github.com; the first poll is running.')
  await clock.advance(VIEW_MS)
  expect(d.lastStatus()).toBe('PR watch: 1 need you · 0 waiting')
  expect(toasts()).toEqual([['notify-send', '--', 'PR watch', 'acme/api#7 needs you: checks failed']])

  expect(await command($, 'dismiss acme/api#7')).toBe('Dismissed; the list updates within a moment.')
  await clock.settle()
  expect(d.lastStatus()).toBe('PR watch: 0 need you · 1 waiting')
  await clock.advance(5 * MIN)
  expect(d.lastStatus()).toBe('PR watch: 0 need you · 1 waiting')
  expect(toasts()).toHaveLength(1)
})

test('register: end to end, a dismissal another session stores is applied within a minute', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const { kv, d } = failingChecks(on)
  await startSession($)
  await command($, 'start')
  await clock.advance(VIEW_MS)
  expect(d.lastStatus()).toBe('PR watch: 1 need you · 0 waiting')

  // What /pr-watch dismiss in a viewer session writes.
  await addRequest(kv, { kind: 'dismiss', pr: K7, itemIds: [`checks-failed:${K7}:abc123`], at: T0 + VIEW_MS })
  await clock.advance(MIN)
  expect(d.lastStatus()).toBe('PR watch: 0 need you · 1 waiting')
  expect((await kv.keys()).filter((k) => k.startsWith('req:'))).toEqual([])
})

test('register: the view is saved again only when more than the heartbeat changed', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  let views = 0
  on('state.set', async (_$, e, next) => {
    if (e.key === 'view') views++
    return next(e)
  })
  const kv = memoryKv()
  kv.seed(STATE_KEY, watchState([record()], []))
  kv.seed(LOCK_KEY, lock({ heartbeat: T0 }))
  storeOver(on, kv)
  desk(on)
  await startSession($)
  expect(views).toBe(1)

  kv.seed(LOCK_KEY, lock({ heartbeat: T0 + 10_000 }))
  await clock.advance(VIEW_MS)
  expect(views).toBe(1)
  kv.seed(STATE_KEY, watchState([record()], [item(K7)], { lastPoll: T0 + 20_000 }))
  await clock.advance(VIEW_MS)
  expect(views).toBe(2)
})

test('register: a session that ends while it boots does not resume the watch', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const holder = '0123456789abcdef'
  const held = gate()
  on('state.get', async (_$, e, next) => {
    if (e.key !== 'holder') return next(e)
    await held.promise
    return { value: { value: { shape: 'holder-1', value: holder }, version: 1 } }
  })
  const kv = memoryKv()
  kv.seed(LOCK_KEY, lock({ holder, generation: 3, sessionId: 's-old', heartbeat: T0 - 2 * MIN }))
  storeOver(on, kv)
  const d = desk(on)
  const starting = startSession($)
  await clock.settle()
  await $.session.end({ reason: 'prompt_input_exit', sessionId: 's1', resume: { id: 's1' } })
  held.open()
  await starting
  await clock.settle()
  expect(lockOf(kv)).toMatchObject({ holder, generation: 3, sessionId: 's-old' })
  const shown = d.status.length
  await clock.advance(2 * VIEW_MS)
  expect(d.status.length).toBe(shown)
})

test('register: a lock another holder keeps is not resumed', async ($, on) => {
  mock.clock(on, { now: T0 })
  const kv = memoryKv()
  kv.seed(LOCK_KEY, lock({ heartbeat: T0 - 2 * MIN }))
  storeOver(on, kv)
  desk(on)
  await startSession($)
  expect(lockOf(kv)).toMatchObject({ holder: 'other-holder', generation: 1 })
})

test('register: a new holder is 16 hex characters and the machine falls back to hostname', async ($, on) => {
  mock.clock(on, { now: T0 })
  const kv = memoryKv()
  const writes: { key: string; value: unknown; lasts?: string }[] = []
  on('state.set', async (_$, e, next) => {
    writes.push({ key: e.key, value: e.value, lasts: e.lasts })
    return next(e)
  })
  storeOver(on, kv)
  desk(on, { env: {}, run: (argv) => (argv[0] === 'hostname' ? { stdout: 'build-07.local\r\nextra\n' } : undefined) })
  await startSession($)
  await command($, 'start')
  expect(lockOf(kv).holder).toMatch(/^[0-9a-f]{16}$/)
  expect(lockOf(kv).machine).toBe('build-07.local')
  // Kept in $.state for a reload of the module, and not with the transcript.
  expect(writes.filter((w) => w.key === 'holder')).toEqual([
    { key: 'holder', value: { shape: 'holder-1', value: lockOf(kv).holder }, lasts: undefined },
  ])
})

test('register: on WSL the toast script path is resolved once with wslpath', async ($, on) => {
  mock.clock(on, { now: T0 })
  storeOver(on, memoryKv())
  const d = desk(on, {
    platform: 'wsl',
    run: (argv) => {
      if (argv[0] === 'wslpath') return { stdout: 'C:\\plugins\\pr-watch\\scripts\\toast.ps1\n' }
      if (argv[0] === 'powershell.exe') return { exitCode: 0 }
      return undefined
    },
  })
  await startSession($)
  const reply = await command($, 'setup')
  expect(reply).toContain('Test notification: sent.')
  const wslpath = d.runs.filter((a) => a[0] === 'wslpath')
  expect(wslpath).toHaveLength(1)
  expect(wslpath[0]!.slice(0, 2)).toEqual(['wslpath', '-w'])
  expect(wslpath[0]![2]!.endsWith('/scripts/toast.ps1')).toBe(true)
  expect(d.runs.find((a) => a[0] === 'powershell.exe')).toContain('C:\\plugins\\pr-watch\\scripts\\toast.ps1')
})

test('register: on WSL without wslpath notifications fall back to Claude Code', async ($, on) => {
  mock.clock(on, { now: T0 })
  storeOver(on, memoryKv())
  const d = desk(on, { platform: 'wsl', run: (argv) => (argv[0] === 'wslpath' ? 'reject' : undefined) })
  await startSession($)
  await command($, 'setup')
  expect(d.runs.some((a) => a[0] === 'powershell.exe')).toBe(false)
  expect(d.notified).toEqual([{ text: 'Test notification', title: 'PR watch' }])
})

// A clock of fixed time whose nth reading fails when `bad` says so; its timers never fire.
function clockThatFails(on: Parameters<typeof storeOver>[0], bad: (n: number) => boolean) {
  let n = 0
  on('clock.now', async () => (bad(++n) ? { deny: 'no clock' } : { value: T0 }))
  on('clock.every', () => ({ value: undefined }))
}

test('register: a failed start is retried by the next command', async ($, on) => {
  let failing = true
  clockThatFails(on, () => failing)
  storeOver(on, memoryKv())
  desk(on)
  await startSession($)
  failing = false
  expect(await command($, 'start')).toBe('Watching github.com; the first poll is running.')
})

test('register: a start that keeps failing says so', async ($, on) => {
  clockThatFails(on, () => true)
  storeOver(on, memoryKv())
  desk(on)
  await startSession($)
  expect(await command($, 'status')).toBe("PR watch couldn't start in this session; try again, or restart Claude Code.")
})

test('register: a start that fails leaves no watcher running', async ($, on) => {
  const holder = '0123456789abcdef'
  clockThatFails(on, (n) => n > 1)
  on('state.get', async (_$, e, next) => (e.key === 'holder' ? { value: { value: { shape: 'holder-1', value: holder }, version: 1 } } : next(e)))
  const kv = memoryKv()
  kv.seed(LOCK_KEY, lock({ holder, generation: 3, heartbeat: T0 - 2 * MIN }))
  storeOver(on, kv)
  desk(on)
  await startSession($)
  for (let i = 0; i < 200; i++) await Promise.resolve()
  expect(lockOf(kv)).toMatchObject({ generation: 3, heartbeat: T0 - 2 * MIN })
})

test('register: a reply run by a plugin is refused before any gh call', async ($, on) => {
  mock.clock(on, { now: T0 })
  const kv = memoryKv()
  kv.seed(STATE_KEY, watchState([record()], []))
  storeOver(on, kv)
  const d = desk(on)
  await startSession($)
  const before = d.runs.length
  const r = await $.command.run({
    command: 'pr-watch', args: 'reply #7 post:x', origin: { kind: 'plugin', name: 'x' }, presentation: { isFullscreen: false, columns: 160 },
  })
  expect('text' in r && r.text).toBe('Replies can only be sent by typing the command in Claude Code.')
  expect(d.runs.slice(before)).toEqual([])
})

test('register: a typed reply asks in the dialog, and an unanswered one posts nothing', async ($, on) => {
  mock.clock(on, { now: T0 })
  const kv = memoryKv()
  kv.seed(STATE_KEY, watchState([record()], []))
  storeOver(on, kv)
  const d = desk(on, { run: (argv) => argv.includes('graphql')
    ? { stdout: '{"data":{"repository":{"pullRequest":{"id":"PR_7","reviewThreads":{"nodes":[]}}}}}' } : undefined })
  let asked: unknown = null
  on('tool.call', { tool: 'AskUserQuestion' }, (_$, e) => {
    asked = e.questions
    return { deny: 'dismissed' }
  })
  await startSession($)
  expect(await command($, 'reply #7 post:x')).toBe('Not posted.')
  expect(JSON.stringify(asked)).toContain('go on acme/api#7?')
  expect(d.runs.some((argv) => argv.includes('--input'))).toBe(false)
})

test('register: the place chosen in the dialog is where it goes', async ($, on) => {
  mock.clock(on, { now: T0 })
  const kv = memoryKv()
  kv.seed(STATE_KEY, watchState([record()], []))
  storeOver(on, kv)
  const d = desk(on, { run: (argv) => argv.includes('--input')
    ? { stdout: '{"data":{"addComment":{"commentEdge":{"node":{"url":"https://github.com/acme/api/pull/7#issuecomment-1"}}}}}' }
    : argv.includes('graphql') ? { stdout: '{"data":{"repository":{"pullRequest":{"id":"PR_7","reviewThreads":{"nodes":[]}}}}}' } : undefined })
  on('tool.call', { tool: 'AskUserQuestion' }, (_$, e) => {
    const questions = [...e.questions]
    return { result: { questions, answers: { [questions[0]!.question]: 'The conversation' } } }
  })
  await startSession($)
  expect(await command($, 'reply #7 post:x')).toBe('Posted to acme/api#7: https://github.com/acme/api/pull/7#issuecomment-1')
  expect(d.runs.filter((argv) => argv.includes('--input'))).toHaveLength(1)
})

test('register: a reply left by a killed session shows after a restart', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const kv = memoryKv()
  kv.seed(`${POST_PREFIX}x`, newPost(record(), { subject: 'PR_7', isThread: false, label: '' }, 'x', T0 - 2 * MIN + 1))
  storeOver(on, kv)
  const d = desk(on)
  await startSession($)
  expect(d.lastStatus()).toBeUndefined()
  await clock.advance(VIEW_MS)
  expect(d.lastStatus()).toBe('PR watch: 1 reply unconfirmed')
})

for (const kind of ['bridge', 'sdk', 'unclassified'] as const) {
  test(`register: a reply from ${kind} is refused before any gh call`, async ($, on) => {
    mock.clock(on, { now: T0 })
    const kv = memoryKv()
    kv.seed(STATE_KEY, watchState([record()], []))
    storeOver(on, kv)
    const d = desk(on)
    await startSession($)
    const before = d.runs.length
    const r = await $.command.run({ command: 'pr-watch', args: 'reply #7 post:x', origin: { kind }, presentation: { isFullscreen: false, columns: 160 } })
    expect('text' in r && r.text).toBe('Replies can only be sent by typing the command in Claude Code.')
    expect(d.runs.slice(before)).toEqual([])
  })
}

for (const kind of ['bridge', 'sdk'] as const) {
  test(`register: handle and fix from ${kind} are refused`, async ($, on) => {
    mock.clock(on, { now: T0 })
    const kv = memoryKv()
    kv.seed(STATE_KEY, watchState([record()], [item(K7)]))
    storeOver(on, kv)
    const d = desk(on)
    await startSession($)
    const before = d.runs.length
    for (const args of ['handle #7', 'fix #7']) {
      const r = await $.command.run({ command: 'pr-watch', args, origin: { kind }, presentation: { isFullscreen: false, columns: 160 } })
      expect('text' in r && r.text).toBe('Fixes can only be asked for by typing the command in Claude Code.')
    }
    expect(d.runs.slice(before)).toEqual([])
  })
}

test('register: the fixer\'s tools refuse the main conversation', async ($, on) => {
  mock.clock(on, { now: T0 })
  storeOver(on, memoryKv())
  desk(on)
  await startSession($)
  for (const name of ['list', 'read', 'search', 'edit', 'create', 'finish']) {
    expect(await $.tool.call({ tool: `mcp__pr-watch__${name}`, path: 'x' } as never)).toMatchObject({ deny: "These tools are for pr-watch's own agent." })
  }
})
