import { expect, test } from 'claude-code/testing'
import type { PluginOptions } from 'claude-code'

import { parseConfig } from '../hooks/config'
import type { Config } from '../hooks/config'
import { keptEvery } from '../hooks/deps'
import type { Clock, Kv, Notice, Notify } from '../hooks/deps'
import { addRequest, LOCK_KEY, REQUEST_PREFIX, STATE_KEY } from '../hooks/store'
import type { Item, Lock, WatchState } from '../hooks/types'
import { Watcher } from '../hooks/watcher'
import { fakeClock, fakeRun, gate, isReadOnlyGh, memoryKv, MIN, prNode, recordingNotify, searchPage, T0 } from './support'
import type { RunAnswer } from './support'

const GHE = 'ghe.example.test'
const KEY7 = 'github.com/acme/api#7'
const KEY8 = 'github.com/acme/api#8'
const CONFLICT7 = `conflict:${KEY7}:abc123`

type Answer = RunAnswer | 'reject' | Promise<RunAnswer | 'reject'>
interface Gh {
  version?: () => Answer
  login?: (host: string) => Answer
  search?: (host: string, after: string | null) => Answer
  prState?: (host: string, owner: string, repo: string, n: number) => Answer
  reviewers?: (n: number) => Answer
  team?: (path: string) => Answer
}

const arg = (argv: string[], prefix: string): string | null => argv.find((a) => a.startsWith(prefix))?.slice(prefix.length) ?? null
const isSearch = (argv: string[]) => arg(argv, 'q=') !== null
const isReviewers = (argv: string[]) => arg(argv, 'query=')?.includes('reviewRequests') === true
const isTeam = (argv: string[]) => argv[2]?.startsWith('orgs/') === true
const isLookup = (argv: string[]) => arg(argv, 'owner=') !== null && !isReviewers(argv)
const prStateOut = (state: string): RunAnswer => ({ stdout: JSON.stringify({ data: { repository: { pullRequest: { state } } } }) })

const teamNode = (org: string, slug: string) => ({ slug, organization: { login: org } })
// Review requests of code owners: a login, or a team.
const reviewersOut = (owners: (string | object)[]): RunAnswer => ({
  stdout: JSON.stringify({ data: { repository: { pullRequest: {
    reviewRequests: { nodes: owners.map((o) => ({ asCodeOwner: true, requestedReviewer: typeof o === 'string' ? { login: o } : o })) },
    timelineItems: { nodes: [] },
  } } } }),
})

function gh(o: Gh = {}) {
  return fakeRun((argv) => {
    const host = argv[argv.indexOf('--hostname') + 1] ?? ''
    if (argv[1] === '--version') return o.version?.() ?? { stdout: 'gh version 2.60.0\n' }
    if (argv[1] === 'api' && argv[2] === 'user') return o.login?.(host) ?? { stdout: 'me\n' }
    if (isSearch(argv)) return o.search?.(host, arg(argv, 'after=')) ?? { stdout: searchPage([], null) }
    if (isReviewers(argv)) return o.reviewers?.(Number(arg(argv, 'n='))) ?? reviewersOut([])
    if (isTeam(argv)) return o.team?.(argv[2]!) ?? { stdout: '' }
    if (isLookup(argv)) {
      return o.prState?.(host, arg(argv, 'owner=')!, arg(argv, 'repo=')!, Number(arg(argv, 'n='))) ?? prStateOut('OPEN')
    }
    return { exitCode: 1, stderr: 'unexpected call' }
  })
}

// A store wrapper that records the keys each watcher writes successfully.
function counting(kv: Kv): Kv & { writes: string[] } {
  const writes: string[] = []
  return {
    ...kv,
    writes,
    async set(key, value, ifVersion) {
      const r = await kv.set(key, value, ifVersion)
      if (r.isSet) writes.push(key)
      return r
    },
  }
}

// A clock wrapper that exposes the timer handles it gave out.
function handles(clock: ReturnType<typeof fakeClock>): ReturnType<typeof fakeClock> & { timers: { ms: number; cancel(): void }[] } {
  const timers: { ms: number; cancel(): void }[] = []
  return {
    now: () => clock.now(),
    advance: (ms) => clock.advance(ms),
    timers,
    every(ms, fn) {
      const h = clock.every(ms, fn)
      timers.push({ ms, cancel: h.cancel })
      return h
    },
  }
}

// Every fake answers through promises alone, so draining the microtask queue settles a tick.
async function flush(): Promise<void> {
  for (let i = 0; i < 3000; i++) await Promise.resolve()
}

// The fake clock fires due timers back to back; real time lets each tick finish first.
async function minutes(clock: { advance(ms: number): Promise<void> }, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await clock.advance(MIN)
    await flush()
  }
}

const config = (options: PluginOptions = {}): Config => parseConfig(options)

function make(o: { kv?: Kv; run?: ReturnType<typeof gh>; clock?: Clock; notify?: Notify; holder?: string; machine?: string; cfg?: Config } = {}) {
  const deps = {
    kv: o.kv!, run: o.run ?? gh(), clock: o.clock!, notify: o.notify ?? recordingNotify(),
    sessionId: 's-' + (o.holder ?? 'h1'), machine: o.machine ?? 'm1', holder: o.holder ?? 'h1',
  }
  return new Watcher(deps, o.cfg ?? config())
}

function world(gho: Gh = {}, cfg?: Config) {
  const kv = memoryKv()
  const clock = fakeClock(T0)
  const run = gh(gho)
  const notify = recordingNotify()
  const w = make({ kv, run, clock, notify, cfg })
  return { kv, clock, run, notify, w }
}

const stateOf = (kv: { peek(k: string): unknown }) => kv.peek(STATE_KEY) as WatchState
const lockOf = (kv: { peek(k: string): unknown }) => kv.peek(LOCK_KEY) as Lock
const searches = (run: { calls: string[][] }) => run.calls.filter(isSearch)
const one = (over: object = {}) => ({ stdout: searchPage([prNode({ mergeable: 'CONFLICTING', ...over })], null) })
const itemsSent = (sent: Notice[]): Item[] => sent.flatMap((n) => ('items' in n ? n.items : []))
const hhmm = (ms: number): string => {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

test('start polls at once and every pollMinutes', async () => {
  const { kv, clock, run, w } = world({ search: () => one() })
  expect(await w.start()).toBe('Watching github.com; the first poll is running.')
  expect(w.isRunning()).toBe(true)
  expect(w.generation()).toBe(1)
  await flush()
  expect(searches(run)).toHaveLength(1)
  expect(stateOf(kv).prs[KEY7]?.state).toBe('OPEN')
  expect(stateOf(kv).login['github.com']).toBe('me')
  await clock.advance(5 * MIN - 1)
  await flush()
  expect(searches(run)).toHaveLength(1)
  await clock.advance(1)
  await flush()
  expect(searches(run)).toHaveLength(2)
  await clock.advance(5 * MIN)
  await flush()
  expect(searches(run)).toHaveLength(3)
  expect(stateOf(kv).lastPoll).toBe(T0 + 10 * MIN)
  expect(run.calls.filter((a) => a[2] === 'user')).toHaveLength(1)
})

test('heartbeat and tick firing together keep the watcher', async () => {
  const base = memoryKv()
  const kv = counting(base)
  const clock = fakeClock(T0)
  const w = make({ kv, clock })
  await w.start()
  await flush()
  await clock.advance(4 * MIN)
  await flush()
  const before = kv.writes.filter((k) => k === LOCK_KEY).length
  await clock.advance(1 * MIN)
  await flush()
  expect(kv.writes.filter((k) => k === LOCK_KEY).length - before).toBe(1)
  expect(w.isRunning()).toBe(true)
  expect(w.health().tookOver).toBe(false)
  expect(stateOf(base).lastPoll).toBe(T0 + 5 * MIN)
})

test('a version change with no write keeps the watcher', async () => {
  const { kv, clock, w } = world()
  await w.start()
  await flush()
  kv.bump('lock')
  kv.bump('state')
  await clock.advance(5 * MIN)
  await flush()
  expect(w.isRunning()).toBe(true)
  expect(w.health()).toEqual({ saveFailedAt: null, notifyFailing: false, tookOver: false, pollFailing: null })
  expect(stateOf(kv).lastPoll).toBe(T0 + 5 * MIN)
})

test('an old load\'s tick after a reload does not overwrite', async () => {
  const base = memoryKv()
  const clock = fakeClock(T0)
  const held = gate()
  let n = 0
  const search = () => (n++ === 0 ? held.promise.then(() => one({ title: 'from A' })) : one({ title: 'from B' }))
  const kvA = counting(base)
  const a = make({ kv: kvA, clock, run: gh({ search }) })
  await a.start()
  await flush()
  expect(a.generation()).toBe(1)
  const kvB = counting(base)
  const b = make({ kv: kvB, clock, run: gh({ search }) })
  expect(await b.resume()).toBe(true)
  expect(b.generation()).toBe(2)
  await flush()
  expect(stateOf(base).prs[KEY7]?.title).toBe('from B')
  held.open()
  await flush()
  expect(kvA.writes.filter((k) => k === STATE_KEY)).toHaveLength(0)
  expect(stateOf(base).prs[KEY7]?.title).toBe('from B')
  expect(lockOf(base)).toMatchObject({ holder: 'h1', generation: 2, released: false })
})

test('an old load\'s tick is dropped by the lock even when the state did not move', async () => {
  const base = memoryKv()
  const clock = fakeClock(T0)
  const heldA = gate()
  const heldB = gate()
  let n = 0
  const search = () => (n++ === 0 ? heldA.promise.then(() => one({ title: 'from A' })) : heldB.promise.then(() => one({ title: 'from B' })))
  const kvA = counting(base)
  const a = make({ kv: kvA, clock, run: gh({ search }) })
  await a.start()
  await flush()
  const b = make({ kv: counting(base), clock, run: gh({ search }) })
  expect(await b.resume()).toBe(true)
  await flush()
  heldA.open()
  await flush()
  expect(kvA.writes.filter((k) => k === STATE_KEY)).toHaveLength(0)
  expect(a.isRunning()).toBe(true)
  heldB.open()
  await flush()
  expect(stateOf(base).prs[KEY7]?.title).toBe('from B')
})

test('a state write that lost to a version change with our lock is retried, not a loss', async () => {
  const base = memoryKv()
  const kv = counting(base)
  const clock = fakeClock(T0)
  const held = gate()
  let n = 0
  const w = make({ kv, clock, run: gh({ search: () => (n++ === 1 ? held.promise.then(() => one()) : one()) }) })
  await w.start()
  await flush()
  await clock.advance(5 * MIN)
  await flush()
  const writes = kv.writes.filter((k) => k === STATE_KEY).length
  base.bump(STATE_KEY)
  base.bump(LOCK_KEY)
  held.open()
  await flush()
  expect(kv.writes.filter((k) => k === STATE_KEY).length).toBe(writes)
  expect(w.isRunning()).toBe(true)
  expect(w.health().tookOver).toBe(false)
  await clock.advance(5 * MIN)
  await flush()
  expect(kv.writes.filter((k) => k === STATE_KEY).length).toBe(writes + 1)
  expect(stateOf(base).lastPoll).toBe(T0 + 10 * MIN)
})

test('a state write that lost to another holder stops the watcher', async () => {
  const base = memoryKv()
  let armed = false
  const kv: Kv = {
    ...base,
    async set(key, value, ifVersion) {
      if (armed && key === STATE_KEY) {
        armed = false
        base.seed(LOCK_KEY, { holder: 'h2', generation: 9, sessionId: 's-h2', machine: 'm2', startedAt: T0, heartbeat: T0 + 5 * MIN, released: false })
        base.bump(STATE_KEY)
      }
      return base.set(key, value, ifVersion)
    },
  }
  const clock = fakeClock(T0)
  const notify = recordingNotify()
  const w = make({ kv, clock, notify, run: gh({ search: () => one() }) })
  await w.start()
  await flush()
  const sent = notify.sent.length
  armed = true
  await clock.advance(5 * MIN)
  await flush()
  expect(w.isRunning()).toBe(false)
  expect(w.health().tookOver).toBe(true)
  expect(notify.sent.length).toBe(sent)
})

test('a long tick does not make the heartbeat re-arm the tick timer', async () => {
  const kv = memoryKv()
  const clock = handles(fakeClock(T0))
  const held = gate()
  let n = 0
  const run = gh({ search: () => (n++ === 0 ? held.promise.then(() => one()) : one()) })
  const w = make({ kv, clock, run })
  await w.start()
  await minutes(clock, 12)
  expect(clock.timers.filter((t) => t.ms === 5 * MIN)).toHaveLength(1)
  held.open()
  await flush()
  await minutes(clock, 3)
  expect(searches(run)).toHaveLength(2)
  expect(w.isRunning()).toBe(true)
})

test('a second start in the watcher session changes nothing', async () => {
  const kv = memoryKv()
  const clock = handles(fakeClock(T0))
  const w = make({ kv, clock })
  await w.start()
  await flush()
  expect(await w.start()).toBe('Already watching github.com.')
  await flush()
  expect(lockOf(kv).generation).toBe(1)
  expect(clock.timers).toHaveLength(2)
})

test('two starts at once take the lock once', async () => {
  const kv = memoryKv()
  const clock = handles(fakeClock(T0))
  const w = make({ kv, clock })
  const said = await Promise.all([w.start(), w.start()])
  expect(said).toEqual(['Watching github.com; the first poll is running.', 'Watching github.com; the first poll is running.'])
  await flush()
  expect(lockOf(kv).generation).toBe(1)
  expect(clock.timers).toHaveLength(2)
})

test('a stop sent while starting stops the watcher', async () => {
  const kv = memoryKv()
  const clock = handles(fakeClock(T0))
  const w = make({ kv, clock })
  const starting = w.start()
  expect(await w.stop()).toBe('Stopped watching.')
  await starting
  await flush()
  expect(w.isRunning()).toBe(false)
  expect(lockOf(kv).released).toBe(true)
})

test('resume survives a version change during a reload', async () => {
  const kv = memoryKv()
  const clock = fakeClock(T0)
  const a = make({ kv, clock })
  await a.start()
  await flush()
  kv.bump('lock')
  const b = make({ kv, clock })
  expect(await b.resume()).toBe(true)
  expect(b.isRunning()).toBe(true)
  expect(lockOf(kv).generation).toBe(2)
  await flush()
  await clock.advance(1 * MIN)
  await flush()
  expect(b.isRunning()).toBe(true)
  expect(a.isRunning()).toBe(false)
  expect(a.health().tookOver).toBe(true)
})

test('a stopped tick timer is re-armed by the heartbeat and polls at once', async () => {
  const kv = memoryKv()
  const clock = handles(fakeClock(T0))
  const run = gh()
  const w = make({ kv, clock, run })
  await w.start()
  await flush()
  clock.timers.find((t) => t.ms === 5 * MIN)!.cancel()
  await minutes(clock, 9)
  expect(searches(run)).toHaveLength(1)
  await clock.advance(1 * MIN)
  await flush()
  expect(clock.timers.filter((t) => t.ms === 5 * MIN)).toHaveLength(2)
  expect(searches(run)).toHaveLength(2)
  await clock.advance(5 * MIN)
  await flush()
  expect(searches(run)).toHaveLength(3)
  await clock.advance(5 * MIN)
  await flush()
  expect(searches(run)).toHaveLength(4)
})

test('an apply waiting in the queue does not cancel a poll', async () => {
  const base = memoryKv()
  const held = gate()
  let holding = false
  const kv: Kv = {
    ...base,
    async keys() {
      if (holding) await held.promise
      return base.keys()
    },
  }
  const clock = fakeClock(T0)
  const run = gh()
  const w = make({ kv, clock, run })
  await w.start()
  await flush()
  expect(searches(run)).toHaveLength(1)
  holding = true
  void w.applyRequestsSoon()
  await flush()
  await clock.advance(5 * MIN)
  await flush()
  holding = false
  held.open()
  await flush()
  expect(searches(run)).toHaveLength(2)
  expect(stateOf(base).lastPoll).toBe(T0 + 5 * MIN)
})

test('a heartbeat whose clock throws at once keeps beating', async () => {
  const kv = memoryKv()
  const inner = fakeClock(T0)
  let throwOnce = false
  const clock = {
    now() {
      if (throwOnce) {
        throwOnce = false
        throw new Error('clock: refused')
      }
      return inner.now()
    },
    every: inner.every,
    advance: inner.advance,
  }
  const w = make({ kv, clock })
  await w.start()
  await flush()
  throwOnce = true
  await clock.advance(MIN)
  await flush()
  await clock.advance(MIN)
  await flush()
  expect(lockOf(kv).heartbeat).toBe(T0 + 2 * MIN)
  expect(w.isRunning()).toBe(true)
})

test('a beat from before a stop and start does not disturb the new run', async () => {
  const base = memoryKv()
  const held = gate()
  let hold = false
  const kv: Kv = {
    ...base,
    async set(key, value, ifVersion) {
      if (hold && key === LOCK_KEY) {
        hold = false
        await held.promise
      }
      return base.set(key, value, ifVersion)
    },
  }
  const clock = fakeClock(T0)
  const w = make({ kv, clock })
  await w.start()
  await flush()
  hold = true
  await clock.advance(MIN)
  await flush()
  expect(await w.stop()).toBe('Stopped watching.')
  expect(await w.start()).toBe('Watching github.com; the first poll is running.')
  await flush()
  held.open()
  await flush()
  await minutes(clock, 2)
  expect(w.isRunning()).toBe(true)
  expect(w.health().tookOver).toBe(false)
  expect(lockOf(base)).toMatchObject({ holder: 'h1', generation: 2, heartbeat: T0 + 3 * MIN, released: false })
})

test('keptEvery re-arms a timer that ended without a word once two periods pass', async () => {
  const clock = handles(fakeClock(T0))
  let fired = 0
  const kept = keptEvery(clock, MIN, T0, () => void fired++)
  await minutes(clock, 2)
  expect(fired).toBe(2)
  expect(kept.check(T0 + 2 * MIN)).toBe(false)
  clock.timers[0]!.cancel()
  await minutes(clock, 1)
  expect(kept.check(T0 + 3 * MIN)).toBe(false)
  await minutes(clock, 1)
  expect(kept.check(T0 + 4 * MIN)).toBe(true)
  expect(clock.timers).toHaveLength(2)
  await minutes(clock, 2)
  expect(fired).toBe(4)
  kept.cancel()
  await minutes(clock, 2)
  expect(fired).toBe(4)
  expect(kept.check(T0 + 20 * MIN)).toBe(false)
})

test('a silent heartbeat timer is re-armed by the next tick', async () => {
  const kv = memoryKv()
  const clock = handles(fakeClock(T0))
  const w = make({ kv, clock })
  await w.start()
  await flush()
  clock.timers.find((t) => t.ms === MIN)!.cancel()
  await minutes(clock, 5)
  expect(clock.timers.filter((t) => t.ms === MIN)).toHaveLength(2)
  await minutes(clock, 1)
  expect(lockOf(kv).heartbeat).toBe(T0 + 6 * MIN)
})

test('start and stop do not wait for gh', async () => {
  const held = gate()
  const { kv, w } = world({ version: () => held.promise.then(() => ({ stdout: 'gh version 2.60.0\n' })) })
  let said: string | null = null
  void w.start().then((r) => {
    said = r
  })
  await flush()
  expect(said).toBe('Watching github.com; the first poll is running.')
  let stopped: string | null = null
  void w.stop().then((r) => {
    stopped = r
  })
  await flush()
  expect(stopped).toBe('Stopped watching.')
  expect(lockOf(kv).released).toBe(true)
  held.open()
  await flush()
  expect(kv.peek(STATE_KEY)).toBeUndefined()
})

test('timers that cannot be armed give the lock back', async () => {
  const kv = memoryKv()
  const inner = fakeClock(T0)
  const clock: Clock = {
    now: inner.now,
    every() {
      throw new Error('clock: refused')
    },
  }
  const w = make({ kv, clock })
  expect(await w.start()).toBe('Couldn\'t take the watch lock; try again.')
  expect(w.isRunning()).toBe(false)
  expect(lockOf(kv).released).toBe(true)
})

test('a woken old watcher writes nothing and reports took over', async () => {
  const base = memoryKv()
  const kv = counting(base)
  const clock = fakeClock(T0)
  const run = gh()
  const w = make({ kv, clock, run })
  await w.start()
  await flush()
  const theirs = { ...stateOf(base), lastPoll: T0 + 1 }
  base.seed(LOCK_KEY, { holder: 'h2', generation: 7, sessionId: 's-h2', machine: 'm2', startedAt: T0, heartbeat: T0, released: false })
  base.seed(STATE_KEY, theirs)
  const writes = kv.writes.length
  await clock.advance(5 * MIN)
  await flush()
  expect(w.isRunning()).toBe(false)
  expect(w.health().tookOver).toBe(true)
  expect(kv.writes.length).toBe(writes)
  expect(stateOf(base)).toEqual(theirs)
  const calls = run.calls.length
  await clock.advance(30 * MIN)
  await flush()
  expect(run.calls.length).toBe(calls)
})

test('the search is paged and its truncation recorded', async () => {
  const page = (i: number) => searchPage(
    Array.from({ length: 20 }, (_, k) => prNode({ number: i * 20 + k + 1 })), `c${i + 1}`, 250,
  )
  const afters: (string | null)[] = []
  const { kv, run, w } = world({
    search: (_h, after) => {
      afters.push(after)
      return { stdout: page(after === null ? 0 : Number(after.slice(1))) }
    },
  })
  await w.start()
  await flush()
  expect(searches(run)).toHaveLength(10)
  expect(afters.slice(0, 2)).toEqual([null, 'c1'])
  expect(searches(run)[1]).toContain('after=c1')
  for (const argv of searches(run)) expect(argv).toContain('--hostname')
  expect(stateOf(kv).watchedOf['github.com']).toEqual({ shown: 200, total: 250 })
  expect(Object.keys(stateOf(kv).prs)).toHaveLength(200)
})

test('repeated PRs across pages are counted once', async () => {
  const { kv, w } = world({
    search: (_h, after) => ({ stdout: after === null ? searchPage([prNode({ number: 7 })], 'c1', 2) : searchPage([prNode({ number: 7 }), prNode({ number: 8 })], null, 2) }),
  })
  await w.start()
  await flush()
  expect(stateOf(kv).watchedOf['github.com']).toEqual({ shown: 2, total: 2 })
})

test('a dismiss during a running tick is applied after it, not lost', async () => {
  const held = gate()
  let n = 0
  const { kv, clock, w } = world({ search: () => (n++ === 1 ? held.promise.then(() => one()) : one()) })
  await w.start()
  await flush()
  expect(stateOf(kv).items.map((i) => i.id)).toContain(CONFLICT7)
  await clock.advance(5 * MIN)
  await flush()
  await addRequest(kv, { kind: 'dismiss', pr: KEY7, itemIds: [CONFLICT7], at: T0 + 5 * MIN })
  w.applyRequestsSoon()
  await flush()
  expect(stateOf(kv).dismissed[CONFLICT7]).toBeUndefined()
  held.open()
  await flush()
  expect(stateOf(kv).lastPoll).toBe(T0 + 5 * MIN)
  expect(stateOf(kv).dismissed[CONFLICT7]).toBe(T0 + 5 * MIN)
  expect((await kv.keys()).filter((k) => k.startsWith(REQUEST_PREFIX))).toHaveLength(0)
})

test('a dismiss request is kept when the write is refused', async () => {
  const { kv, w } = world({ search: () => one() })
  await w.start()
  await flush()
  await addRequest(kv, { kind: 'dismiss', pr: KEY7, itemIds: [CONFLICT7], at: T0 })
  kv.refuseWrites(true)
  w.applyRequestsSoon()
  await flush()
  expect(w.health().saveFailedAt).toBe(T0)
  expect(stateOf(kv).dismissed[CONFLICT7]).toBeUndefined()
  expect((await kv.keys()).filter((k) => k.startsWith(REQUEST_PREFIX))).toHaveLength(1)
  kv.refuseWrites(false)
  w.applyRequestsSoon()
  await flush()
  expect(stateOf(kv).dismissed[CONFLICT7]).toBe(T0)
  expect((await kv.keys()).filter((k) => k.startsWith(REQUEST_PREFIX))).toHaveLength(0)
})

test('an unreadable store skips the tick and keeps the watcher', async () => {
  const base = memoryKv()
  let failing = false
  const kv: Kv = {
    ...base,
    async getVersioned(key) {
      if (failing && key === STATE_KEY) throw new Error('store: could not read')
      return base.getVersioned(key)
    },
  }
  const clock = fakeClock(T0)
  const run = gh()
  const w = make({ kv, clock, run })
  await w.start()
  await flush()
  failing = true
  await clock.advance(5 * MIN)
  await flush()
  expect(w.isRunning()).toBe(true)
  expect(w.health().saveFailedAt).toBe(T0 + 5 * MIN)
  expect(searches(run)).toHaveLength(1)
  w.applyRequestsSoon()
  await flush()
  failing = false
  await clock.advance(5 * MIN)
  await flush()
  expect(w.health().saveFailedAt).toBe(null)
  expect(stateOf(base).lastPoll).toBe(T0 + 10 * MIN)
})

test('one failing host keeps the others', async () => {
  let failGhe = false
  let round = 0
  const { kv, clock, w } = world({
    search: (host) => {
      if (host === GHE && failGhe) return { exitCode: 1, stderr: 'dial tcp: connection refused' }
      return { stdout: searchPage([prNode({ number: host === GHE ? 3 : 7, title: 't' + round })], null) }
    },
  }, config({ hosts: `github.com ${GHE}` }))
  await w.start()
  await flush()
  expect(Object.keys(stateOf(kv).prs).sort()).toEqual([`${GHE}/acme/api#3`, KEY7])
  failGhe = true
  round = 1
  await clock.advance(5 * MIN)
  await flush()
  const s = stateOf(kv)
  expect(s.errors[GHE]).toMatchObject({ kind: 'network', since: T0 + 5 * MIN })
  expect(JSON.stringify(s.errors)).not.toContain('dial tcp')
  expect(s.errors['github.com']).toBeUndefined()
  expect(s.prs[`${GHE}/acme/api#3`]?.title).toBe('t0')
  expect(s.prs[KEY7]?.title).toBe('t1')
  failGhe = false
  await clock.advance(5 * MIN)
  await flush()
  expect(stateOf(kv).errors[GHE]).toBeUndefined()
})

test('a malformed login is a bad answer and is asked again', async () => {
  let login = 'me; rm -rf ~'
  const { kv, clock, run, w } = world({ login: () => ({ stdout: login + '\n' }) })
  await w.start()
  await flush()
  expect(stateOf(kv).errors['github.com']?.kind).toBe('bad-answer')
  expect(searches(run)).toHaveLength(0)
  login = 'me'
  await clock.advance(5 * MIN)
  await flush()
  expect(stateOf(kv).errors['github.com']).toBeUndefined()
  expect(run.calls.filter((a) => a[2] === 'user')).toHaveLength(2)
  expect(searches(run)).toHaveLength(1)
})

test('an enterprise managed login with an underscore is searched', async () => {
  const { kv, run, w } = world({ login: () => ({ stdout: 'me_acme\n' }) })
  await w.start()
  await flush()
  expect(stateOf(kv).errors['github.com']).toBeUndefined()
  expect(searches(run).map((a) => arg(a, 'q='))).toEqual(['is:pr is:open archived:false sort:created-asc author:me_acme'])
})

test('a PR I merged myself is dropped without a notification; one merged by others is raised', async () => {
  let second = false
  const by = (login: string): RunAnswer => ({ stdout: JSON.stringify({ data: { repository: { pullRequest: { state: 'MERGED', mergedBy: { login } } } } }) })
  const { kv, clock, notify, w } = world({
    login: () => ({ stdout: 'me_acme\n' }),
    search: () => ({ stdout: searchPage(second ? [] : [prNode({ number: 7 }), prNode({ number: 8 })], null) }),
    prState: (_h, _o, _r, n) => by(n === 7 ? 'Me_Acme' : 'alice'),
  })
  await w.start()
  await flush()
  second = true
  await clock.advance(5 * MIN)
  await flush()
  const s = stateOf(kv)
  expect(s.prs[KEY7]).toBeUndefined()
  expect(s.items.filter((i) => i.pr === KEY7)).toEqual([])
  expect(s.prs[KEY8]?.state).toBe('MERGED')
  expect(itemsSent(notify.sent).map((i) => `${i.kind} ${i.pr}`)).toEqual([`merged ${KEY8}`])
})

test('a search GitHub refuses as a query is a bad answer, not an unreachable host', async () => {
  const refused = JSON.stringify({ errors: [{ extensions: { code: 'undefinedField' }, message: "Field 'x' doesn't exist on type 'PullRequest'" }] })
  const { kv, w } = world({ search: () => ({ exitCode: 1, stdout: refused, stderr: "gh: Field 'x' doesn't exist on type 'PullRequest'" }) })
  await w.start()
  await flush()
  expect(stateOf(kv).errors['github.com']?.kind).toBe('bad-answer')
})

test('a partial answer is used and reported', async () => {
  const { kv, w } = world({
    search: () => ({
      exitCode: 1,
      stderr: 'GraphQL: Resource protected by organization SAML enforcement.',
      stdout: JSON.stringify({
        data: JSON.parse(searchPage([prNode()], null)).data,
        errors: [{ type: 'FORBIDDEN', message: "Resource protected by organization SAML enforcement for the 'octo-org' organization." }],
      }),
    }),
  })
  await w.start()
  await flush()
  const s = stateOf(kv)
  expect(s.prs[KEY7]).toBeDefined()
  expect(s.errors['github.com']).toEqual({ kind: 'partial', detail: 'octo-org', since: T0 })
})

test('gh missing is reported once, a timeout is not called missing', async () => {
  const { kv, clock, run, w } = world({ version: () => 'reject' }, config({ hosts: `github.com ${GHE}` }))
  expect(await w.start()).toBe(`Watching github.com, ${GHE}; the first poll is running.`)
  await flush()
  expect(w.isRunning()).toBe(true)
  const first = stateOf(kv).errors
  expect(first).toEqual({ 'github.com': { kind: 'gh-missing', detail: '', since: T0 }, [GHE]: { kind: 'gh-missing', detail: '', since: T0 } })
  await clock.advance(5 * MIN)
  await flush()
  expect(stateOf(kv).errors).toEqual(first)
  // Asked on each poll while missing, never by start itself.
  expect(run.calls.filter((a) => a[1] === '--version')).toHaveLength(2)
  expect(run.calls.filter((a) => a[1] !== '--version')).toHaveLength(0)

  const t = world({ login: () => 'reject' })
  await t.w.start()
  await flush()
  expect(stateOf(t.kv).errors['github.com']?.kind).toBe('timeout')
  await t.clock.advance(5 * MIN)
  await flush()
  expect(t.run.calls.filter((a) => a[1] === '--version')).toHaveLength(1)
  expect(stateOf(t.kv).errors['github.com']?.kind).toBe('timeout')
})

test('a search that does not answer is a timeout', async () => {
  const { kv, w } = world({ search: () => 'reject' })
  await w.start()
  await flush()
  expect(stateOf(kv).errors['github.com']?.kind).toBe('timeout')
})

test('rate limits back off per host up to 30 minutes', async () => {
  let limited = true
  const { kv, clock, run, w } = world({
    search: (host) => (host === GHE && limited ? { exitCode: 1, stderr: 'API rate limit exceeded for user' } : { stdout: searchPage([], null) }),
  }, config({ hosts: `github.com ${GHE}` }))
  const gheSearches = () => searches(run).filter((a) => a.includes(GHE)).length
  const comSearches = () => searches(run).filter((a) => a.includes('github.com')).length
  await w.start()
  await flush()
  expect(stateOf(kv).backoff[GHE]).toEqual({ intervalMs: 10 * MIN, until: T0 + 10 * MIN })
  expect(stateOf(kv).errors[GHE]?.kind).toBe('rate-limit')
  await clock.advance(5 * MIN)
  await flush()
  expect(gheSearches()).toBe(1)
  expect(comSearches()).toBe(2)
  await clock.advance(5 * MIN)
  await flush()
  expect(gheSearches()).toBe(2)
  expect(stateOf(kv).backoff[GHE]).toEqual({ intervalMs: 20 * MIN, until: T0 + 30 * MIN })
  await minutes(clock, 20)
  expect(gheSearches()).toBe(3)
  expect(stateOf(kv).backoff[GHE]).toEqual({ intervalMs: 30 * MIN, until: T0 + 60 * MIN })
  await minutes(clock, 30)
  expect(gheSearches()).toBe(4)
  expect(stateOf(kv).backoff[GHE]).toEqual({ intervalMs: 30 * MIN, until: T0 + 90 * MIN })
  expect(comSearches()).toBe(13)
  limited = false
  await minutes(clock, 30)
  expect(stateOf(kv).backoff[GHE]).toBeUndefined()
  expect(stateOf(kv).errors[GHE]).toBeUndefined()
})

test('a PR gone from the search becomes merged or closed', async () => {
  let second = false
  const lookups: string[] = []
  const { kv, clock, notify, w } = world({
    search: () => ({ stdout: searchPage(second ? [prNode({ number: 9 })] : [prNode({ number: 7 }), prNode({ number: 8 }), prNode({ number: 9 })], null) }),
    prState: (_h, owner, repo, n) => {
      lookups.push(`${owner}/${repo}#${n}`)
      return prStateOut(n === 7 ? 'MERGED' : 'CLOSED')
    },
  })
  await w.start()
  await flush()
  second = true
  await clock.advance(5 * MIN)
  await flush()
  const s = stateOf(kv)
  expect(lookups.sort()).toEqual(['acme/api#7', 'acme/api#8'])
  expect(s.prs[KEY7]?.state).toBe('MERGED')
  expect(s.prs[KEY8]?.state).toBe('CLOSED')
  expect(itemsSent(notify.sent).map((i) => i.kind).sort()).toEqual(['closed', 'merged'])
  await clock.advance(5 * MIN)
  await flush()
  expect(lookups).toHaveLength(2)
})

test('a failed lookup keeps the PR', async () => {
  let second = false
  const { kv, clock, w } = world({
    search: () => ({ stdout: searchPage(second ? [] : [prNode({ number: 7 })], null) }),
    prState: () => ({ exitCode: 1, stderr: 'HTTP 502' }),
  })
  await w.start()
  await flush()
  second = true
  await clock.advance(5 * MIN)
  await flush()
  const rec = stateOf(kv).prs[KEY7]
  expect(rec?.state).toBe('OPEN')
  expect(rec?.closedAt).toBe(null)
  expect(rec?.lookupFailedSince).toBe(T0 + 5 * MIN)
})

test('a refused write is reported and notifies nothing', async () => {
  const { kv, clock, notify, w } = world({ search: () => ({ stdout: searchPage([prNode({ mergeable: 'CONFLICTING', rollup: 'FAILURE' })], null) }) })
  await w.start()
  kv.refuseWrites(true)
  await flush()
  expect(w.health().saveFailedAt).toBe(T0)
  await clock.advance(5 * MIN)
  await flush()
  expect(w.health().saveFailedAt).toBe(T0 + 5 * MIN)
  expect(w.isRunning()).toBe(true)
  expect(notify.sent).toHaveLength(0)
  kv.refuseWrites(false)
  await clock.advance(5 * MIN)
  await flush()
  expect(w.health().saveFailedAt).toBe(null)
  expect(notify.sent).toHaveLength(1)
  expect(itemsSent(notify.sent).map((i) => i.kind).sort()).toEqual(['checks-failed', 'conflict'])
  await clock.advance(5 * MIN)
  await flush()
  expect(notify.sent).toHaveLength(1)
})

test('an item owed from a refused write is sent even if the refused write landed', async () => {
  const base = memoryKv()
  let landedOnce = true
  const kv: Kv = {
    ...base,
    async set(key, value, ifVersion) {
      const r = await base.set(key, value, ifVersion)
      if (key === STATE_KEY && landedOnce) {
        landedOnce = false
        throw new Error('store: timed out after writing')
      }
      return r
    },
  }
  const clock = fakeClock(T0)
  const notify = recordingNotify()
  const w = make({ kv, clock, notify, run: gh({ search: () => one() }) })
  await w.start()
  await flush()
  expect(notify.sent).toHaveLength(0)
  await clock.advance(5 * MIN)
  await flush()
  expect(itemsSent(notify.sent).map((i) => i.id)).toEqual([CONFLICT7])
})

test('start after a took-over stop clears the old health', async () => {
  const { kv, clock, w } = world()
  await w.start()
  await flush()
  kv.seed(LOCK_KEY, { holder: 'h2', generation: 5, sessionId: 's-h2', machine: 'm2', startedAt: T0, heartbeat: T0, released: false })
  await clock.advance(1 * MIN)
  await flush()
  expect(w.health().tookOver).toBe(true)
  expect(w.isRunning()).toBe(false)
  kv.seed(LOCK_KEY, { ...lockOf(kv), released: true })
  expect(await w.start()).toBe('Watching github.com; the first poll is running.')
  expect(w.health()).toEqual({ saveFailedAt: null, notifyFailing: false, tookOver: false, pollFailing: null })
  expect(w.generation()).toBe(6)
})

test('notifications go out only after a successful write', async () => {
  const kv = memoryKv()
  const clock = fakeClock(T0)
  const savedAtSend: boolean[] = []
  const notify: Notify = async (n) => {
    const s = kv.peek(STATE_KEY) as WatchState | undefined
    savedAtSend.push('items' in n && n.items.every((i) => s !== undefined && i.id in s.notified))
    return { ok: true, failures: [] }
  }
  const w = make({ kv, clock, notify, run: gh({ search: () => one() }) })
  await w.start()
  await flush()
  expect(savedAtSend).toEqual([true])
  expect(w.health().notifyFailing).toBe(false)
})

test('more than three raised items send one summary of distinct PRs', async () => {
  const { notify, w } = world({
    search: () => ({
      stdout: searchPage([
        prNode({ number: 7, mergeable: 'CONFLICTING', rollup: 'FAILURE' }),
        prNode({ number: 8, mergeable: 'CONFLICTING', rollup: 'FAILURE' }),
      ], null),
    }),
  })
  await w.start()
  await flush()
  expect(notify.sent).toEqual([{ summaryPrs: 2 }])
})

test('three raised items are sent one by one in one notice', async () => {
  const { notify, w } = world({
    search: () => ({
      stdout: searchPage([prNode({ number: 7, mergeable: 'CONFLICTING', rollup: 'FAILURE' }), prNode({ number: 8, mergeable: 'CONFLICTING' })], null),
    }),
  })
  await w.start()
  await flush()
  expect(notify.sent).toHaveLength(1)
  expect(itemsSent(notify.sent)).toHaveLength(3)
})

test('a failed notification sets notifyFailing', async () => {
  const kv = memoryKv()
  const clock = fakeClock(T0)
  const w = make({ kv, clock, notify: recordingNotify(false), run: gh({ search: () => one() }) })
  await w.start()
  await flush()
  expect(w.health().notifyFailing).toBe(true)

  const kv2 = memoryKv()
  const clock2 = fakeClock(T0)
  const throwing: Notify = async () => {
    throw new Error('no notifier')
  }
  const w2 = make({ kv: kv2, clock: clock2, notify: throwing, run: gh({ search: () => one() }) })
  await w2.start()
  await flush()
  expect(w2.health().notifyFailing).toBe(true)
  expect(w2.isRunning()).toBe(true)
  const h = w2.health()
  h.notifyFailing = false
  expect(w2.health().notifyFailing).toBe(true)
})

test('stop releases the lock even while a tick is running', async () => {
  const held = gate()
  const { kv, w } = world({ search: () => held.promise.then(() => one()) })
  await w.start()
  await flush()
  expect(await w.stop()).toBe('Stopped watching.')
  expect(lockOf(kv).released).toBe(true)
  expect(w.isRunning()).toBe(false)
  expect(w.generation()).toBe(null)
  held.open()
  await flush()
  expect(kv.peek(STATE_KEY)).toBeUndefined()
  expect(await w.stop()).toBe('Not watching.')
})

test('stop then start in one session drops the old tick and polls again', async () => {
  const held = gate()
  let n = 0
  const { kv, run, w } = world({ search: () => (n++ === 0 ? held.promise.then(() => one({ title: 'old' })) : one({ title: 'new' })) })
  await w.start()
  await flush()
  await w.stop()
  await w.start()
  await flush()
  expect(searches(run)).toHaveLength(2)
  expect(stateOf(kv).prs[KEY7]?.title).toBe('new')
  held.open()
  await flush()
  expect(stateOf(kv).prs[KEY7]?.title).toBe('new')
  expect(w.isRunning()).toBe(true)
  expect(w.generation()).toBe(2)
})

test('start in a second session reports the holder\'s machine', async () => {
  const kv = memoryKv()
  const clock = fakeClock(T0)
  const a = make({ kv, clock, holder: 'h1', machine: 'desk' })
  await a.start()
  await flush()
  const b = make({ kv, clock, holder: 'h2', machine: 'laptop' })
  expect(await b.start()).toBe(`Another session is watching (desk, since ${hhmm(T0)}); if that session is gone, you can start here after ${hhmm(T0 + 5 * MIN)}.`)
  expect(b.isRunning()).toBe(false)
  expect(b.generation()).toBe(null)
  expect(lockOf(kv)).toMatchObject({ holder: 'h1', generation: 1 })
})

test('stop in a session that is not watching names the one that is', async () => {
  const kv = memoryKv()
  const clock = fakeClock(T0)
  const a = make({ kv, clock, holder: 'h1', machine: `desk${String.fromCodePoint(0x202e)}` })
  await a.start()
  await flush()
  const b = make({ kv, clock, holder: 'h2', machine: 'laptop' })
  expect(await b.stop()).toBe(`Not watching here; another session is watching (desk, since ${hhmm(T0)}).`)
  expect(lockOf(kv)).toMatchObject({ holder: 'h1', released: false })
  await a.stop()
  expect(await b.stop()).toBe('Not watching.')
})

test('a viewer\'s dismissal is applied by the watcher\'s next heartbeat', async () => {
  const { kv, clock, w } = world({ search: () => one() })
  await w.start()
  await flush()
  await addRequest(kv, { kind: 'dismiss', pr: KEY7, itemIds: [CONFLICT7], at: T0 + 10_000 })
  await clock.advance(MIN)
  await flush()
  expect(stateOf(kv).dismissed[CONFLICT7]).toBe(T0 + MIN)
  expect((await kv.keys()).filter((k) => k.startsWith(REQUEST_PREFIX))).toHaveLength(0)
})

test('applies asked for while one is queued share it', async () => {
  const { kv, w } = world({ search: () => one() })
  await w.start()
  await flush()
  await addRequest(kv, { kind: 'dismiss', pr: KEY7, itemIds: [CONFLICT7], at: T0 })
  const a = w.applyRequestsSoon()
  const b = w.applyRequestsSoon()
  expect(a).toBe(b)
  await a
  expect(stateOf(kv).dismissed[CONFLICT7]).toBe(T0)
  const c = w.applyRequestsSoon()
  expect(c).not.toBe(a)
  await c
})

test('a lookup time in the future does not hold a lookup back', async () => {
  const v = vanishing(1, () => prStateOut('OPEN'))
  await v.w.start()
  await flush()
  v.vanish()
  const s = stateOf(v.kv)
  const key = 'github.com/acme/api#1'
  v.kv.seed(STATE_KEY, { ...s, prs: { ...s.prs, [key]: { ...s.prs[key]!, lastLookupAt: T0 + 30 * 24 * 60 * MIN } } })
  await v.nextPoll(5 * MIN)
  expect(v.looked[0]).toEqual([1])
  expect(stateOf(v.kv).prs[key]?.lastLookupAt).toBe(T0 + 5 * MIN)
})

test('a heartbeat with nothing to apply reads only the request keys', async () => {
  const base = memoryKv()
  const reads: string[] = []
  let keys = 0
  const kv: Kv = {
    ...base,
    async getVersioned(key) {
      reads.push(key)
      return base.getVersioned(key)
    },
    async keys() {
      keys++
      return base.keys()
    },
  }
  const clock = fakeClock(T0)
  const w = make({ kv, clock })
  await w.start()
  await flush()
  reads.length = 0
  keys = 0
  await minutes(clock, 3)
  expect(reads.filter((k) => k === STATE_KEY)).toEqual([])
  expect(keys).toBe(3)
})

test('an expired gh login forgets the cached login', async () => {
  let expired = false
  const { clock, run, w } = world({
    search: () => (expired ? { exitCode: 1, stderr: 'HTTP 401: Bad credentials. Try: gh auth login' } : { stdout: searchPage([], null) }),
  })
  await w.start()
  await flush()
  expired = true
  await clock.advance(5 * MIN)
  await flush()
  expired = false
  await clock.advance(5 * MIN)
  await flush()
  expect(run.calls.filter((a) => a[2] === 'user')).toHaveLength(2)
})

test('a state from a newer pr-watch is never overwritten and nothing is polled', async () => {
  const base = memoryKv()
  const kv = counting(base)
  const clock = fakeClock(T0)
  const run = gh({ search: () => one() })
  const newer = { version: 3, prs: { x: { anything: true } }, future: 'field' }
  base.seed(STATE_KEY, newer)
  const w = make({ kv, clock, run })
  expect(await w.start()).toBe('Watching github.com; the first poll is running.')
  await flush()
  await addRequest(base, { kind: 'dismiss', pr: KEY7, itemIds: [CONFLICT7], at: T0 })
  await w.applyRequestsSoon()
  await clock.advance(5 * MIN)
  await flush()
  expect(kv.writes.filter((k) => k === STATE_KEY)).toEqual([])
  expect(base.peek(STATE_KEY)).toEqual(newer)
  expect(run.calls.filter((a) => a[1] !== '--version')).toEqual([])
  expect(w.isRunning()).toBe(true)
})

test('start names a hostile holder machine as one safe line', async () => {
  const kv = memoryKv()
  const clock = fakeClock(T0)
  const machine = `desk${String.fromCodePoint(0x202e)}\u0007\n${'x'.repeat(200)}`
  kv.seed(LOCK_KEY, { holder: 'h2', generation: 1, sessionId: 's-h2', machine, startedAt: T0, heartbeat: T0, released: false })
  const reply = await make({ kv, clock }).start()
  expect(reply).toMatch(/^Another session is watching \(desk x+…, since /)
  expect(reply).not.toMatch(/[\u0000-\u001f‮]/)
})

test('a stored PR number that is not a positive integer is never passed to gh', async () => {
  const { kv, clock, run, w } = world()
  await w.start()
  await flush()
  const good = { ...stateOf(kv) }
  const rec = (n: unknown) => ({
    key: `github.com/acme/api#${String(n)}`, host: 'github.com', owner: 'acme', repo: 'api', number: n,
    url: 'https://github.com/acme/api/pull/1', title: 't', isDraft: false, state: 'OPEN', headSha: 'a',
    mergeable: 'MERGEABLE', decision: null, checks: 'SUCCESS', seen: '', resolved: {}, isTruncated: false,
    firstSeen: T0, closedAt: null, lookupFailedSince: null, acting: [], atStart: null, readAt: T0,
  })
  const bad = ['@/etc/passwd', 0, -3, 1.5, 2 ** 60, '7']
  kv.seed(STATE_KEY, { ...good, prs: Object.fromEntries(bad.map((n) => [`github.com/acme/api#${String(n)}`, rec(n)])) })
  await clock.advance(5 * MIN)
  await flush()
  expect(run.calls.filter(isLookup)).toEqual([])
  // The two that are not numbers are dropped with their records.
  expect(Object.keys(stateOf(kv).prs)).toHaveLength(bad.length - 2)
})

test('a lock that cannot be taken says so', async () => {
  const kv = memoryKv()
  const clock = fakeClock(T0)
  const w = make({ kv, clock })
  kv.refuseWrites(true)
  expect(await w.start()).toBe('Couldn\'t take the watch lock; try again.')
  expect(w.isRunning()).toBe(false)
})

test('nothing is ever written to GitHub', async () => {
  let second = false
  const { clock, run, w } = world({
    search: (_h, after) => ({
      stdout: second
        ? searchPage([], null)
        : after === null ? searchPage([prNode({ number: 7 })], 'c1', 2) : searchPage([prNode({ number: 8 })], null, 2),
    }),
    prState: () => prStateOut('MERGED'),
  }, config({ hosts: `github.com ${GHE}` }))
  await w.start()
  await flush()
  second = true
  await clock.advance(5 * MIN)
  await flush()
  await w.stop()
  expect(run.calls.some(isLookup)).toBe(true)
  for (const argv of run.calls) {
    expect(isReadOnlyGh(argv)).toBe(true)
    expect(argv.some((x) => /mutation/i.test(x))).toBe(false)
  }
})

test('the read-only check refuses near misses', () => {
  for (const argv of [
    ['gh', '--version', 'x'],
    ['gh', 'auth', 'login', '--hostname', 'github.com'],
    ['gh', 'auth', 'status', '--hostname', 'github.com', '-t'],
    ['gh', 'api', 'user', '--hostname', 'github.com', '-X', 'PATCH'],
    ['gh', 'api', 'user/orgs', '--hostname', 'github.com'],
    ['gh', 'api', 'graphql', '--hostname', 'github.com', '-f', 'query=mutation { x }'],
    ['gh', 'api', 'graphql', '--hostname', 'github.com', '-f', 'query=query { x }', '-F', 'n=@/etc/passwd'],
    ['gh', 'api', 'graphql', '--hostname', 'github.com', '-f', 'query=query { x }', '-F', 'q=1'],
    ['gh', 'api', 'graphql', '--hostname', 'github.com', '-f', 'query=query { x }', '--method', 'POST'],
    ['gh', 'api', 'repos/acme/api/merges', '--hostname', 'github.com'],
    ['gh', 'pr', 'merge', '7'],
    ['gh', 'api', 'orgs/octo-org/teams/core/members?per_page=11', '--hostname', 'github.com', '--jq', '.[].login', '--method', 'DELETE'],
    ['gh', 'api', 'orgs/octo-org/teams/core/members/alice', '--hostname', 'github.com', '--jq', '.[].login'],
    ['gh', 'api', 'orgs/../teams/core/members?per_page=11', '--hostname', 'github.com', '--jq', '.[].login'],
  ]) {
    expect(isReadOnlyGh(argv)).toBe(false)
  }
})

// Polls once with `first` open PRs, then with none, so each becomes a lookup.
function vanishing(n: number, prState: Gh['prState']) {
  let gone = false
  const looked: number[][] = []
  let poll: number[] = []
  const t = world({
    search: () => ({ stdout: searchPage(gone ? [] : Array.from({ length: n }, (_, i) => prNode({ number: i + 1 })), null) }),
    prState: (host, owner, repo, k) => {
      poll.push(k)
      return prState!(host, owner, repo, k)
    },
  })
  const nextPoll = async (ms: number) => {
    poll = []
    await t.clock.advance(ms)
    await flush()
    looked.push(poll)
  }
  return { ...t, looked, nextPoll, vanish: () => void (gone = true) }
}

test('missing-PR lookups are capped at 10 a poll, least recently checked first, and repeat at most hourly', async () => {
  // OPEN for a PR the search no longer returns, as for one in an archived repository.
  const v = vanishing(15, () => prStateOut('OPEN'))
  await v.w.start()
  await flush()
  v.vanish()
  await v.nextPoll(5 * MIN)
  await v.nextPoll(5 * MIN)
  await v.nextPoll(5 * MIN)
  expect(v.looked.map((p) => p.length)).toEqual([10, 5, 0])
  expect([...v.looked[0]!, ...v.looked[1]!].sort((a, b) => a - b)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1))
  for (let m = 15; m < 60; m += 5) await v.nextPoll(5 * MIN)
  expect(v.looked.slice(3).every((p) => p.length === 0)).toBe(true)
  await v.nextPoll(5 * MIN)
  expect(v.looked[v.looked.length - 1]!.sort((a, b) => a - b)).toEqual(v.looked[0]!.sort((a, b) => a - b))
  expect(stateOf(v.kv).prs[KEY7]?.closedAt).toBe(null)
})

test('a failing lookup is retried at most hourly and the PR is kept', async () => {
  const v = vanishing(1, () => ({ exitCode: 1, stderr: 'HTTP 502' }))
  await v.w.start()
  await flush()
  v.vanish()
  for (let m = 0; m < 65; m += 5) await v.nextPoll(5 * MIN)
  expect(v.looked.map((p) => p.length)).toEqual([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])
  expect(stateOf(v.kv).prs['github.com/acme/api#1']?.lookupFailedSince).toBe(T0 + 5 * MIN)
})

test('a rate-limited lookup stops the lookups and backs the host off', async () => {
  const v = vanishing(3, () => ({ exitCode: 1, stderr: 'gh: API rate limit exceeded for user ID 1.' }))
  await v.w.start()
  await flush()
  v.vanish()
  await v.nextPoll(5 * MIN)
  expect(v.looked[0]).toHaveLength(1)
  const s = stateOf(v.kv)
  expect(s.lastPoll).toBe(T0 + 5 * MIN)
  expect(s.errors['github.com']?.kind).toBe('rate-limit')
  expect(s.backoff['github.com']).toEqual({ intervalMs: 10 * MIN, until: T0 + 15 * MIN })
  const before = searches(v.run).length
  await v.nextPoll(5 * MIN)
  expect(searches(v.run).length).toBe(before)
  expect(v.looked[1]).toHaveLength(0)
})

test('a throw inside a poll is reported and the next good poll clears it', async () => {
  const kv = memoryKv()
  const clock = fakeClock(T0)
  const good = gh({ search: () => one() })
  let broken = true
  const run = (async (argv: string[]) => (broken && isSearch(argv) ? null : good(argv))) as unknown as ReturnType<typeof gh>
  const w = make({ kv, run, clock })
  await w.start()
  await flush()
  expect(w.health().pollFailing).toBe('polling')
  expect(w.isRunning()).toBe(true)

  broken = false
  await minutes(clock, 5)
  expect(w.health().pollFailing).toBe(null)
  expect(stateOf(kv).prs[KEY7]?.state).toBe('OPEN')
})

test('a version 1 state is polled without raising anything again', async () => {
  const { kv, clock, notify, w } = world({ search: () => one() })
  await w.start()
  await flush()
  expect(itemsSent(notify.sent)).toHaveLength(1)
  await w.stop()

  const now2 = stateOf(kv)
  const { acting: _a, atStart: _s, readAt: _r, ...rec } = now2.prs[KEY7]!
  kv.seed(STATE_KEY, { ...now2, version: 1, prs: { [KEY7]: rec } })
  await w.start()
  await minutes(clock, 6)
  expect(itemsSent(notify.sent)).toHaveLength(1)
  expect(stateOf(kv).version).toBe(2)
  expect(stateOf(kv).prs[KEY7]).toMatchObject({ readAt: T0 + 5 * MIN })
})

test('one garbage record does not break polling', async () => {
  const { kv, w } = world({ search: () => one() })
  await w.start()
  await flush()
  await w.stop()
  kv.seed(STATE_KEY, { ...stateOf(kv), prs: { ...stateOf(kv).prs, [KEY8]: { host: 'github.com', closedAt: null } } })
  await w.start()
  await flush()
  expect(w.health().pollFailing).toBe(null)
  expect(Object.keys(stateOf(kv).prs)).toEqual([KEY7])
})

const reviewerCalls = (run: { calls: string[][] }) => run.calls.filter(isReviewers).map((a) => Number(arg(a, 'n=')))
const teamCalls = (run: { calls: string[][] }) => run.calls.filter(isTeam)
const open = (n: number, over: object = {}) => ({ stdout: searchPage(Array.from({ length: n }, (_, i) => prNode({ number: i + 1, ...over })), null) })
const actingOf = (kv: { peek(k: string): unknown }, n = 1) => stateOf(kv).prs[`github.com/acme/api#${n}`]?.acting

test('a code owner\'s comments count from the poll that learns of them', async () => {
  const { kv, run, w } = world({ search: () => open(1), reviewers: () => reviewersOut(['Alice']) })
  await w.start()
  await flush()
  expect(actingOf(kv)).toEqual(['alice'])
  for (const argv of run.calls) expect(isReadOnlyGh(argv)).toBe(true)
})

test('a refused reviewer query does not fail the poll', async () => {
  for (const bad of [{ exitCode: 1, stderr: 'GraphQL: Field asCodeOwner does not exist' }, { stdout: 'nonsense' }, 'reject'] as const) {
    const { kv, w } = world({ search: () => open(1), reviewers: () => bad })
    await w.start()
    await flush()
    expect(actingOf(kv)).toEqual([])
    expect(stateOf(kv).errors).toEqual({})
    expect(w.health().pollFailing).toBe(null)
  }
})

test('known reviewers stay when a later query fails', async () => {
  let ok = true
  let sha = 'a1'
  const { kv, clock, w } = world({ search: () => open(1, { headRefOid: sha }), reviewers: () => (ok ? reviewersOut(['alice']) : { exitCode: 1 }) })
  await w.start()
  await flush()
  ok = false
  sha = 'a2'
  await minutes(clock, 5)
  expect(stateOf(kv).prs['github.com/acme/api#1']).toMatchObject({ headSha: 'a2', acting: ['alice'] })
})

test('partial reviewer data with a failing exit code is used', async () => {
  const { kv, w } = world({ search: () => open(1), reviewers: () => ({ ...reviewersOut(['alice']), exitCode: 1 }) })
  await w.start()
  await flush()
  expect(actingOf(kv)).toEqual(['alice'])
})

test('a reviewer query runs again only for a new head or after an hour', async () => {
  let sha = 'a1'
  const { clock, run, w } = world({ search: () => open(1, { headRefOid: sha }) })
  await w.start()
  await flush()
  await minutes(clock, 10)
  expect(reviewerCalls(run)).toHaveLength(1)
  sha = 'a2'
  await minutes(clock, 5)
  expect(reviewerCalls(run)).toHaveLength(2)
  await minutes(clock, 55)
  expect(reviewerCalls(run)).toHaveLength(2)
  await minutes(clock, 5)
  expect(reviewerCalls(run)).toHaveLength(3)
})

test('at most 10 reviewer queries run in one poll', async () => {
  const { clock, run, w } = world({ search: () => open(25) })
  const counts: number[] = []
  await w.start()
  await flush()
  counts.push(reviewerCalls(run).length)
  for (let i = 0; i < 3; i++) {
    await minutes(clock, 5)
    counts.push(reviewerCalls(run).length)
  }
  expect(counts).toEqual([10, 20, 25, 25])
  expect(new Set(reviewerCalls(run)).size).toBe(25)
})

test('a reviewer query that does not answer ends the queries of that poll', async () => {
  const { kv, run, w } = world({ search: () => open(5), reviewers: () => 'reject' })
  await w.start()
  await flush()
  expect(reviewerCalls(run)).toHaveLength(1)
  expect(Object.keys(stateOf(kv).prs)).toHaveLength(5)
  expect(stateOf(kv).errors).toEqual({})
})

test('a rate-limited reviewer query stops the rest and backs the host off', async () => {
  const { kv, run, w } = world({ search: () => open(3), reviewers: () => ({ exitCode: 1, stderr: 'gh: API rate limit exceeded' }) })
  await w.start()
  await flush()
  expect(reviewerCalls(run)).toHaveLength(1)
  expect(Object.keys(stateOf(kv).prs)).toHaveLength(3)
  expect(stateOf(kv).errors['github.com']?.kind).toBe('rate-limit')
  expect(stateOf(kv).backoff['github.com']?.intervalMs).toBe(10 * MIN)
})

test('a small team counts and a team over the limit adds nobody', async () => {
  const names = (n: number) => Array.from({ length: n }, (_, i) => `u${i}`).join('\n') + '\n'
  for (const [n, want] of [[10, 10], [11, 0]] as const) {
    const { kv, w } = world({ search: () => open(1), reviewers: () => reviewersOut([teamNode('octo-org', 'core')]), team: () => ({ stdout: names(n) }) })
    await w.start()
    await flush()
    expect(actingOf(kv)).toHaveLength(want)
  }
})

test('hostile team names and member lines reach neither gh nor the record', async () => {
  const { kv, run, w } = world({
    search: () => open(1),
    reviewers: () => reviewersOut([teamNode('octo-org', '../../user'), teamNode('-x', 'core'), teamNode('octo-org', 'core')]),
    team: () => ({ stdout: 'alice\n<script>\n../x\n-f\n\n' }),
  })
  await w.start()
  await flush()
  expect(teamCalls(run).map((a) => a[2])).toEqual(['orgs/octo-org/teams/core/members?per_page=11'])
  expect(actingOf(kv)).toEqual(['alice'])
})

test('one team is asked once a day however many PRs name it', async () => {
  const { clock, run, w } = world({ search: () => open(3), reviewers: () => reviewersOut([teamNode('octo-org', 'core')]), team: () => ({ exitCode: 1 }) })
  await w.start()
  await flush()
  await minutes(clock, 120)
  expect(teamCalls(run)).toHaveLength(1)
  await minutes(clock, 23 * 60)
  expect(teamCalls(run)).toHaveLength(2)
})

test('a limit of 0 asks about no team', async () => {
  const { run, w } = world({ search: () => open(1), reviewers: () => reviewersOut([teamNode('octo-org', 'core')]) }, config({ teamExpansionLimit: 0 }))
  await w.start()
  await flush()
  expect(teamCalls(run)).toEqual([])
})

test('a sleep in the middle of a search counts as time not watched', async () => {
  let sleep = false
  const { kv, clock, w } = world({ search: async () => {
    if (sleep) {
      sleep = false
      await clock.advance(120 * MIN)
    }
    return open(1)
  } })
  await w.start()
  await flush()
  expect(stateOf(kv).prs[KEY7.replace('#7', '#1')]!.readAt).toBe(T0)
  sleep = true
  await minutes(clock, 5)
  await flush()
  expect(stateOf(kv).prs[KEY7.replace('#7', '#1')]!.readAt).toBeGreaterThanOrEqual(T0 + 125 * MIN)
})
