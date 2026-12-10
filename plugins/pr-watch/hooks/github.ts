import type { Checks, CommentRef, Decision, HostErrorKind, Mergeable, PrSnapshot, PrState } from './types'

// Sizes are chosen so a full page of 20 PRs stays inside GitHub's query limits
// and the fingerprints kept per PR stay bounded.
export const SEARCH_QUERY = `query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 20, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        number url title isDraft state headRefName headRefOid baseRefName mergeable reviewDecision mergedBy { login }
        repository { name owner { login } }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
        reviews(last: 20) { totalCount nodes { id state submittedAt body comments { totalCount } author { login __typename } } }
        latestOpinionatedReviews(first: 20) { nodes { id state author { login } } }
        reviewThreads(last: 30) { totalCount nodes { id isResolved comments(last: 10) { totalCount nodes { id publishedAt createdAt updatedAt author { login __typename } } } } }
        comments(last: 30) { totalCount nodes { id publishedAt createdAt updatedAt body author { login __typename } } }
        timelineItems(itemTypes: [REVIEW_REQUESTED_EVENT], last: 30) { nodes { ... on ReviewRequestedEvent { actor { login } requestedReviewer { ... on User { login } } } } }
      }
    }
  }
}`

const PR_STATE_QUERY =
  'query($owner: String!, $repo: String!, $n: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $n) { state mergedBy { login } } } }'

// Apart from the search, so a server that lacks a field or a scope here cannot break polling.
const REVIEWERS_QUERY = `query($owner: String!, $repo: String!, $n: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $n) {
  reviewRequests(first: 50) { nodes { asCodeOwner requestedReviewer { ... on User { login } ... on Team { slug organization { login } } } } }
  timelineItems(itemTypes: [REVIEW_REQUESTED_EVENT], last: 100) { nodes { ... on ReviewRequestedEvent { actor { login } requestedReviewer { ... on User { login } ... on Team { slug organization { login } } } } } }
} } }`

// A merge the person made themselves needs no telling.
export type Lookup = PrState | 'MERGED_BY_ME'

export const versionArgv = (): string[] => ['gh', '--version']
export const loginArgv = (host: string): string[] => ['gh', 'api', 'user', '--hostname', host, '--jq', '.login']
export const orgsArgv = (host: string): string[] => ['gh', 'api', 'user/orgs', '--hostname', host, '--paginate', '--jq', '.[].login']
export const authArgv = (host: string): string[] => ['gh', 'auth', 'status', '--hostname', host]

// The sort is fixed so cursors stay stable between pages; the watcher de-duplicates by key.
export function searchArgv(host: string, login: string, after: string | null): string[] {
  const argv = [
    'gh', 'api', 'graphql', '--hostname', host,
    '-f', 'query=' + SEARCH_QUERY,
    '-f', 'q=is:pr is:open archived:false sort:created-asc author:' + login,
  ]
  if (after !== null) argv.push('-f', 'after=' + after)
  return argv
}

// owner and repo go with -f: a repository named 2024 must stay a string.
export function prStateArgv(host: string, owner: string, repo: string, n: number): string[] {
  return ['gh', 'api', 'graphql', '--hostname', host, '-f', 'query=' + PR_STATE_QUERY, '-f', 'owner=' + owner, '-f', 'repo=' + repo, '-F', 'n=' + String(n)]
}

export interface Team { org: string; slug: string }
export interface Reviewers { logins: string[]; teams: Team[] }   // logins lower-case

export function reviewersArgv(host: string, owner: string, repo: string, n: number): string[] {
  return ['gh', 'api', 'graphql', '--hostname', host, '-f', 'query=' + REVIEWERS_QUERY, '-f', 'owner=' + owner, '-f', 'repo=' + repo, '-F', 'n=' + String(n)]
}

// Both names go into a URL path, so anything outside this spelling gives no call.
const TEAM_PART = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/
// One more than the limit is asked for, which tells a larger team apart.
export function teamMembersArgv(host: string, t: Team, limit: number): string[] | null {
  if (!TEAM_PART.test(t.org) || !TEAM_PART.test(t.slug)) return null
  return ['gh', 'api', `orgs/${t.org}/teams/${t.slug}/members?per_page=${limit + 1}`, '--hostname', host, '--jq', '.[].login']
}

type Json = Record<string, unknown>
export interface SearchResult {
  prs: PrSnapshot[]
  next: string | null
  issueCount: number
  errors: { type: string; message: string }[]
}

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const sameLogin = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

function parseJson(stdout: string): unknown {
  try {
    return JSON.parse(stdout)
  } catch {
    return undefined
  }
}

class BadNode extends Error {}
function need<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new BadNode()
  return v
}

function connection(v: unknown): { total: number; nodes: Json[] } {
  if (!isObject(v) || !Array.isArray(v.nodes)) throw new BadNode()
  const nodes = v.nodes.filter(isObject)
  const total = typeof v.totalCount === 'number' ? v.totalCount : nodes.length
  return { total, nodes }
}

function who(author: unknown): { login: string; isBot: boolean } {
  if (!isObject(author)) return { login: 'ghost', isBot: false }
  const login = str(author.login)
  return login ? { login, isBot: author.__typename === 'Bot' } : { login: 'ghost', isBot: false }
}

const QUOTED = /^[ \t]*>[ \t]?/

// The quoted blocks of a comment, and the rest of it: the words its author wrote.
function splitQuotes(body: string): { own: string; quotes: string[] } {
  const own: string[] = []
  const quotes: string[][] = []
  let inQuote = false
  for (const line of body.split(/\r\n|\r|\n/)) {
    const quoted = QUOTED.test(line)
    if (!quoted) own.push(line)
    else if (inQuote) quotes[quotes.length - 1]!.push(line.replace(QUOTED, ''))
    else quotes.push([line.replace(QUOTED, '')])
    inQuote = quoted
  }
  return { own: own.join('\n'), quotes: quotes.map((q) => q.join('\n')) }
}

// GitHub rewrites a selection's markdown when it quotes it, so only the words are compared.
const wordsOf = (text: string): string => (text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).join(' ')

interface Said { author: string; at: string; words: string }

// Null unless exactly one person's earlier comment holds the quote: a wrong guess would hide feedback.
function quotedAuthor(quote: string, before: string, said: Said[]): string | null {
  const words = wordsOf(splitQuotes(quote).own)
  if (words === '') return null
  const authors = new Set(said.filter((c) => c.at <= before && ` ${c.words} `.includes(` ${words} `)).map((c) => c.author.toLowerCase()))
  return authors.size === 1 ? [...authors][0]! : null
}

function answers(body: string, at: string, said: Said[]): string[] {
  const { own, quotes } = splitQuotes(body)
  const quoted = quotes.map((q) => quotedAuthor(q, at, said)).filter((a): a is string => a !== null)
  return [...new Set([...mentions(own), ...quoted])]
}

function mentions(body: string): string[] {
  const found = new Set<string>()
  // A login never ends in `_` or `-`, so markdown around a mention (`_@bob_`) is not part of it.
  for (const m of body.matchAll(/(?<![A-Za-z0-9])@([A-Za-z0-9_-]+)/g)) found.add(m[1]!.replace(/[_-]+$/, '').toLowerCase())
  return [...found]
}

const CHECKS: Record<string, Checks> = { SUCCESS: 'SUCCESS', FAILURE: 'FAILURE', ERROR: 'FAILURE', PENDING: 'PENDING', EXPECTED: 'PENDING' }
const DECISIONS: Decision[] = ['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED']
const REVIEW_BODY_STATES = ['COMMENTED', 'CHANGES_REQUESTED', 'APPROVED']

function rollupOf(node: Json): Checks {
  const commits = connection(node.commits).nodes
  const commit = isObject(commits[0]?.commit) ? commits[0].commit : null
  const rollup = commit && isObject(commit.statusCheckRollup) ? str(commit.statusCheckRollup.state) : null
  return (rollup && CHECKS[rollup]) || 'NONE'
}

function parseNode(host: string, me: string, node: Json): PrSnapshot {
  const number = node.number
  if (typeof number !== 'number' || !Number.isInteger(number)) throw new BadNode()
  const repository = node.repository
  if (!isObject(repository) || !isObject(repository.owner)) throw new BadNode()
  const owner = need(str(repository.owner.login))
  const repo = need(str(repository.name))
  const state = node.state
  if (state !== 'OPEN' && state !== 'CLOSED' && state !== 'MERGED') throw new BadNode()

  let isTruncated = false
  const note = (c: { total: number; nodes: unknown[] }) => {
    if (c.total > c.nodes.length) isTruncated = true
  }
  const comments: CommentRef[] = []
  const said: Said[] = []
  const mine: { ref: CommentRef; body: string }[] = []

  const threads = connection(node.reviewThreads)
  note(threads)
  for (const thread of threads.nodes) {
    const threadId = need(str(thread.id))
    const inThread = connection(thread.comments)
    note(inThread)
    for (const c of inThread.nodes) {
      const at = str(c.publishedAt) ?? need(str(c.createdAt))
      const author = who(c.author)
      comments.push({ id: need(str(c.id)), isBot: author.isBot, author: author.login, at, updatedAt: str(c.updatedAt) ?? at, threadId, isResolved: thread.isResolved === true, answersAuthors: [] })
    }
  }

  const issueComments = connection(node.comments)
  note(issueComments)
  for (const c of issueComments.nodes) {
    const at = str(c.publishedAt) ?? need(str(c.createdAt))
    const author = who(c.author)
    const body = str(c.body) ?? ''
    const ref: CommentRef = { id: need(str(c.id)), isBot: author.isBot, author: author.login, at, updatedAt: str(c.updatedAt) ?? at, threadId: null, isResolved: false, answersAuthors: [] }
    comments.push(ref)
    if (sameLogin(author.login, me)) mine.push({ ref, body })
    else said.push({ author: author.login, at, words: wordsOf(splitQuotes(body).own) })
  }

  const reviews = connection(node.reviews)
  note(reviews)
  let lastReviewAt: string | null = null
  for (const r of reviews.nodes) {
    const author = who(r.author)
    const body = str(r.body) ?? ''
    const submittedAt = str(r.submittedAt)
    const rState = str(r.state) ?? ''
    if (submittedAt && REVIEW_BODY_STATES.includes(rState) && body.trim() !== '') {
      comments.push({ id: need(str(r.id)), isBot: author.isBot, author: author.login, at: submittedAt, updatedAt: submittedAt, threadId: null, isResolved: false, answersAuthors: [] })
      if (!sameLogin(author.login, me)) said.push({ author: author.login, at: submittedAt, words: wordsOf(splitQuotes(body).own) })
    }
    const hasContent = body.trim() !== '' || (isObject(r.comments) && typeof r.comments.totalCount === 'number' && r.comments.totalCount > 0)
    if (submittedAt && hasContent && !sameLogin(author.login, me) && (lastReviewAt === null || submittedAt > lastReviewAt)) lastReviewAt = submittedAt
  }

  for (const { ref, body } of mine) ref.answersAuthors = answers(body, ref.at, said)

  const decision = DECISIONS.find((d) => d === node.reviewDecision) ?? null
  let changesRequestedBy: string | null = null
  if (decision === 'CHANGES_REQUESTED') {
    const opinion = connection(node.latestOpinionatedReviews).nodes.find((r) => r.state === 'CHANGES_REQUESTED')
    changesRequestedBy = opinion ? str(opinion.id) : null
  }

  const requestedByMe: string[] = []
  for (const e of connection(node.timelineItems).nodes) {
    const actor = isObject(e.actor) ? str(e.actor.login) : null
    const reviewer = isObject(e.requestedReviewer) ? str(e.requestedReviewer.login) : null
    if (actor && reviewer && sameLogin(actor, me) && !requestedByMe.includes(reviewer.toLowerCase())) requestedByMe.push(reviewer.toLowerCase())
  }

  const lowerHost = host.toLowerCase()
  return {
    key: `${lowerHost}/${owner}/${repo}#${number}`,
    host: lowerHost, owner, repo, number,
    url: need(str(node.url)), title: need(str(node.title)),
    isDraft: node.isDraft === true, state: state as PrState,
    headSha: need(str(node.headRefOid)), headRef: str(node.headRefName) ?? '', baseRef: str(node.baseRefName) ?? '',
    mergeable: (node.mergeable === 'MERGEABLE' || node.mergeable === 'CONFLICTING' ? node.mergeable : 'UNKNOWN') as Mergeable,
    decision, checks: rollupOf(node),
    comments, lastReviewAt, changesRequestedBy, requestedByMe, isTruncated,
    mergedByMe: state === 'MERGED' && isObject(node.mergedBy) && sameLogin(str(node.mergedBy.login) ?? '', me),
  }
}

// null: stdout is not a usable answer. GraphQL errors beside non-null data are returned with the data.
export function parseSearch(host: string, me: string, stdout: string): SearchResult | null {
  const root = parseJson(stdout)
  if (!isObject(root) || !isObject(root.data) || !isObject(root.data.search)) return null
  const search = root.data.search
  if (!Array.isArray(search.nodes)) return null
  const info = isObject(search.pageInfo) ? search.pageInfo : {}
  const cursor = str(info.endCursor)
  try {
    const prs = search.nodes.filter(isObject).filter((n) => Object.keys(n).length > 0).map((n) => parseNode(host, me, n))
    const errors = (Array.isArray(root.errors) ? root.errors : [])
      .filter(isObject)
      .map((e) => ({ type: str(e.type) ?? '', message: str(e.message) ?? '' }))
    return {
      prs,
      next: info.hasNextPage === true && cursor ? cursor : null,
      issueCount: typeof search.issueCount === 'number' ? search.issueCount : prs.length,
      errors,
    }
  } catch (error) {
    if (error instanceof BadNode) return null
    throw error
  }
}

export function parsePrState(stdout: string, me: string): Lookup | null {
  const root = parseJson(stdout)
  if (!isObject(root) || !isObject(root.data) || !isObject(root.data.repository) || !isObject(root.data.repository.pullRequest)) return null
  const pr = root.data.repository.pullRequest
  const state = pr.state
  if (state === 'MERGED') {
    const by = isObject(pr.mergedBy) ? str(pr.mergedBy.login) : null
    return by !== null && sameLogin(by, me) ? 'MERGED_BY_ME' : 'MERGED'
  }
  return state === 'OPEN' || state === 'CLOSED' ? state : null
}

// Whom the PR's reviews were asked of by me, or by GitHub because of CODEOWNERS on the base
// branch. Null when the PR is not in the answer; parts GitHub withheld are skipped.
export function parseReviewers(stdout: string, me: string): Reviewers | null {
  const root = parseJson(stdout)
  if (!isObject(root) || !isObject(root.data) || !isObject(root.data.repository) || !isObject(root.data.repository.pullRequest)) return null
  const pr = root.data.repository.pullRequest
  const nodes = (v: unknown): Json[] => (isObject(v) && Array.isArray(v.nodes) ? v.nodes.filter(isObject) : [])
  const mine = (actor: unknown) => isObject(actor) && sameLogin(str(actor.login) ?? '', me)
  const asked = [
    ...nodes(pr.reviewRequests).filter((r) => r.asCodeOwner === true),
    ...nodes(pr.timelineItems).filter((e) => mine(e.actor)),
  ]
  const logins = new Set<string>()
  const teams = new Map<string, Team>()
  for (const { requestedReviewer: r } of asked) {
    if (!isObject(r)) continue
    const login = str(r.login)
    const slug = str(r.slug)
    const org = isObject(r.organization) ? str(r.organization.login) : null
    if (login !== null && !sameLogin(login, me)) logins.add(login.toLowerCase())
    else if (slug !== null && org !== null) teams.set(`${org}/${slug}`.toLowerCase(), { org, slug })
  }
  return { logins: [...logins], teams: [...teams.values()] }
}

// GraphQL errors with no data: GitHub was reached and refused the query, e.g. a field an
// older Enterprise server lacks. Null when stdout is not that.
function refusedQuery(stdout: string): Json[] | null {
  const root = parseJson(stdout)
  if (!isObject(root) || !Array.isArray(root.errors) || root.errors.length === 0 || isObject(root.data)) return null
  return root.errors.filter(isObject)
}

export function classifyGhError(exitCode: number, stderr: string, parsed: SearchResult | null, stdout = ''): HostErrorKind {
  if (parsed && parsed.errors.length > 0) return 'partial'
  if (/\b(SAML|SSO)\b/i.test(stderr)) return 'partial'
  if (/gh auth login|\bHTTP 401\b|\bauthentication\b/i.test(stderr)) return 'auth'
  if (/\brate limit|\bHTTP 429\b|\bsecondary rate/i.test(stderr)) return 'rate-limit'
  const refused = refusedQuery(stdout)
  if (refused?.some((e) => e.type === 'RATE_LIMITED')) return 'rate-limit'
  if (refused !== null) return 'bad-answer'
  if (exitCode === 0 && parsed === null) return 'bad-answer'
  return 'network'
}

// Only quoted tokens shaped like an org login are kept, so no GitHub text reaches the state.
export function partialDetail(parsed: SearchResult | null): string {
  const logins: string[] = []
  for (const e of parsed?.errors ?? []) {
    for (const m of e.message.matchAll(/[`'"]([^`'"]*)[`'"]/g)) {
      const name = m[1]!
      if (/^[A-Za-z0-9-]{1,39}$/.test(name) && !logins.includes(name)) logins.push(name)
    }
  }
  return logins.length > 0 ? logins.join(', ') : 'some orgs'
}
