import { fingerprint } from './config'
import type { Kv } from './deps'
import type { Job, PrKey } from './types'

export const JOB_PREFIX = 'job:'
// A fixer still at work after this is taken to have died with its session.
export const WORKING_MS = 60 * 60_000

export type Held = { job: Job; version: number }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isString = (v: unknown): v is string => typeof v === 'string'
const isEvery = (v: unknown, is: (x: unknown) => boolean): boolean => Array.isArray(v) && v.every(is)
const isOneOf = (v: unknown, of: string[]): boolean => isString(v) && of.includes(v)

const TEXTS = ['pr', 'host', 'owner', 'repo', 'dir', 'sessionId', 'why', 'prNode', 'login', 'head', 'headRef', 'headRepo', 'summary']
const TEXTS_OR_NULL = ['agentId', 'commit', 'shown']

function asJob(v: unknown): Job | null {
  if (!isObject(v) || v.version !== 1) return null
  const ok = TEXTS.every((k) => isString(v[k]))
    && TEXTS_OR_NULL.every((k) => v[k] === null || isString(v[k]))
    && isString(v.id) && /^[0-9a-f]{16}$/.test(v.id)
    && Number.isFinite(v.number) && Number.isFinite(v.at) && typeof v.isPushed === 'boolean'
    && isOneOf(v.stage, ['working', 'ready', 'sending', 'failed'])
    && isEvery(v.left, (l) => isObject(l) && isString(l.ref) && isString(l.text))
    && isEvery(v.comments, (c) => isObject(c) && isString(c.ref) && isString(c.id) && isString(c.author) && (c.threadId === null || isString(c.threadId)))
    && isEvery(v.replies, (r) => isObject(r) && isString(r.ref) && isString(r.text) && isOneOf(r.sent, ['no', 'sending', 'yes']))
  return ok ? (v as unknown as Job) : null
}

export const jobKey = (pr: PrKey): string => JOB_PREFIX + fingerprint(pr, 'a') + fingerprint('b', pr)

export function isOver(job: Job, now: number): boolean {
  if (job.stage === 'failed') return true
  // A time ahead of now is a clock set back; it must not hold the PR for hours.
  return job.stage === 'working' && (job.at > now || now - job.at >= WORKING_MS)
}

export async function readJob(kv: Kv, pr: PrKey): Promise<Held | 'unreadable' | null> {
  const { value, version } = await kv.getVersioned(jobKey(pr))
  if (value === undefined || value === null) return null
  const job = asJob(value)
  return job !== null && job.pr === pr ? { job, version } : 'unreadable'
}

export async function listJobs(kv: Kv): Promise<Job[]> {
  try {
    const jobs: Job[] = []
    for (const key of (await kv.keys()).filter((k) => k.startsWith(JOB_PREFIX))) {
      const job = asJob(await kv.get(key))
      if (job !== null) jobs.push(job)
    }
    return jobs.sort((a, b) => a.at - b.at || (a.pr < b.pr ? -1 : 1))
  } catch {
    return []
  }
}

// For showing: one that died with its session counts as failed.
export async function jobStages(kv: Kv, now: number): Promise<{ pr: PrKey; stage: Job['stage'] }[]> {
  return (await listJobs(kv)).map((job) => ({ pr: job.pr, stage: isOver(job, now) ? 'failed' : job.stage }))
}

// Rejects when the store does.
export async function claimJob(kv: Kv, job: Job, now: number): Promise<boolean> {
  if ((await kv.set(jobKey(job.pr), job, 0)).isSet) return true
  const held = await readJob(kv, job.pr)
  if (held === null || held === 'unreadable' || !isOver(held.job, now)) return false
  return (await saveJob(kv, held, job)) !== null
}

// Null when the job changed since it was read.
export async function saveJob(kv: Kv, held: Held, job: Job): Promise<Held | null> {
  const { isSet, version } = await kv.set(jobKey(job.pr), job, held.version)
  return isSet ? { job, version } : null
}

export const dropJob = (kv: Kv, held: Held): Promise<boolean> => kv.del(jobKey(held.job.pr), held.version)
