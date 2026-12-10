import { expect, test } from 'claude-code/testing'

import { runCommand } from '../hooks/commands'
import type { CommandContext } from '../hooks/commands'
import { parseConfig } from '../hooks/config'
import type { Notify, NotifyResult } from '../hooks/deps'
import { LOCK_KEY, REQUEST_PREFIX, STATE_KEY } from '../hooks/store'
import type { Request } from '../hooks/types'
import { Watcher } from '../hooks/watcher'
import { searchArgv } from '../hooks/github'
import { fakeClock, fakeRun, isReadOnlyGh, item, lock, memoryKv, MIN, prNode, record, recordingNotify, searchPage, T0, watchState } from './support'
import type { RunAnswer } from './support'

const K7 = 'github.com/acme/api#7'
const K8 = 'github.com/acme/api#8'
const W7 = 'github.com/octo-org/web#7'

function world(o: { answer?: (argv: string[]) => RunAnswer | 'reject'; notify?: Notify; isWatcher?: boolean; hosts?: string } = {}) {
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
  const ctx: CommandContext = {
    watcher, kv, run, cfg, notify,
    isWatcher: () => o.isWatcher ?? false,
    openPanel: () => void panels++,
    refresh: async () => void refreshed.push(applied.length),
    now: async () => T0,
  }
  kv.seed(STATE_KEY, watchState(
    [record(), record({ number: 8 }), record({ owner: 'octo-org', repo: 'web', number: 7 })],
    [item(K7, 'feedback'), item(K7, 'conflict', { anchor: 'aaa111' }), item(K8, 'checks-failed', { anchor: 'aaa111' }), item(W7)],
    { dismissed: { [`feedback:${W7}:c1`]: T0 - MIN } },
  ))
  kv.seed(LOCK_KEY, lock({ heartbeat: T0 - MIN }))
  return { kv, run, ctx, applied, refreshed, panels: () => panels }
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
  expect(await runCommand('frobnicate', ctx)).toBe('Usage: /pr-watch start | stop | status | dismiss <owner/repo#N | #N> | setup')
  expect(await runCommand('', ctx)).toBe('Usage: /pr-watch start | stop | status | dismiss <owner/repo#N | #N> | setup')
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
