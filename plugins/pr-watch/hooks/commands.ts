import type { Config } from './config'
import type { Kv, Notify, Run } from './deps'
import { authArgv, loginArgv, orgsArgv, parseSearch, searchArgv } from './github'
import { addRequest, isStale, peekLock, peekState, peekStateOf } from './store'
import type { PrRecord, WatchState } from './types'
import { safeLine, statusText, visible } from './view'
import type { Watcher } from './watcher'

export interface CommandContext {
  watcher: Watcher; kv: Kv; run: Run; cfg: Config; notify: Notify
  isWatcher: () => boolean
  openPanel: () => void
  refresh: () => Promise<void>
  now: () => Promise<number>
}

const USAGE = 'Usage: /pr-watch start | stop | status | dismiss <owner/repo#N | #N> | setup'
const GH_TIMEOUT_MS = 30_000
const SEARCH_TIMEOUT_MS = 60_000
// Enterprise managed users carry an underscore and a short code.
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/

const short = (r: PrRecord): string => `${r.owner}/${r.repo}#${r.number}`

export async function runCommand(args: string, ctx: CommandContext): Promise<string> {
  const [verb = '', ...rest] = args.trim().split(/\s+/)
  switch (verb) {
    case 'start': return ctx.watcher.start()
    case 'stop': return ctx.watcher.stop()
    case 'status': return status(ctx)
    case 'dismiss': return rest.length === 1 ? dismiss(rest[0]!, ctx) : USAGE
    case 'setup': return setup(ctx)
    default: return USAGE
  }
}

async function status(ctx: CommandContext): Promise<string> {
  ctx.openPanel()
  const [{ state, newer }, lock, now] = await Promise.all([peekStateOf(ctx.kv), peekLock(ctx.kv), ctx.now()])
  const health = ctx.isWatcher() ? ctx.watcher.health() : null
  const text = statusText(visible(state, ctx.cfg.hosts), lock, health, now, ctx.cfg.pollMinutes, newer)
  return text ?? 'Not watching anything yet.'
}

function matching(s: WatchState, ref: string): PrRecord[] | null {
  const full = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)#(\d+)$/.exec(ref)
  const bare = /^#?(\d+)$/.exec(ref)
  if (!full && !bare) return null
  const records = Object.values(s.prs)
  if (bare) return records.filter((r) => r.number === Number(bare[1]))
  const [, owner, repo, n] = full!
  return records.filter((r) => r.number === Number(n)
    && r.owner.toLowerCase() === owner!.toLowerCase() && r.repo.toLowerCase() === repo!.toLowerCase())
}

async function dismiss(ref: string, ctx: CommandContext): Promise<string> {
  const shown = safeLine(ref, 60)
  const s = visible(await peekState(ctx.kv), ctx.cfg.hosts)
  const found = matching(s, ref)
  if (found === null) return USAGE
  if (found.length === 0) return `No watched PR matches ${shown}.`
  if (found.length > 1) {
    const list = found.map((r) => `  ${safeLine(short(r), 80)}${hostsDiffer(found) ? ` (${safeLine(r.host, 60)})` : ''}`)
    return [`More than one watched PR is ${shown}; name one:`, ...list].join('\n')
  }
  const rec = found[0]!
  const itemIds = s.items.filter((i) => i.pr === rec.key && !(i.id in s.dismissed)).map((i) => i.id)
  if (itemIds.length === 0) return `Nothing on ${safeLine(short(rec), 80)} needs you.`
  const now = await ctx.now()
  try {
    await addRequest(ctx.kv, { kind: 'dismiss', pr: rec.key, itemIds, at: now })
  } catch {
    return "Couldn't save the dismissal; the store refused it."
  }
  if (ctx.watcher.isRunning()) {
    // Not awaited: the apply may queue behind a poll that takes minutes.
    void ctx.watcher.applyRequestsSoon().then(ctx.refresh, () => {})
    return 'Dismissed; the list updates within a moment.'
  }
  if (isStale(await peekLock(ctx.kv), now)) {
    return 'No watcher is running; this applies when one starts (within 24 hours).'
  }
  // The watcher applies requests on its heartbeat, once a minute.
  return 'Dismissed; the list updates within about a minute.'
}

const hostsDiffer = (records: PrRecord[]): boolean => new Set(records.map((r) => r.host)).size > 1

async function gh(ctx: CommandContext, argv: string[], timeoutMs = GH_TIMEOUT_MS): Promise<{ exitCode: number; stdout: string; stderr: string } | null> {
  try {
    return await ctx.run(argv, { timeoutMs })
  } catch {
    return null
  }
}

const distinctRepos = (prs: { owner: string; repo: string }[]): string[] =>
  [...new Set(prs.map((p) => safeLine(`${p.owner}/${p.repo}`, 120)))].sort()

// One page of the watcher's own search: enough for a ready-to-paste include value.
// Null when gh cannot say, so the caller falls back to the stored state.
async function openRepos(ctx: CommandContext, host: string): Promise<string[] | null> {
  const who = await gh(ctx, loginArgv(host), SEARCH_TIMEOUT_MS)
  const login = who?.exitCode === 0 ? who.stdout.trim() : ''
  if (!LOGIN.test(login)) return null
  const page = await gh(ctx, searchArgv(host, login, null), SEARCH_TIMEOUT_MS)
  if (page === null || page.exitCode !== 0) return null
  const parsed = parseSearch(host, login, page.stdout)
  return parsed === null ? null : distinctRepos(parsed.prs)
}

async function setup(ctx: CommandContext): Promise<string> {
  const lines: string[] = []
  const s = await peekState(ctx.kv)
  const openRecords = Object.values(s.prs).filter((r) => r.closedAt === null && r.state === 'OPEN')
  for (const host of ctx.cfg.hosts) {
    const auth = await gh(ctx, authArgv(host))
    // gh auth status writes to stderr in some versions and stdout in others.
    const said = auth ? `${auth.stdout}\n${auth.stderr}` : ''
    const login = /Logged in to \S+ (?:account|as) ([A-Za-z0-9_-]+)/.exec(said)?.[1]
    if (auth?.exitCode !== 0) lines.push(`${host}: not logged in`)
    else lines.push(login && LOGIN.test(login) ? `${host}: logged in as ${login}` : `${host}: logged in`)

    const orgs = await gh(ctx, orgsArgv(host))
    if (orgs === null || orgs.exitCode !== 0) lines.push("  orgs: couldn't list")
    else {
      const names = orgs.stdout.split('\n').map((l) => l.trim()).filter((l) => LOGIN.test(l))
      lines.push(`  orgs: ${names.length > 0 ? names.join(', ') : 'none'}`)
    }

    const live = await openRepos(ctx, host)
    if (live !== null) {
      lines.push(live.length > 0 ? `  include: ${live.join(' ')}` : '  include: you have no open PRs here')
    } else {
      const kept = distinctRepos(openRecords.filter((r) => r.host === host))
      lines.push(kept.length > 0
        ? `  include: ${kept.join(' ')} (from the last poll)`
        : "  include: couldn't search, and no open PRs are recorded yet")
    }
  }

  const result = await ctx.notify({ test: true })
  lines.push(result.ok ? 'Test notification: sent.' : 'Test notification: not sent.')
  for (const f of result.failures) {
    const code = f.exitCode === null ? '' : `exit ${f.exitCode}, `
    lines.push(`  ${safeLine(f.channel, 40)}: ${code}${safeLine(f.stderrLine, 120)}`)
  }
  return lines.join('\n')
}
