import type { Elements, RenderSurface } from 'claude-code'

import type { Run } from './deps'
import { isStale } from './store'
import type { Health, HostError, Item, ItemKind, Job, Lock, PrKey, PrRecord, PrWatchView, WatchState } from './types'
import { verdict } from './verdict'

const MIN = 60_000
const STATUS_COLUMNS = 80
const TITLE_COLUMNS = 60
const LABEL_COLUMNS = 60
const OPEN_TIMEOUT_MS = 10_000

const LINE_BREAKS = /[\t\n\v\f\r\u2028\u2029]/g
// C0 and C1 controls, soft hyphen, grapheme joiner, Arabic letter mark, Hangul fillers,
// Mongolian vowel separator, zero-width and bidi marks, word joiner and invisible operators,
// bidi isolates, deprecated format marks, BOM, annotation marks, tag characters.
export const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\u3164\ufeff\uffa0\ufff9-\ufffb\u{E0000}-\u{E007F}]/gu

// East Asian wide ranges, and the symbol and emoji blocks whole: a symbol
// counted wide that draws narrow only costs a column, the reverse wraps the row.
const WIDE: [number, number][] = [
  [0x1100, 0x115f], [0x231a, 0x231b], [0x2329, 0x232a], [0x23e9, 0x23f3], [0x25fd, 0x25fe], [0xfe10, 0xfe19], [0x2600, 0x27bf], [0x2b00, 0x2bff], [0x2e80, 0x303e], [0x3041, 0x33ff],
  [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa000, 0xa4cf], [0xac00, 0xd7a3], [0xf900, 0xfaff],
  [0xfe30, 0xfe4f], [0xff00, 0xff60], [0xffe0, 0xffe6], [0x1f000, 0x1faff], [0x20000, 0x3fffd],
]
const columnsOf = (cp: number): number => (WIDE.some(([lo, hi]) => cp >= lo && cp <= hi) ? 2 : 1)

export function safeLine(text: string, maxColumns: number): string {
  const chars = [...text.replace(LINE_BREAKS, ' ').replace(INVISIBLE, '')]
    // A lone surrogate is left over from a cut and draws as garbage.
    .filter((c) => { const cp = c.codePointAt(0)!; return cp < 0xd800 || cp > 0xdfff })
  const clean = chars.join('').replace(/\s+/g, ' ').trim()
  let used = 0
  let out = ''
  for (const c of clean) {
    used += columnsOf(c.codePointAt(0)!)
    if (used > maxColumns) return cutTo(out, maxColumns - 1) + '…'
    out += c
  }
  return out
}

function cutTo(text: string, columns: number): string {
  let used = 0
  let out = ''
  for (const c of text) {
    used += columnsOf(c.codePointAt(0)!)
    if (used > columns) break
    out += c
  }
  return out
}

// Strict on purpose: only a pull request's own page, with owner and repository as
// GitHub spells them. The URL reaches rundll32, explorer, wslview or xdg-open, which
// read quotes, `$`, `;`, `&` and the like, so anything else is drawn as plain text.
const SAFE_URL = /^https:\/\/([A-Za-z0-9.-]+)\/[A-Za-z0-9][A-Za-z0-9_-]*\/(?!\.\.?\/)[A-Za-z0-9._-]+\/pull\/\d{1,10}$/
export function linkFor(url: string, hosts: string[]): string | null {
  const m = SAFE_URL.exec(url)
  if (!m) return null
  const host = m[1]!.toLowerCase()
  return hosts.some((h) => h.toLowerCase() === host) ? url : null
}

export function openerArgv(platform: string, url: string): string[][] {
  switch (platform) {
    case 'windows': return [['rundll32', 'url.dll,FileProtocolHandler', url]]
    case 'macos': return [['open', url]]
    case 'wsl': return [['wslview', url], ['explorer.exe', url]]
    case 'linux': return [['xdg-open', url]]
    default: return []
  }
}

export async function openUrl(run: Run, platform: string, url: string): Promise<boolean> {
  for (const argv of openerArgv(platform, url)) {
    try {
      const out = await run(argv, { timeoutMs: OPEN_TIMEOUT_MS })
      // explorer.exe exits 1 even when it has opened the page.
      if (out.exitCode === 0 || argv[0] === 'explorer.exe') return true
    } catch {
      // Not installed or no answer: try the next opener.
    }
  }
  return false
}

const CATEGORY: Record<ItemKind, string> = {
  'feedback': 'feedback',
  'untrusted-comment': 'untrusted comment',
  'changes-requested': 'changes requested',
  'conflict': 'conflict',
  'checks-failed': 'checks failed',
  'ready-to-merge': 'ready to merge',
  'merged': 'merged',
  'closed': 'closed',
  'pending-at-start': 'pending feedback',
}
export const category = (kind: string): string => (CATEGORY as Record<string, string>)[kind] ?? 'update'

// What Claude can be asked to handle.
export const isHandled = (i: Item): boolean => i.kind === 'feedback' || i.kind === 'pending-at-start'

export interface Groups {
  needs: { rec: PrRecord; items: Item[] }[]
  waiting: PrRecord[]
  quiet: PrRecord[]
}

export function groups(s: WatchState): Groups {
  const live = new Map<PrKey, Item[]>()
  for (const i of s.items) {
    if (i.id in s.dismissed || !s.prs[i.pr]) continue
    live.set(i.pr, [...(live.get(i.pr) ?? []), i])
  }
  const needs = [...live].map(([pr, items]) => ({ rec: s.prs[pr]!, items }))
    .sort((a, b) => oldest(a.items) - oldest(b.items) || (a.rec.key < b.rec.key ? -1 : 1))
  const open = Object.values(s.prs)
    .filter((r) => !live.has(r.key) && r.closedAt === null && r.state === 'OPEN')
    .sort((a, b) => (a.key < b.key ? -1 : 1))
  const isWaiting = (r: PrRecord) => r.decision === 'REVIEW_REQUIRED' || r.decision === null
  return { needs, waiting: open.filter(isWaiting), quiet: open.filter((r) => !isWaiting(r)) }
}

const oldest = (items: Item[]): number => Math.min(...items.map((i) => i.since))
const minutes = (ms: number): number => Math.max(0, Math.floor(ms / MIN))

function hostError(host: string, e: HostError): string {
  switch (e.kind) {
    case 'gh-missing': return 'gh not found'
    case 'auth': return `gh login expired (${host})`
    case 'rate-limit': return `rate limited (${host}), retrying`
    case 'network': return `can't reach ${host}`
    case 'timeout': return `${host} timed out`
    case 'partial': return `some orgs need SSO (${host})`
    default: return `GitHub answered unexpectedly (${host})`
  }
}

// The state as the configured hosts see it. A host removed from the settings keeps
// its records in the store, so adding it back shows them again; here they are hidden.
export function visible(s: WatchState, hosts: string[]): WatchState {
  const on = new Set(hosts.map((h) => h.toLowerCase()))
  const prs = Object.fromEntries(Object.entries(s.prs).filter(([, r]) => on.has(r.host)))
  const byHost = <T,>(m: Record<string, T>) => Object.fromEntries(Object.entries(m).filter(([h]) => on.has(h)))
  return {
    ...s, prs, items: s.items.filter((i) => prs[i.pr] !== undefined),
    errors: byHost(s.errors), watchedOf: byHost(s.watchedOf),
  }
}

const repliesNote = (n: number): string => `${n} ${n === 1 ? 'reply' : 'replies'} unconfirmed`

export function statusText(
  s: WatchState, lock: Lock | null, health: Health | null, now: number, pollMinutes: number, newer = false, unconfirmed = 0, ready = 0,
): string | undefined {
  const text = watchText(s, lock, health, now, pollMinutes, newer)
  const notes = [
    ...(ready > 0 ? [`${ready} ${ready === 1 ? 'fix' : 'fixes'} ready`] : []),
    ...(unconfirmed > 0 ? [repliesNote(unconfirmed)] : []),
  ].join(' · ')
  if (notes === '') return text
  return safeLine(text === undefined ? `PR watch: ${notes}` : `${text} · ${notes}`, STATUS_COLUMNS)
}

function watchText(
  s: WatchState, lock: Lock | null, health: Health | null, now: number, pollMinutes: number, newer: boolean,
): string | undefined {
  if (newer) return 'PR watch: state is from a newer pr-watch'
  if (health?.saveFailedAt != null) return "PR watch: can't save state"
  if (health?.tookOver) return 'PR watch: another session took over'
  if (health?.pollFailing) return `PR watch: poll failed while ${health.pollFailing}`
  const watched = Object.keys(s.prs).length > 0 || s.items.length > 0
  if (lock === null || isStale(lock, now)) {
    if (!watched) return undefined
    const from = lock === null || lock.released || lock.heartbeat > now ? s.lastPoll : lock.heartbeat
    return `PR watch: watcher stopped ${minutes(now - from)} min ago`
  }
  // A watcher that has just started or resumed has not had time to poll.
  const since = Math.max(s.lastPoll, lock.startedAt)
  if (now - since > (2 * pollMinutes + 1) * MIN) {
    return `PR watch: watcher stalled, last poll ${minutes(now - since)} min ago`
  }
  const g = groups(s)
  const parts = [`PR watch: ${g.needs.length} need you`, `${g.waiting.length} waiting`]
  const firstError = Object.entries(s.errors).sort(([a], [b]) => (a < b ? -1 : 1))[0]
  if (firstError) parts.push(hostError(firstError[0], firstError[1]))
  const reads = Object.values(s.watchedOf)
  if (reads.some((r) => r.shown < r.total)) {
    const sum = (f: (r: { shown: number; total: number }) => number) => reads.reduce((n, r) => n + f(r), 0)
    parts.push(`showing ${sum((r) => r.shown)} of ${sum((r) => r.total)}`)
  }
  if (health?.notifyFailing) parts.push('notifications failing')
  return safeLine(parts.join(' · '), STATUS_COLUMNS)
}

function age(ms: number): string {
  const m = minutes(ms)
  if (m < 60) return `${m}m`
  if (m < 48 * 60) return `${Math.floor(m / 60)}h`
  return `${Math.floor(m / (24 * 60))}d`
}

const AUTO_NOTE = '[auto]: a later version will handle this itself. Nothing is done by itself yet.'

function label(item: Item, rec: PrRecord, rebaseApproved: boolean): string {
  const v = verdict(item, rec, rebaseApproved)
  const why = v.auto ? ' [auto]' : v.why !== '' ? ` (${v.why})` : ''
  return category(item.kind) + why
}

type Els = Pick<Elements[RenderSurface], 'Box' | 'Text' | 'Button' | 'Link'>
export interface PanelProps {
  view: PrWatchView; now: number; hosts: string[]; columns: number
  rebaseApproved: boolean
  onOpen: (url: string) => void
  onHandle: (pr: PrKey) => void
}

function jobText(stage: Job['stage'], rec: PrRecord): string {
  switch (stage) {
    case 'working': return 'Claude is working'
    case 'ready': return safeLine(`fix ready: /pr-watch fix ${rec.owner}/${rec.repo}#${rec.number}`, LABEL_COLUMNS)
    case 'sending': return 'being sent'
    case 'failed': return "Claude couldn't finish"
  }
}

export function Panel(el: Els, p: PanelProps) {
  const { Box, Text, Button, Link } = el
  const g = groups(visible(p.view.state, p.hosts))
  const replies = p.view.unconfirmed > 0 && <Text>{`${repliesNote(p.view.unconfirmed)}: /pr-watch replies`}</Text>
  if (g.needs.length + g.waiting.length + g.quiet.length === 0) {
    return (
      <Box flexDirection="column">
        <Text dimColor>Not watching anything yet.</Text>
        {replies}
      </Box>
    )
  }
  const titleColumns = Math.max(10, Math.min(TITLE_COLUMNS, p.columns - 2))

  const row = (rec: PrRecord, what: string, since: number, mayHandle = false) => {
    const stage = p.view.jobs.find((j) => j.pr === rec.key)?.stage
    const head = safeLine(`${rec.owner}/${rec.repo} #${rec.number}`, 60)
    const url = linkFor(rec.url, p.hosts)
    const title = safeLine(rec.title, titleColumns) + (rec.isTruncated ? ' (partial)' : '')
    return (
      <Box flexDirection="column">
        <Box flexDirection="row">
          {url ? <Link href={url} label={head} /> : <Text>{head}</Text>}
          <Text dimColor>{` · ${what} · ${stage === undefined ? age(p.now - since) : jobText(stage, rec)} `}</Text>
          {url && <Button key={`open ${rec.key}`} label="Open" onPress={() => p.onOpen(url)} />}
          {mayHandle && (stage === undefined || stage === 'failed') && <Button key={`handle ${rec.key}`} label="Handle" onPress={() => p.onHandle(rec.key)} />}
        </Box>
        <Text dimColor>{`  ${title}`}</Text>
      </Box>
    )
  }
  const section = (name: string, rows: ReturnType<typeof row>[]) => rows.length > 0 && (
    <Box flexDirection="column" marginBottom={1}>
      <Text bold>{name}</Text>
      {rows}
    </Box>
  )
  const isAuto = g.needs.some(({ rec, items }) => items.some((i) => verdict(i, rec, p.rebaseApproved).auto))
  const needs = g.needs.map(({ rec, items }) => {
    const labels = new Set(items.map((i) => label(i, rec, p.rebaseApproved)))
    return row(rec, safeLine([...labels].join(', '), LABEL_COLUMNS), oldest(items), items.some(isHandled))
  })
  const waiting = g.waiting.map((rec) => row(rec, 'awaiting review', rec.firstSeen))
  const quiet = g.quiet.map((rec) => row(rec, rec.decision === 'APPROVED' ? 'approved' : 'changes requested', rec.firstSeen))

  return (
    <Box flexDirection="column">
      {section('Needs you', needs)}
      {section('Waiting on reviewers', waiting)}
      {section('Quiet', quiet)}
      {isAuto && <Text dimColor>{AUTO_NOTE}</Text>}
      {replies}
    </Box>
  )
}
