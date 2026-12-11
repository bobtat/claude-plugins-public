import { expect, test } from 'claude-code/testing'

import { jobKey } from '../hooks/job'
import { dropFix, sendFix } from '../hooks/send'
import type { Job } from '../hooks/types'
import { fakeRun, gate, isAllowedGit, isAllowedWrite, isReadOnlyGh, job, memoryKv, MIN, record, T0 } from './support'
import type { RunAnswer } from './support'

const K7 = 'github.com/acme/api#7'
const HEAD = 'a'.repeat(40)
const NEW = 'b'.repeat(40)
const DIR = '/home/me/.pr-watch/jobs/0123456789abcdef'
const ASKS = 'Push "Fix the check" to fix-it and post 2 replies on acme/api#7?'
const SIGNED = "\n\nReply written by me's Claude session"

const ready = (over: Partial<Job> = {}): Job => job({
  stage: 'ready', dir: DIR, commit: NEW, shown: NEW, summary: 'Fix the check', at: T0 - MIN,
  comments: [{ ref: 'c1', id: 'C_1', author: 'alice', threadId: 'T_1' }, { ref: 'c2', id: 'C_2', author: 'bob', threadId: null }],
  replies: [{ ref: 'c1', text: 'Fixed.', sent: 'no' }, { ref: 'c2', text: 'Both.', sent: 'no' }], ...over,
})
const pull = (over: object = {}) => ({
  id: 'PR_7', state: 'OPEN', viewerDidAuthor: true, headRefOid: HEAD, headRefName: 'fix-it', baseRefName: 'main', headRepository: { nameWithOwner: 'acme/api' },
  files: { nodes: [] }, commits: { nodes: [] }, reviewThreads: { nodes: [] }, comments: { nodes: [] }, reviews: { nodes: [] }, ...over,
})
const made = (over: object = {}): RunAnswer => ({ stdout: JSON.stringify({ data: {
  addComment: { commentEdge: { node: { url: 'https://github.com/x' } } }, addPullRequestReviewThreadReply: { comment: { url: 'https://github.com/x', state: 'SUBMITTED', ...over } },
} }) })

type Over = {
  stored?: Job | string | null; ask?: string | null; pr?: (reads: number) => unknown; push?: RunAnswer | 'reject'; write?: (nth: number) => RunAnswer | 'reject'
  kv?: ReturnType<typeof memoryKv>; onAsk?: () => void | Promise<void>; onRun?: (argv: string[]) => void
}
function mail(o: Over = {}) {
  const kv = o.kv ?? memoryKv()
  if (o.stored !== null) kv.seed(jobKey(K7), o.stored ?? ready())
  let reads = 0
  let writes = 0
  const run = fakeRun((argv) => {
    o.onRun?.(argv)
    if (argv.includes('push')) return o.push ?? {}
    if (argv.includes('--input')) return o.write?.(++writes) ?? made()
    if (argv[0] === 'gh' && argv.some((a) => a.startsWith('id='))) return { stdout: '{"data":{"node":{"comments":{"nodes":[]}}}}' }
    if (argv[0] === 'gh') return { stdout: JSON.stringify({ data: { repository: { defaultBranchRef: { name: 'main' }, pullRequest: o.pr ? o.pr(++reads) : pull() } } }) }
    return {}
  })
  const asked: { question: string; options: string[] }[] = []
  const ctx = {
    kv, run, platform: 'linux', now: async () => T0,
    ask: async (question: string, options: string[]) => {
      asked.push({ question, options })
      await o.onAsk?.()
      return o.ask === undefined ? 'Push and reply' : o.ask
    },
  }
  const posts = () => run.calls.flatMap((argv, i) => (argv.includes('--input') ? [JSON.parse(run.inits[i]!.stdin!).variables as { id: string; body: string }] : []))
  const pushes = () => run.calls.filter((argv) => argv.includes('push'))
  const removed = () => run.calls.filter((argv) => argv[0] === 'rm').map((argv) => argv[3])
  const stored = () => kv.peek(jobKey(K7)) as Job | undefined
  return { kv, run, ctx, asked, posts, pushes, removed, stored, send: () => sendFix(ctx, record()), drop: () => dropFix(ctx, record()) }
}

test('push and reply sends one push and each reply once', async () => {
  const t = mail()
  expect(await t.send()).toBe('Pushed to acme/api#7 and posted 2 replies.')
  expect(t.asked).toEqual([{ question: ASKS, options: ["Don't send", 'Push and reply', 'Push only'] }])
  expect(t.pushes()).toEqual([['git', '-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', 'push', '--porcelain', '--', 'https://github.com/acme/api.git', `${NEW}:refs/heads/fix-it`]])
  expect(t.posts().map((p) => [p.id, p.body.replace(/\n\n<!-- .*$/, '')])).toEqual([['T_1', `Fixed.${SIGNED}`], ['PR_7', `@bob Both.${SIGNED}`]])
  expect([t.stored(), t.removed()]).toEqual([undefined, [DIR]])
  t.run.calls.forEach((argv, i) => expect(isReadOnlyGh(argv) || isAllowedWrite(argv, t.run.inits[i]?.stdin) || isAllowedGit(argv) || argv[0] === 'rm').toBe(true))
  expect(await t.send()).toBe('No fix for acme/api#7.')
})

test('the dialog fits what there is to send', async () => {
  const cases: [Partial<Job>, string, string, string[], string][] = [
    [{ replies: [] }, 'Push', 'Push "Fix the check" to fix-it on acme/api#7?', ["Don't send", 'Push'], 'Pushed to acme/api#7.'],
    [{ commit: null, shown: 'replies' }, 'Post', 'Post 2 replies on acme/api#7?', ["Don't send", 'Post'], 'Posted 2 replies on acme/api#7.'],
    [{ commit: null, shown: 'replies', replies: [ready().replies[0]!] }, 'Post', 'Post 1 reply on acme/api#7?', ["Don't send", 'Post'], 'Posted 1 reply on acme/api#7.'],
    [{}, 'Push only', ASKS, ["Don't send", 'Push and reply', 'Push only'], 'Pushed to acme/api#7.'],
  ]
  for (const [over, ask, question, options, want] of cases) {
    const t = mail({ stored: ready(over), ask })
    expect(await t.send()).toBe(want)
    expect(t.asked).toEqual([{ question, options }])
    expect(t.posts()).toHaveLength(want.startsWith('Pushed') ? 0 : over.replies?.length ?? 2)
    expect([t.stored(), t.removed()]).toEqual([undefined, [DIR]])
  }
  const none = mail({ stored: ready({ commit: null, shown: 'replies', replies: [] }) })
  expect(await none.send()).toBe('There is nothing to send. To throw it away: /pr-watch fix acme/api#7 drop')
  expect([none.asked, none.stored()?.stage]).toEqual([[], 'ready'])
})

test('each answer but a sending one sends nothing', async () => {
  for (const ask of ["Don't send", null, 'yes', '', 'Post']) {
    const t = mail({ ask })
    expect(await t.send()).toBe('Nothing was sent.')
    expect([t.pushes(), t.posts(), t.stored()]).toEqual([[], [], ready()])
  }
})

test('what was not shown is not sent', async () => {
  for (const over of [{ shown: null }, { shown: 'c'.repeat(40) }, { shown: 'replies' }, { commit: null, shown: NEW }]) {
    const t = mail({ stored: ready(over) })
    expect(await t.send()).toBe('Look at it first: /pr-watch fix acme/api#7')
    expect([t.run.calls, t.asked]).toEqual([[], []])
  }
})

test('a job at any other stage is not sent', async () => {
  const cases: [Job | string | null, string][] = [
    [null, 'No fix for acme/api#7.'], ['junk', 'No fix for acme/api#7.'], [ready({ stage: 'working' }), 'Claude is still working on acme/api#7. To stop it: /pr-watch fix acme/api#7 drop'],
    [ready({ stage: 'failed', why: 'x' }), "Claude couldn't finish acme/api#7: x. Ask again with /pr-watch handle acme/api#7."], [ready({ stage: 'sending', at: T0 - 15 * MIN + 1 }), 'Another session is sending this.'],
  ]
  for (const [stored, want] of cases) {
    const t = mail({ stored })
    expect(await t.send()).toBe(want)
    expect(t.run.calls).toEqual([])
  }
})

test('a PR that moved, closed or merged gets nothing', async () => {
  const changed = 'acme/api#7 has changed since; nothing was sent. Ask again with /pr-watch handle acme/api#7.'
  const cases: [unknown, string][] = [
    [pull({ headRefOid: 'c'.repeat(40) }), changed], [pull({ headRefName: 'other' }), changed], [pull({ headRepository: { nameWithOwner: 'me/api' } }), changed],
    [pull({ state: 'MERGED' }), 'acme/api#7 is no longer open; nothing was sent.'], [pull({ state: 'CLOSED' }), 'acme/api#7 is no longer open; nothing was sent.'],
    [null, "Couldn't read acme/api#7 from GitHub. Nothing was sent."], [pull({ baseRefName: 'fix-it' }), "acme/api#7 is on its repository's main branch; pr-watch won't push there. Nothing was sent."],
  ]
  for (const [pr, want] of cases) {
    const t = mail({ pr: () => pr })
    expect([pr, await t.send()]).toEqual([pr, want])
    expect([t.asked, t.pushes(), t.posts(), t.stored()]).toEqual([[], [], [], ready()])
  }
})

test('a push GitHub refuses leaves everything as it was', async () => {
  const t = mail({ push: { exitCode: 1, stdout: '!\tHEAD:refs/heads/fix-it\t[rejected]\n' } })
  expect(await t.send()).toBe('GitHub refused the push; nothing was sent.')
  expect(t.posts()).toEqual([])
  expect(t.stored()).toMatchObject({ stage: 'ready', isPushed: false })
  expect(t.removed()).toEqual([])
})

test('a push with no clear answer is settled by looking', async () => {
  const there = mail({ push: 'reject', pr: (n) => pull({ headRefOid: n <= 2 ? HEAD : NEW }) })
  expect(await there.send()).toBe('Pushed to acme/api#7 and posted 2 replies.')
  for (const second of [pull(), null]) {
    const t = mail({ push: 'reject', pr: (n) => (n <= 2 ? pull() : second) })
    expect(await t.send()).toBe("Couldn't confirm the push; nothing else was sent. Try again.")
    expect([t.posts(), t.stored()?.stage]).toEqual([[], 'ready'])
  }
})

test('a change that is already on the PR is not pushed again', async () => {
  const t = mail({ pr: () => pull({ headRefOid: NEW }), ask: 'Post' })
  expect(await t.send()).toBe('Posted 2 replies on acme/api#7.')
  expect(t.pushes()).toEqual([])
})

test('killed after the push: the next run sends only the replies', async () => {
  const t = mail({ stored: ready({ stage: 'sending', isPushed: true, at: T0 - 15 * MIN }), ask: 'Post', pr: () => null })
  expect(await t.send()).toBe('Posted 2 replies on acme/api#7.')
  expect([t.pushes(), t.posts().length]).toEqual([[], 2])
})

test('killed in the middle of a reply: that one is not sent again', async () => {
  const replies: Job['replies'] = [{ ref: 'c1', text: 'Fixed.', sent: 'sending' }, { ref: 'c2', text: 'Both.', sent: 'no' }]
  const t = mail({ stored: ready({ isPushed: true, replies }), ask: 'Post' })
  expect(await t.send()).toBe('Posted 1 reply on acme/api#7.\nThe reply to alice may already be posted; check on GitHub.')
  expect(t.posts().map((p) => p.id)).toEqual(['PR_7'])
  expect(t.stored()).toBe(undefined)
  const last = mail({ stored: ready({ isPushed: true, replies: [replies[0]!] }) })
  expect(await last.send()).toBe('The reply to alice may already be posted; check on GitHub.')
  expect([last.asked, last.posts(), last.stored()]).toEqual([[], [], undefined])
})

test('each reply is marked before it goes out', async () => {
  const kv = memoryKv()
  const seen: string[][] = []
  const t = mail({ kv, onRun: (argv) => {
    if (argv.includes('--input')) seen.push((kv.peek(jobKey(K7)) as Job).replies.map((r) => r.sent))
  } })
  await t.send()
  expect(seen).toEqual([['sending', 'no'], ['yes', 'sending']])
})

test('two sessions sending: one does', async () => {
  const kv = memoryKv()
  kv.seed(jobKey(K7), ready())
  const g = gate()
  const t = mail({ kv, onAsk: () => g.promise })
  const both = [t.send(), t.send()]
  while (t.asked.length < 2) await Promise.resolve()
  g.open()
  expect((await Promise.all(both)).sort()).toEqual(['Another session is sending this.', 'Pushed to acme/api#7 and posted 2 replies.'])
  expect([t.pushes().length, t.posts().length]).toEqual([1, 2])
})

test('a job thrown away while the dialog is open is not sent', async () => {
  const kv = memoryKv()
  const t = mail({ kv, onAsk: async () => void await kv.del(jobKey(K7)) })
  expect(await t.send()).toBe('Another session is sending this.')
  expect([t.pushes(), t.posts()]).toEqual([[], []])
})

test('a reply GitHub refuses keeps the job, and the rest are not sent twice', async () => {
  const t = mail({ write: (n) => (n === 1 ? { exitCode: 1, stderr: 'gh: Forbidden (HTTP 403)' } : made()), ask: 'Push and reply' })
  expect(await t.send()).toBe("Pushed to acme/api#7 and posted 1 reply.\nThe reply to alice wasn't posted: GitHub doesn't allow it.")
  expect(t.stored()).toMatchObject({ stage: 'ready', isPushed: true, replies: [{ sent: 'no' }, { sent: 'yes' }] })
  expect(t.removed()).toEqual([])
})

test('a reply nobody confirmed, or in an unsubmitted review, says so', async () => {
  const t = mail({ write: (n) => (n === 1 ? 'reject' : made()) })
  expect(await t.send()).toBe("Pushed to acme/api#7 and posted 1 reply.\nGitHub didn't confirm the reply to alice; /pr-watch replies checks it.")
  expect(t.stored()).toBe(undefined)
  const pending = mail({ write: () => made({ state: 'PENDING' }) })
  expect(await pending.send()).toContain('The reply to alice was added to your unsubmitted review; submit it on GitHub to publish it.')
})

test('a store that stops saving stops the sending', async () => {
  const kv = memoryKv()
  const t = mail({ kv, onRun: (argv) => { if (argv.includes('push')) kv.refuseWrites(true) } })
  expect(await t.send()).toBe("Pushed to acme/api#7, but that couldn't be saved, so no more was sent.")
  expect(t.posts()).toEqual([])
})

test('drop removes the job and only its folder', async () => {
  for (const over of [{}, { stage: 'failed' }, { stage: 'working' }, { stage: 'sending', at: T0 - 15 * MIN }] as Partial<Job>[]) {
    const t = mail({ stored: ready(over) })
    expect(await t.drop()).toBe('Thrown away.')
    expect([t.stored(), t.removed(), t.run.calls.length]).toEqual([undefined, [DIR], 1])
  }
  const pushed = mail({ stored: ready({ isPushed: true }) })
  expect(await pushed.drop()).toBe('Thrown away. The change was already pushed.')
  const cases: [Job | string | null, string][] = [[null, 'No fix for acme/api#7.'], ['junk', 'No fix for acme/api#7.'], [ready({ stage: 'sending', at: T0 }), 'Another session is sending this.']]
  for (const [stored, want] of cases) {
    const t = mail({ stored })
    expect(await t.drop()).toBe(want)
    expect(t.run.calls).toEqual([])
  }
  const odd = mail({ stored: ready({ dir: '/home/me' }) })
  expect(await odd.drop()).toBe('Thrown away.')
  expect(odd.run.calls).toEqual([])
})

test('a change that is already there with nothing to post just clears up', async () => {
  const t = mail({ stored: ready({ replies: [] }), pr: () => pull({ headRefOid: NEW }) })
  expect(await t.send()).toBe('acme/api#7 already has this change.')
  expect([t.asked, t.pushes(), t.stored(), t.removed()]).toEqual([[], [], undefined, [DIR]])
})

test('a PR that closes or moves while the dialog is open gets nothing', async () => {
  for (const [over, want] of [
    [{ state: 'MERGED' }, 'acme/api#7 is no longer open; nothing was sent.'], [{ headRefOid: 'c'.repeat(40) }, 'acme/api#7 has changed since; nothing was sent. Ask again with /pr-watch handle acme/api#7.'],
  ] as const) {
    for (const [stored, ask] of [[ready(), 'Push and reply'], [ready({ commit: null, shown: 'replies' }), 'Post']] as const) {
      const t = mail({ stored, ask, pr: (n) => pull(n === 1 ? {} : over) })
      expect(await t.send()).toBe(want)
      expect([t.asked.length, t.pushes(), t.posts(), t.stored()]).toEqual([1, [], [], stored])
    }
  }
})
