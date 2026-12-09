import type { PluginOptions } from 'claude-code'

import type { PrSnapshot } from './types'

export type Config = {
  hosts: string[]
  include: string[]
  exclude: string[]
  includeDrafts: boolean
  trustedReviewers: string[]
  pollMinutes: number
  quietMinutes: number
  notify: boolean
  openPanel: 'watcher' | 'all' | 'never'
}

const DEFAULT_HOST = 'github.com'
const DEFAULT_POLL_MINUTES = 5
const MIN_POLL_MINUTES = 2
const DEFAULT_QUIET_MINUTES = 10

const ALLOWED = /^[A-Za-z0-9._/#-]+$/

// Entries end up in search text and comparisons, so anything outside a login,
// repository or host spelling is dropped rather than escaped.
function list(value: unknown, lowerCase: boolean): string[] {
  if (typeof value !== 'string') return []
  return value
    .split(/[\s,]+/)
    .filter((entry) => ALLOWED.test(entry))
    .map((entry) => (lowerCase ? entry.toLowerCase() : entry))
}

function minutes(value: unknown, fallback: number, least: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  return Number.isFinite(n) ? Math.max(least, n) : fallback
}

export function parseConfig(options: PluginOptions): Config {
  // A host becomes an argv element for gh, where a leading dash would read as a flag.
  const hosts = list(options.hosts, true).filter((host) => !host.startsWith('-'))
  return {
    hosts: hosts.length > 0 ? hosts : [DEFAULT_HOST],
    include: list(options.include, false),
    exclude: list(options.exclude, false),
    includeDrafts: options.includeDrafts === true || options.includeDrafts === 'true',
    trustedReviewers: list(options.trustedReviewers, false),
    pollMinutes: minutes(options.pollMinutes, DEFAULT_POLL_MINUTES, MIN_POLL_MINUTES),
    quietMinutes: minutes(options.quietMinutes, DEFAULT_QUIET_MINUTES, 0),
    notify: options.notify !== 'off',
    openPanel: options.openPanel === 'all' || options.openPanel === 'never' ? options.openPanel : 'watcher',
  }
}

export function isWatched(cfg: Config, s: Pick<PrSnapshot, 'owner' | 'repo' | 'number' | 'isDraft'>): boolean {
  if (s.isDraft && !cfg.includeDrafts) return false
  const names = [s.owner, `${s.owner}/${s.repo}`, `${s.owner}/${s.repo}#${s.number}`].map((n) => n.toLowerCase())
  const matches = (entries: string[]) => entries.some((entry) => names.includes(entry.toLowerCase()))
  if (cfg.include.length > 0 && !matches(cfg.include)) return false
  return !matches(cfg.exclude)
}

// FNV-1a, 32 bits: a short stable tag for `${id}@${updatedAt}`, not a security hash.
export function fingerprint(id: string, updatedAt: string): string {
  let hash = 0x811c9dc5
  for (const byte of new TextEncoder().encode(`${id}@${updatedAt}`)) {
    hash = Math.imul(hash ^ byte, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}
