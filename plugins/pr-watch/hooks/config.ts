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
  teamExpansionLimit: number
  rebaseApproved: boolean
}

const DEFAULT_HOST = 'github.com'
const DEFAULT_POLL_MINUTES = 5
const MIN_POLL_MINUTES = 2
// A timer longer than 2^31-1 ms fires at once, so a huge value would poll in a tight loop.
const MAX_POLL_MINUTES = 24 * 60
const DEFAULT_QUIET_MINUTES = 10
const DEFAULT_TEAM_LIMIT = 10
// GitHub gives 100 members at most in one call, so a larger limit could not be told from a larger team.
const MAX_TEAM_LIMIT = 99

const ALLOWED = /^[A-Za-z0-9._/#-]+$/
// Tested before lower-casing, which maps a few non-ASCII letters (the Kelvin sign) to ASCII.
const HOST = /^[A-Za-z0-9][A-Za-z0-9.-]*$/

// Entries end up in search text and comparisons, so anything outside a login,
// repository or host spelling is dropped rather than escaped.
function list(value: unknown, allowed = ALLOWED): string[] {
  if (typeof value !== 'string') return []
  return value.split(/[\s,]+/).filter((entry) => allowed.test(entry))
}

function bounded(value: unknown, fallback: number, least: number, most = Infinity): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  return Number.isFinite(n) ? Math.min(most, Math.max(least, n)) : fallback
}

export function parseConfig(options: PluginOptions): Config {
  // A host becomes an argv element for gh, where a leading dash would read as a flag,
  // and part of the URLs the panel links to.
  const hosts = list(options.hosts, HOST).map((host) => host.toLowerCase())
  return {
    hosts: hosts.length > 0 ? hosts : [DEFAULT_HOST],
    include: list(options.include),
    exclude: list(options.exclude),
    includeDrafts: options.includeDrafts === true || options.includeDrafts === 'true',
    trustedReviewers: list(options.trustedReviewers),
    pollMinutes: bounded(options.pollMinutes, DEFAULT_POLL_MINUTES, MIN_POLL_MINUTES, MAX_POLL_MINUTES),
    quietMinutes: bounded(options.quietMinutes, DEFAULT_QUIET_MINUTES, 0),
    notify: options.notify !== 'off',
    openPanel: options.openPanel === 'all' || options.openPanel === 'never' ? options.openPanel : 'watcher',
    teamExpansionLimit: Math.floor(bounded(options.teamExpansionLimit, DEFAULT_TEAM_LIMIT, 0, MAX_TEAM_LIMIT)),
    rebaseApproved: options.rebaseApproved !== false && options.rebaseApproved !== 'false',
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
// It runs for every comment on every poll, so ASCII text, which GitHub ids and
// timestamps always are, skips the encoder: below 0x80 a UTF-16 unit is its own UTF-8 byte.
const encoder = new TextEncoder()
export function fingerprint(id: string, updatedAt: string): string {
  const text = `${id}@${updatedAt}`
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0x80) return fnvBytes(encoder.encode(text))
    hash = Math.imul(hash ^ code, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

function fnvBytes(bytes: Uint8Array): string {
  let hash = 0x811c9dc5
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0
  return hash.toString(16).padStart(8, '0')
}
