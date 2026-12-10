import { expect, test } from 'claude-code/testing'

import {
  authArgv, classifyGhError, loginArgv, orgsArgv, parsePrState, parseReviewers, parseSearch, partialDetail, prStateArgv, reviewersArgv, SEARCH_QUERY, searchArgv, teamMembersArgv, versionArgv,
} from '../hooks/github'
import { isReadOnlyGh, prNode, searchPage } from './support'

const HOST = 'ghe.example.test'
const parse = (nodes: object[], next: string | null = null, me = 'me') => parseSearch(HOST, me, searchPage(nodes, next))
const only = (nodes: object[], me = 'me') => parse(nodes, null, me)!.prs[0]!

const user = (login: string) => ({ login, __typename: 'User' })
const comment = (id: string, login: string, over: object = {}) => ({
  id,
  publishedAt: '2026-01-02T00:00:00Z',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-03T00:00:00Z',
  body: 'text',
  author: user(login),
  ...over,
})
const review = (id: string, login: string, state: string, body: string, over: object = {}) => ({
  id,
  state,
  body,
  submittedAt: '2026-01-04T00:00:00Z',
  comments: { totalCount: 0 },
  author: user(login),
  ...over,
})

test('plain argv builders', () => {
  expect(versionArgv()).toEqual(['gh', '--version'])
  expect(loginArgv(HOST)).toEqual(['gh', 'api', 'user', '--hostname', HOST, '--jq', '.login'])
  expect(orgsArgv(HOST)).toEqual(['gh', 'api', 'user/orgs', '--hostname', HOST, '--paginate', '--jq', '.[].login'])
  expect(authArgv(HOST)).toEqual(['gh', 'auth', 'status', '--hostname', HOST])
})

test('searchArgv keeps the login as one argument and uses -f', () => {
  const argv = searchArgv(HOST, 'alice', null)
  expect(argv.slice(0, 5)).toEqual(['gh', 'api', 'graphql', '--hostname', HOST])
  expect(argv).toContain('query=' + SEARCH_QUERY)
  expect(argv).toContain('q=is:pr is:open archived:false sort:created-asc author:alice')
  expect(argv.filter((a) => a === '-F')).toEqual([])
  expect(argv.some((a) => a.startsWith('after='))).toBe(false)
  const next = searchArgv(HOST, 'alice', 'Y3Vyc29yOjIw')
  expect(next.slice(-2)).toEqual(['-f', 'after=Y3Vyc29yOjIw'])
  expect(next.filter((a) => a === '-f').length).toBe(argv.filter((a) => a === '-f').length + 1)
})

test('the search query is a read, bounded and has no mutation', () => {
  expect(SEARCH_QUERY).not.toMatch(/mutation/i)
  expect(SEARCH_QUERY).toContain('first: 20')
  expect(SEARCH_QUERY).toContain('latestOpinionatedReviews(first: 20)')
  expect(SEARCH_QUERY).toContain('reviewThreads(last: 30)')
})

test('prStateArgv sends owner and repo as strings', () => {
  const argv = prStateArgv(HOST, 'acme', '2024', 7)
  expect(argv).toContain('owner=acme')
  expect(argv).toContain('repo=2024')
  expect(argv).toContain('n=7')
  expect(argv[argv.indexOf('n=7') - 1]).toBe('-F')
  expect(argv[argv.indexOf('repo=2024') - 1]).toBe('-f')
  expect(argv[argv.indexOf('owner=acme') - 1]).toBe('-f')
  expect(argv.slice(0, 5)).toEqual(['gh', 'api', 'graphql', '--hostname', HOST])
  const query = argv.find((a) => a.startsWith('query='))!
  expect(query).toContain('pullRequest(number: $n)')
  expect(query).not.toMatch(/mutation/i)
})

test('parseSearch maps a node to a snapshot', () => {
  const result = parse([prNode()], 'CUR', 'me')!
  expect(result.next).toBe('CUR')
  expect(result.issueCount).toBe(1)
  expect(result.errors).toEqual([])
  expect(result.prs).toEqual([
    {
      key: 'ghe.example.test/acme/api#7',
      host: HOST,
      owner: 'acme',
      repo: 'api',
      number: 7,
      url: 'https://github.com/acme/api/pull/7',
      title: 'Add a thing',
      isDraft: false,
      state: 'OPEN',
      headSha: 'abc123',
      headRef: 'feature',
      baseRef: 'main',
      mergeable: 'MERGEABLE',
      decision: null,
      checks: 'SUCCESS',
      comments: [],
      lastReviewAt: null,
      changesRequestedBy: null,
      requestedByMe: [],
      isTruncated: false,
      mergedByMe: false,
    },
  ])
})

test('parseSearch lower-cases the host in the key and keeps the title raw', () => {
  const r = parseSearch('GHE.Example.Test', 'me', searchPage([prNode({ title: '  <b>x</b>\u202e  ' })], null))!
  expect(r.prs[0]!.key).toBe('ghe.example.test/acme/api#7')
  expect(r.prs[0]!.title).toBe('  <b>x</b>\u202e  ')
})

test('maps ERROR to FAILURE and a missing rollup to NONE', () => {
  const checks = (rollup: string | null) => only([prNode({ rollup })]).checks
  expect(checks('SUCCESS')).toBe('SUCCESS')
  expect(checks('FAILURE')).toBe('FAILURE')
  expect(checks('ERROR')).toBe('FAILURE')
  expect(checks('PENDING')).toBe('PENDING')
  expect(checks('EXPECTED')).toBe('PENDING')
  expect(checks(null)).toBe('NONE')
  expect(checks('SOMETHING_NEW')).toBe('NONE')
})

test('treats an unknown mergeable as UNKNOWN', () => {
  expect(only([prNode({ mergeable: 'UNKNOWN' })]).mergeable).toBe('UNKNOWN')
  expect(only([prNode({ mergeable: 'CONFLICTING' })]).mergeable).toBe('CONFLICTING')
  expect(only([prNode({ mergeable: 'NEW_VALUE' })]).mergeable).toBe('UNKNOWN')
})

test('maps the review decision and leaves an unknown one null', () => {
  expect(only([prNode({ reviewDecision: 'APPROVED' })]).decision).toBe('APPROVED')
  expect(only([prNode({ reviewDecision: 'REVIEW_REQUIRED' })]).decision).toBe('REVIEW_REQUIRED')
  expect(only([prNode({ reviewDecision: 'OTHER' })]).decision).toBe(null)
})

test('parseSearch uses publishedAt, then submittedAt, then createdAt for at', () => {
  const pr = only([
    prNode({
      threads: [
        {
          id: 'T1',
          isResolved: false,
          comments: {
            totalCount: 2,
            nodes: [
              comment('C1', 'bob'),
              comment('C2', 'bob', { publishedAt: null, createdAt: '2026-02-01T00:00:00Z', updatedAt: '2026-02-02T00:00:00Z' }),
            ],
          },
        },
      ],
      reviews: [review('R1', 'carol', 'COMMENTED', 'looks odd', { submittedAt: '2026-03-01T00:00:00Z' })],
    }),
  ])
  const byId = Object.fromEntries(pr.comments.map((c) => [c.id, c]))
  expect(byId.C1!.at).toBe('2026-01-02T00:00:00Z')
  expect(byId.C1!.updatedAt).toBe('2026-01-03T00:00:00Z')
  expect(byId.C2!.at).toBe('2026-02-01T00:00:00Z')
  expect(byId.C2!.updatedAt).toBe('2026-02-02T00:00:00Z')
  expect(byId.R1!.at).toBe('2026-03-01T00:00:00Z')
})

test('thread comments carry the thread id and its resolved state', () => {
  const pr = only([
    prNode({
      threads: [
        { id: 'T1', isResolved: true, comments: { totalCount: 1, nodes: [comment('C1', 'bob')] } },
        { id: 'T2', isResolved: false, comments: { totalCount: 1, nodes: [comment('C2', 'Carol', { author: { login: 'Carol', __typename: 'Bot' } })] } },
      ],
      comments: [comment('IC1', 'bob')],
    }),
  ])
  const byId = Object.fromEntries(pr.comments.map((c) => [c.id, c]))
  expect([byId.C1!.threadId, byId.C1!.isResolved]).toEqual(['T1', true])
  expect([byId.C2!.threadId, byId.C2!.isResolved, byId.C2!.isBot, byId.C2!.author]).toEqual(['T2', false, true, 'Carol'])
  expect([byId.IC1!.threadId, byId.IC1!.isResolved, byId.IC1!.isBot, byId.IC1!.answersAuthors]).toEqual([null, false, false, []])
})

test('parseSearch includes review bodies of COMMENTED, CHANGES_REQUESTED and APPROVED reviews and skips empty ones', () => {
  const pr = only([
    prNode({
      reviews: [
        review('R1', 'bob', 'COMMENTED', 'note'),
        review('R2', 'bob', 'CHANGES_REQUESTED', 'fix this'),
        review('R3', 'bob', 'APPROVED', 'nice'),
        review('R4', 'bob', 'COMMENTED', ''),
        review('R5', 'bob', 'APPROVED', '   \n'),
        review('R6', 'bob', 'PENDING', 'draft'),
        review('R7', 'bob', 'DISMISSED', 'old'),
      ],
    }),
  ])
  expect(pr.comments.map((c) => c.id)).toEqual(['R1', 'R2', 'R3'])
  expect(pr.comments.every((c) => c.threadId === null && !c.isResolved && c.author === 'bob')).toBe(true)
})

test('parseSearch fills answersAuthors from my issue comments only', () => {
  const pr = only([
    prNode({
      comments: [
        comment('A', 'me', { body: '@alice thanks, and @Bob-2 too, @alice again' }),
        comment('B', 'me', { body: 'ok\n> quoted\nmore' }),
        comment('C', 'bob', { body: '@alice please look' }),
        comment('D', 'ME', { body: 'no mention' }),
        comment('E', 'Me', { body: '> q @alice' }),
      ],
      threads: [{ id: 'T', isResolved: false, comments: { totalCount: 1, nodes: [comment('TC', 'me', { body: '@alice' })] } }],
    }),
  ])
  const byId = Object.fromEntries(pr.comments.map((c) => [c.id, c.answersAuthors]))
  expect(byId.A).toEqual(['alice', 'bob-2'])
  expect(byId.B).toEqual([])
  expect(byId.C).toEqual([])
  expect(byId.D).toEqual([])
  expect(byId.E).toEqual([])
  expect(byId.TC).toEqual([])
  expect(JSON.stringify(pr)).not.toContain('thanks')
})

// What my newest comment answers, posted after `before` and ahead of `after`.
const answersOf = (mine: string, before: [string, string][], after: [string, string][] = [], reviews: object[] = []) => {
  const on = (day: number) => ({ publishedAt: `2026-01-${String(day).padStart(2, '0')}T00:00:00Z` })
  const pr = only([
    prNode({
      comments: [
        ...before.map(([login, body], i) => comment(`B${i}`, login, { body, ...on(i + 1) })),
        comment('MINE', 'me', { body: mine, ...on(20) }),
        ...after.map(([login, body], i) => comment(`A${i}`, login, { body, ...on(21 + i) })),
      ],
      reviews,
    }),
  ])
  return pr.comments.find((c) => c.id === 'MINE')!.answersAuthors
}
const BOB: [string, string] = ['Bob', 'Please rename this function.\n\nIt reads badly.']
const CAROL: [string, string] = ['carol', 'Why is the timeout 30 seconds?']

test('a quote answers only the person quoted', () => {
  expect(answersOf('> Why is the timeout 30 seconds?\n\nThe host is slow.', [BOB, CAROL])).toEqual(['carol'])
  expect(answersOf('> Please rename this function.\r\n> \r\n> It reads badly.\r\n\r\nDone.', [BOB, CAROL])).toEqual(['bob'])
})

test('two quotes answer both people, beside anyone mentioned', () => {
  const mine = '> Please rename this function.\n\nDone.\n\n> Why is the timeout 30 seconds?\n\nSlow host. @dave see above'
  expect(answersOf(mine, [BOB, CAROL])).toEqual(['dave', 'bob', 'carol'])
})

test('a quote of part of a comment, or with its formatting changed, finds its author', () => {
  expect(answersOf('>rename this function\nDone', [BOB, CAROL])).toEqual(['bob'])
  expect(answersOf('> * _Please_  rename **this** function', [['bob', '- *Please* rename __this__\n  function'], CAROL])).toEqual(['bob'])
  expect(answersOf('> Переименуйте функцию', [['bob', 'Переименуйте функцию!'], CAROL])).toEqual(['bob'])
})

test('a quote of a review body answers its author', () => {
  const reviews = [review('R1', 'erin', 'COMMENTED', 'Needs a test.')]
  expect(answersOf('> Needs a test.', [BOB], [], reviews)).toEqual(['erin'])
})

test('a quote that names no one person answers nobody', () => {
  // Nobody wrote it, two people did, only a later comment holds it, it has no words, or only part of a word matches.
  expect(answersOf('> something edited away', [BOB, CAROL])).toEqual([])
  expect(answersOf('> Looks good', [['bob', 'Looks good'], ['carol', 'Looks good']])).toEqual([])
  expect(answersOf('> Ship it', [BOB], [['carol', 'Ship it']])).toEqual([])
  expect(answersOf('> 👍', [['bob', '👍']])).toEqual([])
  expect(answersOf('> yes', [['bob', 'yesterday']])).toEqual([])
})

test('words quoted at second hand belong to whoever wrote them', () => {
  const quotesBob: [string, string] = ['carol', '> Please rename this function.\n\nI agree with Bob.']
  expect(answersOf('> Please rename this function.\n\nDone.', [BOB, quotesBob])).toEqual(['bob'])
  expect(answersOf('> > Please rename this function.\n>\n> I agree with Bob.\n\nDone.', [BOB, quotesBob])).toEqual(['carol'])
})

test('a mention inside a quote is not mine, and my own words quoted answer nobody', () => {
  expect(answersOf('> @dave look at this\n\nok', [['bob', '@dave look at this'], CAROL])).toEqual(['bob'])
  expect(answersOf('> I said so', [BOB, ['me', 'I said so']])).toEqual([])
})

test('the words a quote is matched against are not kept', () => {
  const pr = only([prNode({ comments: [comment('A', 'bob', { body: 'zebra crossing' }), comment('B', 'me', { body: '> zebra crossing' })] })])
  expect(pr.comments[1]!.answersAuthors).toEqual(['bob'])
  expect(JSON.stringify(pr)).not.toContain('zebra')
})

test('parseSearch takes changesRequestedBy from latestOpinionatedReviews', () => {
  const opinionated = [
    { id: 'RA', state: 'APPROVED', author: { login: 'carol' } },
    { id: 'RC', state: 'CHANGES_REQUESTED', author: { login: 'bob' } },
  ]
  expect(only([prNode({ reviewDecision: 'CHANGES_REQUESTED', opinionated })]).changesRequestedBy).toBe('RC')
  expect(only([prNode({ reviewDecision: 'APPROVED', opinionated })]).changesRequestedBy).toBe(null)
  expect(only([prNode({ reviewDecision: 'CHANGES_REQUESTED', opinionated: [opinionated[0]!] })]).changesRequestedBy).toBe(null)
})

test('lastReviewAt ignores my reviews and empty COMMENTED reviews', () => {
  const pr = only([
    prNode({
      reviews: [
        review('R1', 'bob', 'COMMENTED', 'note', { submittedAt: '2026-01-05T00:00:00Z' }),
        review('R2', 'bob', 'COMMENTED', '', { submittedAt: '2026-01-09T00:00:00Z' }),
        review('R3', 'ME', 'COMMENTED', 'mine', { submittedAt: '2026-01-10T00:00:00Z' }),
        review('R4', 'carol', 'COMMENTED', '', { submittedAt: '2026-01-07T00:00:00Z', comments: { totalCount: 2 } }),
        review('R5', 'carol', 'APPROVED', '', { submittedAt: '2026-01-08T00:00:00Z' }),
      ],
    }),
  ])
  expect(pr.lastReviewAt).toBe('2026-01-07T00:00:00Z')
  expect(only([prNode({ reviews: [review('R2', 'bob', 'COMMENTED', '')] })]).lastReviewAt).toBe(null)
})

test('a deleted user (author null) becomes the login ghost', () => {
  const pr = only([
    prNode({
      comments: [comment('G', 'x', { author: null })],
      reviews: [review('RG', 'x', 'COMMENTED', 'hi', { author: null })],
    }),
  ])
  const byId = Object.fromEntries(pr.comments.map((c) => [c.id, c]))
  expect([byId.G!.author, byId.G!.isBot]).toEqual(['ghost', false])
  expect(byId.RG!.author).toBe('ghost')
  expect(pr.lastReviewAt).toBe('2026-01-04T00:00:00Z')
})

test('keeps only review requests made by me', () => {
  const pr = only(
    [
      prNode({
        requests: [
          { actor: { login: 'Me' }, requestedReviewer: { login: 'Alice' } },
          { actor: { login: 'me' }, requestedReviewer: { login: 'alice' } },
          { actor: { login: 'me' }, requestedReviewer: { login: 'carol' } },
          { actor: { login: 'bob' }, requestedReviewer: { login: 'dave' } },
          { actor: { login: 'me' }, requestedReviewer: {} },
          { actor: null, requestedReviewer: { login: 'erin' } },
          {},
        ],
      }),
    ],
    'ME',
  )
  expect(pr.requestedByMe).toEqual(['alice', 'carol'])
})

test('flags truncation', () => {
  expect(only([prNode({ reviewsTotal: 21, reviews: [review('R1', 'bob', 'COMMENTED', 'x')] })]).isTruncated).toBe(true)
  expect(only([prNode({ threadsTotal: 31 })]).isTruncated).toBe(true)
  expect(only([prNode({ commentsTotal: 31 })]).isTruncated).toBe(true)
  const longThread = { id: 'T', isResolved: false, comments: { totalCount: 11, nodes: [comment('C', 'bob')] } }
  expect(only([prNode({ threads: [longThread] })]).isTruncated).toBe(true)
  expect(only([prNode()]).isTruncated).toBe(false)
})

test('keeps data beside errors and skips null nodes', () => {
  const stdout = JSON.stringify({
    data: { search: { issueCount: 3, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [null, prNode(), {}] } },
    errors: [{ type: 'FORBIDDEN', message: 'Resource protected by organization SAML enforcement `octo-org`' }, 'junk'],
  })
  const r = parseSearch(HOST, 'me', stdout)!
  expect(r.prs.map((p) => p.number)).toEqual([7])
  expect(r.errors).toEqual([{ type: 'FORBIDDEN', message: 'Resource protected by organization SAML enforcement `octo-org`' }])
  expect(r.issueCount).toBe(3)
})

test('rejects garbage without throwing', () => {
  expect(parseSearch(HOST, 'me', '<html>')).toBe(null)
  expect(parseSearch(HOST, 'me', '')).toBe(null)
  expect(parseSearch(HOST, 'me', '{}')).toBe(null)
  expect(parseSearch(HOST, 'me', '{"data":null}')).toBe(null)
  expect(parseSearch(HOST, 'me', '[]')).toBe(null)
  expect(parseSearch(HOST, 'me', '{"data":{"search":{"nodes":"x"}}}')).toBe(null)
  expect(parse([{ ...prNode(), number: 'x' }])).toBe(null)
  expect(parse([{ ...prNode(), repository: null }])).toBe(null)
  expect(parse([{ ...prNode(), reviews: 5 }])).toBe(null)
})

test('a final page has no cursor even if one is present', () => {
  expect(parseSearch(HOST, 'me', JSON.stringify({ data: { search: { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: 'X' }, nodes: [] } } }))!.next).toBe(null)
})

test('parsePrState reads the state or answers null', () => {
  const answer = (state: unknown) => JSON.stringify({ data: { repository: { pullRequest: { state } } } })
  expect(parsePrState(answer('MERGED'), 'me')).toBe('MERGED')
  expect(parsePrState(answer('CLOSED'), 'me')).toBe('CLOSED')
  expect(parsePrState(answer('OPEN'), 'me')).toBe('OPEN')
  expect(parsePrState(answer('DRAFT'), 'me')).toBe(null)
  expect(parsePrState(JSON.stringify({ data: { repository: { pullRequest: null } } }), 'me')).toBe(null)
  expect(parsePrState(JSON.stringify({ data: { repository: null } }), 'me')).toBe(null)
  expect(parsePrState('nope', 'me')).toBe(null)
})

test('parsePrState tells my own merge apart from anyone else\'s', () => {
  const merged = (mergedBy: unknown) => JSON.stringify({ data: { repository: { pullRequest: { state: 'MERGED', mergedBy } } } })
  expect(parsePrState(merged({ login: 'me_acme' }), 'me_acme')).toBe('MERGED_BY_ME')
  expect(parsePrState(merged({ login: 'Me_Acme' }), 'me_acme')).toBe('MERGED_BY_ME')
  expect(parsePrState(merged({ login: 'alice' }), 'me_acme')).toBe('MERGED')
  expect(parsePrState(merged(null), 'me_acme')).toBe('MERGED')
  expect(parsePrState(merged({ login: 42 }), 'me_acme')).toBe('MERGED')
  expect(parsePrState(merged({ login: 'me' }), 'me_acme')).toBe('MERGED')
})

test('parseSearch marks a PR merged by me, and only that one', () => {
  const pr = (o: object) => only([prNode(o)])
  expect(pr({ state: 'MERGED', mergedBy: 'ME' }).mergedByMe).toBe(true)
  expect(pr({ state: 'MERGED', mergedBy: 'alice' }).mergedByMe).toBe(false)
  expect(pr({ state: 'MERGED', mergedBy: null }).mergedByMe).toBe(false)
  expect(pr({ state: 'OPEN' }).mergedByMe).toBe(false)
  expect(SEARCH_QUERY).toContain('mergedBy { login }')
})

test('the lookup asks who merged the PR and is still a read', () => {
  const query = prStateArgv('github.com', 'acme', 'api', 7).find((a) => a.startsWith('query='))!
  expect(query).toContain('mergedBy { login }')
  expect(query).not.toMatch(/mutation/i)
})

test('mentions keep an underscore in a login', () => {
  const pr = only([prNode({ comments: [comment('A', 'me', { body: '@jane_acme done, _@bob_ too' })] })])
  expect(pr.comments[0]!.answersAuthors).toEqual(['jane_acme', 'bob'])
})

test('classifyGhError names each kind', () => {
  const ok = parse([prNode()])
  const bad = null
  expect(classifyGhError(1, 'To get started with GitHub CLI, please run:  gh auth login', bad)).toBe('auth')
  expect(classifyGhError(1, 'gh: Bad credentials (HTTP 401)', bad)).toBe('auth')
  expect(classifyGhError(1, 'gh: API rate limit exceeded (HTTP 403)', bad)).toBe('rate-limit')
  expect(classifyGhError(1, 'gh: HTTP 429', bad)).toBe('rate-limit')
  expect(classifyGhError(1, 'You have exceeded a secondary rate limit', bad)).toBe('rate-limit')
  expect(classifyGhError(1, 'Resource protected by organization SAML enforcement', bad)).toBe('partial')
  expect(classifyGhError(1, 'SSO authorization required', bad)).toBe('partial')
  expect(classifyGhError(0, '', bad)).toBe('bad-answer')
  expect(classifyGhError(1, 'dial tcp: lookup api.github.com: no such host', ok)).toBe('network')
  expect(classifyGhError(1, '', ok)).toBe('network')
  expect(classifyGhError(1, 'connection reset by peer', bad)).toBe('network')
  expect(classifyGhError(1, 'dial tcp: lookup api.github.com: no such host', bad)).toBe('network')
  expect(classifyGhError(1, 'the account is associated with an association', bad)).toBe('network')
  expect(classifyGhError(0, 'unexpected output', bad)).toBe('bad-answer')
  expect(classifyGhError(1, 'reauthentication needed', bad)).toBe('network')
  expect(classifyGhError(1, 'SSO required', bad)).toBe('partial')
})

// The shape github.com answered for a misspelt field: exit 1, errors JSON on stdout, no data.
const REFUSED_QUERY = JSON.stringify({
  errors: [{
    path: ['query', 'viewer', 'loginn'],
    extensions: { code: 'undefinedField', typeName: 'User', fieldName: 'loginn' },
    locations: [{ line: 1, column: 18 }],
    message: "Field 'loginn' doesn't exist on type 'User'",
  }],
})

test('classifyGhError calls a query GitHub refused a bad answer, not a network failure', () => {
  expect(classifyGhError(1, "gh: Field 'loginn' doesn't exist on type 'User'", null, REFUSED_QUERY)).toBe('bad-answer')
  expect(classifyGhError(1, 'gh: something', null, JSON.stringify({ data: null, errors: [{ message: 'x' }] }))).toBe('bad-answer')
  expect(classifyGhError(1, 'gh: something', null, JSON.stringify({ errors: [{ type: 'RATE_LIMITED', message: 'x' }] }))).toBe('rate-limit')
  // Wording in stderr still decides first.
  expect(classifyGhError(1, 'gh: API rate limit exceeded (HTTP 403)', null, REFUSED_QUERY)).toBe('rate-limit')
  // No errors JSON on stdout keeps the old answers.
  expect(classifyGhError(1, 'connection reset by peer', null, '')).toBe('network')
  expect(classifyGhError(1, 'connection reset by peer', null, '{"errors":[]}')).toBe('network')
  expect(classifyGhError(1, 'connection reset by peer', null, '<html>')).toBe('network')
})

test('classifyGhError is partial from parsed errors with no SSO wording in stderr', () => {
  const stdout = JSON.stringify({
    data: { search: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } },
    errors: [{ type: 'FORBIDDEN', message: 'Although you appear to have the correct authorization credentials, the `acme` organization has restricted access' }],
  })
  const parsed = parseSearch(HOST, 'me', stdout)
  expect(classifyGhError(1, 'gh: HTTP 403', parsed)).toBe('partial')
  expect(classifyGhError(0, '', parsed)).toBe('partial')
  expect(classifyGhError(1, 'gh auth login', parsed)).toBe('partial')
  expect(partialDetail(parsed)).toBe('acme')
})

test('partialDetail lists valid org logins or says some orgs', () => {
  const withErrors = (messages: string[]) =>
    parseSearch(HOST, 'me', JSON.stringify({ data: { search: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } }, errors: messages.map((message) => ({ type: 'X', message })) }))
  expect(partialDetail(withErrors(['org `acme` blocked', "org 'octo-org' blocked", 'org `acme` again']))).toBe('acme, octo-org')
  expect(partialDetail(withErrors(['no names here']))).toBe('some orgs')
  expect(partialDetail(withErrors(['bad `a b` and `x;y` and `' + 'a'.repeat(40) + '`']))).toBe('some orgs')
  expect(partialDetail(null)).toBe('some orgs')
})

const reviewersJson = (requests: unknown[], events: unknown[], extra: object = {}) => JSON.stringify({
  data: { repository: { pullRequest: { reviewRequests: { nodes: requests }, timelineItems: { nodes: events } } } }, ...extra,
})
const teamNode = (org: string, slug: string) => ({ slug, organization: { login: org } })

test('reviewersArgv is a read-only query', () => {
  const argv = reviewersArgv('github.com', 'acme', '2024', 7)
  expect(isReadOnlyGh(argv)).toBe(true)
  expect(argv.slice(-6)).toEqual(['-f', 'owner=acme', '-f', 'repo=2024', '-F', 'n=7'])
})

test('parseReviewers takes code owners, and requests made by me', () => {
  expect(parseReviewers(reviewersJson([
    { asCodeOwner: true, requestedReviewer: { login: 'Alice' } },
    { asCodeOwner: false, requestedReviewer: { login: 'bob' } },
    { asCodeOwner: true, requestedReviewer: teamNode('octo-org', 'core') },
    { asCodeOwner: true, requestedReviewer: { login: 'me' } },
  ], [
    { actor: { login: 'Me' }, requestedReviewer: { login: 'Carol' } },
    { actor: { login: 'dave' }, requestedReviewer: { login: 'erin' } },
    { actor: { login: 'me' }, requestedReviewer: teamNode('octo-org', 'web') },
    { actor: { login: 'me' }, requestedReviewer: teamNode('octo-org', 'core') },
  ]), 'me')).toEqual({ logins: ['alice', 'carol'], teams: [{ org: 'octo-org', slug: 'core' }, { org: 'octo-org', slug: 'web' }] })
})

test('parseReviewers reads partial data beside errors', () => {
  expect(parseReviewers(reviewersJson([
    { asCodeOwner: true, requestedReviewer: null }, null, { asCodeOwner: true, requestedReviewer: {} },
    { asCodeOwner: true, requestedReviewer: { login: 'alice' } },
  ], [], { errors: [{ type: 'INSUFFICIENT_SCOPES' }] }), 'me')).toEqual({ logins: ['alice'], teams: [] })
  for (const bad of ['', 'x', '{}', '{"data":null}', '{"data":{"repository":{"pullRequest":null}}}']) {
    expect(parseReviewers(bad, 'me')).toBe(null)
  }
  expect(parseReviewers('{"data":{"repository":{"pullRequest":{"reviewRequests":null}}}}', 'me')).toEqual({ logins: [], teams: [] })
})

test('a team name outside the pattern gives no call', () => {
  for (const name of ['a/b', '..', '.', 'x?y', 'x#y', '-x', 'é', 'a b', '', 'a%2fb', 'a\nb', 'x'.repeat(101)]) {
    expect(teamMembersArgv('github.com', { org: name, slug: 'core' }, 10)).toBe(null)
    expect(teamMembersArgv('github.com', { org: 'octo-org', slug: name }, 10)).toBe(null)
  }
})

test('teamMembersArgv asks for one more than the limit', () => {
  const argv = teamMembersArgv('github.com', { org: 'octo-org', slug: 'core' }, 10)!
  expect(argv).toEqual(['gh', 'api', 'orgs/octo-org/teams/core/members?per_page=11', '--hostname', 'github.com', '--jq', '.[].login'])
  expect(isReadOnlyGh(argv)).toBe(true)
})
