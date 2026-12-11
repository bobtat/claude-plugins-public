import { mock } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import type { Clock, Kv, Notice, Notify, NotifyResult, Run } from '../hooks/deps'
import type { CommentRef, Item, ItemKind, Job, Lock, PrKey, PrRecord, PrSnapshot, WatchState } from '../hooks/types'

const copy = (value: unknown): unknown => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))

// The store as $.store behaves: values are JSON data, every write gives the key
// a new version, and a version may also change with no write.
export function memoryKv(): Kv & {
  seed(key: string, value: unknown): void
  peek(key: string): unknown
  bump(key: string): void
  refuseWrites(on: boolean): void
  refuseReads(on: boolean): void
} {
  const entries = new Map<string, { value: unknown; version: number }>()
  let counter = 0
  let refusing = false
  let refusingReads = false
  const refuse = () => {
    if (refusing) throw new Error('store: could not get the lock')
  }
  return {
    async get(key) {
      if (refusingReads) throw new Error('store: could not read')
      return copy(entries.get(key)?.value)
    },
    async getVersioned(key) {
      const held = entries.get(key)
      return held ? { value: copy(held.value), version: held.version } : { value: undefined, version: 0 }
    },
    async set(key, value, ifVersion) {
      refuse()
      const current = entries.get(key)?.version ?? 0
      if (current !== ifVersion) return { isSet: false, version: current }
      const version = ++counter
      entries.set(key, { value: copy(value), version })
      return { isSet: true, version }
    },
    async del(key, ifVersion) {
      refuse()
      if (ifVersion !== undefined && (entries.get(key)?.version ?? 0) !== ifVersion) return false
      return entries.delete(key) || ifVersion === undefined
    },
    async keys() {
      return [...entries.keys()]
    },
    seed(key, value) {
      entries.set(key, { value: copy(value), version: ++counter })
    },
    peek(key) {
      return copy(entries.get(key)?.value)
    },
    bump(key) {
      const held = entries.get(key)
      if (held) held.version = ++counter
    },
    refuseWrites(on) {
      refusing = on
    },
    refuseReads(on) {
      refusingReads = on
    },
  }
}

export type RunAnswer = { exitCode?: number; stdout?: string; stderr?: string }

type RunInit = Parameters<Run>[1]
export type FakeRun = Run & { calls: string[][]; inits: (RunInit | undefined)[] }

export function fakeRun(
  answers: (argv: string[], init?: RunInit) => RunAnswer | 'reject' | Promise<RunAnswer | 'reject'>,
): FakeRun {
  const calls: string[][] = []
  const inits: (RunInit | undefined)[] = []
  const run = (async (argv: string[], init?: RunInit) => {
    calls.push(argv)
    inits.push(init)
    const answer = await answers(argv, init)
    if (answer === 'reject') throw new Error('process failed to start or timed out')
    return { exitCode: answer.exitCode ?? 0, stdout: answer.stdout ?? '', stderr: answer.stderr ?? '' }
  }) as FakeRun
  run.calls = calls
  run.inits = inits
  return run
}

// Lets a test hold a call in flight, e.g. `answers: async () => { await g.promise; return {...} }`.
export function gate(): { promise: Promise<void>; open(): void } {
  let open = () => {}
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

export function fakeClock(start: number): Clock & { advance(ms: number): Promise<void> } {
  let now = start
  const timers = new Set<{ ms: number; next: number; fn: () => void }>()
  return {
    async now() {
      return now
    },
    every(ms, fn) {
      const timer = { ms, next: now + ms, fn }
      timers.add(timer)
      return { cancel: () => void timers.delete(timer) }
    },
    async advance(ms) {
      const target = now + ms
      for (;;) {
        const due = [...timers].filter((t) => t.next <= target).sort((a, b) => a.next - b.next)[0]
        if (!due) break
        now = due.next
        due.next += due.ms
        await due.fn()
      }
      now = target
    },
  }
}

export function recordingNotify(ok = true): Notify & { sent: Notice[] } {
  const sent: Notice[] = []
  const notify = (async (n: Notice): Promise<NotifyResult> => {
    sent.push(n)
    return ok ? { ok: true, failures: [] } : { ok: false, failures: [{ channel: 'fake', exitCode: 1, stderrLine: 'failed' }] }
  }) as Notify & { sent: Notice[] }
  notify.sent = sent
  return notify
}

export interface PrNodeInput {
  number: number; owner: string; repo: string; url: string; title: string
  isDraft: boolean; state: string; headRefName: string; headRefOid: string; baseRefName: string
  mergeable: string; reviewDecision: string | null
  mergedBy: string | null                     // the merger's login; null when not merged
  rollup: string | null                       // statusCheckRollup state; null for no rollup
  reviews: object[]; reviewsTotal: number | null
  opinionated: object[]
  threads: object[]; threadsTotal: number | null
  comments: object[]; commentsTotal: number | null
  requests: object[]
}

// A search-result node as GitHub answers it; pass only what a test cares about.
export function prNode(over: Partial<PrNodeInput> = {}): object {
  const p: PrNodeInput = {
    number: 7, owner: 'acme', repo: 'api', url: 'https://github.com/acme/api/pull/7', title: 'Add a thing',
    isDraft: false, state: 'OPEN', headRefName: 'feature', headRefOid: 'abc123', baseRefName: 'main',
    mergeable: 'MERGEABLE', reviewDecision: null, mergedBy: null, rollup: 'SUCCESS',
    reviews: [], reviewsTotal: null, opinionated: [], threads: [], threadsTotal: null, comments: [], commentsTotal: null,
    requests: [],
    ...over,
  }
  return {
    number: p.number, url: p.url, title: p.title, isDraft: p.isDraft, state: p.state,
    headRefName: p.headRefName, headRefOid: p.headRefOid, baseRefName: p.baseRefName,
    mergeable: p.mergeable, reviewDecision: p.reviewDecision,
    mergedBy: p.mergedBy === null ? null : { login: p.mergedBy },
    repository: { name: p.repo, owner: { login: p.owner } },
    commits: { nodes: [{ commit: { statusCheckRollup: p.rollup === null ? null : { state: p.rollup } } }] },
    reviews: { totalCount: p.reviewsTotal ?? p.reviews.length, nodes: p.reviews },
    latestOpinionatedReviews: { nodes: p.opinionated },
    reviewThreads: { totalCount: p.threadsTotal ?? p.threads.length, nodes: p.threads },
    comments: { totalCount: p.commentsTotal ?? p.comments.length, nodes: p.comments },
    timelineItems: { nodes: p.requests },
  }
}

export function searchPage(nodes: object[], next: string | null, issueCount = nodes.length): string {
  return JSON.stringify({
    data: { search: { issueCount, pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes } },
  })
}

export const T0 = Date.parse('2026-12-01T12:00:00Z')
export const MIN = 60_000
export const DAY = 24 * 60 * MIN
export const iso = (ms: number): string => new Date(ms).toISOString()

// A comment as github.ts produces it; `ago` is minutes before T0.
export function comment(id: string, author: string, ago: number, over: Partial<CommentRef> = {}): CommentRef {
  const at = iso(T0 - ago * MIN)
  return { id, author, isBot: false, at, updatedAt: at, threadId: null, isResolved: false, answersAuthors: [], ...over }
}

// A parsed PR as parseSearch would give it, built directly.
export function snapshot(over: Partial<PrSnapshot> = {}): PrSnapshot {
  const host = over.host ?? 'github.com'
  const owner = over.owner ?? 'acme'
  const repo = over.repo ?? 'api'
  const number = over.number ?? 7
  return {
    key: `${host}/${owner}/${repo}#${number}`, host, owner, repo, number,
    url: `https://${host}/${owner}/${repo}/pull/${number}`, title: 'Add a thing', isDraft: false, state: 'OPEN',
    headSha: 'aaa111', headRef: 'feature', baseRef: 'main',
    mergeable: 'MERGEABLE', decision: null, checks: 'PENDING',
    comments: [], lastReviewAt: null, changesRequestedBy: null, requestedByMe: [], isTruncated: false, mergedByMe: false,
    ...over,
  }
}

// A stored record, built directly.
export function record(over: Partial<PrRecord> = {}): PrRecord {
  const host = over.host ?? 'github.com'
  const owner = over.owner ?? 'acme'
  const repo = over.repo ?? 'api'
  const number = over.number ?? 7
  return {
    key: `${host}/${owner}/${repo}#${number}`, host, owner, repo, number,
    url: `https://${host}/${owner}/${repo}/pull/${number}`, title: 'Add a thing',
    isDraft: false, state: 'OPEN', headSha: 'aaa111',
    mergeable: 'MERGEABLE', decision: null, checks: 'SUCCESS',
    seen: '', resolved: {}, isTruncated: false, firstSeen: T0 - DAY, closedAt: null, lookupFailedSince: null,
    acting: [], atStart: '', readAt: T0,
    ...over,
  }
}

export function item(pr: PrKey, kind: ItemKind = 'feedback', over: Partial<Item> = {}): Item {
  const anchor = over.anchor ?? 'c1'
  return { id: `${kind}:${pr}:${anchor}`, pr, kind, reason: kind, anchor, commentIds: [], since: T0 - 30 * MIN, ...over }
}

export function job(over: Partial<Job> = {}): Job {
  return {
    version: 1, id: '0123456789abcdef', pr: 'github.com/acme/api#7', host: 'github.com', owner: 'acme', repo: 'api', number: 7,
    dir: '/home/me/.pr-watch/jobs/0123456789abcdef', sessionId: 's1', agentId: 'agent-1', at: T0, stage: 'working', why: '',
    prNode: 'PR_7', login: 'me', head: 'a'.repeat(40), headRef: 'fix-it', headRepo: 'acme/api',
    comments: [{ ref: 'c1', id: 'C_1', author: 'alice', threadId: 'T_1' }], left: [], summary: '', commit: null, shown: null,
    isPushed: false, replies: [], ...over,
  }
}

export function watchState(records: PrRecord[], items: Item[] = [], over: Partial<WatchState> = {}): WatchState {
  return {
    version: 2, started: { 'github.com': true }, login: { 'github.com': 'me' },
    prs: Object.fromEntries(records.map((r) => [r.key, r])), items, dismissed: {}, notified: {},
    errors: {}, backoff: {}, watchedOf: {}, lastPoll: T0, ...over,
  }
}

export function lock(over: Partial<Lock> = {}): Lock {
  return {
    holder: 'other-holder', generation: 1, sessionId: 's-other', machine: 'box-2',
    startedAt: T0 - DAY, heartbeat: T0, released: false, ...over,
  }
}

// $.store beneath the plugin, versioned as the engine's is, over a memoryKv the
// test can seed and read mid-test (mock.store takes its entries only at the start).
export function storeOver(on: On, kv: ReturnType<typeof memoryKv>): void {
  on('store.get', async (_$, e) => {
    if (!e.isVersioned) return { value: await kv.get(e.key) }
    return kv.getVersioned(e.key)
  })
  on('store.set', async (_$, e) => {
    if (e.ifVersion === undefined) {
      const { version } = await kv.getVersioned(e.key)
      await kv.set(e.key, e.value, version)
      return { value: undefined }
    }
    return { value: await kv.set(e.key, e.value, e.ifVersion) }
  })
  on('store.delete', async (_$, e) => {
    if (e.ifVersion === undefined) {
      await kv.del(e.key)
      return { value: undefined }
    }
    const isDeleted = await kv.del(e.key, e.ifVersion)
    return { value: { isDeleted, version: (await kv.getVersioned(e.key)).version } }
  })
  on('store.keys', async () => ({ value: await kv.keys() }))
}

export interface Desk {
  status: (string | undefined)[]
  opened: string[]
  notified: { text: string; title?: string }[]
  runs: string[][]
  commands: string[]
  toasts: string[]
  lastStatus(): string | undefined
}

// The rest of the engine beneath the plugin. `run` answers $.process.run; left
// out, gh answers as a signed-in account with no open PRs and anything else fails.
export function desk(on: On, o: {
  platform?: string; sessionId?: string; env?: Record<string, string>
  run?: (argv: string[]) => RunAnswer | 'reject' | undefined
} = {}): Desk {
  const d: Desk = {
    status: [], opened: [], notified: [], runs: [], commands: [], toasts: [],
    lastStatus: () => d.status[d.status.length - 1],
  }
  on('ui.status', (_$, e) => {
    d.status.push(e.text)
    return { value: undefined }
  })
  on('ui.open', (_$, e) => {
    d.opened.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('ui.toast', (_$, e) => {
    d.toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.notify', (_$, e) => {
    d.notified.push({ text: e.text, title: e.title })
    return { value: { isSent: false, reason: 'no-channel' } }
  })
  on('session.id', () => ({ value: o.sessionId ?? 's1' }))
  on('session.info', () => ({
    value: { transcriptPath: '', platform: (o.platform ?? 'linux') as 'linux', isHosted: false },
  }))
  on('command.register', (_$, e) => {
    d.commands.push(e.name)
    return { value: { command: e.name } }
  })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('process.run', (_$, e) => {
    const argv = [...e.argv]
    d.runs.push(argv)
    const answer = o.run?.(argv) ?? ghDefault(argv)
    if (answer === 'reject') return { deny: 'process failed to start' }
    return {
      value: {
        exitCode: answer.exitCode ?? 0, stdout: answer.stdout ?? '', stderr: answer.stderr ?? '',
        isStdoutTruncated: false, isStderrTruncated: false,
      },
    }
  })
  mock.env(on, o.env ?? { HOSTNAME: 'box-1' })
  return d
}

function ghDefault(argv: string[]): RunAnswer {
  if (argv[0] !== 'gh') return { exitCode: 1, stderr: 'not stubbed' }
  if (argv[1] === '--version') return { stdout: 'gh version 2.60.0\n' }
  if (argv[1] === 'api' && argv[2] === 'user') return { stdout: 'me\n' }
  if (argv[1] === 'api' && argv[2] === 'graphql') return { stdout: searchPage([], null) }
  return { exitCode: 1, stderr: 'not stubbed' }
}

// Exactly the gh calls pr-watch may make: each read-only, each argv spelled out.
export function isReadOnlyGh(argv: string[]): boolean {
  const same = (want: string[]) => argv.length === want.length && want.every((w, i) => argv[i] === w)
  if (same(['gh', '--version'])) return true
  const host = argv[4] ?? ''
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(host) || argv[3] !== '--hostname') return false
  if (same(['gh', 'auth', 'status', '--hostname', host])) return true
  if (same(['gh', 'api', 'user', '--hostname', host, '--jq', '.login'])) return true
  if (same(['gh', 'api', 'user/orgs', '--hostname', host, '--paginate', '--jq', '.[].login'])) return true
  if (/^orgs\/[A-Za-z0-9][A-Za-z0-9_-]*\/teams\/[A-Za-z0-9][A-Za-z0-9_-]*\/members\?per_page=\d+$/.test(argv[2] ?? '')
    && same(['gh', 'api', argv[2]!, '--hostname', host, '--jq', '.[].login'])) return true
  if (!same(['gh', 'api', 'graphql', '--hostname', host, ...argv.slice(5)])) return false
  const pairs = argv.slice(5)
  if (pairs.length % 2 !== 0 || pairs[0] !== '-f' || !/^query=query\(/.test(pairs[1] ?? '')) return false
  for (let i = 0; i < pairs.length; i += 2) {
    const [flag, value] = [pairs[i]!, pairs[i + 1]!]
    if (/mutation/i.test(value)) return false
    const ok = flag === '-f' ? /^(query|q|after|owner|repo|id)=/.test(value) : flag === '-F' && /^n=[1-9]\d*$/.test(value)
    if (!ok) return false
  }
  return true
}

const WRITES = [
  'mutation($id: ID!, $body: String!) { addComment(input: {subjectId: $id, body: $body}) { commentEdge { node { url } } } }',
  'mutation($id: ID!, $body: String!) { addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $id, body: $body}) { comment { url state } } }',
]
// Exactly the two writes pr-watch may make, each spelled out.
export function isAllowedWrite(argv: string[], stdin: string | undefined): boolean {
  const want = ['gh', 'api', 'graphql', '--hostname', argv[4] ?? '', '--method', 'POST', '--input', '-']
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(argv[4] ?? '') || argv.length !== want.length || !want.every((w, i) => argv[i] === w)) return false
  let sent: { query?: unknown; variables?: Record<string, unknown> }
  try {
    sent = JSON.parse(stdin ?? '')
  } catch {
    return false
  }
  const keys = (v: object | undefined) => Object.keys(v ?? {}).sort().join()
  const isText = (v: unknown) => typeof v === 'string' && v !== ''
  return keys(sent) === 'query,variables' && WRITES.includes(sent.query as string)
    && keys(sent.variables) === 'body,id' && isText(sent.variables!.id) && isText(sent.variables!.body)
}

const REPO_URL = String.raw`https://[a-z0-9][a-z0-9.-]*/[\w-]+/[\w.-]+\.git`
const HELPER = String.raw`git -c credential\.helper= -c credential\.helper=!gh auth git-credential`
const GIT_FORMS = [
  `${HELPER} clone --depth 1 --single-branch --no-tags --no-recurse-submodules -c core\\.symlinks=false -c core\\.autocrlf=false -c core\\.longpaths=true --branch \\S+ -- ${REPO_URL} /\\S+/\\.pr-watch/jobs/[0-9a-f]{16}`,
  `${HELPER} push --porcelain -- ${REPO_URL} [0-9a-f]{40}:refs/heads/\\S+`,
  'git rev-parse HEAD', 'git ls-files -s -z', 'git --literal-pathspecs add -- .+', 'git commit -q -F -', 'git log -1 --format=%an%x00%ae%x00%cn%x00%ce',
  'git diff (--raw -z|-p) --text --no-color --no-renames --no-ext-diff --no-textconv --abbrev=40 [0-9a-f]{40} [0-9a-f]{40}',
  'git grep -n -I -F -e .+ --', 'git diff --cached --quiet', 'git reset -q --soft [0-9a-f]{40}',
].map((form) => new RegExp(`^${form}$`))
// Every git command pr-watch may run, each spelled out.
export const isAllowedGit = (argv: string[]): boolean => GIT_FORMS.some((form) => form.test(argv.join(' ')))

export const command = ($: Engine, args: string): Promise<string> =>
  $.command.run({
    command: 'pr-watch', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 160 },
  }).then((r) => ('text' in r ? String(r.text) : ''))

export const startSession = ($: Engine) => $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

export const PANE = {
  plugin: 'pr-watch',
  component: 'Pane',
  requestId: 'pr-watch',
  props: {
    title: 'PR watch', isFocused: false, bodyColumns: 100, placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 }, view: {},
  },
} as const
