import { expect, test } from 'claude-code/testing'

import { checkPost, listPosts, newPost, POST_PREFIX, readPlaces, sendPost } from '../hooks/outbox'
import type { Place } from '../hooks/outbox'
import type { Post } from '../hooks/types'
import { fakeRun, gate, isAllowedWrite, isReadOnlyGh, memoryKv, record, T0 } from './support'
import type { RunAnswer } from './support'

const ch = (...codes: number[]) => String.fromCodePoint(...codes)
const URL7 = 'https://github.com/acme/api/pull/7#issuecomment-1'
const PLACE: Place = { subject: 'PR_7', isThread: false, label: 'The conversation' }
const THREAD: Place = { subject: 'T_1', isThread: true, label: 'Reply to alice on src/app.ts' }
const post = (text = 'Fixed.', place = PLACE): Post => newPost(record(), place, text, T0)

const thread = (id: string, path: string, login: string, at: string, over: object = {}) => ({
  id, path, isResolved: false, comments: { nodes: [{ createdAt: at, viewerDidAuthor: false, author: { login } }] }, ...over,
})
const placesOut = (...threads: object[]): RunAnswer => ({
  stdout: JSON.stringify({ data: { repository: { pullRequest: { id: 'PR_7', reviewThreads: { nodes: threads } } } } }),
})
const commentOut = (url: unknown = URL7): RunAnswer => ({ stdout: JSON.stringify({ data: { addComment: { commentEdge: { node: { url } } } } }) })
const threadOut = (state = 'SUBMITTED'): RunAnswer => ({ stdout: JSON.stringify({ data: { addPullRequestReviewThreadReply: { comment: { url: URL7, state } } } }) })
const nodeOut = (...comments: object[]): RunAnswer => ({ stdout: JSON.stringify({ data: { node: { comments: { nodes: comments } } } }) })
const errorsOut = (...types: (string | undefined)[]): RunAnswer => ({
  exitCode: 1, stderr: 'gh: no', stdout: JSON.stringify({ data: { addComment: null }, errors: types.map((type) => ({ type, message: 'x' })) }),
})
const isWrite = (argv: string[]) => argv.includes('--input')
const markerOf = (stdin: string | undefined) => /<!-- pr-watch:[0-9a-f]{16} -->$/.exec(JSON.parse(stdin!).variables.body)![0]

// A GitHub that answers writes with `write`, and checks with `check`.
function github(write: RunAnswer | 'reject', check: RunAnswer | 'reject' = nodeOut()) {
  return fakeRun((argv) => (isWrite(argv) ? write : check))
}
const writes = (run: { calls: string[][] }) => run.calls.filter(isWrite)
const keysOf = async (kv: ReturnType<typeof memoryKv>) => (await kv.keys()).filter((k) => k.startsWith(POST_PREFIX))

test('places: the conversation first, then the newest threads waiting on me', async () => {
  const run = fakeRun(() => placesOut(
    thread('T_a', 'src/app.ts', 'alice', '2026-12-01T10:00:00Z'),
    thread('T_b', 'lib/b.ts', 'bob', '2026-12-01T11:00:00Z'),
    thread('T_r', 'r.ts', 'bob', '2026-12-01T12:00:00Z', { isResolved: true }),
    thread('T_m', 'm.ts', 'me', '2026-12-01T13:00:00Z', { comments: { nodes: [{ createdAt: '2026-12-01T13:00:00Z', viewerDidAuthor: true, author: { login: 'me' } }] } }),
  ))
  expect(await readPlaces(run, record())).toEqual({ places: [
    PLACE,
    { subject: 'T_b', isThread: true, label: 'Reply to bob on lib/b.ts' },
    { subject: 'T_a', isThread: true, label: 'Reply to alice on src/app.ts' },
  ], more: 0 })
  for (const argv of run.calls) expect(isReadOnlyGh(argv)).toBe(true)
})

test('places: a third waiting thread is counted, and a repeated label is told apart', async () => {
  const t = (id: string, h: string) => thread(id, 'src/app.ts', 'alice', `2026-12-01T${h}:00:00Z`)
  const found = await readPlaces(fakeRun(() => placesOut(t('T_1', '10'), t('T_2', '11'), t('T_3', '12'))), record())
  expect(found?.more).toBe(1)
  expect(found?.places.map((p) => [p.subject, p.label])).toEqual([
    ['PR_7', 'The conversation'], ['T_3', 'Reply to alice on src/app.ts'], ['T_2', 'Reply to alice on src/app.ts (older)'],
  ])
})

test('places: hostile names are made safe', async () => {
  const bad = `x/${ch(0x202e)}a\nb${'c'.repeat(300)}`
  const found = await readPlaces(fakeRun(() => placesOut(
    thread('T_1', bad, '<x>', '2026-12-01T10:00:00Z'), { id: 'T_2' }, thread('T_3', 7 as unknown as string, 'bob', 'x', { comments: { nodes: [null] } }),
  )), record())
  expect(found?.places).toHaveLength(2)
  const label = found!.places[1]!.label
  expect(label.startsWith('Reply to someone on x/a b')).toBe(true)
  expect(label.length).toBeLessThanOrEqual(60)
  expect(label).not.toContain(ch(0x202e))
})

test('places: null when GitHub does not answer', async () => {
  for (const bad of [{ exitCode: 1 }, { stdout: 'x' }, { stdout: '{"data":{"repository":{"pullRequest":null}}}' }, 'reject'] as const) {
    expect(await readPlaces(fakeRun(() => bad), record())).toBe(null)
  }
})

test('a post goes out on stdin alone', async () => {
  const text = `"q" \`b\` $(x) -f @file ${ch(0xe9)} ${ch(0x1f389)}\r\nline 2`
  const run = github(commentOut())
  expect(await sendPost(memoryKv(), run, post(text))).toEqual({ kind: 'posted', url: URL7, isPending: false })
  expect(run.calls).toEqual([['gh', 'api', 'graphql', '--hostname', 'github.com', '--method', 'POST', '--input', '-']])
  const stdin = run.inits[0]!.stdin!
  expect([...stdin].every((c) => c.charCodeAt(0) < 0x80)).toBe(true)
  expect(JSON.parse(stdin).variables).toEqual({ id: 'PR_7', body: `${text}\n\n${markerOf(stdin)}` })
  expect(isAllowedWrite(run.calls[0]!, stdin)).toBe(true)
})

test('a thread reply goes to the thread', async () => {
  const run = github(threadOut())
  expect(await sendPost(memoryKv(), run, post('Done.', THREAD))).toEqual({ kind: 'posted', url: URL7, isPending: false })
  expect(isAllowedWrite(run.calls[0]!, run.inits[0]!.stdin)).toBe(true)
  expect(JSON.parse(run.inits[0]!.stdin!).query).toContain('addPullRequestReviewThreadReply')
  expect(JSON.parse(run.inits[0]!.stdin!).variables.id).toBe('T_1')
  expect(await sendPost(memoryKv(), github(threadOut('PENDING')), post('Done.', THREAD))).toEqual({ kind: 'posted', url: URL7, isPending: true })
})

test('isAllowedWrite refuses every other write', () => {
  const argv = ['gh', 'api', 'graphql', '--hostname', 'github.com', '--method', 'POST', '--input', '-']
  const good = { query: 'mutation($id: ID!, $body: String!) { addComment(input: {subjectId: $id, body: $body}) { commentEdge { node { url } } } }', variables: { id: 'a', body: 'b' } }
  expect(isAllowedWrite(argv, JSON.stringify(good))).toBe(true)
  for (const bad of [
    { ...good, query: 'mutation { mergePullRequest(input: {}) { clientMutationId } }' }, { ...good, variables: { id: 'a', body: 'b', x: 'c' } },
    { ...good, variables: { id: '', body: 'b' } }, { ...good, x: 1 }, 'x',
  ]) expect(isAllowedWrite(argv, JSON.stringify(bad))).toBe(false)
  expect(isAllowedWrite(argv, undefined)).toBe(false)
  for (const bad of [[...argv, '-X'], argv.map((a) => (a === 'POST' ? 'DELETE' : a)), argv.map((a) => (a === 'github.com' ? '-x' : a))]) {
    expect(isAllowedWrite(bad, JSON.stringify(good))).toBe(false)
  }
})

test('the intent is stored before anything is sent', async () => {
  const kv = memoryKv()
  const p = post()
  let seen: unknown
  await sendPost(kv, fakeRun(async () => {
    seen = kv.peek((await keysOf(kv))[0]!)
    return commentOut()
  }), p)
  expect(seen).toEqual(p)
  expect(p).toMatchObject({ version: 1, pr: 'github.com/acme/api#7', host: 'github.com', text: 'Fixed.', at: T0, isMissing: false })
})

test('posted: the key is gone, and only a link on the same host is kept', async () => {
  const kv = memoryKv()
  expect(await sendPost(kv, github(commentOut()), post())).toEqual({ kind: 'posted', url: URL7, isPending: false })
  expect(await keysOf(kv)).toEqual([])
  for (const url of ['https://evil.example.test/x', 'javascript:x', 7]) {
    expect(await sendPost(kv, github(commentOut(url)), post())).toEqual({ kind: 'posted', url: null, isPending: false })
  }
})

test('refused: the key is gone and the reason is in fixed words', async () => {
  const cases: [RunAnswer, string][] = [
    [errorsOut('FORBIDDEN'), "GitHub doesn't allow it"], [errorsOut('INSUFFICIENT_SCOPES'), "GitHub doesn't allow it"],
    [errorsOut('NOT_FOUND'), "GitHub couldn't find it"], [errorsOut('UNPROCESSABLE'), 'GitHub refused it'], [errorsOut('RATE_LIMITED'), 'rate limited'],
    [{ exitCode: 1, stderr: 'gh: Bad credentials (HTTP 401)' }, "gh isn't logged in"],
    [{ exitCode: 4, stderr: 'To get started with GitHub CLI, please run:  gh auth login' }, "gh isn't logged in"],
    [{ exitCode: 1, stderr: 'gh: API rate limit exceeded (HTTP 403)' }, 'rate limited'],
    [{ exitCode: 1, stderr: 'gh: Forbidden (HTTP 403)' }, "GitHub doesn't allow it"], [{ exitCode: 1, stderr: 'gh: Not Found (HTTP 404)' }, "GitHub couldn't find it"],
    [{ exitCode: 1, stderr: 'gh: x (HTTP 422)' }, 'GitHub refused it'], [{ exitCode: 1, stderr: 'gh: x (HTTP 429)' }, 'rate limited'],
  ]
  for (const [answer, why] of cases) {
    const kv = memoryKv()
    const run = github(answer)
    expect(await sendPost(kv, run, post())).toEqual({ kind: 'refused', why })
    expect(await keysOf(kv)).toEqual([])
    expect(run.calls).toHaveLength(1)
  }
})

test('unknown: the key stays, after one look', async () => {
  for (const answer of ['reject', { exitCode: 1, stderr: 'gh: Bad Gateway (HTTP 502)' }, { exitCode: 1, stderr: 'gh: x (HTTP 408)' }, { stdout: '' }, { stdout: '{"data":{"addComment":null}}' },
    errorsOut('INTERNAL'), errorsOut(undefined), errorsOut('FORBIDDEN', 'INTERNAL'), { exitCode: 1, stderr: 'error connecting to api.github.com' }] as const) {
    for (const check of [nodeOut(), 'reject'] as const) {
      const kv = memoryKv()
      const run = github(answer, check)
      const p = post()
      expect(await sendPost(kv, run, p)).toEqual({ kind: 'unknown' })
      expect((await listPosts(kv)).map((x) => x.post)).toEqual([p])
      expect(run.calls).toHaveLength(2)
      expect(isReadOnlyGh(run.calls[1]!)).toBe(true)
    }
  }
})

test('unknown but the marker is there: posted', async () => {
  const kv = memoryKv()
  let body = ''
  const run = fakeRun((argv, init) => {
    if (isWrite(argv)) {
      body = JSON.parse(init!.stdin!).variables.body
      return 'reject'
    }
    return nodeOut({ body: 'x', url: 'y', viewerDidAuthor: true }, { body, url: URL7, viewerDidAuthor: true })
  })
  expect(await sendPost(kv, run, post())).toEqual({ kind: 'posted', url: URL7, isPending: false })
  expect(await keysOf(kv)).toEqual([])
})

test('a marker in someone else\'s comment does not count', async () => {
  const p = post()
  const body = `x <!-- pr-watch:${p.marker} -->`
  expect(await checkPost(fakeRun(() => nodeOut({ body, url: URL7, viewerDidAuthor: false })), p)).toEqual({ found: false })
  expect(await checkPost(fakeRun(() => nodeOut({ body, url: URL7, viewerDidAuthor: true })), p)).toEqual({ found: true, url: URL7 })
  for (const bad of ['reject', { stdout: 'x' }, { stdout: '{"data":{"node":null}}' }] as const) {
    expect(await checkPost(fakeRun(() => bad), p)).toBe(null)
  }
})

test('the same reply twice is sent once', async () => {
  const kv = memoryKv()
  const g = gate()
  const run = fakeRun(async (argv) => {
    if (!isWrite(argv)) return nodeOut()
    await g.promise
    return 'reject'
  })
  const first = sendPost(kv, run, post())
  expect(await sendPost(kv, run, post())).toEqual({ kind: 'duplicate' })
  g.open()
  expect(await first).toEqual({ kind: 'unknown' })
  expect(await sendPost(kv, run, post())).toEqual({ kind: 'duplicate' })
  expect(writes(run)).toHaveLength(1)
  // Another text, or the same one elsewhere, is another reply.
  expect((await sendPost(kv, run, post('Other.'))).kind).toBe('unknown')
  expect((await sendPost(kv, run, post('Fixed.', THREAD))).kind).toBe('unknown')
})

test('a reply marked missing may be sent again', async () => {
  const kv = memoryKv()
  await sendPost(kv, github('reject'), post())
  const key = (await keysOf(kv))[0]!
  kv.seed(key, { ...(kv.peek(key) as Post), isMissing: true })
  expect((await sendPost(kv, github(commentOut()), post())).kind).toBe('posted')
  kv.seed(key, 'junk')
  expect(await sendPost(kv, github(commentOut()), post())).toEqual({ kind: 'duplicate' })
})

test('a store that refuses sends nothing', async () => {
  const kv = memoryKv()
  kv.refuseWrites(true)
  const run = github(commentOut())
  expect(await sendPost(kv, run, post())).toEqual({ kind: 'not-saved' })
  kv.refuseWrites(false)
  for (let i = 0; i < 20; i++) kv.seed(`${POST_PREFIX}${i}`, post(`t${i}`))
  expect(await sendPost(kv, run, post())).toEqual({ kind: 'not-saved' })
  expect(run.calls).toEqual([])
})

test('listPosts skips what is not a post, oldest first', async () => {
  const kv = memoryKv()
  const p = post()
  kv.seed('post:b', { ...p, at: T0 + 1 })
  kv.seed('post:a', { ...p, at: T0 + 2 })
  const bad = [null, 'x', { ...p, version: 2 }, { ...p, text: 7 }, { ...p, subject: '' }, { ...p, host: '-x' }, { ...p, marker: 'x' }, { ...p, at: 'x' }]
  bad.forEach((v, i) => kv.seed(`post:bad${i}`, v))
  kv.seed('req:1', p)
  expect((await listPosts(kv)).map((x) => x.key)).toEqual(['post:b', 'post:a'])
  kv.keys = async () => { throw new Error('no') }
  expect(await listPosts(kv)).toEqual([])
})

test('places: threads on files of one name are told apart by folder and line', async () => {
  const t = (id: string, path: string, line: unknown) => thread(id, path, 'alice', `2026-12-01T10:00:0${id}Z`, { line })
  const labels = async (...threads: object[]) => (await readPlaces(fakeRun(() => placesOut(...threads)), record()))!.places.slice(1).map((p) => p.label)
  expect(await labels(t('2', 'web/a/index.ts', 12), t('1', 'web/b/index.ts', null))).toEqual(['Reply to alice on a/index.ts:12', 'Reply to alice on b/index.ts'])
  expect(await labels(t('2', 'a.ts', 12), t('1', 'a.ts', 40))).toEqual(['Reply to alice on a.ts:12', 'Reply to alice on a.ts:40'])
  expect(await labels(t('2', 'a.ts', '12'), t('1', 'a.ts', -1))).toEqual(['Reply to alice on a.ts', 'Reply to alice on a.ts (older)'])
  expect(await labels(t('2', `${'x'.repeat(90)}/${'y'.repeat(90)}.ts`, 12345))).toEqual([expect.stringMatching(/:12345$/)])
})

test('a check that came back with errors settles nothing', async () => {
  const out = JSON.stringify({ data: { node: { comments: { nodes: [] } } }, errors: [{ type: 'INTERNAL' }] })
  expect(await checkPost(fakeRun(() => ({ exitCode: 1, stdout: out })), post())).toBe(null)
})

test('two sessions sending a missing reply again send it once', async () => {
  const kv = memoryKv()
  await sendPost(kv, github('reject'), post())
  const key = (await keysOf(kv))[0]!
  kv.seed(key, { ...(kv.peek(key) as Post), isMissing: true })
  const read = kv.getVersioned
  kv.getVersioned = async (k) => {
    const held = await read(k)
    kv.bump(k)
    return held
  }
  const run = github(commentOut())
  expect(await sendPost(kv, run, post())).toEqual({ kind: 'duplicate' })
  expect(run.calls).toEqual([])
})
