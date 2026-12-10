import { fingerprint, isWatched } from './config'
import type { Config } from './config'
import type { Lookup } from './github'
import type { CommentRef, Hold, Item, ItemKind, PrKey, PrRecord, PrSnapshot, Request, WatchState } from './types'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const CLOSED_KEPT = 7 * DAY
const AWAY_AT_LEAST = 15 * MINUTE
const CATCH_UP = 3 * DAY
const LOOKUP_GIVE_UP = 7 * DAY
const ENTRY_BACKSTOP = 30 * DAY
const TITLE_MAX = 200
const LOGINS_SHOWN = 3
const COMMENT_IDS_KEPT = 50
const ACTING_KEPT = 50

const KIND_ORDER: ItemKind[] = [
  'feedback', 'untrusted-comment', 'changes-requested', 'conflict',
  'checks-failed', 'ready-to-merge', 'merged', 'closed', 'pending-at-start',
]
const SHA_KINDS: ReadonlySet<string> = new Set<ItemKind>(['conflict', 'checks-failed', 'ready-to-merge'])
const COMMENT_KINDS: ReadonlySet<string> = new Set<ItemKind>(['feedback', 'untrusted-comment', 'pending-at-start'])
const CLOSE_KINDS: ReadonlySet<string> = new Set<ItemKind>(['merged', 'closed'])

export function emptyState(): WatchState {
  return {
    version: 2, started: {}, login: {}, prs: {}, items: [], dismissed: {}, notified: {},
    errors: {}, backoff: {}, watchedOf: {}, lastPoll: 0,
  }
}

export const itemId = (kind: ItemKind, pr: PrKey, anchor: string): string => `${kind}:${pr}:${anchor}`

const sameLogin = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

export function isTrusted(acting: string[], login: string, cfg: Config): boolean {
  return acting.some((r) => sameLogin(r, login)) || cfg.trustedReviewers.some((r) => sameLogin(r, login))
}

const fp = (c: CommentRef): string => fingerprint(c.id, c.updatedAt)
const byAt = (a: CommentRef, b: CommentRef): number => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)
const newest = (cs: CommentRef[]): CommentRef => cs.reduce((n, c) => (c.at >= n.at ? c : n))

// Built once per snapshot so judging each comment does not rescan the PR.
interface Index {
  me: string
  lists: Map<string | null, CommentRef[]>        // per thread (null: issue comments and review bodies), oldest first
  pos: Map<string, number>                        // comment id → position in its list
  lastMine: Map<string, number>                   // thread → position of my newest comment
  mineLoose: { i: number; answers: string[] }[]
  resolvedUpTo: Map<string, number>               // resolved thread → last position its resolution answers; -1 for none
}

function indexOf(snap: PrSnapshot, rec: PrRecord | undefined, me: string): Index {
  const lists = new Map<string | null, CommentRef[]>()
  for (const c of snap.comments) {
    const list = lists.get(c.threadId)
    if (list) list.push(c)
    else lists.set(c.threadId, [c])
  }
  const ix: Index = { me, lists, pos: new Map(), lastMine: new Map(), mineLoose: [], resolvedUpTo: new Map() }
  for (const [thread, list] of lists) {
    list.sort(byAt)
    list.forEach((c, i) => {
      ix.pos.set(c.id, i)
      if (!sameLogin(c.author, me)) return
      if (thread === null) ix.mineLoose.push({ i, answers: c.answersAuthors.map((a) => a.toLowerCase()) })
      else ix.lastMine.set(thread, i)
    })
    if (thread !== null && list.some((c) => c.isResolved)) {
      const recorded = rec?.resolved[thread]
      ix.resolvedUpTo.set(thread, recorded === undefined ? list.length - 1 : list.findIndex((c) => fp(c) === recorded))
    }
  }
  return ix
}

function answeredIn(ix: Index, c: CommentRef): boolean {
  const list = ix.lists.get(c.threadId)
  const i = ix.pos.get(c.id)
  if (!list || i === undefined) return false
  if (c.threadId !== null) {
    return (ix.lastMine.get(c.threadId) ?? -1) > i || i <= (ix.resolvedUpTo.get(c.threadId) ?? -1)
  }
  const next = list[i + 1]
  if (next && sameLogin(next.author, ix.me)) return true
  const author = c.author.toLowerCase()
  return ix.mineLoose.some((m) => m.i > i && m.answers.includes(author))
}

export function answered(c: CommentRef, snap: PrSnapshot, rec: PrRecord | undefined, me: string): boolean {
  return answeredIn(indexOf(snap, rec, me), c)
}

// Logins are filtered to login characters so a reason can never carry GitHub text.
function commentsReason(cs: CommentRef[]): string {
  const names = [...new Set(cs.map((c) => c.author.toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'someone'))].sort()
  const more = names.length > LOGINS_SHOWN ? ` and ${names.length - LOGINS_SHOWN} more` : ''
  return `${cs.length} comment${cs.length === 1 ? '' : 's'} from ${names.slice(0, LOGINS_SHOWN).join(', ')}${more}`
}

function seenSet(seen: string | undefined): Set<string> {
  const out = new Set<string>()
  if (seen) for (let i = 0; i + 8 <= seen.length; i += 8) out.add(seen.slice(i, i + 8))
  return out
}

function makeItems(pr: PrKey, old: Item[], now: number) {
  const since = new Map(old.map((i) => [i.id, i.since]))
  const out: Item[] = []
  const add = (kind: ItemKind, anchor: string, reason: string, commentIds: string[] = [], hold?: Hold) => {
    const id = itemId(kind, pr, anchor)
    out.push({ id, pr, kind, reason, anchor, commentIds, since: since.get(id) ?? now, ...(hold && { hold }) })
  }
  return { out, add }
}

function commentItems(
  snap: PrSnapshot, rec: PrRecord | undefined, acting: string[], fresh: boolean, old: Item[], dismissed: Record<string, number>,
  me: string, cfg: Config, now: number,
  add: (kind: ItemKind, anchor: string, reason: string, commentIds: string[], hold?: Hold) => void,
): { seen: string; atStart: string; resolved: Record<string, string>; moved: ItemKind[] } {
  const ix = indexOf(snap, rec, me)
  const resolved: Record<string, string> = {}
  for (const thread of ix.resolvedUpTo.keys()) {
    const list = ix.lists.get(thread)!
    resolved[thread] = rec?.resolved[thread] ?? fp(list[list.length - 1]!)
  }

  const others = snap.comments.filter((c) => !c.isBot && !sameLogin(c.author, me))
  const prints = new Map(others.map((c) => [c, fp(c)]))
  const open = others.filter((c) => !answeredIn(ix, c)).sort(byAt)
  const byKind = new Map(old.map((i) => [i.kind, i]))

  const newestIds = (cs: CommentRef[]) => cs.slice(-COMMENT_IDS_KEPT).map((c) => c.id)

  if (fresh) {
    if (open.length > 0) add('pending-at-start', newest(open).id, commentsReason(open), newestIds(open))
    return { seen: [...prints.values()].join(''), atStart: open.map((c) => prints.get(c)!).join(''), resolved, moved: [] }
  }

  const prevSeen = seenSet(rec?.seen)
  const isNew = (c: CommentRef) => !prevSeen.has(prints.get(c)!)
  const pendingIds = new Set(byKind.get('pending-at-start')?.commentIds ?? [])
  let wasAtStart: (c: CommentRef) => boolean
  if (typeof rec?.atStart === 'string') {
    const stored = seenSet(rec.atStart)
    wasAtStart = (c) => stored.has(prints.get(c)!)
  } else {
    // Stored before this was kept: whatever no item claims is left alone.
    const claimed = new Set([...(byKind.get('feedback')?.commentIds ?? []), ...(byKind.get('untrusted-comment')?.commentIds ?? [])])
    wasAtStart = (c) => !isNew(c) && (pendingIds.has(c.id) || !claimed.has(c.id))
  }
  const atStart = new Set(others.filter(wasAtStart))

  // While nothing was watching, the person may have answered or pushed a fix themselves.
  const gap = rec === undefined ? 0 : now - rec.readAt
  const away = gap > Math.max(AWAY_AT_LEAST, 3 * cfg.pollMinutes * MINUTE)
  const holdFor = (joining: CommentRef[], listed: boolean): Hold | undefined => {
    if (!away || rec === undefined) return undefined
    if (joining.length > 0 && gap > CATCH_UP) return 'stopped-long'
    // A comment listed already could be answered by anything I wrote since the last read.
    const since = Math.min(listed ? rec.readAt : Infinity, ...joining.map((c) => Date.parse(c.at)))
    const commented = snap.comments.some((c) => sameLogin(c.author, me) && Date.parse(c.at) > since)
    return rec.headSha !== snap.headSha || commented ? 'maybe-handled' : undefined
  }

  const trusted = new Set(others.filter((c) => isTrusted(acting, c.author, cfg)))
  const newTrusted = others.filter((c) => trusted.has(c) && isNew(c))
  let held = false
  // After a gap nothing waits, or a later poll would join it with the gap forgotten.
  if (newTrusted.length > 0 && !away) {
    const last = Date.parse(newest(newTrusted).at)
    const review = snap.lastReviewAt === null ? NaN : Date.parse(snap.lastReviewAt)
    held = now - last < cfg.quietMinutes * MINUTE && !(review >= last)
  }

  const byId = new Map(snap.comments.map((c) => [c.id, c]))
  // A comment whose author changed trust since the last poll moves to the other item,
  // unless the person dismissed it.
  for (const kind of ['feedback', 'untrusted-comment'] as const) {
    const item = byKind.get(kind)
    if (!item || !(item.id in dismissed)) continue
    for (const c of others) if (item.commentIds.includes(c.id) && trusted.has(c) !== (kind === 'feedback')) atStart.add(c)
  }
  const before = new Set([...(byKind.get('feedback')?.commentIds ?? []), ...(byKind.get('untrusted-comment')?.commentIds ?? [])])
  const moved: ItemKind[] = []
  const carry = (kind: ItemKind, from: CommentRef[], added: CommentRef[], carried = before) => {
    const prevItem = byKind.get(kind)
    // A full item lists only its newest ids; the seen comments older than those still belong to it.
    let olderThan: string | null = null
    if (prevItem && prevItem.commentIds.length >= COMMENT_IDS_KEPT) {
      for (const id of prevItem.commentIds) {
        const at = byId.get(id)?.at
        if (at !== undefined && (olderThan === null || at < olderThan)) olderThan = at
      }
    }
    const joined = new Set(added)
    const ids = from.filter((c) => joined.has(c) || carried.has(c.id) || (olderThan !== null && c.at < olderThan && !isNew(c)))
    if (ids.length === 0) return
    // An item keeps its id until a comment joins it, so answering part of it never re-raises it.
    const own = new Set(prevItem?.commentIds)
    const other = kind === 'pending-at-start' ? undefined : byKind.get(kind === 'feedback' ? 'untrusted-comment' : 'feedback')
    const arrived = ids.filter((c) => !joined.has(c) && !own.has(c.id) && other?.commentIds.includes(c.id))
    const isReplaced = arrived.length > 0 && (!prevItem || prevItem.id in dismissed)
    const anchor = added.length > 0 ? newest(added).id : isReplaced ? newest(arrived).id : prevItem?.anchor ?? newest(ids).id
    if (added.length === 0 && isReplaced) moved.push(kind)
    const hold = prevItem?.hold ?? (arrived.length > 0 ? other?.hold : undefined)
    add(kind, anchor, commentsReason(ids), newestIds(ids), hold ?? (kind === 'pending-at-start' ? undefined : holdFor(added, ids.length > added.length)))
  }
  const openTrusted = open.filter((c) => trusted.has(c) && !atStart.has(c))
  const openOthers = open.filter((c) => !trusted.has(c) && !atStart.has(c))
  carry('feedback', openTrusted, held ? [] : openTrusted.filter(isNew))
  carry('untrusted-comment', openOthers, openOthers.filter(isNew))
  carry('pending-at-start', open, [], pendingIds)

  const kept = held ? others.filter((c) => !(trusted.has(c) && isNew(c))) : others
  return { seen: kept.map((c) => prints.get(c)!).join(''), atStart: others.filter((c) => atStart.has(c)).map((c) => prints.get(c)!).join(''), resolved, moved }
}

// Who counts is kept once learned, so a reviewer stays trusted after their review request is gone.
function actingOf(rec: PrRecord | undefined, snap: PrSnapshot, learned: string[], me: string): string[] {
  const known = rec?.acting ?? []
  const found = [...snap.requestedByMe, ...learned].map((l) => l.toLowerCase()).filter((l) => !sameLogin(l, me))
  return [...new Set([...known, ...found])].slice(0, ACTING_KEPT).sort()
}

function openPr(
  prev: WatchState, snap: PrSnapshot, rec: PrRecord | undefined, old: Item[], learned: string[], me: string, cfg: Config, now: number,
) {
  const fresh = !prev.started[snap.host] || rec === undefined
  const live = old.filter((i) => i.kind !== 'merged' && i.kind !== 'closed')
  const { out, add } = makeItems(snap.key, live, now)
  const acting = actingOf(rec, snap, learned, me)
  const { seen, atStart, resolved, moved } = commentItems(snap, rec, acting, fresh, live, prev.dismissed, me, cfg, now, add)

  const sha = snap.headSha
  const keepSameHead = (kind: ItemKind) => {
    const i = live.find((x) => x.kind === kind && x.anchor === sha)
    if (i) out.push(i)
  }
  if (snap.decision === 'CHANGES_REQUESTED') {
    if (snap.changesRequestedBy !== null) add('changes-requested', snap.changesRequestedBy, 'changes requested')
    else {
      const i = live.find((x) => x.kind === 'changes-requested')
      if (i) out.push(i)
    }
  }
  if (snap.mergeable === 'CONFLICTING') add('conflict', sha, 'merge conflict')
  else if (snap.mergeable === 'UNKNOWN') keepSameHead('conflict')
  if (snap.checks === 'FAILURE') add('checks-failed', sha, 'checks failing')
  else if (snap.checks === 'PENDING') keepSameHead('checks-failed')
  if (snap.decision === 'APPROVED' && snap.mergeable !== 'CONFLICTING' && snap.checks !== 'FAILURE') {
    if (snap.mergeable === 'MERGEABLE' && (snap.checks === 'SUCCESS' || snap.checks === 'NONE')) add('ready-to-merge', sha, 'ready to merge')
    else keepSameHead('ready-to-merge')
  }

  const record: PrRecord = {
    key: snap.key, host: snap.host, owner: snap.owner, repo: snap.repo, number: snap.number,
    url: snap.url, title: [...snap.title].slice(0, TITLE_MAX).join(''),
    isDraft: snap.isDraft, state: 'OPEN', headSha: sha,
    mergeable: snap.mergeable, decision: snap.decision, checks: snap.checks,
    seen, resolved, isTruncated: snap.isTruncated,
    firstSeen: rec?.firstSeen ?? now, closedAt: null, lookupFailedSince: null,
    acting, atStart, readAt: now,
  }
  return { record, items: out, moved: out.filter((i) => moved.includes(i.kind)).map((i) => i.id) }
}

function closePr(rec: PrRecord, state: 'MERGED' | 'CLOSED', old: Item[], now: number, reason?: string) {
  if (rec.closedAt !== null) return { record: rec, items: old }
  const kind = state === 'MERGED' ? 'merged' : 'closed'
  const { out, add } = makeItems(rec.key, old, now)
  add(kind, rec.headSha, reason ?? kind)
  return { record: { ...rec, state, closedAt: now, lookupFailedSince: null }, items: out }
}

const compareItems = (a: Item, b: Item): number =>
  a.pr < b.pr ? -1 : a.pr > b.pr ? 1 : KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

export function nextState(
  prev: WatchState, host: string, me: string, prs: PrSnapshot[], missing: Record<PrKey, Lookup | null>, cfg: Config, now: number,
  learned: Record<PrKey, string[]> = {},
): { state: WatchState; raised: Item[] } {
  const oldItems = new Map<PrKey, Item[]>()
  for (const i of prev.items) {
    const list = oldItems.get(i.pr)
    if (list) list.push(i)
    else oldItems.set(i.pr, [i])
  }
  const records: Record<PrKey, PrRecord> = {}
  const kept: Item[] = []
  const produced: Item[] = []
  // Items whose comments the person was told about under another kind.
  const told = new Set<string>()
  const put = (r: { record: PrRecord; items: Item[]; moved?: string[] }) => {
    for (const id of r.moved ?? []) told.add(id)
    records[r.record.key] = r.record
    produced.push(...r.items)
  }
  const handled = new Set<PrKey>()
  // An open PR's merged or closed entries are forgotten, so closing it again at the
  // same head raises it again. Its record may be gone already (a dismissed close).
  const openNow = new Set<PrKey>()

  for (const snap of prs) {
    if (snap.host !== host || handled.has(snap.key)) continue
    handled.add(snap.key)
    const rec = prev.prs[snap.key]
    const old = oldItems.get(snap.key) ?? []
    if (snap.state !== 'OPEN') {
      // Not put when I merged it: the record and its items go, like a lookup's MERGED_BY_ME.
      if (rec && !snap.mergedByMe) put(closePr(rec, snap.state, old, now))
    } else if (isWatched(cfg, snap)) {
      openNow.add(snap.key)
      put(openPr(prev, snap, rec, old, learned[snap.key] ?? [], me, cfg, now))
    }
  }

  for (const [key, state] of Object.entries(missing)) {
    const rec = prev.prs[key]
    if (handled.has(key) || !rec || rec.host !== host) continue
    handled.add(key)
    const old = oldItems.get(key) ?? []
    // Not put: the record and its items go, and the next prune drops their remembered ids.
    if (state === 'MERGED_BY_ME') continue
    if (state === null) {
      const failedSince = rec.lookupFailedSince ?? now
      const record = { ...rec, lookupFailedSince: failedSince, lastLookupAt: now }
      if (rec.closedAt === null && now - failedSince >= LOOKUP_GIVE_UP) put(closePr(record, 'CLOSED', old, now, 'no longer visible'))
      else put({ record, items: old })
    } else if (state === 'OPEN') {
      if (!isWatched(cfg, rec)) continue
      openNow.add(key)
      put({
        record: { ...rec, state, closedAt: null, lookupFailedSince: null, lastLookupAt: now },
        items: old.filter((i) => !CLOSE_KINDS.has(i.kind)),
      })
    } else {
      put(closePr(rec, state, old, now))
    }
  }

  // Records the caller did not mention (other hosts, closed PRs awaiting dismissal) stay as they were.
  for (const [key, rec] of Object.entries(prev.prs)) {
    if (rec.host === host && handled.has(key)) continue
    records[key] = rec
    kept.push(...(oldItems.get(key) ?? []))
  }

  // Ids are `${kind}:${key}:${anchor}`; kinds and keys hold no colon.
  const closeOfReopened = (id: string): boolean => {
    const first = id.indexOf(':')
    const second = id.indexOf(':', first + 1)
    return first > 0 && second > first && CLOSE_KINDS.has(id.slice(0, first)) && openNow.has(id.slice(first + 1, second))
  }
  const forget = (m: Record<string, number>) => Object.fromEntries(Object.entries(m).filter(([id]) => !closeOfReopened(id)))
  const notified = forget(prev.notified)
  const dismissed = forget(prev.dismissed)
  const raised: Item[] = []
  for (const i of produced.sort(compareItems)) {
    if (i.id in notified || i.id in dismissed) continue
    notified[i.id] = now
    if (!told.has(i.id)) raised.push(i)
  }
  return {
    state: {
      ...prev,
      started: { ...prev.started, [host]: true },
      prs: records,
      items: [...kept, ...produced].sort(compareItems),
      notified,
      dismissed,
    },
    raised,
  }
}

export function applyDismiss(s: WatchState, r: Request, now: number): WatchState {
  const ofPr = s.items.filter((i) => i.pr === r.pr)
  const ids = r.itemIds.filter((id) => ofPr.some((i) => i.id === id))
  if (ids.length === 0) return s
  const dismissed = { ...s.dismissed }
  for (const id of ids) dismissed[id] ??= now
  const rec = s.prs[r.pr]
  if (rec && rec.closedAt !== null && ofPr.every((i) => i.id in dismissed)) {
    const { [r.pr]: _gone, ...prs } = s.prs
    return { ...s, prs, items: s.items.filter((i) => i.pr !== r.pr), dismissed }
  }
  return { ...s, dismissed }
}

export function prune(s: WatchState, now: number): WatchState {
  const prs: Record<PrKey, PrRecord> = {}
  for (const [key, rec] of Object.entries(s.prs)) {
    if (rec.closedAt === null || now - rec.closedAt <= CLOSED_KEPT) prs[key] = rec
  }
  const items = s.items.filter((i) => prs[i.pr] !== undefined)
  const live = new Set(items.map((i) => i.id))
  // Ids are `${kind}:${key}:${anchor}`; kinds and keys hold no colon, anchors may.
  const keep = (id: string, at: number): boolean => {
    const first = id.indexOf(':')
    const second = id.indexOf(':', first + 1)
    if (first < 0 || second < 0) return false
    const kind = id.slice(0, first)
    const rec = prs[id.slice(first + 1, second)]
    if (!rec) return false
    if (SHA_KINDS.has(kind)) return id.slice(second + 1) === rec.headSha
    // Once a comment item is gone its id returns only for an edited or re-fetched comment, which is new anyway.
    if (COMMENT_KINDS.has(kind)) return live.has(id)
    if (CLOSE_KINDS.has(kind)) return true
    return live.has(id) || now - at <= ENTRY_BACKSTOP
  }
  const filter = (m: Record<string, number>) => Object.fromEntries(Object.entries(m).filter(([id, at]) => keep(id, at)))
  return { ...s, prs, items, dismissed: filter(s.dismissed), notified: filter(s.notified) }
}
