import { expect, test } from 'claude-code/testing'

import { fingerprint, parseConfig } from '../hooks/config'
import type { Config } from '../hooks/config'
import { answered, applyDismiss, emptyState, isTrusted, itemId, nextState, prune } from '../hooks/items'
import type { CommentRef, Item, PrSnapshot, PrState, WatchState } from '../hooks/types'
import { comment, DAY, iso, MIN, snapshot, T0 } from './support'

// The test runner has a console; the hooks-module typings do not declare one.
declare const console: { log(...parts: unknown[]): void }

const HOST = 'github.com'
const KEY = 'github.com/acme/api#7'
const cfg: Config = { ...parseConfig({}), quietMinutes: 10 }

type PollOpts = { now?: number; missing?: Record<string, PrState | 'MERGED_BY_ME' | null>; config?: Config; host?: string; learned?: Record<string, string[]> }
const poll = (prev: WatchState, prs: PrSnapshot[], o: PollOpts = {}) =>
  nextState(prev, o.host ?? HOST, 'me', prs, o.missing ?? {}, o.config ?? cfg, o.now ?? T0, o.learned)

// The host has started and the PR is known, with no comments yet.
const primed = (over: Partial<PrSnapshot> = {}): WatchState => {
  const s = poll(emptyState(), [snapshot({ ...over, comments: [] })], { now: T0 - 60 * MIN }).state
  return { ...s, prs: Object.fromEntries(Object.entries(s.prs).map(([k, r]) => [k, { ...r, readAt: T0 - MIN }])) }
}

const itemsOf = (s: WatchState, kind?: string): Item[] => s.items.filter((i) => kind === undefined || i.kind === kind)
const fp = (c: CommentRef) => fingerprint(c.id, c.updatedAt)
const seenHas = (s: WatchState, c: CommentRef, key = KEY) => {
  const seen = s.prs[key]!.seen
  for (let i = 0; i < seen.length; i += 8) if (seen.slice(i, i + 8) === fp(c)) return true
  return false
}
const trusted = { requestedByMe: ['alice'] }
const REASON = /^[\w .,:#()\/@-]*$/

function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null) {
    for (const x of Object.values(v)) deepFreeze(x)
    Object.freeze(v)
  }
  return v
}

test('itemId joins kind, PR key and anchor', () => {
  expect(itemId('conflict', KEY, 'abc')).toBe('conflict:github.com/acme/api#7:abc')
})

test('isTrusted takes requested reviewers and trustedReviewers, case-insensitively', () => {
  expect(isTrusted(['alice'], 'Alice', cfg)).toBe(true)
  expect(isTrusted(['alice'], 'bob', cfg)).toBe(false)
  expect(isTrusted(['alice'], 'BOB', { ...cfg, trustedReviewers: ['Bob'] })).toBe(true)
})

test('a PR seen for the first time lists its unanswered comments as pending-at-start', () => {
  const comments = [
    comment('c1', 'alice', 100, { threadId: 't1' }),
    comment('c2', 'me', 90, { threadId: 't1' }),
    comment('c3', 'bob', 60),
    comment('c4', 'carol', 50),
    comment('c5', 'ci-bot', 40, { isBot: true }),
    comment('c6', 'alice', 30, { threadId: 't2' }),
  ]
  const snap = snapshot({ comments, requestedByMe: ['alice'], mergeable: 'CONFLICTING' })
  const { state, raised } = poll(emptyState(), [snap])
  expect(state.started[HOST]).toBe(true)
  const pending = itemsOf(state, 'pending-at-start')
  expect(pending.length).toBe(1)
  expect(pending[0]!.commentIds).toEqual(['c3', 'c4', 'c6'])
  expect(pending[0]!.anchor).toBe('c6')
  expect(pending[0]!.reason).toBe('3 comments from alice, bob, carol')
  expect(itemsOf(state, 'feedback')).toEqual([])
  expect(itemsOf(state, 'untrusted-comment')).toEqual([])
  expect(itemsOf(state, 'conflict').length).toBe(1)
  for (const c of [comments[0]!, comments[2]!, comments[3]!, comments[5]!]) expect(seenHas(state, c)).toBe(true)
  expect(seenHas(state, comments[1]!)).toBe(false)
  expect(seenHas(state, comments[4]!)).toBe(false)
  expect(raised.map((i) => i.kind).sort()).toEqual(['conflict', 'pending-at-start'])

  // A PR new to a host that has already started gets the same treatment.
  const other = snapshot({ number: 8, comments: [comment('d1', 'bob', 20)] })
  const later = poll(state, [snap, other], { now: T0 + MIN })
  expect(itemsOf(later.state, 'pending-at-start').map((i) => i.pr)).toEqual([KEY, 'github.com/acme/api#8'])
  expect(later.raised.map((i) => i.pr)).toEqual(['github.com/acme/api#8'])
})

test('a new comment is one whose fingerprint was not seen', () => {
  const s1 = poll(primed(), [snapshot({ comments: [comment('c1', 'bob', 20)] })]).state
  expect(itemsOf(s1, 'untrusted-comment')[0]!.commentIds).toEqual(['c1'])
  const s2 = poll(s1, [snapshot({ comments: [comment('c1', 'bob', 20), comment('c2', 'bob', 5)] })], { now: T0 + MIN })
  expect(s2.raised.map((i) => i.commentIds)).toEqual([['c1', 'c2']])
})

test('an edited comment is new', () => {
  const s1 = poll(emptyState(), [snapshot({ comments: [comment('c1', 'bob', 20)] })]).state
  expect(itemsOf(s1, 'untrusted-comment')).toEqual([])
  const edited = comment('c1', 'bob', 20, { updatedAt: iso(T0) })
  const s2 = poll(s1, [snapshot({ comments: [edited] })], { now: T0 + MIN })
  expect(s2.raised.map((i) => [i.kind, i.commentIds])).toEqual([['untrusted-comment', ['c1']]])
  expect(seenHas(s2.state, edited)).toBe(true)
})

test('a review submitted with old draft comments is raised', () => {
  const prev = primed(trusted)
  const drafts = [comment('c1', 'alice', 180, { threadId: 't1' }), comment('c2', 'alice', 170, { threadId: 't2' })]
  const { raised } = poll(prev, [snapshot({ ...trusted, comments: drafts, lastReviewAt: iso(T0 - MIN) })])
  expect(raised.map((i) => [i.kind, i.commentIds])).toEqual([['feedback', ['c1', 'c2']]])
})

test('a new trusted comment waits for the quiet window', () => {
  const c = comment('c1', 'alice', 5)
  const s1 = poll(primed(trusted), [snapshot({ ...trusted, comments: [c] })])
  expect(s1.state.items).toEqual([])
  expect(seenHas(s1.state, c)).toBe(false)
  const s2 = poll(s1.state, [snapshot({ ...trusted, comments: [c] })], { now: T0 + 6 * MIN })
  expect(s2.raised.map((i) => [i.kind, i.commentIds])).toEqual([['feedback', ['c1']]])
  expect(seenHas(s2.state, c)).toBe(true)
})

test('a review submitted at the same moment as the newest comment ends the window', () => {
  const c = comment('c1', 'alice', 5, { threadId: 't1' })
  const { raised } = poll(primed(trusted), [snapshot({ ...trusted, comments: [c], lastReviewAt: c.at })])
  expect(raised.map((i) => [i.kind, i.commentIds])).toEqual([['feedback', ['c1']]])
  const before = poll(primed(trusted), [snapshot({ ...trusted, comments: [c], lastReviewAt: iso(T0 - 6 * MIN) })])
  expect(before.state.items).toEqual([])
})

test('a comment item stores its 50 newest ids and counts them all', () => {
  const many = Array.from({ length: 350 }, (_, i) => comment(`c${i}`, 'bob', 400 - i))
  const s1 = poll(primed(), [snapshot({ comments: many })])
  const item = s1.raised[0]!
  expect(item.commentIds).toEqual(many.slice(-50).map((c) => c.id))
  expect(item.reason).toBe('350 comments from bob')
  const s2 = poll(s1.state, [snapshot({ comments: many })], { now: T0 + MIN })
  expect(s2.raised).toEqual([])
  expect(s2.state.items[0]!.reason).toBe('350 comments from bob')
  const more = [...many, comment('c350', 'bob', 1)]
  const s3 = poll(s2.state, [snapshot({ comments: more })], { now: T0 + 2 * MIN })
  expect(s3.raised.map((i) => [i.anchor, i.reason, i.commentIds.length])).toEqual([['c350', '351 comments from bob', 50]])
  const pending = poll(emptyState(), [snapshot({ comments: many })]).state.items[0]!
  expect([pending.kind, pending.reason, pending.commentIds.length]).toEqual(['pending-at-start', '350 comments from bob', 50])
})

test('the quiet window ends early when a review is submitted after the comments', () => {
  const comments = [comment('c1', 'alice', 5, { threadId: 't1' }), comment('c2', 'alice', 4)]
  const { raised } = poll(primed(trusted), [snapshot({ ...trusted, comments, lastReviewAt: iso(T0 - MIN) })])
  expect(raised.map((i) => [i.kind, i.commentIds])).toEqual([['feedback', ['c1', 'c2']]])
})

test('an untrusted comment does not swallow a waiting trusted one', () => {
  const comments = [comment('a1', 'alice', 5), comment('b1', 'bob', 3)]
  const s1 = poll(primed(trusted), [snapshot({ ...trusted, comments })])
  expect(s1.raised.map((i) => [i.kind, i.commentIds])).toEqual([['untrusted-comment', ['b1']]])
  const s2 = poll(s1.state, [snapshot({ ...trusted, comments })], { now: T0 + 6 * MIN })
  expect(s2.raised.map((i) => [i.kind, i.commentIds])).toEqual([['feedback', ['a1']]])
  expect(itemsOf(s2.state, 'untrusted-comment')[0]!.commentIds).toEqual(['b1'])
})

test('comments from others become one untrusted-comment item per PR', () => {
  const comments = [comment('b1', 'bob', 30, { threadId: 't1' }), comment('c1', 'carol', 20), comment('b2', 'Bob', 10)]
  const { state } = poll(primed(), [snapshot({ comments })])
  const items = itemsOf(state, 'untrusted-comment')
  expect(items.length).toBe(1)
  expect(items[0]!.commentIds).toEqual(['b1', 'c1', 'b2'])
  expect(items[0]!.reason).toBe('3 comments from bob, carol')
})

test('bot comments raise nothing', () => {
  const { state } = poll(primed(), [snapshot({ comments: [comment('x1', 'ci-bot', 10, { isBot: true })] })])
  expect(state.items).toEqual([])
  expect(state.prs[KEY]!.seen).toBe('')
})

test('my own comments raise nothing', () => {
  const { state } = poll(primed(), [snapshot({ comments: [comment('m1', 'ME', 10)] })])
  expect(state.items).toEqual([])
  expect(state.prs[KEY]!.seen).toBe('')
})

test('comment items are anchored on the newest comment', () => {
  const c1 = comment('c1', 'bob', 30)
  const s1 = poll(primed(), [snapshot({ comments: [c1] })])
  const first = s1.raised[0]!
  expect(first.id).toBe(itemId('untrusted-comment', KEY, 'c1'))
  const dismissed = applyDismiss(s1.state, { kind: 'dismiss', pr: KEY, itemIds: [first.id], at: T0 }, T0)
  const quiet = poll(dismissed, [snapshot({ comments: [c1] })], { now: T0 + MIN })
  expect(quiet.raised).toEqual([])
  const c2 = comment('c2', 'bob', 10)
  const s2 = poll(quiet.state, [snapshot({ comments: [c1, c2] })], { now: T0 + 2 * MIN })
  expect(s2.raised.map((i) => [i.id, i.commentIds])).toEqual([[itemId('untrusted-comment', KEY, 'c2'), ['c1', 'c2']]])
})

test('an old-dated comment joining an item takes the anchor and is raised', () => {
  const c2 = comment('c2', 'bob', 10)
  const s1 = poll(primed(), [snapshot({ comments: [c2] })]).state
  const old = comment('c0', 'bob', 180, { threadId: 't9' })
  const s2 = poll(s1, [snapshot({ comments: [old, c2] })], { now: T0 + MIN })
  expect(s2.raised.map((i) => [i.anchor, i.commentIds])).toEqual([['c0', ['c0', 'c2']]])
})

test('answering the anchor comment keeps the item id and raises nothing', () => {
  const c1 = comment('c1', 'bob', 30, { threadId: 't1' })
  const c2 = comment('c2', 'bob', 20, { threadId: 't2' })
  const s1 = poll(primed(), [snapshot({ comments: [c1, c2] })]).state
  const reply = comment('m1', 'me', 5, { threadId: 't2' })
  const s2 = poll(s1, [snapshot({ comments: [c1, c2, reply] })], { now: T0 + MIN })
  expect(s2.raised).toEqual([])
  expect(itemsOf(s2.state, 'untrusted-comment').map((i) => [i.anchor, i.commentIds])).toEqual([['c2', ['c1']]])
})

test('a comment moves to the feedback item when I request its author\'s review', () => {
  const b1 = comment('b1', 'bob', 30)
  const s1 = poll(primed(), [snapshot({ comments: [b1] })]).state
  expect(itemsOf(s1).map((i) => i.kind)).toEqual(['untrusted-comment'])
  const s2 = poll(s1, [snapshot({ comments: [b1], requestedByMe: ['bob'] })], { now: T0 + MIN }).state
  expect(itemsOf(s2).map((i) => [i.kind, i.commentIds])).toEqual([['feedback', ['b1']]])
})

test('my reply to an old thread does not end the quiet window', () => {
  const comments = [
    comment('a0', 'alice', 120, { threadId: 't1' }),
    comment('a1', 'alice', 5, { threadId: 't2' }),
    comment('m1', 'me', 1, { threadId: 't1' }),
  ]
  const s0 = poll(primed(trusted), [snapshot({ ...trusted, comments: [comments[0]!] })], { now: T0 - 10 * MIN }).state
  const { state } = poll(s0, [snapshot({ ...trusted, comments })])
  expect(itemsOf(state, 'feedback')).toEqual([])
  expect(seenHas(state, comments[1]!)).toBe(false)
})

test('comment items clear when every comment in them is answered', () => {
  const b1 = comment('b1', 'bob', 30, { threadId: 't1' })
  const s1 = poll(primed(), [snapshot({ comments: [b1] })]).state
  expect(itemsOf(s1).length).toBe(1)
  const s2 = poll(s1, [snapshot({ comments: [b1, comment('m1', 'me', 5, { threadId: 't1' })] })], { now: T0 + MIN }).state
  expect(s2.items).toEqual([])
})

test('a resolved thread answers its comments up to the newest one when it was first seen resolved', () => {
  const b1 = comment('b1', 'bob', 30, { threadId: 't1' })
  const s1 = poll(primed(), [snapshot({ comments: [b1] })]).state
  const s2 = poll(s1, [snapshot({ comments: [{ ...b1, isResolved: true }] })], { now: T0 + MIN }).state
  expect(s2.items).toEqual([])
  expect(s2.prs[KEY]!.resolved).toEqual({ t1: fp(b1) })
})

test('a reply in a thread I resolved earlier is not answered, on this poll or the next', () => {
  const b1 = comment('b1', 'bob', 30, { threadId: 't1', isResolved: true })
  const s1 = poll(primed(), [snapshot({ comments: [b1] })]).state
  expect(s1.items).toEqual([])
  const b2 = comment('b2', 'bob', 5, { threadId: 't1', isResolved: true })
  const s2 = poll(s1, [snapshot({ comments: [b1, b2] })], { now: T0 + MIN }).state
  expect(itemsOf(s2, 'untrusted-comment').map((i) => i.commentIds)).toEqual([['b2']])
  expect(s2.prs[KEY]!.resolved).toEqual({ t1: fp(b1) })
  const s3 = poll(s2, [snapshot({ comments: [b1, b2] })], { now: T0 + 2 * MIN }).state
  expect(itemsOf(s3, 'untrusted-comment').map((i) => i.commentIds)).toEqual([['b2']])
  expect(answered(b2, snapshot({ comments: [b1, b2] }), s3.prs[KEY], 'me')).toBe(false)
  expect(answered(b1, snapshot({ comments: [b1, b2] }), s3.prs[KEY], 'me')).toBe(true)
})

test('an unresolved thread loses its resolved mark', () => {
  const b1 = comment('b1', 'bob', 30, { threadId: 't1', isResolved: true })
  const s1 = poll(primed(), [snapshot({ comments: [b1] })]).state
  const s2 = poll(s1, [snapshot({ comments: [{ ...b1, isResolved: false }] })], { now: T0 + MIN }).state
  expect(s2.prs[KEY]!.resolved).toEqual({})
})

test('a comment that leaves the window drops out of its item', () => {
  const b1 = comment('b1', 'bob', 30)
  const b2 = comment('b2', 'bob', 20, { threadId: 't1' })
  const s1 = poll(primed(), [snapshot({ comments: [b1, b2] })]).state
  const s2 = poll(s1, [snapshot({ comments: [b2], isTruncated: true })], { now: T0 + MIN }).state
  expect(itemsOf(s2).map((i) => i.commentIds)).toEqual([['b2']])
  expect(s2.prs[KEY]!.isTruncated).toBe(true)
  expect(seenHas(s2, b1)).toBe(false)
  const s3 = poll(s2, [snapshot({ comments: [], isTruncated: true })], { now: T0 + 2 * MIN }).state
  expect(s3.items).toEqual([])
  expect(s3.prs[KEY]!.seen).toBe('')
})

test('my unrelated later issue comment does not answer bob\'s', () => {
  const snap = snapshot({ comments: [comment('b1', 'bob', 30), comment('c1', 'carol', 20), comment('m1', 'me', 10)] })
  expect(answered(snap.comments[0]!, snap, undefined, 'me')).toBe(false)
  expect(answered(snap.comments[1]!, snap, undefined, 'me')).toBe(true)
  const { state } = poll(primed(), [snap])
  expect(itemsOf(state).map((i) => i.commentIds)).toEqual([['b1']])
})

test('my comment mentioning @bob answers bob\'s earlier comment', () => {
  const comments = [comment('b1', 'Bob', 30), comment('c1', 'carol', 20), comment('m1', 'me', 10, { answersAuthors: ['bob'] })]
  const snap = snapshot({ comments })
  expect(answered(comments[0]!, snap, undefined, 'me')).toBe(true)
  const earlier = snapshot({ comments: [comment('m1', 'me', 40, { answersAuthors: ['bob'] }), comment('b1', 'bob', 30)] })
  expect(answered(earlier.comments[1]!, earlier, undefined, 'me')).toBe(false)
})

test('mod-derived items follow their condition', () => {
  const kinds = (s: WatchState) => s.items.map((i) => `${i.kind}:${i.anchor}`)
  let s = primed()
  s = poll(s, [snapshot({ mergeable: 'CONFLICTING', checks: 'FAILURE', decision: 'CHANGES_REQUESTED', changesRequestedBy: 'R1' })]).state
  expect(kinds(s)).toEqual(['changes-requested:R1', 'conflict:aaa111', 'checks-failed:aaa111'])
  s = poll(s, [snapshot({ mergeable: 'UNKNOWN', checks: 'PENDING', decision: 'CHANGES_REQUESTED', changesRequestedBy: 'R1' })]).state
  expect(kinds(s)).toEqual(['changes-requested:R1', 'conflict:aaa111', 'checks-failed:aaa111'])
  s = poll(s, [snapshot({ headSha: 'bbb222', mergeable: 'UNKNOWN', checks: 'PENDING', decision: 'REVIEW_REQUIRED' })]).state
  expect(kinds(s)).toEqual([])
  s = poll(s, [snapshot({ headSha: 'bbb222', decision: 'APPROVED', checks: 'SUCCESS' })]).state
  expect(kinds(s)).toEqual(['ready-to-merge:bbb222'])
  s = poll(s, [snapshot({ headSha: 'bbb222', decision: 'APPROVED', checks: 'PENDING', mergeable: 'UNKNOWN' })]).state
  expect(kinds(s)).toEqual(['ready-to-merge:bbb222'])
  s = poll(s, [snapshot({ headSha: 'bbb222', decision: 'APPROVED', checks: 'NONE' })]).state
  expect(kinds(s)).toEqual(['ready-to-merge:bbb222'])
  s = poll(s, [snapshot({ headSha: 'bbb222', decision: 'APPROVED', checks: 'FAILURE' })]).state
  expect(kinds(s)).toEqual(['checks-failed:bbb222'])
  s = poll(s, [snapshot({ headSha: 'bbb222', decision: 'APPROVED', checks: 'SUCCESS', mergeable: 'CONFLICTING' })]).state
  expect(kinds(s)).toEqual(['conflict:bbb222'])
  s = poll(s, [snapshot({ headSha: 'bbb222', checks: 'SUCCESS', mergeable: 'MERGEABLE' })]).state
  expect(kinds(s)).toEqual([])
})

test('a dismissed item stays dismissed until its anchor changes', () => {
  const s1 = poll(primed(), [snapshot({ mergeable: 'CONFLICTING' })]).state
  const id = itemId('conflict', KEY, 'aaa111')
  const d = applyDismiss(s1, { kind: 'dismiss', pr: KEY, itemIds: [id], at: T0 }, T0 + MIN)
  expect(d.dismissed[id]).toBe(T0 + MIN)
  const s2 = poll(d, [snapshot({ mergeable: 'CONFLICTING' })], { now: T0 + 2 * MIN })
  expect(s2.raised).toEqual([])
  expect(s2.state.dismissed[id]).toBe(T0 + MIN)
  const s3 = poll(s2.state, [snapshot({ headSha: 'bbb222', mergeable: 'CONFLICTING' })], { now: T0 + 3 * MIN })
  expect(s3.raised.map((i) => i.id)).toEqual([itemId('conflict', KEY, 'bbb222')])
})

test('applyDismiss dismisses exactly the ids still present', () => {
  const s1 = poll(primed(), [snapshot({ mergeable: 'CONFLICTING', checks: 'FAILURE' })]).state
  const conflict = itemId('conflict', KEY, 'aaa111')
  const d = applyDismiss(s1, { kind: 'dismiss', pr: KEY, itemIds: [conflict, 'conflict:github.com/acme/api#7:gone'], at: T0 }, T0)
  expect(Object.keys(d.dismissed)).toEqual([conflict])
  expect(d.items.length).toBe(2)
})

test('an item is notified once', () => {
  const s1 = poll(primed(), [snapshot({ checks: 'FAILURE' })])
  const id = itemId('checks-failed', KEY, 'aaa111')
  expect(s1.raised.map((i) => i.id)).toEqual([id])
  expect(s1.state.notified[id]).toBe(T0)
  const s2 = poll(s1.state, [snapshot({ checks: 'FAILURE' })], { now: T0 + MIN })
  expect(s2.raised).toEqual([])
  expect(s2.state.notified[id]).toBe(T0)
  expect(s2.state.items[0]!.since).toBe(T0)
})

test('a merged or closed PR leaves one item', () => {
  const base = poll(primed(), [snapshot({ checks: 'FAILURE', comments: [comment('b1', 'bob', 10)] })]).state
  expect(base.items.length).toBe(2)

  const merged = poll(base, [snapshot({ state: 'MERGED' })], { now: T0 + MIN }).state
  expect(merged.items.map((i) => [i.kind, i.reason])).toEqual([['merged', 'merged']])
  expect(merged.prs[KEY]!.closedAt).toBe(T0 + MIN)

  const closed = poll(base, [], { now: T0 + MIN, missing: { [KEY]: 'CLOSED' } }).state
  expect(closed.items.map((i) => i.kind)).toEqual(['closed'])
  expect(closed.prs[KEY]!.closedAt).toBe(T0 + MIN)

  const failing = poll(base, [], { now: T0 + MIN, missing: { [KEY]: null } }).state
  expect(failing.prs[KEY]).toEqual({ ...base.prs[KEY]!, lookupFailedSince: T0 + MIN, lastLookupAt: T0 + MIN })
  expect(failing.items).toEqual(base.items)
  const still = poll(failing, [], { now: T0 + 3 * DAY, missing: { [KEY]: null } }).state
  expect(still.prs[KEY]!.lookupFailedSince).toBe(T0 + MIN)
  expect(still.prs[KEY]!.closedAt).toBe(null)
  const gone = poll(still, [], { now: T0 + MIN + 7 * DAY, missing: { [KEY]: null } })
  expect(gone.state.items.map((i) => [i.kind, i.reason])).toEqual([['closed', 'no longer visible']])
  expect(gone.state.prs[KEY]!.closedAt).toBe(T0 + MIN + 7 * DAY)
  expect(gone.raised.map((i) => i.kind)).toEqual(['closed'])

  const seenAgain = poll(failing, [snapshot({ checks: 'FAILURE', comments: [comment('b1', 'bob', 10)] })], { now: T0 + 2 * MIN }).state
  expect(seenAgain.prs[KEY]!.lookupFailedSince).toBe(null)
  // Seen in the search again, so the next time it goes missing it is looked up at once.
  expect(seenAgain.prs[KEY]!.lastLookupAt).toBeUndefined()

  const openWatched = poll(base, [], { now: T0 + MIN, missing: { [KEY]: 'OPEN' } }).state
  expect(openWatched.prs[KEY]).toBeDefined()
  expect(openWatched.prs[KEY]!.lastLookupAt).toBe(T0 + MIN)
  expect(openWatched.items).toEqual(base.items)

  const unwatched = poll(base, [snapshot()], { now: T0 + MIN, config: { ...cfg, exclude: ['acme/api'] } }).state
  expect(unwatched.prs[KEY]).toBeUndefined()
  const openUnwatched = poll(base, [], { now: T0 + MIN, missing: { [KEY]: 'OPEN' }, config: { ...cfg, exclude: ['acme'] } }).state
  expect(openUnwatched.prs[KEY]).toBeUndefined()
})

test('a closed record stays on later polls that do not mention it', () => {
  const merged = poll(primed(), [snapshot({ state: 'MERGED' })]).state
  const later = poll(merged, [], { now: T0 + DAY }).state
  expect(later.prs[KEY]!.closedAt).toBe(T0)
  expect(later.items.map((i) => i.kind)).toEqual(['merged'])
})

test('an open record in neither the snapshots nor missing is kept as it was', () => {
  const base = poll(primed(), [snapshot({ checks: 'FAILURE' })]).state
  const later = poll(base, [], { now: T0 + MIN }).state
  expect(later.prs[KEY]).toEqual(base.prs[KEY])
  expect(later.items).toEqual(base.items)
})

test('applyDismiss removes a merged record once its last item is dismissed', () => {
  const merged = poll(primed(), [snapshot({ state: 'MERGED' })]).state
  const id = merged.items[0]!.id
  const d = applyDismiss(merged, { kind: 'dismiss', pr: KEY, itemIds: [id], at: T0 }, T0 + MIN)
  expect(d.prs[KEY]).toBeUndefined()
  expect(d.items).toEqual([])
})

test('a reopened PR clears closedAt and is not pruned', () => {
  const closed = poll(primed(), [], { missing: { [KEY]: 'CLOSED' } }).state
  const reopened = poll(closed, [snapshot()], { now: T0 + DAY }).state
  expect(reopened.prs[KEY]!.closedAt).toBe(null)
  expect(reopened.items).toEqual([])
  expect(prune(reopened, T0 + 10 * DAY).prs[KEY]).toBeDefined()
  expect(prune(closed, T0 + 8 * DAY).prs[KEY]).toBeUndefined()
  expect(prune(closed, T0 + 8 * DAY).items).toEqual([])
})

test('a PR closed, reopened and closed again at the same head is raised again', () => {
  const closed = poll(primed(), [snapshot({ state: 'CLOSED' })], { now: T0 }).state
  const id = `closed:${KEY}:aaa111`
  expect(closed.notified[id]).toBe(T0)
  const reopened = poll(closed, [snapshot()], { now: T0 + MIN }).state
  expect(reopened.notified[id]).toBeUndefined()
  const again = poll(reopened, [snapshot({ state: 'CLOSED' })], { now: T0 + 2 * MIN })
  expect(again.raised.map((i) => i.id)).toEqual([id])

  // Dismissed while closed: the record goes, and a reopen before the prune must not keep the old entries.
  const dismissed = applyDismiss(closed, { kind: 'dismiss', pr: KEY, itemIds: [id], at: T0 }, T0)
  expect(dismissed.prs[KEY]).toBeUndefined()
  expect(dismissed.dismissed[id]).toBe(T0)
  const back = poll(dismissed, [snapshot()], { now: T0 + MIN }).state
  expect(back.dismissed[id]).toBeUndefined()
  expect(back.notified[id]).toBeUndefined()
  expect(poll(back, [snapshot({ state: 'MERGED' })], { now: T0 + 2 * MIN }).raised.map((i) => i.kind)).toEqual(['merged'])
  const merged = poll(back, [snapshot({ state: 'MERGED' })], { now: T0 + 2 * MIN }).state
  const backAgain = poll(merged, [], { now: T0 + 3 * MIN, missing: { [KEY]: 'OPEN' } }).state
  expect(backAgain.notified[`merged:${KEY}:aaa111`]).toBeUndefined()
})

test('dismissals survive pruning while their PR is watched', () => {
  const s1 = poll(primed(), [snapshot({ comments: [comment('b1', 'bob', 10)] })]).state
  const id = s1.items[0]!.id
  const d = applyDismiss(s1, { kind: 'dismiss', pr: KEY, itemIds: [id], at: T0 }, T0)
  const kept = prune(poll(d, [snapshot({ comments: [comment('b1', 'bob', 10)] })], { now: T0 + 40 * DAY }).state, T0 + 40 * DAY)
  expect(kept.dismissed[id]).toBe(T0)
  expect(kept.notified[id]).toBe(T0)
  const gone = prune(poll(d, [snapshot()], { now: T0 + MIN, config: { ...cfg, exclude: ['acme'] } }).state, T0 + MIN)
  expect(gone.dismissed).toEqual({})
  expect(gone.notified).toEqual({})
})

test('comment-item entries go as soon as their item is gone', () => {
  const b1 = comment('b1', 'bob', 10)
  const s1 = poll(primed(), [snapshot({ comments: [b1] })]).state
  const first = s1.items[0]!.id
  const d = applyDismiss(s1, { kind: 'dismiss', pr: KEY, itemIds: [first], at: T0 }, T0)
  const s2 = prune(poll(d, [snapshot({ comments: [b1, comment('b2', 'bob', 5)] })], { now: T0 + MIN }).state, T0 + MIN)
  expect(s2.notified[first]).toBeUndefined()
  expect(s2.dismissed[first]).toBeUndefined()
  const second = s2.items[0]!.id
  expect(s2.notified[second]).toBe(T0 + MIN)
  const answeredLater = poll(s2, [snapshot({ comments: [b1, comment('b2', 'bob', 5), comment('m1', 'me', 1, { answersAuthors: ['bob'] })] })], { now: T0 + 2 * MIN }).state
  expect(answeredLater.items).toEqual([])
  expect(prune(answeredLater, T0 + 2 * MIN).notified).toEqual({})
})

test('other entries go 30 days after their item is gone', () => {
  const s1 = poll(primed(), [snapshot({ decision: 'CHANGES_REQUESTED', changesRequestedBy: 'R1' })]).state
  const id = itemId('changes-requested', KEY, 'R1')
  const d = applyDismiss(s1, { kind: 'dismiss', pr: KEY, itemIds: [id], at: T0 }, T0)
  const approved = poll(d, [snapshot({ decision: 'APPROVED' })], { now: T0 + MIN }).state
  expect(approved.items).toEqual([])
  expect(prune(approved, T0 + 29 * DAY).notified[id]).toBe(T0)
  expect(prune(approved, T0 + 29 * DAY).dismissed[id]).toBe(T0)
  expect(prune(approved, T0 + 31 * DAY).notified[id]).toBeUndefined()
  expect(prune(approved, T0 + 31 * DAY).dismissed[id]).toBeUndefined()
})

test('unwatched PRs produce nothing and lose their items', () => {
  const draft = poll(primed(), [snapshot({ isDraft: true, checks: 'FAILURE' })])
  expect(draft.raised).toEqual([])
  expect(draft.state.items).toEqual([])
  expect(draft.state.prs[KEY]).toBeUndefined()
  const fresh = poll(emptyState(), [snapshot({ checks: 'FAILURE' })], { config: { ...cfg, include: ['octo-org'] } })
  expect(fresh.raised).toEqual([])
  expect(fresh.state.prs).toEqual({})
})

test('reason never contains comment text or titles', () => {
  const hostile = 'ev<il>\u202e\u200b'
  const logins = [hostile, 'alice', 'bob', 'carol', 'dave', '日本']
  const comments = logins.map((login, i) => comment(`c${i}`, login, 30 - i))
  const snap = snapshot({ title: 'Drop table; <script>\u202e', comments, checks: 'FAILURE', mergeable: 'CONFLICTING' })
  const first = poll(emptyState(), [snap]).state
  const next = poll(first, [snapshot({ ...snap, comments: [...comments, comment('z', hostile, 1)] })], { now: T0 + MIN }).state
  const reasons = [...first.items, ...next.items].map((i) => i.reason)
  expect(reasons.length).toBeGreaterThan(3)
  for (const r of reasons) {
    expect(r).toMatch(REASON)
    expect(r).not.toContain('Drop')
  }
  expect(first.items.find((i) => i.kind === 'pending-at-start')!.reason).toBe('6 comments from alice, bob, carol and 3 more')
})

test('a PR I merged myself leaves quietly with its items', () => {
  const s = poll(primed({ checks: 'FAILURE' }), [snapshot({ checks: 'FAILURE', comments: [] })], { now: T0 }).state
  expect(s.items.length).toBeGreaterThan(0)
  const next = poll(s, [], { now: T0 + MIN, missing: { [KEY]: 'MERGED_BY_ME' } })
  expect(next.raised).toEqual([])
  expect(next.state.prs[KEY]).toBeUndefined()
  expect(next.state.items.filter((i) => i.pr === KEY)).toEqual([])
})

test('a PR the search already shows merged by me leaves quietly too', () => {
  const s = poll(primed({ checks: 'FAILURE' }), [snapshot({ checks: 'FAILURE', comments: [] })], { now: T0 }).state
  const next = poll(s, [snapshot({ state: 'MERGED', mergedByMe: true })], { now: T0 + MIN })
  expect(next.raised).toEqual([])
  expect(next.state.prs[KEY]).toBeUndefined()
  expect(next.state.items.filter((i) => i.pr === KEY)).toEqual([])
  expect(poll(s, [snapshot({ state: 'MERGED' })], { now: T0 + MIN }).raised.map((i) => i.kind)).toEqual(['merged'])
})

test('a reason keeps an underscore in a login', () => {
  const s = poll(emptyState(), [snapshot({ comments: [comment('j1', 'jane_acme', 5)] })]).state
  expect(s.items.find((i) => i.kind === 'pending-at-start')!.reason).toContain('jane_acme')
})

test('nextState leaves prev untouched', () => {
  const prev = deepFreeze(poll(primed(trusted), [snapshot({ ...trusted, comments: [comment('a1', 'alice', 30), comment('b1', 'bob', 20, { threadId: 't1', isResolved: true })] })]).state)
  const before = JSON.stringify(prev)
  const next = poll(prev, [snapshot({ ...trusted, headSha: 'bbb', checks: 'FAILURE', comments: [comment('b2', 'bob', 1)] })], { now: T0 + MIN })
  applyDismiss(next.state, { kind: 'dismiss', pr: KEY, itemIds: next.state.items.map((i) => i.id), at: T0 }, T0)
  prune(prev, T0 + 100 * DAY)
  applyDismiss(prev, { kind: 'dismiss', pr: KEY, itemIds: prev.items.map((i) => i.id), at: T0 }, T0)
  expect(JSON.stringify(prev)).toBe(before)
})

test('other hosts keep their records and items', () => {
  const ghe = snapshot({ host: 'ghe.example.test', owner: 'octo-org', repo: 'web', checks: 'FAILURE' })
  const s1 = poll(emptyState(), [ghe], { host: 'ghe.example.test' }).state
  const s2 = poll(s1, [snapshot({ checks: 'FAILURE' })]).state
  expect(Object.keys(s2.prs).sort()).toEqual([ghe.key, KEY])
  expect(s2.items.map((i) => i.pr)).toEqual([ghe.key, KEY])
  expect(s2.started).toEqual({ 'ghe.example.test': true, [HOST]: true })
})

test('per-push ids are dropped once the head moves', () => {
  const s1 = poll(primed(), [snapshot({ checks: 'FAILURE' })]).state
  const a = itemId('checks-failed', KEY, 'aaa111')
  const d = applyDismiss(s1, { kind: 'dismiss', pr: KEY, itemIds: [a], at: T0 }, T0)
  const s2 = prune(poll(d, [snapshot({ headSha: 'bbb222', checks: 'FAILURE' })], { now: T0 + MIN }).state, T0 + MIN)
  expect(s2.notified[a]).toBeUndefined()
  expect(s2.dismissed[a]).toBeUndefined()
  expect(s2.notified[itemId('checks-failed', KEY, 'bbb222')]).toBe(T0 + MIN)
})

// The rates below decide the stored size; the task report states them.
const SIM = {
  prs: 200, days: 60, pollsPerDay: 1,   // one poll a day: extra polls only add per-push ids, which prune drops
  threads: 30, perThread: 10, issueComments: 30, reviewBodies: 20,  // the fetch limits
  threadsLeftOpen: 10,         // threads whose last comment is someone else's; the rest end with my reply
  newCommentsPerDay: 1,        // a new issue comment on every PR each day, so the window moves
  dismissEvery: 2,             // every second PR has all its items dismissed once a day
  closingPrs: 4,               // a few PRs merged once during the run, open again after reopenAfterDays
  reopenAfterDays: 3,
}

const hex40 = (n: number) => n.toString(16).padStart(40, '0')
const nodeId = (prefix: string, n: number) => `${prefix}_kwDOKx3Abc5q${n.toString(36).padStart(8, '0')}`
const simKey = (n: number) => `ghe.example.test/${n % 2 === 0 ? 'acme' : 'octo-org'}/${n % 2 === 0 ? 'api' : 'web'}#${1000 + n}`

function fixedComments(n: number): CommentRef[] {
  const out: CommentRef[] = []
  const stamp = (k: number) => iso(T0 - (1000 - k) * MIN)
  for (let t = 0; t < SIM.threads; t++) {
    const threadId = nodeId('PRRT', n * 100 + t)
    for (let k = 0; k < SIM.perThread; k++) {
      const mine = k % 2 === 1 && (t >= SIM.threadsLeftOpen || k < SIM.perThread - 1)
      const author = mine ? 'me' : t % 2 === 0 ? 'alice' : 'carol'
      out.push({ id: nodeId('PRRC', (n * 100 + t) * 100 + k), author, isBot: false, at: stamp(t * 10 + k), updatedAt: stamp(t * 10 + k), threadId, isResolved: t % 5 === 4, answersAuthors: [] })
    }
  }
  for (let r = 0; r < SIM.reviewBodies; r++) {
    out.push({ id: nodeId('PRR', n * 100 + r), author: 'alice', isBot: false, at: stamp(r), updatedAt: stamp(r), threadId: null, isResolved: false, answersAuthors: [] })
  }
  return out
}

function issueComments(n: number, day: number): CommentRef[] {
  const out: CommentRef[] = []
  const last = (day + 1) * SIM.newCommentsPerDay
  for (let k = last - SIM.issueComments + 1; k <= last; k++) {
    const at = iso(T0 + (k * DAY) / SIM.newCommentsPerDay - DAY / 2)
    out.push({ id: nodeId('IC', n * 100000 + k + 1000), author: k % 3 === 0 ? 'me' : 'bob', isBot: false, at, updatedAt: at, threadId: null, isResolved: false, answersAuthors: [] })
  }
  return out
}

test('state stays under 1.5 MiB with 200 busy PRs for 60 days and levels off', { timeoutMs: 120_000 }, () => {
  const started = performance.now()
  const host = 'ghe.example.test'
  const fixed = Array.from({ length: SIM.prs }, (_, n) => fixedComments(n))
  let s = emptyState()
  let peak = 0
  let peakParts = ''
  const sizeOn: number[] = []
  for (let day = 0; day < SIM.days; day++) {
    const comments = fixed.map((f, n) => [...f, ...issueComments(n, day)])
    // PR n (n < closingPrs) is merged on day 10(n+1) and open again reopenAfterDays later.
    const closedToday = (n: number) => n < SIM.closingPrs && day >= 10 * (n + 1) && day < 10 * (n + 1) + SIM.reopenAfterDays
    for (let p = 0; p < SIM.pollsPerDay; p++) {
      const now = T0 + day * DAY + p * (DAY / SIM.pollsPerDay)
      const poll = day * SIM.pollsPerDay + p
      const missing: Record<string, PrState | null> = {}
      const snaps: PrSnapshot[] = []
      for (let n = 0; n < SIM.prs; n++) {
        if (closedToday(n)) {
          if (s.prs[simKey(n)]) missing[simKey(n)] = 'MERGED'
          continue
        }
        snaps.push(snapshot({
          host, owner: n % 2 === 0 ? 'acme' : 'octo-org', repo: n % 2 === 0 ? 'api' : 'web', number: 1000 + n,
          title: `Change number ${n} `.repeat(20), headSha: hex40(poll * 1000 + n + 1), mergeable: 'MERGEABLE',
          checks: n % 2 === 0 ? 'FAILURE' : 'SUCCESS', decision: n % 4 === 1 ? 'APPROVED' : 'CHANGES_REQUESTED',
          changesRequestedBy: n % 4 === 1 ? null : nodeId('PRR', n * 100 + 99),
          comments: comments[n]!, requestedByMe: ['alice'], lastReviewAt: iso(T0 - 2000 * MIN), isTruncated: true,
        }))
      }
      s = prune(nextState(s, host, 'me', snaps, missing, cfg, now).state, now)
    }
    const now = T0 + (day + 1) * DAY - MIN
    for (let n = 0; n < SIM.prs; n += SIM.dismissEvery) {
      const key = simKey(n)
      s = applyDismiss(s, { kind: 'dismiss', pr: key, itemIds: s.items.filter((i) => i.pr === key).map((i) => i.id), at: now }, now)
    }
    const pruned = prune(s, now)
    const size = JSON.stringify(pruned).length
    sizeOn[day + 1] = size
    if (size > peak) {
      peak = size
      const part = (v: unknown) => JSON.stringify(v).length
      peakParts = `prs ${part(pruned.prs)}, items ${part(pruned.items)}, notified ${part(pruned.notified)} (${Object.keys(pruned.notified).length}), ` +
        `dismissed ${part(pruned.dismissed)} (${Object.keys(pruned.dismissed).length}), day ${day}`
    }
  }
  const seconds = (performance.now() - started) / 1000
  console.log(`size test: peak ${peak} B [${peakParts}]; day 30 ${sizeOn[30]} B, day 60 ${sizeOn[60]} B; ` +
    `${SIM.days} days x ${SIM.pollsPerDay} polls in ${seconds.toFixed(1)} s`)
  expect(peak).toBeLessThan(1_572_864)
  expect(sizeOn[60]!).toBeLessThanOrEqual(1.1 * sizeOn[30]!)
})

test('acting grows from my requests and learned logins and never shrinks', () => {
  const s1 = poll(primed(), [snapshot({ requestedByMe: ['carol'] })], { learned: { [KEY]: ['Alice'] } }).state
  expect(s1.prs[KEY]!.acting).toEqual(['alice', 'carol'])
  const s2 = poll(s1, [snapshot()], { learned: { [KEY]: ['bob'] } }).state
  expect(s2.prs[KEY]!.acting).toEqual(['alice', 'bob', 'carol'])
})

test('acting leaves me out and stops at 50 without dropping anyone', () => {
  const many = Array.from({ length: 60 }, (_, i) => `z${String(i).padStart(2, '0')}`)
  const s1 = poll(primed(), [snapshot()], { learned: { [KEY]: ['ME', ...many] } }).state
  expect(s1.prs[KEY]!.acting).toEqual(many.slice(0, 50))
  const s2 = poll(s1, [snapshot()], { learned: { [KEY]: ['aaa'] } }).state
  expect(s2.prs[KEY]!.acting).toEqual(many.slice(0, 50))
})

test('a comment whose author becomes trusted moves to feedback without a new notification', () => {
  const c = comment('c1', 'alice', 30)
  const s1 = poll(primed(), [snapshot({ comments: [c] })])
  expect(itemsOf(s1.state).map((i) => i.kind)).toEqual(['untrusted-comment'])
  const s2 = poll(s1.state, [snapshot({ comments: [c] })], { learned: { [KEY]: ['alice'] } })
  expect(itemsOf(s2.state).map((i) => [i.kind, i.commentIds])).toEqual([['feedback', ['c1']]])
  expect(s2.raised).toEqual([])
  // Nor on the next poll, and a comment that joins it later is still raised.
  const s3 = poll(s2.state, [snapshot({ comments: [c] })])
  expect(s3.raised).toEqual([])
  const s4 = poll(s3.state, [snapshot({ comments: [c, comment('c2', 'alice', 15)] })])
  expect(s4.raised.map((i) => [i.kind, i.commentIds])).toEqual([['feedback', ['c1', 'c2']]])
})

// `state` as it would stand had every PR last been read `ago` ms before T0.
const readAgo = (state: WatchState, ago: number): WatchState => ({
  ...state, prs: Object.fromEntries(Object.entries(state.prs).map(([k, r]) => [k, { ...r, readAt: T0 - ago }])),
})
const FULL = Array.from({ length: 60 }, (_, i) => comment(`old${i}`, 'alice', 500 - i))
const LATER = Array.from({ length: 55 }, (_, i) => comment(`new${i}`, 'alice', 200 - i))

test('a full feedback item never takes in comments from before the start', () => {
  const s1 = poll(emptyState(), [snapshot({ ...trusted, comments: FULL })], { now: T0 - 300 * MIN }).state
  expect(itemsOf(s1, 'pending-at-start')).toHaveLength(1)
  let s = readAgo(s1, MIN)
  for (let i = 0; i < 3; i++) {
    s = poll(s, [snapshot({ ...trusted, comments: [...FULL, ...LATER] })]).state
    const ids = itemsOf(s, 'feedback')[0]!.commentIds
    expect(ids).toHaveLength(50)
    expect(ids.every((id) => id.startsWith('new'))).toBe(true)
  }
  // Answering the newest lets older ones into the list, but none from before the start.
  const answered = comment('mine', 'me', 1, { answersAuthors: [] })
  const threaded = LATER.map((c, i) => (i >= 10 ? { ...c, threadId: 't' } : c))
  s = poll(s, [snapshot({ ...trusted, comments: [...FULL, ...threaded, { ...answered, threadId: 't' }] })]).state
  expect(itemsOf(s, 'feedback')[0]!.commentIds.every((id) => id.startsWith('new'))).toBe(true)
})

test('dismissing pending-at-start does not let its comments into feedback later', () => {
  const s1 = poll(emptyState(), [snapshot({ ...trusted, comments: FULL })], { now: T0 - 300 * MIN }).state
  const gone = applyDismiss(s1, { kind: 'dismiss', pr: KEY, itemIds: s1.items.map((i) => i.id), at: T0 }, T0)
  // Until the second poll the item is not yet full, and only a full one reaches back.
  let s2 = poll(readAgo(gone, MIN), [snapshot({ ...trusted, comments: [...FULL, ...LATER] })]).state
  s2 = poll(s2, [snapshot({ ...trusted, comments: [...FULL, ...LATER, comment('new-last', 'alice', 20, { threadId: 't' }), comment('mine', 'me', 1, { threadId: 't' })] })]).state
  const answered = LATER.map((c, i) => (i >= 20 ? { ...c, threadId: 't2' } : c))
  s2 = poll(s2, [snapshot({ ...trusted, comments: [...FULL, ...answered, comment('m2', 'me', 1, { threadId: 't2' })] })]).state
  expect(itemsOf(s2, 'feedback')[0]!.commentIds.every((id) => id.startsWith('new'))).toBe(true)
})

test('an edited at-start comment is new feedback', () => {
  const s1 = poll(emptyState(), [snapshot({ ...trusted, comments: [comment('c1', 'alice', 90)] })], { now: T0 - 60 * MIN }).state
  const edited = comment('c1', 'alice', 90, { updatedAt: iso(T0 - 20 * MIN) })
  const { state } = poll(readAgo(s1, MIN), [snapshot({ ...trusted, comments: [edited] })])
  expect(itemsOf(state, 'feedback').map((i) => i.commentIds)).toEqual([['c1']])
})

test('at-start prints are kept while the comment is fetched and dropped after', () => {
  const c1 = comment('c1', 'alice', 90)
  const c2 = comment('c2', 'bob', 80)
  const s1 = poll(emptyState(), [snapshot({ comments: [c1, c2] })]).state
  expect(s1.prs[KEY]!.atStart).toBe(fp(c1) + fp(c2))
  expect(poll(s1, [snapshot({ comments: [c2] })]).state.prs[KEY]!.atStart).toBe(fp(c2))
})

test('a migrated record treats seen comments outside feedback as at start', () => {
  const c1 = comment('c1', 'alice', 90)
  const c2 = comment('c2', 'alice', 60)
  const s0 = poll(emptyState(), [snapshot({ ...trusted, comments: [c1] })], { now: T0 - 80 * MIN }).state
  const s1 = poll(readAgo(s0, 61 * MIN), [snapshot({ ...trusted, comments: [c1, c2] })], { now: T0 - 40 * MIN }).state
  const old = { ...s1, prs: { [KEY]: { ...s1.prs[KEY]!, atStart: null } } }
  const s2 = poll(readAgo(old, MIN), [snapshot({ ...trusted, comments: [c1, c2] })]).state
  expect(s2.prs[KEY]!.atStart).toBe(fp(c1))
  expect(itemsOf(s2, 'feedback')[0]!.commentIds).toEqual(['c2'])
})

const HOURS2 = 120 * MIN
const awayPoll = (over: Partial<PrSnapshot>, ago = HOURS2) =>
  itemsOf(poll(readAgo(primed(trusted), ago), [snapshot({ ...trusted, comments: [comment('c1', 'alice', 30)], ...over })]).state, 'feedback')[0]

test('after a gap, feedback on a moved head is maybe-handled', () => {
  expect(awayPoll({ headSha: 'bbb222' })!.hold).toBe('maybe-handled')
})

test('after a gap, feedback older than a comment of mine is maybe-handled', () => {
  const mine = comment('m1', 'me', 10, { threadId: 't9' })
  expect(awayPoll({ comments: [comment('c1', 'alice', 30), mine] })!.hold).toBe('maybe-handled')
  const before = comment('m1', 'me', 40, { threadId: 't9' })
  expect(awayPoll({ comments: [comment('c1', 'alice', 30), before] })!.hold).toBeUndefined()
})

test('after a gap, untouched feedback has no hold', () => {
  expect(awayPoll({})!.hold).toBeUndefined()
  expect('hold' in awayPoll({})!).toBe(false)
})

test('a gap over 3 days is stopped-long', () => {
  expect(awayPoll({}, 3 * DAY + MIN)!.hold).toBe('stopped-long')
  expect(awayPoll({}, 3 * DAY)!.hold).toBeUndefined()
})

test('with no gap a moved head sets no hold', () => {
  expect(awayPoll({ headSha: 'bbb222' }, 15 * MIN)!.hold).toBeUndefined()
  expect(awayPoll({ headSha: 'bbb222' }, 15 * MIN + 1)!.hold).toBe('maybe-handled')
})

test('a hold stays when another comment joins the item, and when polls go on', () => {
  const s1 = poll(readAgo(primed(trusted), HOURS2), [snapshot({ ...trusted, headSha: 'bbb222', comments: [comment('c1', 'alice', 30)] })]).state
  const s2 = poll(s1, [snapshot({ ...trusted, headSha: 'bbb222', comments: [comment('c1', 'alice', 30), comment('c2', 'alice', 20)] })]).state
  expect(itemsOf(s2, 'feedback').map((i) => [i.commentIds, i.hold])).toEqual([[['c1', 'c2'], 'maybe-handled']])
  const s3 = poll(s2, [snapshot({ ...trusted, headSha: 'bbb222', comments: [comment('c1', 'alice', 30), comment('c2', 'alice', 20)] })]).state
  expect(itemsOf(s3, 'feedback')[0]!.hold).toBe('maybe-handled')
})

test('a hold moves with comments whose author becomes trusted', () => {
  const s1 = poll(readAgo(primed(), HOURS2), [snapshot({ headSha: 'bbb222', comments: [comment('c1', 'alice', 30)] })]).state
  const s2 = poll(s1, [snapshot({ ...trusted, headSha: 'bbb222', comments: [comment('c1', 'alice', 30)] })]).state
  expect(itemsOf(s2).map((i) => [i.kind, i.hold])).toEqual([['feedback', 'maybe-handled']])
})

test('after a gap the quiet window does not delay feedback', () => {
  expect(awayPoll({ headSha: 'bbb222', comments: [comment('c1', 'alice', 1)] })!.hold).toBe('maybe-handled')
})

const dismissKind = (s: WatchState, kind: string): WatchState =>
  applyDismiss(s, { kind: 'dismiss', pr: KEY, itemIds: itemsOf(s).filter((i) => i.kind === kind).map((i) => i.id), at: T0 }, T0)
const A1 = comment('a1', 'alice', 50)
const B1 = comment('b1', 'bob', 30)
const bobLearned = { learned: { [KEY]: ['bob'] } }

test('a dismissed comment stays away when its author becomes trusted', () => {
  const gone = dismissKind(poll(primed(), [snapshot({ comments: [B1] })]).state, 'untrusted-comment')
  // The second is a record stored by 0.1.1, which did not know code owners.
  for (const from of [gone, { ...gone, prs: { [KEY]: { ...gone.prs[KEY]!, atStart: null, acting: [] } } }]) {
    const s2 = poll(readAgo(from, MIN), [snapshot({ comments: [B1] })], bobLearned)
    expect(itemsOf(s2.state)).toEqual([])
    expect(s2.raised).toEqual([])
    const s3 = poll(s2.state, [snapshot({ comments: [B1, comment('b2', 'bob', 20)] })])
    expect(itemsOf(s3.state).map((i) => [i.kind, i.commentIds])).toEqual([['feedback', ['b2']]])
  }
})

test('a dismissed comment does not join feedback that is already up', () => {
  const s1 = poll(primed(trusted), [snapshot({ ...trusted, comments: [A1, B1] })]).state
  const s2 = poll(dismissKind(s1, 'untrusted-comment'), [snapshot({ ...trusted, comments: [A1, B1] })], bobLearned).state
  expect(itemsOf(s2).map((i) => [i.kind, i.commentIds])).toEqual([['feedback', ['a1']]])
})

test('a hold joins the feedback its comments move into', () => {
  const s1 = poll(primed(trusted), [snapshot({ ...trusted, comments: [A1] })]).state
  const s2 = poll(readAgo(s1, 3 * DAY + MIN), [snapshot({ ...trusted, comments: [A1, B1] })]).state
  expect(itemsOf(s2).map((i) => [i.kind, i.hold])).toEqual([['feedback', undefined], ['untrusted-comment', 'stopped-long']])
  const s3 = poll(s2, [snapshot({ ...trusted, comments: [A1, B1] })], bobLearned).state
  expect(itemsOf(s3).map((i) => [i.kind, i.commentIds, i.hold])).toEqual([['feedback', ['a1', 'b1'], 'stopped-long']])
})

test('a live comment that moves into dismissed feedback stays listed', () => {
  const s1 = dismissKind(poll(primed(trusted), [snapshot({ ...trusted, comments: [A1] })]).state, 'feedback')
  const s2 = poll(s1, [snapshot({ ...trusted, comments: [A1, B1] })]).state
  const s3 = poll(s2, [snapshot({ ...trusted, comments: [A1, B1] })], bobLearned)
  expect(itemsOf(s3.state).filter((i) => !(i.id in s3.state.dismissed)).map((i) => [i.kind, i.commentIds])).toEqual([['feedback', ['a1', 'b1']]])
  expect(s3.raised).toEqual([])
})

test('after a gap, feedback listed before it is maybe-handled when I pushed or commented', () => {
  const s1 = readAgo(poll(primed(trusted), [snapshot({ ...trusted, comments: [A1] })]).state, HOURS2)
  const holdAfter = (over: Partial<PrSnapshot>) => itemsOf(poll(s1, [snapshot({ ...trusted, comments: [A1], ...over })]).state, 'feedback')[0]!.hold
  expect(holdAfter({ headSha: 'bbb222' })).toBe('maybe-handled')
  expect(holdAfter({ comments: [A1, comment('m1', 'me', 10, { threadId: 't9' })] })).toBe('maybe-handled')
  expect(holdAfter({ comments: [A1, comment('m1', 'me', 130, { threadId: 't9' })] })).toBeUndefined()
  expect(holdAfter({})).toBeUndefined()
})
