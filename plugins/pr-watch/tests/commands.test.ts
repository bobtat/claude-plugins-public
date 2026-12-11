import { expect, test } from 'claude-code/testing'

import { runCommand } from '../hooks/commands'
import type { CommandContext } from '../hooks/commands'
import { parseConfig } from '../hooks/config'
import type { Notify, NotifyResult } from '../hooks/deps'
import { jobKey } from '../hooks/job'
import { listPosts, newPost, POST_PREFIX } from '../hooks/outbox'
import { LOCK_KEY, REQUEST_PREFIX, STATE_KEY } from '../hooks/store'
import type { Request } from '../hooks/types'
import { Watcher } from '../hooks/watcher'
import { searchArgv } from '../hooks/github'
import { fakeClock, fakeRun, isAllowedWrite, isReadOnlyGh, item, job, lock, memoryKv, MIN, prNode, record, recordingNotify, searchPage, T0, watchState } from './support'
import type { RunAnswer } from './support'

const K7 = 'github.com/acme/api#7'
const K8 = 'github.com/acme/api#8'
const W7 = 'github.com/octo-org/web#7'

function world(o: { answer?: Parameters<typeof fakeRun>[0]; ask?: string | null; isTyped?: boolean; notify?: Notify; isWatcher?: boolean; hosts?: string } = {}) {
  const kv = memoryKv()
  const run = fakeRun(o.answer ?? (() => ({ exitCode: 1 })))
  const cfg = parseConfig({ hosts: o.hosts ?? 'github.com' })
  const notify = o.notify ?? recordingNotify()
  const clock = fakeClock(T0)
  const watcher = new Watcher({ kv, run, clock, notify, sessionId: 's1', machine: 'box-1', holder: 'h1' }, cfg)
  if (o.isWatcher) watcher.isRunning = () => true
  const applied: number[] = []
  const refreshed: number[] = []
  watcher.applyRequestsSoon = async () => {
    await Promise.resolve()
    applied.push(1)
  }
  let panels = 0
  const asked: { question: string; options: string[] }[] = []
  const handled: string[] = []
  const fixer = { handle: async (rec: { key: string }) => { handled.push(rec.key); return 'started' } } as unknown as CommandContext['fixer']
  const ctx: CommandContext = {
    watcher, kv, run, cfg, notify,
    isWatcher: () => o.isWatcher ?? false,
    openPanel: () => void panels++,
    refresh: async () => void refreshed.push(applied.length),
    now: async () => T0,
    isTyped: o.isTyped ?? true,
    fixer, platform: 'linux',
    ask: async (question, options) => {
      asked.push({ question, options })
      return o.ask ?? null
    },
  }
  kv.seed(STATE_KEY, watchState(
    [record(), record({ number: 8 }), record({ owner: 'octo-org', repo: 'web', number: 7 })],
    [item(K7, 'feedback'), item(K7, 'conflict', { anchor: 'aaa111' }), item(K8, 'checks-failed', { anchor: 'aaa111' }), item(W7)],
    { dismissed: { [`feedback:${W7}:c1`]: T0 - MIN } },
  ))
  kv.seed(LOCK_KEY, lock({ heartbeat: T0 - MIN }))
  return { kv, run, ctx, applied, refreshed, asked, handled, panels: () => panels }
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

async function requests(kv: ReturnType<typeof memoryKv>): Promise<Request[]> {
  const keys = (await kv.keys()).filter((k) => k.startsWith(REQUEST_PREFIX))
  return keys.map((k) => kv.peek(k) as Request)
}

test('dismiss <ref>: an exact owner/repo#N sends that PR\'s current items', async () => {
  const { kv, ctx, applied } = world()
  // From a viewer: the watcher applies it on its next heartbeat, once a minute.
  expect(await runCommand('dismiss acme/api#7', ctx)).toBe('Dismissed; the list updates within about a minute.')
  expect(await requests(kv)).toEqual([{
    kind: 'dismiss', pr: K7, itemIds: [`feedback:${K7}:c1`, `conflict:${K7}:aaa111`], at: T0,
  }])
  expect(applied).toEqual([])
})

test('dismiss <ref>: a unique #N or N is enough', async () => {
  const { kv, ctx } = world()
  expect(await runCommand('dismiss #8', ctx)).toBe('Dismissed; the list updates within about a minute.')
  expect(await runCommand('dismiss 8', ctx)).toBe('Dismissed; the list updates within about a minute.')
  expect((await requests(kv)).map((r) => r.pr)).toEqual([K8, K8])
})

test('dismiss <ref>: an ambiguous #N lists the candidates and sends nothing', async () => {
  const { kv, ctx } = world()
  const reply = await runCommand('dismiss #7', ctx)
  expect(reply).toContain('acme/api#7')
  expect(reply).toContain('octo-org/web#7')
  expect(reply).toMatch(/^More than one watched PR is #7/)
  expect(await requests(kv)).toEqual([])
})

test('dismiss <ref>: no match and nothing to dismiss say so', async () => {
  const { kv, ctx } = world()
  expect(await runCommand('dismiss #99', ctx)).toBe('No watched PR matches #99.')
  expect(await runCommand('dismiss octo-org/web#7', ctx)).toBe('Nothing on octo-org/web#7 needs you.')
  expect(await runCommand('dismiss', ctx)).toMatch(/^Usage: \/pr-watch/)
  expect(await requests(kv)).toEqual([])
})

test('dismiss <ref>: from a viewer with no watcher it waits for one', async () => {
  const { kv, ctx } = world()
  for (const held of [null, lock({ released: true }), lock({ heartbeat: T0 - 6 * MIN })]) {
    kv.seed(LOCK_KEY, held)
    expect(await runCommand('dismiss acme/api#7', ctx))
      .toBe('No watcher is running; this applies when one starts (within 24 hours).')
  }
  expect(await requests(kv)).toHaveLength(3)
})

test('dismiss <ref>: in the watcher session it is applied at once and the view refreshed after', async () => {
  const { ctx, applied, refreshed } = world({ isWatcher: true })
  expect(await runCommand('dismiss acme/api#8', ctx)).toBe('Dismissed; the list updates within a moment.')
  await settle()
  expect(applied).toEqual([1])
  expect(refreshed).toEqual([1])
})

test('dismiss <ref>: a lock with a heartbeat far in the future is no watcher', async () => {
  const { kv, ctx } = world()
  kv.seed(LOCK_KEY, lock({ heartbeat: T0 + 6 * MIN }))
  expect(await runCommand('dismiss acme/api#7', ctx)).toBe('No watcher is running; this applies when one starts (within 24 hours).')
})

test('status and dismiss leave out a host removed from the settings', async () => {
  const { kv, ctx } = world()
  const G3 = 'ghe.example.test/acme/api#3'
  kv.seed(STATE_KEY, watchState(
    [record(), record({ host: 'ghe.example.test', number: 3 })],
    [item(K7), item(G3)],
    { errors: { 'ghe.example.test': { kind: 'auth', detail: '', since: T0 } } },
  ))
  expect(await runCommand('status', ctx)).toBe('PR watch: 1 need you · 0 waiting')
  expect(await runCommand('dismiss #3', ctx)).toBe('No watched PR matches #3.')
  expect(await requests(kv)).toEqual([])
})

test('status says when the state is from a newer pr-watch', async () => {
  const { kv, ctx } = world()
  kv.seed(STATE_KEY, { version: 3 })
  expect(await runCommand('status', ctx)).toBe('PR watch: state is from a newer pr-watch')
})

test('dismiss <ref>: a store that refuses the request says so', async () => {
  const { kv, ctx, applied } = world({ isWatcher: true })
  kv.refuseWrites(true)
  expect(await runCommand('dismiss acme/api#7', ctx)).toBe("Couldn't save the dismissal; the store refused it.")
  expect(applied).toEqual([])
})

test('dismiss <ref>: a hostile ref is echoed as one safe line', async () => {
  const { ctx } = world()
  const reply = await runCommand('dismiss \u202e#7\u0007x', ctx)
  expect(reply).not.toMatch(/[\u0000-\u001f\u202e]/)
})

test('status opens the panel and answers the status line', async () => {
  const { kv, ctx, panels } = world()
  expect(await runCommand('status', ctx)).toBe('PR watch: 2 need you · 1 waiting')
  expect(panels()).toBe(1)
  kv.seed(STATE_KEY, watchState([]))
  kv.seed(LOCK_KEY, null)
  expect(await runCommand('status', ctx)).toBe('Not watching anything yet.')
})

test('start and stop go to the watcher; anything else is usage', async () => {
  const { ctx } = world()
  ctx.watcher.start = async () => 'started'
  ctx.watcher.stop = async () => 'stopped'
  expect(await runCommand('start', ctx)).toBe('started')
  expect(await runCommand('  stop  ', ctx)).toBe('stopped')
  expect(await runCommand('frobnicate', ctx)).toBe('Usage: /pr-watch start | stop | status | dismiss <owner/repo#N | #N> | reply <owner/repo#N | #N> post:<text> | replies [clear [all]] | handle <owner/repo#N | #N> | fix [<owner/repo#N | #N> [push | drop]] | setup')
  expect(await runCommand('', ctx)).toBe('Usage: /pr-watch start | stop | status | dismiss <owner/repo#N | #N> | reply <owner/repo#N | #N> post:<text> | replies [clear [all]] | handle <owner/repo#N | #N> | fix [<owner/repo#N | #N> [push | drop]] | setup')
})

function gh(argv: string[]): RunAnswer | 'reject' {
  const host = argv[argv.indexOf('--hostname') + 1]
  if (argv[1] === 'auth' && host === 'github.com') {
    return { stderr: 'github.com\n  ✓ Logged in to github.com account me (keyring)\n  - Active account: true\n' }
  }
  if (argv[1] === 'auth') return { exitCode: 1, stderr: 'You are not logged into any GitHub hosts.\n' }
  if (argv[2] === 'user/orgs' && host === 'github.com') return { stdout: 'acme\nocto-org\n' }
  if (argv[2] === 'user/orgs') return 'reject'
  if (argv[2] === 'user' && host === 'github.com') return { stdout: 'me\n' }
  if (argv[2] === 'graphql' && host === 'github.com') {
    // Open PRs the stored state has not seen yet: the reply must come from this answer.
    return { stdout: searchPage([
      prNode({ owner: 'acme', repo: 'tools', number: 3 }),
      prNode({ owner: 'carol', repo: 'notes', number: 1 }),
      prNode({ owner: 'acme', repo: 'tools', number: 4 }),
    ], null) }
  }
  return { exitCode: 1, stderr: 'unexpected' }
}

test('setup reports logins, orgs and the repos of open PRs from a live search', async () => {
  const { ctx, run } = world({ answer: gh })
  const reply = await runCommand('setup', ctx)
  expect(reply).toContain('github.com: logged in as me')
  expect(reply).toContain('orgs: acme, octo-org')
  expect(reply).toContain('  include: acme/tools carol/notes\n')
  expect(reply).toContain('Test notification: sent.')
  const search = run.calls.find((a) => a.includes('graphql'))!
  expect(search).toEqual(searchArgv('github.com', 'me', null))
  expect(run.calls.filter((a) => a.includes('graphql'))).toHaveLength(1)
  expect(run.calls.length).toBeGreaterThan(0)
  for (const argv of run.calls) expect(isReadOnlyGh(argv)).toBe(true)
  expect(run.calls.some((a) => a.join(' ').includes('mutation'))).toBe(false)
})

test('setup falls back to the stored repos when the search fails', async () => {
  const failingSearch = (argv: string[]) => (argv[2] === 'graphql' ? { exitCode: 1, stderr: 'HTTP 502' } : gh(argv))
  const { ctx } = world({ answer: failingSearch, hosts: 'github.com ghe.example.test' })
  const reply = await runCommand('setup', ctx)
  expect(reply).toContain('  include: acme/api octo-org/web (from the last poll)')
  // No login there, so no search either; nothing stored for that host.
  expect(reply).toContain('ghe.example.test: not logged in')
  expect(reply).toContain("orgs: couldn't list")
  expect(reply).toContain("include: couldn't search, and no open PRs are recorded yet")
})

test('setup falls back when the login answer is not a login', async () => {
  const oddLogin = (argv: string[]) => (argv[2] === 'user' ? { stdout: '-rf /\n' } : gh(argv))
  const { ctx, run } = world({ answer: oddLogin })
  expect(await runCommand('setup', ctx)).toContain('(from the last poll)')
  expect(run.calls.some((a) => a.includes('graphql'))).toBe(false)
})

test('setup searches for an enterprise managed login with an underscore', async () => {
  const emu = (argv: string[]) => (argv[2] === 'user' ? { stdout: 'me_acme\n' } : gh(argv))
  const { ctx, run } = world({ answer: emu })
  expect(await runCommand('setup', ctx)).not.toContain('(from the last poll)')
  expect(run.calls.some((a) => a.some((x) => x.endsWith('author:me_acme')))).toBe(true)
})

test('setup trusts gh\'s exit code when its wording is unfamiliar', async () => {
  const { ctx } = world({ answer: (argv) => (argv[1] === 'auth' ? { stdout: 'all good\n' } : gh(argv)) })
  expect(await runCommand('setup', ctx)).toContain('github.com: logged in\n')
})

test('setup reports a failing test notification', async () => {
  const failing: Notify = async (): Promise<NotifyResult> => ({
    ok: false,
    failures: [
      { channel: 'powershell.exe', exitCode: 1, stderrLine: 'toast: the notifier refused' },
      { channel: 'Claude Code', exitCode: null, stderrLine: 'not sent' },
    ],
  })
  const { ctx } = world({ answer: gh, notify: failing })
  const reply = await runCommand('setup', ctx)
  expect(reply).toContain('Test notification: not sent.')
  expect(reply).toContain('powershell.exe: exit 1, toast: the notifier refused')
  expect(reply).toContain('Claude Code: not sent')
})

test('setup sends a test even with notifications off', async () => {
  const sent = recordingNotify()
  const { ctx } = world({ answer: gh, notify: sent })
  await runCommand('setup', ctx)
  expect(sent.sent).toEqual([{ test: true }])
})

const TOPIC = 'The conversation'
const THREAD1 = 'Reply to alice on src/app.ts'
const waitingThread = (id: string, at = '2026-12-01T10:00:00Z') => ({
  id, path: 'src/app.ts', isResolved: false, comments: { nodes: [{ createdAt: at, viewerDidAuthor: false, author: { login: 'alice' } }] },
})
const isWrite = (argv: string[]) => argv.includes('--input')
const LINK = 'https://github.com/acme/api/pull/8#issuecomment-1'
const posted = (over: object = {}): RunAnswer => ({ stdout: JSON.stringify({ data: {
  addComment: { commentEdge: { node: { url: LINK } } },
  addPullRequestReviewThreadReply: { comment: { url: LINK, state: 'SUBMITTED', ...over } },
} }) })
const places = (threads: object[]): RunAnswer =>
  ({ stdout: JSON.stringify({ data: { repository: { pullRequest: { id: 'PR_8', reviewThreads: { nodes: threads } } } } }) })
const nothingThere: RunAnswer = { stdout: '{"data":{"node":{"comments":{"nodes":[]}}}}' }

function replying(o: { ask?: string | null; threads?: object[]; write?: RunAnswer | 'reject'; isTyped?: boolean; isWatcher?: boolean } = {}) {
  const w = world({
    ...o, ask: o.ask === undefined ? TOPIC : o.ask,
    answer: (argv) => isWrite(argv) ? o.write ?? posted() : argv.some((a) => a.startsWith('id=')) ? nothingThere : places(o.threads ?? [waitingThread('T_1')]),
  })
  const sent = () => w.run.calls.flatMap((a, i) => (isWrite(a) ? [JSON.parse(w.run.inits[i]!.stdin!).variables as { id: string; body: string }] : []))
  const kept = async () => (await w.kv.keys()).filter((k) => k.startsWith(POST_PREFIX))
  return { ...w, sent, kept }
}

test('reply posts to the chosen place', async () => {
  const r = replying({ ask: THREAD1 })
  expect(await runCommand('reply #8 post:Fixed.', r.ctx)).toBe(`Posted to acme/api#8: ${LINK}`)
  expect(r.sent().map((v) => v.id)).toEqual(['T_1'])
  expect(r.asked).toEqual([{ question: 'Where should "Fixed." (6 characters) go on acme/api#8?', options: ["Don't post", TOPIC, THREAD1] }])
  r.run.calls.forEach((argv, i) => expect(isReadOnlyGh(argv) || isAllowedWrite(argv, r.run.inits[i]?.stdin)).toBe(true))
})

test('reply to the conversation uses the PR itself', async () => {
  const r = replying()
  expect(await runCommand('reply acme/api#8 post:Fixed.', r.ctx)).toBe(`Posted to acme/api#8: ${LINK}`)
  expect(r.sent().map((v) => v.id)).toEqual(['PR_8'])
})

test('a reply not typed by the person does nothing', async () => {
  const r = replying({ isTyped: false })
  expect(await runCommand('reply #8 post:Fixed.', r.ctx)).toBe('Replies can only be sent by typing the command in Claude Code.')
  expect([r.run.calls, r.asked, await r.kept()]).toEqual([[], [], []])
})

test('each refusal comes before any gh call', async () => {
  const usage = "Usage: /pr-watch reply <owner/repo#N | #N> post:<your text>"
  const control = 'That reply has a control character in it; nothing was posted.'
  const cases: [string, string][] = [
    ['reply', usage], ['reply #8', usage], ['reply #8 fix it', usage], ['reply #8 post:', usage], ['reply #8 post: \n ', usage], ['reply post:x', usage],
    [`reply #8 post:${'a '.repeat(10_001)}`, 'That reply is too long (20,000 characters at most).'],
    [`reply #8 post:a${String.fromCharCode(27)}b`, control], [`reply #8 post:a${String.fromCharCode(0xd800)}b`, control], [`reply #8 post:a${String.fromCharCode(0)}b`, control],
    ['reply #8 post:x <!-- pr-watch:1 -->', "That reply holds pr-watch's own marker; nothing was posted."],
    ['reply #8 post:mail bob@mail.example.test or /home/bob', 'Not posted: the text seems to hold an email address, a home-folder path. If that is intended, post it on GitHub.'],
    ['reply #99 post:x', 'No watched PR matches #99.'], ['reply x post:y', usage],
  ]
  for (const [args, want] of cases) {
    const r = replying()
    const got = await runCommand(args, r.ctx)
    expect([args, got]).toEqual([args, want])
    expect([r.run.calls, r.asked, await r.kept()]).toEqual([[], [], []])
  }
  const r = replying()
  expect(await runCommand('reply #7 post:x', r.ctx)).toContain('More than one watched PR is #7')
  expect(r.run.calls).toEqual([])
})

test('the text is kept as typed', async () => {
  const r = replying()
  await runCommand('  reply #8 post:  a\r\n\r\n  b   c post: d ', r.ctx)
  expect(r.sent()[0]!.body.startsWith('a\n\n  b   c post: d\n\n<!-- pr-watch:')).toBe(true)
})

test('anything but a place posts nothing', async () => {
  for (const ask of ["Don't post", null, 'something else', '']) {
    const r = replying({ ask })
    expect(await runCommand('reply #8 post:x', r.ctx)).toBe('Not posted.')
    expect([r.sent(), await r.kept()]).toEqual([[], []])
  }
})

test('the question says how many threads are left out', async () => {
  const threads = [waitingThread('T_1'), waitingThread('T_2'), waitingThread('T_3')]
  const r = replying({ threads })
  await runCommand('reply #8 post:x', r.ctx)
  expect(r.asked[0]!.question).toBe('1 more thread is waiting; reply to that on GitHub. Where should "x" (1 character) go on acme/api#8?')
  expect(r.asked[0]!.options).toHaveLength(4)
  const r2 = replying({ threads: [...threads, waitingThread('T_4')] })
  await runCommand('reply #8 post:x', r2.ctx)
  expect(r2.asked[0]!.question).toBe('2 more threads are waiting; reply to those on GitHub. Where should "x" (1 character) go on acme/api#8?')
})

test('a reply is the same in the watcher and with no watcher', async () => {
  for (const isWatcher of [true, false]) {
    const r = replying({ isWatcher })
    r.kv.seed(LOCK_KEY, lock({ released: true }))
    expect(await runCommand('reply #8 post:x', r.ctx)).toBe(`Posted to acme/api#8: ${LINK}`)
    expect(await requests(r.kv)).toEqual([])
  }
})

test('each outcome has its reply', async () => {
  const cases: [Parameters<typeof replying>[0], string][] = [
    [{ write: { stdout: '{"data":{"addComment":{"commentEdge":{"node":{"url":7}}}}}' } }, 'Posted to acme/api#8.'],
    [{ ask: THREAD1, write: posted({ state: 'PENDING' }) }, 'Added to your unsubmitted review on acme/api#8; submit it on GitHub to publish it.'],
    [{ write: { exitCode: 1, stderr: 'gh: Not Found (HTTP 404)' } }, "Not posted: GitHub couldn't find it."],
    [{ write: 'reject' }, "GitHub didn't confirm the post to acme/api#8. Don't send it again; /pr-watch replies checks whether it went out."],
  ]
  for (const [o, want] of cases) expect(await runCommand('reply #8 post:x', replying(o).ctx)).toBe(want)

  const again = replying({ write: 'reject' })
  await runCommand('reply #8 post:x', again.ctx)
  expect(await runCommand('reply #8 post:x', again.ctx)).toBe('That same reply is already on its way or unconfirmed; /pr-watch replies shows it.')
  const refusing = replying()
  refusing.kv.refuseWrites(true)
  expect(await runCommand('reply #8 post:x', refusing.ctx)).toBe("Couldn't save the reply first, so nothing was posted.")
  const deaf = world({ answer: () => 'reject', ask: TOPIC })
  expect(await runCommand('reply #8 post:x', deaf.ctx)).toBe("Couldn't read acme/api#8 from GitHub; nothing was posted.")
  expect(deaf.asked).toEqual([])
})

const SENT = T0 - 2 * MIN
const UNCHECKED = [
  "acme/api#8: couldn't check; try again later. Your text:", '  x',
  '/pr-watch replies clear all removes every one of these; any of them may have been posted.',
].join('\n')
const keptPost = (text: string, over: object = {}) => ({
  ...newPost(record({ number: 8 }), { subject: 'PR_8', isThread: false, label: TOPIC }, text, SENT), ...over,
})
// GitHub's answer to the check: which of these texts it has.
function checking(o: { has?: string[]; dead?: boolean; isTyped?: boolean; hosts?: string } = {}) {
  const posts: ReturnType<typeof keptPost>[] = []
  const w = world({ ...o, answer: () => o.dead ? 'reject' : { stdout: JSON.stringify({ data: { node: { comments: { nodes:
    posts.filter((p) => o.has?.includes(p.text)).map((p) => ({ body: `x <!-- pr-watch:${p.marker} -->`, url: LINK, viewerDidAuthor: true })) } } } }) } })
  const keep = (text: string, over: object = {}) => {
    const p = keptPost(text, over)
    posts.push(p)
    w.kv.seed(POST_PREFIX + text, p)
  }
  const left = async () => (await listPosts(w.kv)).map(({ post }) => [post.text, post.isMissing])
  return { ...w, keep, left }
}

test('replies: each outcome has its words', async () => {
  const none = checking()
  expect(await runCommand('replies', none.ctx)).toBe('No unconfirmed replies.')
  const went = checking({ has: ['went'] })
  went.keep('went')
  expect(await runCommand('replies', went.ctx)).toBe(`acme/api#8: it was posted: ${LINK}`)
  const lost = checking()
  lost.keep('one\n\n  two')
  lost.keep('now', { at: T0 - 2 * MIN + 1 })
  expect(await runCommand('replies', lost.ctx)).toBe([
    'acme/api#8: it was not posted. Your text:', '  one', '  ', '    two',
    'acme/api#8: still being sent.',
    '/pr-watch replies clear removes the ones that were not posted.',
  ].join('\n'))
  const dead = checking({ dead: true })
  dead.keep('x')
  expect(await runCommand('replies', dead.ctx)).toBe(UNCHECKED)
  const elsewhere = checking({ hosts: 'ghe.example.test' })
  elsewhere.keep('x')
  expect(await runCommand('replies', elsewhere.ctx)).toBe(UNCHECKED)
  expect(elsewhere.run.calls).toEqual([])
})

test('replies: a found reply is forgotten and a missing one kept', async () => {
  const c = checking({ has: ['went'] })
  c.keep('went')
  c.keep('lost')
  await runCommand('replies', c.ctx)
  expect(await c.left()).toEqual([['lost', true]])
  const dead = checking({ dead: true })
  dead.keep('x')
  await runCommand('replies', dead.ctx)
  expect(await dead.left()).toEqual([['x', false]])
})

test('replies: one sent again while it was being checked is left alone', async () => {
  const c = checking()
  c.keep('x')
  const check = c.ctx.run
  c.ctx.run = async (argv, init) => {
    c.kv.bump(`${POST_PREFIX}x`)
    return check(argv, init)
  }
  expect(await runCommand('replies', c.ctx)).toBe(UNCHECKED)
  expect(await c.left()).toEqual([['x', false]])
})

test('replies never sends anything', async () => {
  const c = checking({ has: ['went'] })
  c.keep('went')
  c.keep('lost')
  await runCommand('replies', c.ctx)
  await runCommand('replies clear', c.ctx)
  expect(c.run.calls).toHaveLength(2)
  for (const argv of c.run.calls) expect(isReadOnlyGh(argv)).toBe(true)
})

test('replies clear removes only what was not posted', async () => {
  const c = checking()
  c.keep('sending', { at: T0 })
  c.keep('unknown')
  expect(await runCommand('replies clear', c.ctx)).toBe('Nothing to remove.')
  c.keep('lost', { isMissing: true })
  expect(await runCommand('replies clear', c.ctx)).toBe('Removed 1 reply.')
  expect((await c.left()).map(([text]) => text).sort()).toEqual(['sending', 'unknown'])
  c.keep('a', { isMissing: true })
  c.keep('b', { isMissing: true })
  expect(await runCommand('replies clear', c.ctx)).toBe('Removed 2 replies.')
  expect(await runCommand('replies all', c.ctx)).toContain('Usage: ')
})

test('replies works only when typed', async () => {
  const c = checking({ isTyped: false })
  c.keep('lost', { isMissing: true })
  for (const args of ['replies', 'replies clear']) {
    expect(await runCommand(args, c.ctx)).toBe('/pr-watch replies works only when you type it in Claude Code.')
  }
  expect(c.run.calls).toEqual([])
  expect(await c.left()).toEqual([['lost', true]])
})

test('replies: hidden characters in the stored text are not drawn', async () => {
  const c = checking()
  const long = 'w'.repeat(1_000)
  c.keep(`a${String.fromCharCode(0x202e)}b${String.fromCharCode(27)}[2J\n\tc\n${long}`)
  expect(await runCommand('replies', c.ctx)).toBe([
    'acme/api#8: it was not posted. Your text:', '  ab[2J', '      c', `  ${long}`,
    '/pr-watch replies clear removes the ones that were not posted.',
  ].join('\n'))
})

test('status counts unconfirmed replies', async () => {
  const c = checking()
  c.keep('sending', { at: T0 })
  expect(await runCommand('status', c.ctx)).toBe('PR watch: 2 need you · 1 waiting')
  c.keep('x')
  expect(await runCommand('status', c.ctx)).toBe('PR watch: 2 need you · 1 waiting · 1 reply unconfirmed')
})

test('the question shows the start of the text and its length', async () => {
  const r = replying()
  await runCommand(`reply #8 post:one\n\n${'w'.repeat(300)}`, r.ctx)
  const { question } = r.asked[0]!
  expect(question).toMatch(/^Where should "one w+\u2026" \(305 characters\) go on acme\/api#8\?$/)
  expect(question.length).toBeLessThan(180)
})

test('replies clear all removes every reply but one still being sent', async () => {
  const c = checking()
  c.keep('sending', { at: T0 })
  c.keep('unknown')
  c.keep('lost', { isMissing: true })
  c.kv.seed(`${POST_PREFIX}junk`, 'junk')
  expect(await runCommand('replies clear all', c.ctx)).toBe('Removed 3 replies. Any of them may have been posted.')
  expect((await c.kv.keys()).filter((k) => k.startsWith(POST_PREFIX))).toEqual([`${POST_PREFIX}sending`])
  expect(await runCommand('replies clear all', c.ctx)).toBe('Nothing to remove.')
  for (const args of ['replies all', 'replies clear all x', 'replies constructor']) expect(await runCommand(args, c.ctx)).toContain('Usage: ')
})

test('replies says when a stored one cannot be read', async () => {
  const c = checking()
  c.kv.seed(`${POST_PREFIX}junk`, 'junk')
  expect(await runCommand('replies', c.ctx)).toBe([
    "1 stored reply can't be read.", '/pr-watch replies clear all removes every one of these; any of them may have been posted.',
  ].join('\n'))
})

test('handle hands a typed request to the fixer, and no other', async () => {
  const w = world()
  expect(await runCommand('handle #8', w.ctx)).toBe('started')
  expect(w.handled).toEqual([K8])
  for (const args of ['handle', 'handle #8 #9', 'handle x']) expect(await runCommand(args, w.ctx)).toContain('Usage: ')
  expect(await runCommand('handle #99', w.ctx)).toBe('No watched PR matches #99.')
  const other = world({ isTyped: false })
  expect(await runCommand('handle #8', other.ctx)).toBe('Fixes can only be asked for by typing the command in Claude Code.')
  expect(other.handled).toEqual([])
})

test('fix shows the fix, only when typed', async () => {
  const w = world()
  expect(await runCommand('fix #8', w.ctx)).toBe('No fix for acme/api#8.')
  for (const args of ['fix #8 push', 'fix #8 drop']) expect(await runCommand(args, w.ctx)).toBe('No fix for acme/api#8.')
  expect(await runCommand('fix', w.ctx)).toBe('No fixes.')
  for (const args of ['fix #8 x', 'fix #8 push now']) expect(await runCommand(args, w.ctx)).toContain('Usage: ')
  const other = world({ isTyped: false })
  for (const args of ['fix #8', 'fix #8 push', 'fix #8 drop']) expect(await runCommand(args, other.ctx)).toBe('Fixes can only be asked for by typing the command in Claude Code.')
})

test('a fix on a PR that is no longer watched can still be reached', async () => {
  const w = world()
  const gone = job({ pr: 'github.com/acme/old#99', repo: 'old', number: 99, stage: 'ready', replies: [{ ref: 'c1', text: 'No.', sent: 'no' }] })
  w.kv.seed(jobKey(gone.pr), gone)
  expect(await runCommand('fix', w.ctx)).toBe('acme/old#99: ready')
  for (const ref of ['#99', 'acme/old#99']) expect(await runCommand(`fix ${ref}`, w.ctx)).toContain('Reply to alice:')
  expect(await runCommand('fix #99 drop', w.ctx)).toBe('Thrown away.')
  expect(await runCommand('fix #99', w.ctx)).toBe('No watched PR matches #99.')
})

test('a fix is picked over a watched PR of the same number, and two are told apart', async () => {
  const w = world()
  w.kv.seed(jobKey(K7), job({ stage: 'failed', why: 'x' }))
  expect(await runCommand('fix #7', w.ctx)).toContain("Claude couldn't finish acme/api#7")
  w.kv.seed(jobKey(W7), job({ pr: W7, owner: 'octo-org', repo: 'web' }))
  expect(await runCommand('fix #7', w.ctx)).toContain('More than one watched PR is #7')
})
