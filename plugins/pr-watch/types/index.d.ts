// The mod's shared types and its PluginState contract, in one file that imports
// nothing, as a contract must be; hooks/types.ts re-exports them.

export type PrKey = string            // `${host}/${owner}/${repo}#${number}`
export type Checks = 'SUCCESS' | 'FAILURE' | 'PENDING' | 'NONE'
export type Mergeable = 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'
export type Decision = 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null
export type PrState = 'OPEN' | 'CLOSED' | 'MERGED'

export interface CommentRef {          // in memory only
  id: string; author: string; isBot: boolean
  at: string                           // publishedAt (review/thread/issue comment) or submittedAt (review body); createdAt if neither
  updatedAt: string
  threadId: string | null              // review thread; null for issue comments and review bodies
  isResolved: boolean                  // the thread's state; false when threadId is null
  answersAuthors: string[]             // for my issue comments only: logins @-mentioned or quoted; [] otherwise
}
export interface PrSnapshot {          // in memory only
  key: PrKey; host: string; owner: string; repo: string; number: number
  url: string; title: string; isDraft: boolean; state: PrState
  headSha: string; headRef: string; baseRef: string
  mergeable: Mergeable; decision: Decision; checks: Checks
  comments: CommentRef[]               // thread comments, issue comments, non-empty review bodies (COMMENTED, CHANGES_REQUESTED, APPROVED)
  lastReviewAt: string | null          // newest submittedAt of a review by someone else that has a body or comments; my reviews and empty COMMENTED reviews are ignored
  changesRequestedBy: string | null    // id of the CHANGES_REQUESTED review in latestOpinionatedReviews when the decision is CHANGES_REQUESTED
  requestedByMe: string[]
  isTruncated: boolean                 // a totalCount exceeded what was fetched
  mergedByMe: boolean                  // MERGED, and the merger is the watched login
}
export interface PrRecord {            // stored, compact
  key: PrKey; host: string; owner: string; repo: string; number: number
  url: string; title: string           // cut to 200 characters
  isDraft: boolean; state: PrState; headSha: string
  mergeable: Mergeable; decision: Decision; checks: Checks
  seen: string                         // concatenated 8-hex fingerprints of `${id}@${updatedAt}`, others' comments in the last fetched window only
  resolved: Record<string, string>     // thread id → fingerprint of its newest comment when it was first seen resolved
  isTruncated: boolean
  firstSeen: number; closedAt: number | null
  lookupFailedSince: number | null     // a missing PR whose state lookup keeps failing
  lastLookupAt?: number                // when this PR's state was last looked up while the search did not return it
  acting: string[]                     // lower-case logins Claude may act on, at most 50; only grows
  atStart: string | null               // fingerprints, as `seen`, of comments open when the PR was first seen; null in a migrated record until its next poll
  readAt: number                       // when the search last returned this PR
}
export type ItemKind =
  | 'feedback' | 'untrusted-comment' | 'changes-requested' | 'conflict'
  | 'checks-failed' | 'ready-to-merge' | 'merged' | 'closed' | 'pending-at-start'
// Feedback found after the watcher had been away: the person may have dealt with it.
export type Hold = 'maybe-handled' | 'stopped-long'
export interface Item {
  id: string; pr: PrKey; kind: ItemKind
  reason: string                       // from kinds, counts and logins only
  anchor: string                       // head SHA, review id, or the newest comment id
  commentIds: string[]; since: number
  hold?: Hold
}
export type HostErrorKind = 'gh-missing' | 'auth' | 'rate-limit' | 'network' | 'timeout' | 'partial' | 'bad-answer'
export interface HostError { kind: HostErrorKind; detail: string; since: number }   // detail: org logins or a short code, never raw stderr
export interface WatchState {
  version: 2
  started: Record<string, boolean>     // host → first successful poll done
  login: Record<string, string>
  prs: Record<PrKey, PrRecord>
  items: Item[]
  dismissed: Record<string, number>    // item id → when
  notified: Record<string, number>     // item id → when
  errors: Record<string, HostError>
  backoff: Record<string, { until: number; intervalMs: number }>
  watchedOf: Record<string, { shown: number; total: number }>   // host → PRs read vs issueCount
  lastPoll: number
}
export interface Lock { holder: string; generation: number; sessionId: string; machine: string; startedAt: number; heartbeat: number; released: boolean }   // never deleted, so the generation only grows
export type Request = { kind: 'dismiss'; pr: PrKey; itemIds: string[]; at: number }
// A reply the person typed, kept from before it is sent until GitHub is known to have it or not.
export interface Post {
  version: 1
  pr: PrKey; host: string
  subject: string                      // node id: the PR's, or the review thread's
  isThread: boolean
  text: string                         // without the marker
  marker: string                       // 16 hex characters
  at: number                           // when it was sent
  isMissing: boolean                   // looked for on GitHub and not found
}
export interface JobComment {          // no body: those are only ever in the prompt
  ref: string                          // 'c1', what the fixer calls it
  id: string; author: string
  threadId: string | null
}
export interface JobReply { ref: string; text: string; sent: 'no' | 'sending' | 'yes' }
// A fix the person asked for, from when it starts until it is sent or thrown away.
export interface Job {
  version: 1
  id: string                           // 16 hex; the folder's name
  pr: PrKey; host: string; owner: string; repo: string; number: number
  dir: string; sessionId: string; agentId: string | null
  at: number                           // when its stage last changed
  stage: 'working' | 'ready' | 'sending' | 'failed'
  why: string                          // for failed; fixed words only
  prNode: string; login: string
  head: string; headRef: string; headRepo: string   // SHA, branch, owner/repo
  comments: JobComment[]
  left: { ref: string; text: string }[]   // what the fixer leaves to the person, and why
  summary: string
  commit: string | null                // null: replies only
  shown: string | null                 // the commit, or 'replies', last shown to the person
  isPushed: boolean
  replies: JobReply[]
}
export type PollStage = 'reading state' | 'reading requests' | 'polling' | 'saving' | 'notifying'
// pollFailing: where the last poll threw, or null
export interface Health { saveFailedAt: number | null; notifyFailing: boolean; tookOver: boolean; pollFailing: PollStage | null }

// What the view timer last read, for the panel. `health` is the watcher
// session's own; null in every other session.
export interface PrWatchView { state: WatchState; lock: Lock | null; health: Health | null; unconfirmed: number; jobs: { pr: PrKey; stage: Job['stage'] }[] }

declare module 'claude-code' {
  interface PluginState {
    'pr-watch': {
      // This session's watch-lock token, kept through a reload of the module.
      holder: Shaped<string>
      view: Shaped<PrWatchView>
    }
  }
}
