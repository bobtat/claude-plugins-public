import { expect, test } from 'claude-code/testing'

import type { Kv } from '../hooks/deps'
import { emptyState } from '../hooks/items'
import {
  addRequest, beat, clearRequests, HEARTBEAT_MS, isStale, LOCK_KEY, ownsLock, peekLock, peekState, peekStateOf,
  pendingRequests, readLock, readState, releaseLock, STALE_MS, STATE_KEY, takeLock, writeState,
} from '../hooks/store'
import type { Lock, Request } from '../hooks/types'
import { DAY, memoryKv, MIN, T0 } from './support'

const A = { holder: 'tok-a', sessionId: 's-a', machine: 'm1' }
const B = { holder: 'tok-b', sessionId: 's-b', machine: 'm2' }
const lock = (over: Partial<Lock> = {}): Lock => ({
  holder: 'tok-a', generation: 1, sessionId: 's-a', machine: 'm1', startedAt: T0, heartbeat: T0, released: false, ...over,
})
const dismiss = (over: Partial<Request> = {}): Request => ({ kind: 'dismiss', pr: 'github.com/acme/api#7', itemIds: ['i1'], at: T0, ...over })

// Runs `hook` once, right after the first versioned read of `key`.
function afterFirstRead(kv: ReturnType<typeof memoryKv>, key: string, hook: () => void): Kv {
  let done = false
  return {
    ...kv,
    async getVersioned(k) {
      const read = await kv.getVersioned(k)
      if (k === key && !done) {
        done = true
        hook()
      }
      return read
    },
  }
}

test('constants', () => {
  expect(STALE_MS).toBe(5 * 60_000)
  expect(HEARTBEAT_MS).toBe(60_000)
  expect(STATE_KEY).toBe('state')
  expect(LOCK_KEY).toBe('lock')
})

test('readState and peekState tolerate foreign shapes', async () => {
  const kv = memoryKv()
  expect((await readState(kv)).state).toEqual(emptyState())
  expect((await readState(kv)).version).toBe(0)
  for (const bad of [null, 'x', 7, [], { version: 2 }, { ...emptyState(), prs: 'nope' }, { ...emptyState(), items: {} }, { ...emptyState(), lastPoll: 'x' }]) {
    kv.seed(STATE_KEY, bad)
    expect((await readState(kv)).state).toEqual(emptyState())
    expect(await peekState(kv)).toEqual(emptyState())
  }
  const good = { ...emptyState(), lastPoll: 5, login: { 'github.com': 'me' } }
  kv.seed(STATE_KEY, good)
  const read = await readState(kv)
  expect(read.state).toEqual(good)
  expect(read.version).toBeGreaterThan(0)
  expect(await peekState(kv)).toEqual(good)
})

test('peekState and peekLock survive a failing store', async () => {
  const kv = memoryKv()
  kv.seed(STATE_KEY, { ...emptyState(), lastPoll: 5 })
  kv.seed(LOCK_KEY, lock())
  kv.refuseReads(true)
  expect(await peekState(kv)).toEqual(emptyState())
  expect(await peekLock(kv)).toBeNull()
})

test('writeState is compare-and-set and reports a refusal', async () => {
  const kv = memoryKv()
  const first = await writeState(kv, emptyState(), 0)
  expect(first.ok).toBe(true)
  expect(await writeState(kv, emptyState(), 0)).toEqual({ ok: false, reason: 'moved' })
  if (first.ok) expect((await writeState(kv, { ...emptyState(), lastPoll: 9 }, first.version)).ok).toBe(true)
  kv.refuseWrites(true)
  expect(await writeState(kv, emptyState(), 999)).toEqual({ ok: false, reason: 'refused' })
})

test('readLock and peekLock treat a foreign value as absent', async () => {
  const kv = memoryKv()
  expect(await readLock(kv)).toEqual({ lock: null, version: 0 })
  for (const bad of [null, 'x', { holder: 'a' }, lock({ released: 'no' as unknown as boolean }), { ...lock(), generation: 'x' }]) {
    kv.seed(LOCK_KEY, bad)
    expect((await readLock(kv)).lock).toBeNull()
    expect(await peekLock(kv)).toBeNull()
  }
  kv.seed(LOCK_KEY, lock())
  expect((await readLock(kv)).lock).toEqual(lock())
  expect(await peekLock(kv)).toEqual(lock())
})

test('a stale lock can be taken; a fresh one cannot; the same holder can retake it and bumps the generation', async () => {
  const kv = memoryKv()
  expect(await takeLock(kv, A, T0)).toEqual({ ok: true, generation: 1 })
  expect(kv.peek(LOCK_KEY)).toEqual(lock({ generation: 1 }))

  const fresh = await takeLock(kv, B, T0 + 4 * MIN)
  expect(fresh.ok).toBe(false)
  if (!fresh.ok) expect(fresh.holder?.holder).toBe('tok-a')

  expect(await takeLock(kv, B, T0 + STALE_MS)).toMatchObject({ ok: false })
  expect(await takeLock(kv, B, T0 + STALE_MS + 1)).toEqual({ ok: true, generation: 2 })

  expect(await takeLock(kv, B, T0 + STALE_MS + 2)).toEqual({ ok: true, generation: 3 })
  expect(kv.peek(LOCK_KEY)).toMatchObject({ holder: 'tok-b', generation: 3, released: false, startedAt: T0 + STALE_MS + 2 })
})

test('only one of two racing takeLock calls wins', async () => {
  const kv = memoryKv()
  const [x, y] = await Promise.all([takeLock(kv, A, T0), takeLock(kv, B, T0)])
  expect([x.ok, y.ok].filter(Boolean)).toHaveLength(1)
  const loser = x.ok ? y : x
  expect(loser.ok).toBe(false)
  if (!loser.ok) expect(loser.holder).not.toBeNull()
})

test('a version change with the same holder is not a loss', async () => {
  const kv = memoryKv()
  await takeLock(kv, A, T0)
  const racing = afterFirstRead(kv, LOCK_KEY, () => kv.bump(LOCK_KEY))
  expect(await beat(racing, { holder: 'tok-a', generation: 1 }, T0 + MIN)).toBe('ok')
  expect(kv.peek(LOCK_KEY)).toMatchObject({ heartbeat: T0 + MIN, generation: 1 })
})

test('takeLock retries a version change', async () => {
  const kv = memoryKv()
  kv.seed(LOCK_KEY, lock({ released: true }))
  const racing = afterFirstRead(kv, LOCK_KEY, () => kv.bump(LOCK_KEY))
  expect(await takeLock(racing, B, T0)).toEqual({ ok: true, generation: 2 })
})

test('takeLock gives up with no holder after three failed attempts', async () => {
  const kv = memoryKv()
  kv.seed(LOCK_KEY, lock({ released: true }))
  const always: Kv = {
    ...kv,
    async getVersioned(k) {
      const read = await kv.getVersioned(k)
      kv.bump(k)
      return read
    },
  }
  expect(await takeLock(always, B, T0)).toEqual({ ok: false, holder: null })
})

test('a store rejection in takeLock is not thrown', async () => {
  const kv = memoryKv()
  kv.refuseWrites(true)
  expect(await takeLock(kv, A, T0)).toEqual({ ok: false, holder: null })
})

test('a released lock can be taken and its generation still grows', async () => {
  const kv = memoryKv()
  await takeLock(kv, A, T0)
  await releaseLock(kv, { holder: 'tok-a', generation: 1 })
  expect(kv.peek(LOCK_KEY)).toMatchObject({ released: true, generation: 1 })
  expect(await takeLock(kv, B, T0 + 1)).toEqual({ ok: true, generation: 2 })
})

test('an unparseable lock is taken, keeping the generation growing', async () => {
  const kv = memoryKv()
  kv.seed(LOCK_KEY, { generation: 7, junk: true })
  expect(await takeLock(kv, A, T0)).toEqual({ ok: true, generation: 8 })
  kv.seed(LOCK_KEY, 'garbage')
  expect(await takeLock(kv, A, T0)).toEqual({ ok: true, generation: 1 })
})

test('a different holder is a loss', async () => {
  const kv = memoryKv()
  await takeLock(kv, A, T0)
  expect(await beat(kv, { holder: 'tok-b', generation: 1 }, T0 + MIN)).toBe('lost')
  expect(await beat(kv, { holder: 'tok-a', generation: 2 }, T0 + MIN)).toBe('lost')
  expect(await ownsLock(kv, { holder: 'tok-b', generation: 1 })).toBe(false)
  expect(await ownsLock(kv, { holder: 'tok-a', generation: 1 })).toBe(true)

  const taken = afterFirstRead(kv, LOCK_KEY, () => void kv.seed(LOCK_KEY, lock({ holder: 'tok-b', generation: 2 })))
  expect(await beat(taken, { holder: 'tok-a', generation: 1 }, T0 + MIN)).toBe('lost')
})

test('beat on a missing or released lock is lost', async () => {
  const kv = memoryKv()
  expect(await beat(kv, { holder: 'tok-a', generation: 1 }, T0)).toBe('lost')
  kv.seed(LOCK_KEY, lock({ released: true }))
  expect(await beat(kv, { holder: 'tok-a', generation: 1 }, T0)).toBe('lost')
  expect(await ownsLock(kv, { holder: 'tok-a', generation: 1 })).toBe(false)
})

test('a store rejection during beat is retry', async () => {
  const kv = memoryKv()
  await takeLock(kv, A, T0)
  kv.refuseWrites(true)
  expect(await beat(kv, { holder: 'tok-a', generation: 1 }, T0 + MIN)).toBe('retry')
  const throwing: Kv = { ...kv, getVersioned: async () => { throw new Error('boom') } }
  expect(await beat(throwing, { holder: 'tok-a', generation: 1 }, T0 + MIN)).toBe('retry')
})

test('beat is retry when the compare-and-set keeps failing with the same holder', async () => {
  const kv = memoryKv()
  await takeLock(kv, A, T0)
  const always: Kv = {
    ...kv,
    async getVersioned(k) {
      const read = await kv.getVersioned(k)
      kv.bump(k)
      return read
    },
  }
  expect(await beat(always, { holder: 'tok-a', generation: 1 }, T0 + MIN)).toBe('retry')
})

test('ownsLock is false when the store throws', async () => {
  const kv: Kv = { ...memoryKv(), get: async () => { throw new Error('boom') }, getVersioned: async () => { throw new Error('boom') } }
  expect(await ownsLock(kv, { holder: 'tok-a', generation: 1 })).toBe(false)
})

test('releaseLock leaves another holder\'s lock alone', async () => {
  const kv = memoryKv()
  await takeLock(kv, B, T0)
  await releaseLock(kv, { holder: 'tok-a', generation: 1 })
  expect(kv.peek(LOCK_KEY)).toMatchObject({ holder: 'tok-b', released: false })
  await releaseLock(kv, { holder: 'tok-b', generation: 2 })
  expect(kv.peek(LOCK_KEY)).toMatchObject({ holder: 'tok-b', released: false })
})

test('releaseLock marks the lock released, retries a version change, never deletes and never throws', async () => {
  const kv = memoryKv()
  await takeLock(kv, A, T0)
  const racing = afterFirstRead(kv, LOCK_KEY, () => kv.bump(LOCK_KEY))
  await releaseLock(racing, { holder: 'tok-a', generation: 1 })
  expect(kv.peek(LOCK_KEY)).toMatchObject({ holder: 'tok-a', generation: 1, released: true })

  await takeLock(kv, A, T0 + 1)
  kv.refuseWrites(true)
  await releaseLock(kv, { holder: 'tok-a', generation: 2 })
  expect(kv.peek(LOCK_KEY)).toMatchObject({ released: false })
})

test('requests survive until cleared', async () => {
  const kv = memoryKv()
  await addRequest(kv, dismiss())
  await addRequest(kv, dismiss({ pr: 'github.com/acme/api#8', at: T0 + 5 }))
  const first = await pendingRequests(kv, T0 + 10)
  expect(first.map((p) => p.r.pr)).toEqual(['github.com/acme/api#7', 'github.com/acme/api#8'])
  expect(first[0]!.key).toMatch(/^req:\d+-[0-9a-f]{8}$/)
  expect((await pendingRequests(kv, T0 + 20)).length).toBe(2)
  await clearRequests(kv, [first[0]!.key])
  expect((await pendingRequests(kv, T0 + 30)).map((p) => p.r.pr)).toEqual(['github.com/acme/api#8'])
  kv.refuseWrites(true)
  await clearRequests(kv, [first[1]!.key])
})

test('old, malformed and duplicate requests are dropped', async () => {
  const kv = memoryKv()
  const now = T0 + 2 * DAY
  kv.seed('req:1-aaaaaaaa', dismiss({ at: now - DAY - 1 }))
  kv.seed('req:2-bbbbbbbb', { kind: 'dismiss', pr: 5, itemIds: [], at: now })
  kv.seed('req:3-cccccccc', { kind: 'other', pr: 'p', itemIds: [], at: now })
  kv.seed('req:4-dddddddd', { kind: 'dismiss', pr: 'p', itemIds: [1], at: now })
  kv.seed('req:5-eeeeeeee', 'junk')
  kv.seed('state', emptyState())
  kv.seed('req:6-ffffffff', dismiss({ itemIds: ['b', 'a'], at: now - 10_000 }))
  kv.seed('req:7-00000000', dismiss({ itemIds: ['a', 'b'], at: now - 5_000 }))
  kv.seed('req:8-11111111', dismiss({ itemIds: ['a', 'b'], at: now - 5_000 - 60_001 + 10_000 }))
  kv.seed('req:9-22222222', dismiss({ itemIds: ['a', 'b'], at: now - 200_000 }))
  const kept = await pendingRequests(kv, now)
  expect(kept.map((p) => p.key)).toEqual(['req:9-22222222', 'req:8-11111111'])
  expect(kv.peek('state')).toEqual(emptyState())
  for (const gone of ['req:1-aaaaaaaa', 'req:2-bbbbbbbb', 'req:4-dddddddd', 'req:5-eeeeeeee', 'req:7-00000000', 'req:6-ffffffff']) {
    expect(kv.peek(gone)).toBeUndefined()
  }
  expect(kv.peek('req:8-11111111')).toBeDefined()
  expect(kv.peek('req:9-22222222')).toBeDefined()
})

test('a request of a kind this version does not know is left for the version that wrote it', async () => {
  const kv = memoryKv()
  const now = T0 + 2 * DAY
  kv.seed('req:3-cccccccc', { kind: 'other', pr: 'p', itemIds: [], at: now })
  kv.seed('req:4-dddddddd', { kind: 'fix', at: now - 3 * DAY })
  expect(await pendingRequests(kv, now)).toEqual([])
  expect(kv.peek('req:3-cccccccc')).toEqual({ kind: 'other', pr: 'p', itemIds: [], at: now })
  expect(kv.peek('req:4-dddddddd')).toBeDefined()
})

test('readState and peekStateOf say when the state is from a newer version', async () => {
  const kv = memoryKv()
  kv.seed(STATE_KEY, { ...emptyState(), version: 2, prs: { x: 1 } })
  const read = await readState(kv)
  expect(read.newer).toBe(true)
  expect(read.state).toEqual(emptyState())
  expect(await peekStateOf(kv)).toEqual({ state: emptyState(), newer: true })
  for (const other of [emptyState(), { version: 0 }, { version: '2' }, 'x', null]) {
    kv.seed(STATE_KEY, other)
    expect((await readState(kv)).newer).toBe(false)
    expect((await peekStateOf(kv)).newer).toBe(false)
  }
})

test('a heartbeat far in the future is stale', async () => {
  const kv = memoryKv()
  kv.seed(LOCK_KEY, lock({ holder: 'tok-x', heartbeat: T0 + STALE_MS + 1 }))
  expect(await takeLock(kv, A, T0)).toEqual({ ok: true, generation: 2 })
  kv.seed(LOCK_KEY, lock({ holder: 'tok-x', generation: 5, heartbeat: T0 + STALE_MS }))
  expect(await takeLock(kv, A, T0)).toMatchObject({ ok: false })
  expect(isStale(lock({ heartbeat: T0 + STALE_MS + 1 }), T0)).toBe(true)
  expect(isStale(lock({ heartbeat: T0 - STALE_MS - 1 }), T0)).toBe(true)
  expect(isStale(lock({ heartbeat: T0 + STALE_MS }), T0)).toBe(false)
  expect(isStale(lock({ heartbeat: T0 - STALE_MS }), T0)).toBe(false)
  expect(isStale(lock({ released: true }), T0)).toBe(true)
  expect(isStale(null, T0)).toBe(true)
})

test('pendingRequests returns what it gathered when the store throws', async () => {
  const kv = memoryKv()
  await addRequest(kv, dismiss())
  const flaky: Kv = { ...kv, keys: async () => { throw new Error('boom') } }
  expect(await pendingRequests(flaky, T0)).toEqual([])
  let n = 0
  const partial: Kv = { ...kv, get: async (k) => { if (n++ > 0) throw new Error('boom'); return kv.get(k) } }
  await addRequest(kv, dismiss({ pr: 'github.com/acme/api#9', at: T0 + 1 }))
  expect((await pendingRequests(partial, T0 + 2)).length).toBe(1)
})
