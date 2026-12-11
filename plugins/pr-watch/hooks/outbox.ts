import { fingerprint } from './config'
import type { Kv, Run } from './deps'
import type { Post, PrRecord } from './types'
import { safeLine } from './view'

export const POST_PREFIX = 'post:'

const READ_TIMEOUT_MS = 30_000
const WRITE_TIMEOUT_MS = 60_000
const MAX_KEPT = 20
// Longer than a send and its check can take.
const SENDING_MS = 120_000
const THREADS_OFFERED = 2
const LOGIN_COLUMNS = 20
const PATH_COLUMNS = 24
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/
const COMMENT_URL = /^https:\/\/([A-Za-z0-9.-]+)\/[A-Za-z0-9._\/#-]{1,300}$/
const HOST = /^[a-z0-9][a-z0-9.-]*$/

const PLACES_QUERY =
  'query($owner: String!, $repo: String!, $n: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $n) { id reviewThreads(last: 50) { nodes { id isResolved path line comments(last: 1) { nodes { createdAt viewerDidAuthor author { login } } } } } } } }'
const CHECK_QUERY =
  'query($id: ID!) { node(id: $id) { ... on PullRequest { comments(last: 100) { nodes { body url viewerDidAuthor } } } ... on PullRequestReviewThread { comments(last: 100) { nodes { body url viewerDidAuthor } } } } }'
const ADD_COMMENT =
  'mutation($id: ID!, $body: String!) { addComment(input: {subjectId: $id, body: $body}) { commentEdge { node { url } } } }'
const ADD_THREAD_REPLY =
  'mutation($id: ID!, $body: String!) { addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $id, body: $body}) { comment { url state } } }'

export interface Place { subject: string; isThread: boolean; label: string }   // label is safe to show
export type Sent =
  | { kind: 'posted'; url: string | null; isPending: boolean }
  | { kind: 'refused'; why: string }
  | { kind: 'unknown' }
  | { kind: 'duplicate' }        // the same reply is being sent, or is unconfirmed
  | { kind: 'not-saved' }        // nothing was sent

type Json = Record<string, unknown>
type Out = { exitCode: number; stdout: string; stderr: string }

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const at = (v: unknown, ...path: string[]): unknown => path.reduce<unknown>((o, k) => (isObject(o) ? o[k] : undefined), v)
const nodesOf = (v: unknown): Json[] | null => (isObject(v) && Array.isArray(v.nodes) ? v.nodes.filter(isObject) : null)

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export const hex16 = (): string => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('')

async function ask(run: Run, argv: string[]): Promise<unknown> {
  try {
    return parseJson((await run(argv, { timeoutMs: READ_TIMEOUT_MS })).stdout)
  } catch {
    return undefined
  }
}

// Null when GitHub could not say.
export async function readPlaces(run: Run, rec: PrRecord): Promise<{ places: Place[]; more: number } | null> {
  const pr = at(await ask(run, [
    'gh', 'api', 'graphql', '--hostname', rec.host, '-f', 'query=' + PLACES_QUERY,
    '-f', 'owner=' + rec.owner, '-f', 'repo=' + rec.repo, '-F', 'n=' + String(rec.number),
  ]), 'data', 'repository', 'pullRequest')
  const id = at(pr, 'id')
  if (typeof id !== 'string' || id === '') return null
  const waiting: { subject: string; label: string; when: string }[] = []
  for (const thread of nodesOf(at(pr, 'reviewThreads')) ?? []) {
    const last = nodesOf(thread.comments)?.[0]
    if (typeof thread.id !== 'string' || thread.id === '' || thread.isResolved === true || !last || last.viewerDidAuthor === true) continue
    const login = at(last.author, 'login')
    const path = typeof thread.path === 'string' ? safeLine(thread.path.split('/').slice(-2).join('/'), PATH_COLUMNS) : ''
    const line = Number.isSafeInteger(thread.line) && (thread.line as number) > 0 ? `:${thread.line}` : ''
    const who = typeof login === 'string' && LOGIN.test(login) ? safeLine(login, LOGIN_COLUMNS) : 'someone'
    waiting.push({
      subject: thread.id, when: typeof last.createdAt === 'string' ? last.createdAt : '',
      label: `Reply to ${who} on ${path || 'a file'}${line}`,
    })
  }
  waiting.sort((a, b) => (a.when > b.when ? -1 : a.when < b.when ? 1 : 0))
  const offered = waiting.slice(0, THREADS_OFFERED).map(({ subject, label }, i, all) => ({
    subject, isThread: true, label: all.slice(0, i).some((p) => p.label === label) ? `${label} (older)` : label,
  }))
  return { places: [{ subject: id, isThread: false, label: 'The conversation' }, ...offered], more: waiting.length - offered.length }
}

export function newPost(rec: Pick<PrRecord, 'key' | 'host'>, place: Place, text: string, now: number): Post {
  return {
    version: 1, pr: rec.key, host: rec.host, subject: place.subject, isThread: place.isThread,
    text, marker: hex16(), at: now, isMissing: false,
  }
}

function asPost(v: unknown): Post | null {
  if (!isObject(v) || v.version !== 1) return null
  const strings = ['pr', 'host', 'subject', 'text', 'marker'].every((k) => typeof v[k] === 'string' && v[k] !== '')
  if (!strings || typeof v.isThread !== 'boolean' || typeof v.isMissing !== 'boolean' || typeof v.at !== 'number') return null
  return HOST.test(v.host as string) && /^[0-9a-f]{16}$/.test(v.marker as string) ? (v as unknown as Post) : null
}

// The same text to the same place has the same key, so it cannot be sent twice at once.
const keyOf = (p: Post): string => POST_PREFIX + fingerprint(p.subject, p.text) + fingerprint(p.text, p.subject)
const markerText = (p: Post): string => `<!-- pr-watch:${p.marker} -->`

// Rejects when the store does.
async function reserve(kv: Kv, p: Post): Promise<boolean> {
  const key = keyOf(p)
  if ((await kv.set(key, p, 0)).isSet) return true
  const held = await kv.getVersioned(key)
  if (asPost(held.value)?.isMissing !== true) return false
  return (await kv.set(key, p, held.version)).isSet
}

const REFUSALS: Record<string, string> = {
  FORBIDDEN: "GitHub doesn't allow it", INSUFFICIENT_SCOPES: "GitHub doesn't allow it",
  NOT_FOUND: "GitHub couldn't find it", UNPROCESSABLE: 'GitHub refused it', RATE_LIMITED: 'rate limited',
}

// Why GitHub certainly did not take the post, or null where it might have.
function refusal(out: Out, answer: unknown): string | null {
  const errors = at(answer, 'errors')
  if (Array.isArray(errors) && errors.length > 0) {
    const whys = errors.map((e) => {
      const type = at(e, 'type')
      return typeof type === 'string' && Object.hasOwn(REFUSALS, type) ? REFUSALS[type]! : null
    })
    return whys.includes(null) ? null : whys[0]!
  }
  if (out.exitCode === 0) return null
  if (/gh auth login/.test(out.stderr)) return "gh isn't logged in"
  const status = /\(HTTP (4\d\d)\)|^HTTP (4\d\d)\b/m.exec(out.stderr)
  switch (status?.[1] ?? status?.[2]) {
    case undefined: case '408': return null
    case '401': return "gh isn't logged in"
    case '403': return /rate limit/i.test(out.stderr) ? 'rate limited' : "GitHub doesn't allow it"
    case '404': return "GitHub couldn't find it"
    case '429': return 'rate limited'
    default: return 'GitHub refused it'
  }
}

function safeUrl(url: unknown, p: Post): string | null {
  const host = typeof url === 'string' ? COMMENT_URL.exec(url)?.[1] : undefined
  return host?.toLowerCase() === p.host ? (url as string) : null
}

async function write(run: Run, p: Post): Promise<Sent> {
  const body = JSON.stringify({
    query: p.isThread ? ADD_THREAD_REPLY : ADD_COMMENT,
    variables: { id: p.subject, body: `${p.text}\n\n${markerText(p)}` },
  })
  // ASCII alone, so no console code page can change the text on its way to gh.
  const stdin = body.replace(/[^\x00-\x7f]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
  let out: Out
  try {
    out = await run(['gh', 'api', 'graphql', '--hostname', p.host, '--method', 'POST', '--input', '-'], { stdin, timeoutMs: WRITE_TIMEOUT_MS })
  } catch {
    return { kind: 'unknown' }
  }
  const answer = parseJson(out.stdout)
  const made = p.isThread
    ? at(answer, 'data', 'addPullRequestReviewThreadReply', 'comment')
    : at(answer, 'data', 'addComment', 'commentEdge', 'node')
  if (isObject(made)) return { kind: 'posted', url: safeUrl(made.url, p), isPending: made.state === 'PENDING' }
  const why = refusal(out, answer)
  return why === null ? { kind: 'unknown' } : { kind: 'refused', why }
}

// Sends at most once: an intent whose outcome is unknown stays stored, and is never sent again from here.
export async function sendPost(kv: Kv, run: Run, p: Post): Promise<Sent> {
  try {
    if ((await kv.keys()).filter((k) => k.startsWith(POST_PREFIX)).length >= MAX_KEPT) return { kind: 'not-saved' }
    if (!(await reserve(kv, p))) return { kind: 'duplicate' }
  } catch {
    return { kind: 'not-saved' }
  }
  let sent = await write(run, p)
  if (sent.kind === 'unknown') {
    const looked = await checkPost(run, p)
    if (looked?.found) sent = { kind: 'posted', url: looked.url, isPending: false }
  }
  if (sent.kind !== 'unknown') {
    try {
      await kv.del(keyOf(p))
    } catch {
      // A later check finds the marker on GitHub and clears it.
    }
  }
  return sent
}

export async function listPosts(kv: Kv): Promise<{ key: string; version: number; post: Post }[]> {
  try {
    const found: { key: string; version: number; post: Post }[] = []
    for (const key of (await kv.keys()).filter((k) => k.startsWith(POST_PREFIX))) {
      const { value, version } = await kv.getVersioned(key)
      const post = asPost(value)
      if (post !== null) found.push({ key, version, post })
    }
    return found.sort((a, b) => a.post.at - b.post.at || (a.key < b.key ? -1 : 1))
  } catch {
    return []
  }
}

// Every stored reply but one on its way, readable or not. How many were removed.
export async function clearAllPosts(kv: Kv, now: number): Promise<number> {
  let removed = 0
  for (const key of (await kv.keys()).filter((k) => k.startsWith(POST_PREFIX))) {
    const { value, version } = await kv.getVersioned(key)
    const post = asPost(value)
    if (!(post !== null && isSending(post, now)) && await kv.del(key, version)) removed++
  }
  return removed
}

// A clock set back must not leave a reply looking on its way for hours.
export const isSending = (p: Post, now: number): boolean => now >= p.at && now - p.at < SENDING_MS

export async function countUnconfirmed(kv: Kv, now: number): Promise<number> {
  return (await listPosts(kv)).filter(({ post }) => !isSending(post, now)).length
}

// Null when GitHub could not say.
export async function checkPost(run: Run, p: Post): Promise<{ found: true; url: string | null } | { found: false } | null> {
  const answer = await ask(run, ['gh', 'api', 'graphql', '--hostname', p.host, '-f', 'query=' + CHECK_QUERY, '-f', 'id=' + p.subject])
  // Beside an error the list may be short, and a reply wrongly called missing gets sent twice.
  if (at(answer, 'errors') !== undefined) return null
  const comments = nodesOf(at(answer, 'data', 'node', 'comments'))
  if (comments === null) return null
  const mine = comments.find((c) => c.viewerDidAuthor === true && typeof c.body === 'string' && c.body.includes(markerText(p)))
  return mine ? { found: true, url: safeUrl(mine.url, p) } : { found: false }
}
