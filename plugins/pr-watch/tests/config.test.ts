import { expect, test } from 'claude-code/testing'

import { fingerprint, isWatched, parseConfig } from '../hooks/config'
import type { Config } from '../hooks/config'
import { fakeClock, fakeRun, gate, memoryKv, recordingNotify } from './support'

const base = parseConfig({})
const pr = (owner: string, repo: string, number: number, isDraft = false) => ({ owner, repo, number, isDraft })
const watching = (over: Partial<Config>): Config => ({ ...base, ...over })

test('parseConfig splits lists on commas and whitespace and lower-cases hosts', () => {
  const cfg = parseConfig({ hosts: 'GitHub.com, ghe.example.test', include: 'acme  octo-org/web' })
  expect(cfg.hosts).toEqual(['github.com', 'ghe.example.test'])
  expect(cfg.include).toEqual(['acme', 'octo-org/web'])
})

test('parseConfig defaults match the settings', () => {
  expect(base).toEqual({
    hosts: ['github.com'],
    include: [],
    exclude: [],
    includeDrafts: false,
    trustedReviewers: [],
    pollMinutes: 5,
    quietMinutes: 10,
    notify: true,
    openPanel: 'watcher',
    teamExpansionLimit: 10,
    rebaseApproved: true,
  })
})

test('parseConfig clamps pollMinutes to at least 2', () => {
  expect(parseConfig({ pollMinutes: 1 }).pollMinutes).toBe(2)
  expect(parseConfig({ pollMinutes: 'abc' }).pollMinutes).toBe(5)
  expect(parseConfig({ pollMinutes: 7 }).pollMinutes).toBe(7)
})

test('parseConfig drops entries with characters outside [A-Za-z0-9._/#-]', () => {
  expect(parseConfig({ include: 'acme;x octo-org' }).include).toEqual(['octo-org'])
  expect(parseConfig({ exclude: 'a$(b) acme/api#7' }).exclude).toEqual(['acme/api#7'])
})

test('parseConfig reads notify and openPanel, falling back on unknown values', () => {
  expect(parseConfig({ notify: 'off' }).notify).toBe(false)
  expect(parseConfig({ openPanel: 'all' }).openPanel).toBe('all')
  expect(parseConfig({ openPanel: 'never' }).openPanel).toBe('never')
  expect(parseConfig({ openPanel: 'sometimes' }).openPanel).toBe('watcher')
})

test('isWatched honours include, exclude and drafts', () => {
  const only = watching({ include: ['acme'] })
  expect(isWatched(only, pr('acme', 'api', 1))).toBe(true)
  expect(isWatched(only, pr('ACME', 'api', 1))).toBe(true)
  expect(isWatched(only, pr('octo-org', 'web', 2))).toBe(false)

  expect(isWatched(watching({ exclude: ['acme/api'] }), pr('acme', 'api', 1))).toBe(false)

  const one = watching({ exclude: ['acme/api#7'] })
  expect(isWatched(one, pr('acme', 'api', 7))).toBe(false)
  expect(isWatched(one, pr('acme', 'api', 8))).toBe(true)

  expect(isWatched(base, pr('acme', 'api', 1, true))).toBe(false)
  expect(isWatched(watching({ includeDrafts: true }), pr('acme', 'api', 1, true))).toBe(true)
})

test('fingerprint is stable and 8 hex characters', () => {
  const a = fingerprint('c1', '2026-01-01T00:00:00Z')
  expect(a).toMatch(/^[0-9a-f]{8}$/)
  expect(fingerprint('c1', '2026-01-01T00:00:00Z')).toBe(a)
  expect(fingerprint('c1', '2026-01-01T00:00:01Z')).not.toBe(a)
})

test('memoryKv refuses a stale version', async () => {
  const kv = memoryKv()
  expect(await kv.getVersioned('k')).toEqual({ value: undefined, version: 0 })
  const first = await kv.set('k', { n: 1 }, 0)
  expect(first.isSet).toBe(true)
  expect((await kv.set('k', { n: 2 }, 0)).isSet).toBe(false)
  kv.bump('k')
  expect((await kv.set('k', { n: 3 }, first.version)).isSet).toBe(false)
  const held = await kv.getVersioned('k')
  expect((await kv.set('k', { n: 4 }, held.version)).isSet).toBe(true)
  expect(kv.peek('k')).toEqual({ n: 4 })
  kv.refuseWrites(true)
  await expect(kv.set('k', 5, (await kv.getVersioned('k')).version)).rejects.toThrow()
  expect(kv.peek('k')).toEqual({ n: 4 })
})

test('fakeRun records argv, can reject and can be held by a gate', async () => {
  const g = gate()
  const run = fakeRun(async (argv) => {
    if (argv[0] === 'boom') return 'reject'
    await g.promise
    return { stdout: 'ok' }
  })
  await expect(run(['boom'])).rejects.toThrow()
  let done = false
  const held = run(['gh', '--version']).then((r) => {
    done = true
    return r
  })
  await Promise.resolve()
  expect(done).toBe(false)
  g.open()
  expect(await held).toEqual({ exitCode: 0, stdout: 'ok', stderr: '' })
  expect(run.calls).toEqual([['boom'], ['gh', '--version']])
})

test('fakeClock fires timers as time advances and stops cancelled ones', async () => {
  const clock = fakeClock(1000)
  let ticks = 0
  const timer = clock.every(100, () => void ticks++)
  await clock.advance(350)
  expect([ticks, await clock.now()]).toEqual([3, 1350])
  timer.cancel()
  await clock.advance(500)
  expect(ticks).toBe(3)
})

test('recordingNotify records notices and reports failure when asked', async () => {
  const good = recordingNotify()
  expect((await good({ test: true })).ok).toBe(true)
  expect(good.sent).toEqual([{ test: true }])
  const bad = recordingNotify(false)
  expect((await bad({ summaryPrs: 2 })).failures).toHaveLength(1)
})

test('fingerprint is FNV-1a 32-bit over `${id}@${updatedAt}`', () => {
  const fnv = (text: string): string => {
    let h = 0x811c9dc5n
    for (const byte of new TextEncoder().encode(text)) h = ((h ^ BigInt(byte)) * 0x01000193n) & 0xffffffffn
    return h.toString(16).padStart(8, '0')
  }
  expect(fnv('')).toBe('811c9dc5')
  expect(fnv('a')).toBe('e40c292c')
  // FNV-1a("a@") = ((0xe40c292c ^ 0x40) * 0x01000193) mod 2^32 = 0x6b253504, worked out separately from both implementations.
  expect(fingerprint('a', '')).toBe('6b253504')
  expect(fingerprint('a', '')).toBe(fnv('a@'))
  expect(fingerprint('', '')).toBe(fnv('@'))
  // Non-ASCII text takes the encoder path, including after an ASCII prefix and for a surrogate pair.
  expect(fingerprint('é', '')).toBe(fnv('é@'))
  expect(fingerprint('PRRC_kwDOAbc', '2026-日本')).toBe(fnv('PRRC_kwDOAbc@2026-日本'))
  expect(fingerprint('c1', '\u{1F600}')).toBe(fnv('c1@\u{1F600}'))
})

test('parseConfig drops hosts that start with a dash', () => {
  expect(parseConfig({ hosts: '--hostname ghe.example.test -x' }).hosts).toEqual(['ghe.example.test'])
  expect(parseConfig({ hosts: '--paginate' }).hosts).toEqual(['github.com'])
})

test('parseConfig caps pollMinutes at one day', () => {
  // Timers over 2^31-1 ms fire at once, which would turn a long pause into a tight loop.
  expect(parseConfig({ pollMinutes: 1e12 }).pollMinutes).toBe(1440)
  expect(parseConfig({ pollMinutes: '40000' }).pollMinutes).toBe(1440)
  expect(parseConfig({ pollMinutes: 1440 }).pollMinutes).toBe(1440)
  expect(parseConfig({ pollMinutes: Infinity }).pollMinutes).toBe(5)
})

test('parseConfig keeps only host names made of letters, digits, dots and dashes', () => {
  // The Kelvin sign lower-cases to an ASCII k, so the check must come before lower-casing.
  const odd = [`h${String.fromCodePoint(0x0131)}.test`, `${String.fromCodePoint(0x212a)}.example.test`]
  const hosts = ['ghe.example.test/x', 'a#b', 'a_b', 'GHE2.Example.Test', ...odd].join(' ')
  expect(parseConfig({ hosts }).hosts).toEqual(['ghe2.example.test'])
  expect(parseConfig({ hosts: 'a/b c#1' }).hosts).toEqual(['github.com'])
})

test('parseConfig reads teamExpansionLimit and rebaseApproved', () => {
  const limit = (v: unknown) => parseConfig({ teamExpansionLimit: v } as Parameters<typeof parseConfig>[0]).teamExpansionLimit
  expect(['x', -1, 1000, '7', 3.9].map(limit)).toEqual([10, 0, 100, 7, 3])
  expect(parseConfig({ rebaseApproved: 'false' }).rebaseApproved).toBe(false)
  expect(parseConfig({ rebaseApproved: false }).rebaseApproved).toBe(false)
  expect(parseConfig({ rebaseApproved: 'x' }).rebaseApproved).toBe(true)
})
