import type { Kv } from './deps'
import { emptyState } from './items'
import type { Lock, Request, WatchState } from './types'

export const STALE_MS = 5 * 60_000
export const HEARTBEAT_MS = 60_000
export const STATE_KEY = 'state'
export const LOCK_KEY = 'lock'
export const REQUEST_PREFIX = 'req:'

const REQUEST_MAX_AGE_MS = 24 * 60 * 60_000
const DUPLICATE_WINDOW_MS = 60_000
const TAKE_ATTEMPTS = 3

type Me = { holder: string; generation: number }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function asState(value: unknown): WatchState {
  if (!isObject(value) || value.version !== 1) return emptyState()
  const maps = ['started', 'login', 'prs', 'dismissed', 'notified', 'errors', 'backoff', 'watchedOf']
  if (!maps.every((k) => isObject(value[k]))) return emptyState()
  if (!Array.isArray(value.items) || typeof value.lastPoll !== 'number') return emptyState()
  return value as unknown as WatchState
}

function asLock(value: unknown): Lock | null {
  if (!isObject(value)) return null
  const strings = ['holder', 'sessionId', 'machine'].every((k) => typeof value[k] === 'string')
  const numbers = ['generation', 'startedAt', 'heartbeat'].every((k) => typeof value[k] === 'number')
  return strings && numbers && typeof value.released === 'boolean' ? (value as unknown as Lock) : null
}

// The generation of an unparseable lock is still honoured so it never goes backwards.
const previousGeneration = (raw: unknown): number =>
  isObject(raw) && typeof raw.generation === 'number' && Number.isFinite(raw.generation) ? raw.generation : 0

const heldBy = (lock: Lock | null, me: Me): lock is Lock =>
  lock !== null && lock.holder === me.holder && lock.generation === me.generation && !lock.released

// A later pr-watch wrote it; this one must neither read it as its own nor overwrite it.
const isNewer = (value: unknown): boolean =>
  isObject(value) && typeof value.version === 'number' && value.version > 1

// Rejects when the store does.
export async function readState(kv: Kv): Promise<{ state: WatchState; version: number; newer: boolean }> {
  const read = await kv.getVersioned(STATE_KEY)
  return { state: asState(read.value), version: read.version, newer: isNewer(read.value) }
}

export async function peekStateOf(kv: Kv): Promise<{ state: WatchState; newer: boolean }> {
  try {
    const value = await kv.get(STATE_KEY)
    return { state: asState(value), newer: isNewer(value) }
  } catch {
    return { state: emptyState(), newer: false }
  }
}

export async function peekState(kv: Kv): Promise<WatchState> {
  return (await peekStateOf(kv)).state
}

// A heartbeat far in the future (a clock set wrong) would otherwise never go stale.
export const isStale = (lock: Lock | null, now: number): boolean =>
  lock === null || lock.released || !(Math.abs(now - lock.heartbeat) <= STALE_MS)

export async function writeState(
  kv: Kv, s: WatchState, ifVersion: number,
): Promise<{ ok: true; version: number } | { ok: false; reason: 'moved' | 'refused' }> {
  try {
    const result = await kv.set(STATE_KEY, s, ifVersion)
    return result.isSet ? { ok: true, version: result.version } : { ok: false, reason: 'moved' }
  } catch {
    return { ok: false, reason: 'refused' }
  }
}

// Rejects when the store does.
export async function readLock(kv: Kv): Promise<{ lock: Lock | null; version: number }> {
  const read = await kv.getVersioned(LOCK_KEY)
  return { lock: asLock(read.value), version: read.version }
}

export async function peekLock(kv: Kv): Promise<Lock | null> {
  try {
    return asLock(await kv.get(LOCK_KEY))
  } catch {
    return null
  }
}

export async function takeLock(
  kv: Kv, me: { holder: string; sessionId: string; machine: string }, now: number,
): Promise<{ ok: true; generation: number } | { ok: false; holder: Lock | null }> {
  try {
    for (let attempt = 0; attempt < TAKE_ATTEMPTS; attempt++) {
      const read = await kv.getVersioned(LOCK_KEY)
      const current = asLock(read.value)
      const available = isStale(current, now) || current?.holder === me.holder
      if (!available) return { ok: false, holder: current }
      const generation = previousGeneration(read.value) + 1
      const next: Lock = {
        holder: me.holder, generation, sessionId: me.sessionId, machine: me.machine,
        startedAt: now, heartbeat: now, released: false,
      }
      if ((await kv.set(LOCK_KEY, next, read.version)).isSet) return { ok: true, generation }
    }
  } catch {
    return { ok: false, holder: null }
  }
  return { ok: false, holder: null }
}

export async function beat(kv: Kv, me: Me, now: number): Promise<'ok' | 'lost' | 'retry'> {
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const read = await kv.getVersioned(LOCK_KEY)
      const current = asLock(read.value)
      if (!heldBy(current, me)) return 'lost'
      if ((await kv.set(LOCK_KEY, { ...current, heartbeat: now }, read.version)).isSet) return 'ok'
    }
    return 'retry'
  } catch {
    return 'retry'
  }
}

export async function ownsLock(kv: Kv, me: Me): Promise<boolean> {
  try {
    return heldBy(await peekLock(kv), me)
  } catch {
    return false
  }
}

export async function releaseLock(kv: Kv, me: Me): Promise<void> {
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const read = await kv.getVersioned(LOCK_KEY)
      const current = asLock(read.value)
      if (!heldBy(current, me)) return
      if ((await kv.set(LOCK_KEY, { ...current, released: true }, read.version)).isSet) return
    }
  } catch {
    // Not releasing only delays the next watcher until the heartbeat goes stale.
  }
}

// crypto is a global of the hooks-module runtime (claude-code.d.ts, `var crypto`).
function randomHex8(): string {
  return [...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, '0')).join('')
}

// Rejects when the store does.
export async function addRequest(kv: Kv, r: Request): Promise<void> {
  await kv.set(`${REQUEST_PREFIX}${r.at}-${randomHex8()}`, r, 0)
}

// 'other' for a well-formed request of a kind a later pr-watch added: that version handles it.
function asRequest(value: unknown): Request | 'other' | null {
  if (!isObject(value) || typeof value.kind !== 'string') return null
  if (value.kind !== 'dismiss') return 'other'
  if (typeof value.pr !== 'string' || typeof value.at !== 'number') return null
  const ids = value.itemIds
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) return null
  return { kind: 'dismiss', pr: value.pr, itemIds: ids as string[], at: value.at }
}

const signature = (r: Request): string => JSON.stringify([r.kind, r.pr, [...r.itemIds].sort()])

export async function pendingRequests(kv: Kv, now: number): Promise<{ key: string; r: Request }[]> {
  const found: { key: string; r: Request }[] = []
  try {
    for (const key of (await kv.keys()).filter((k) => k.startsWith(REQUEST_PREFIX))) {
      const r = asRequest(await kv.get(key))
      if (r === 'other') continue
      if (r === null || now - r.at > REQUEST_MAX_AGE_MS) await kv.del(key)
      else found.push({ key, r })
    }
    found.sort((a, b) => a.r.at - b.r.at || (a.key < b.key ? -1 : 1))
    const earliest = new Map<string, number[]>()
    const kept: { key: string; r: Request }[] = []
    for (const entry of found) {
      const sig = signature(entry.r)
      const group = earliest.get(sig) ?? []
      if (group.some((at) => entry.r.at - at <= DUPLICATE_WINDOW_MS)) {
        await kv.del(entry.key)
        continue
      }
      group.push(entry.r.at)
      earliest.set(sig, group)
      kept.push(entry)
    }
    return kept
  } catch {
    return found
  }
}

export async function clearRequests(kv: Kv, keys: string[]): Promise<void> {
  for (const key of keys) {
    try {
      await kv.del(key)
    } catch {
      // A request left behind is re-applied harmlessly: dismissing is idempotent.
    }
  }
}
