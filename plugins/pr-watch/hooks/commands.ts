import type { Config } from './config'
import type { Kv, Notify, Run } from './deps'
import { prName, showFix } from './fixer'
import type { Fixer } from './fixer'
import { authArgv, loginArgv, orgsArgv, parseSearch, searchArgv } from './github'
import { checkPost, clearAllPosts, countUnconfirmed, isSending, listPosts, newPost, POST_PREFIX, readPlaces, sendPost } from './outbox'
import { jobStages, listJobs } from './job'
import { scanText } from './scan'
import { dropFix, sendFix } from './send'
import { addRequest, isStale, peekLock, peekState, peekStateOf } from './store'
import type { PrRecord, WatchState } from './types'
import { INVISIBLE, safeLine, statusText, visible } from './view'
import type { Watcher } from './watcher'
import type { PrRef } from './workspace'

export interface CommandContext {
  watcher: Watcher; kv: Kv; run: Run; cfg: Config; notify: Notify; fixer: Fixer
  isWatcher: () => boolean
  openPanel: () => void
  refresh: () => Promise<void>
  now: () => Promise<number>
  platform: string
  isTyped: boolean                                                     // the person entered this command themselves
  ask: (question: string, options: string[], header?: string) => Promise<string | null>   // null: dismissed
}

const USAGE = 'Usage: /pr-watch start | stop | status | dismiss <owner/repo#N | #N> | reply <owner/repo#N | #N> post:<text> | replies [clear [all]] | handle <owner/repo#N | #N> | fix [<owner/repo#N | #N> [push | drop]] | setup'
const REPLY_USAGE = 'Usage: /pr-watch reply <owner/repo#N | #N> post:<your text>'
const MAX_REPLY = 20_000
const PREVIEW_COLUMNS = 100
const DONT_POST = "Don't post"
const GH_TIMEOUT_MS = 30_000
const SEARCH_TIMEOUT_MS = 60_000
// Enterprise managed users carry an underscore and a short code.
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/

const short = (r: PrRef): string => `${r.owner}/${r.repo}#${r.number}`

export async function runCommand(args: string, ctx: CommandContext): Promise<string> {
  const [verb = '', ...rest] = args.trim().split(/\s+/)
  switch (verb) {
    case 'start': return ctx.watcher.start()
    case 'stop': return ctx.watcher.stop()
    case 'status': return status(ctx)
    case 'dismiss': return rest.length === 1 ? dismiss(rest[0]!, ctx) : USAGE
    // Not split on spaces: the text is posted as it was typed.
    case 'reply': return reply(args.trim(), ctx)
    case 'replies': {
      const job = new Map([['', replies], ['clear', clearReplies], ['clear all', clearAllReplies]]).get(rest.join(' '))
      if (!job) return USAGE
      return ctx.isTyped ? job(ctx) : '/pr-watch replies works only when you type it in Claude Code.'
    }
    case 'handle': return rest.length === 1 ? handle(rest[0]!, ctx) : USAGE
    case 'fix': return rest.length === 0 ? fixes(ctx) : rest.length === 1 || (rest.length === 2 && ['push', 'drop'].includes(rest[1]!)) ? fix(rest[0]!, rest[1], ctx) : USAGE
    case 'setup': return setup(ctx)
    default: return USAGE
  }
}

async function status(ctx: CommandContext): Promise<string> {
  ctx.openPanel()
  const [{ state, newer }, lock, now] = await Promise.all([peekStateOf(ctx.kv), peekLock(ctx.kv), ctx.now()])
  const health = ctx.isWatcher() ? ctx.watcher.health() : null
  const ready = (await jobStages(ctx.kv, now)).filter((j) => j.stage === 'ready').length
  const text = statusText(visible(state, ctx.cfg.hosts), lock, health, now, ctx.cfg.pollMinutes, newer, await countUnconfirmed(ctx.kv, now), ready)
  return text ?? 'Not watching anything yet.'
}

function matching<T extends PrRef>(records: T[], ref: string): T[] | null {
  const full = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)#(\d+)$/.exec(ref)
  const bare = /^#?(\d+)$/.exec(ref)
  if (!full && !bare) return null
  if (bare) return records.filter((r) => r.number === Number(bare[1]))
  const [, owner, repo, n] = full!
  return records.filter((r) => r.number === Number(n)
    && r.owner.toLowerCase() === owner!.toLowerCase() && r.repo.toLowerCase() === repo!.toLowerCase())
}

const findPr = (s: WatchState, ref: string, usage: string) => pick(Object.values(s.prs), ref, usage)

function pick<T extends PrRef>(records: T[], ref: string, usage: string): { rec: T } | { text: string } {
  const shown = safeLine(ref, 60)
  const found = matching(records, ref)
  if (found === null) return { text: usage }
  if (found.length === 0) return { text: `No watched PR matches ${shown}.` }
  if (found.length > 1) {
    const list = found.map((r) => `  ${safeLine(short(r), 80)}${hostsDiffer(found) ? ` (${safeLine(r.host, 60)})` : ''}`)
    return { text: [`More than one watched PR is ${shown}; name one:`, ...list].join('\n') }
  }
  return { rec: found[0]! }
}

// Every step before the dialog can only refuse, and nothing is sent without its answer.
async function reply(args: string, ctx: CommandContext): Promise<string> {
  if (!ctx.isTyped) return 'Replies can only be sent by typing the command in Claude Code.'
  const parsed = /^reply\s+(\S+)\s+post:([\s\S]*)$/.exec(args)
  if (!parsed) return REPLY_USAGE
  const text = parsed[2]!.replace(/\r\n/g, '\n').trim()
  if (text === '') return REPLY_USAGE
  if (text.length > MAX_REPLY) return 'That reply is too long (20,000 characters at most).'
  if (/[\x00-\x08\x0b-\x1f\x7f-\x9f]|\p{Cs}/u.test(text)) return 'That reply has a control character in it; nothing was posted.'
  if (text.includes('<!-- pr-watch:')) return "That reply holds pr-watch's own marker; nothing was posted."
  const kinds = scanText(text)
  if (kinds.length > 0) return `Not posted: the text seems to hold ${kinds.join(', ')}. If that is intended, post it on GitHub.`

  const found = findPr(visible(await peekState(ctx.kv), ctx.cfg.hosts), parsed[1]!, REPLY_USAGE)
  if ('text' in found) return found.text
  const name = safeLine(short(found.rec), 80)
  const read = await readPlaces(ctx.run, found.rec)
  if (read === null) return `Couldn't read ${name} from GitHub; nothing was posted.`
  const { places, more } = read
  const others = more === 0 ? '' : more === 1
    ? '1 more thread is waiting; reply to that on GitHub. '
    : `${more} more threads are waiting; reply to those on GitHub. `
  // A click on a link can enter a command too, so the question shows the words and its first answer posts nothing.
  const what = `"${safeLine(text, PREVIEW_COLUMNS)}" (${text.length} ${text.length === 1 ? 'character' : 'characters'})`
  const answer = await ctx.ask(`${others}Where should ${what} go on ${name}?`, [DONT_POST, ...places.map((p) => p.label)])
  const place = places.find((p) => p.label === answer)
  if (!place) return 'Not posted.'

  const sent = await sendPost(ctx.kv, ctx.run, newPost(found.rec, place, text, await ctx.now()))
  switch (sent.kind) {
    case 'posted':
      if (sent.isPending) return `Added to your unsubmitted review on ${name}; submit it on GitHub to publish it.`
      return sent.url === null ? `Posted to ${name}.` : `Posted to ${name}: ${sent.url}`
    case 'refused': return `Not posted: ${sent.why}.`
    case 'unknown': return `GitHub didn't confirm the post to ${name}. Don't send it again; /pr-watch replies checks whether it went out.`
    case 'duplicate': return 'That same reply is already on its way or unconfirmed; /pr-watch replies shows it.'
    case 'not-saved': return "Couldn't save the reply first, so nothing was posted."
  }
}

type Kept = Awaited<ReturnType<typeof listPosts>>[number]
type Checked = { says: string; kind: 'done' | 'missing' | 'unsure' }

async function replies(ctx: CommandContext): Promise<string> {
  const now = await ctx.now()
  const posts = await listPosts(ctx.kv)
  const unreadable = (await ctx.kv.keys()).filter((k) => k.startsWith(POST_PREFIX)).length - posts.length
  if (posts.length === 0 && unreadable <= 0) return 'No unconfirmed replies.'
  const found = await Promise.all(posts.map((kept) => checkReply(kept, now, ctx)))
  const lines = posts.map(({ post }, i) => `${safeLine(post.pr.slice(post.host.length + 1), 80)}: ${found[i]!.says}`)
  if (unreadable > 0) lines.push(`${unreadable} stored ${unreadable === 1 ? 'reply' : 'replies'} can't be read.`)
  if (found.some((f) => f.kind === 'missing')) lines.push('/pr-watch replies clear removes the ones that were not posted.')
  if (unreadable > 0 || found.some((f) => f.kind === 'unsure')) {
    lines.push('/pr-watch replies clear all removes every one of these; any of them may have been posted.')
  }
  return lines.join('\n')
}

async function checkReply({ key, version, post }: Kept, now: number, ctx: CommandContext): Promise<Checked> {
  const done = (says: string): Checked => ({ says, kind: 'done' })
  const withText = (kind: 'missing' | 'unsure', says: string): Checked => ({ says: [`${says} Your text:`, ...ownText(post.text)].join('\n'), kind })
  const unsure = () => withText('unsure', "couldn't check; try again later.")
  if (isSending(post, now)) return done('still being sent.')
  if (!ctx.cfg.hosts.some((h) => h.toLowerCase() === post.host)) return unsure()
  const looked = await checkPost(ctx.run, post)
  if (looked === null) return unsure()
  try {
    if (looked.found) await ctx.kv.del(key, version)
    // Changed since it was read: another session may be sending it again.
    else if (!post.isMissing && !(await ctx.kv.set(key, { ...post, isMissing: true }, version)).isSet) return unsure()
  } catch {
    // What GitHub said still stands; the next check records it.
  }
  if (looked.found) return done(looked.url === null ? 'it was posted.' : `it was posted: ${looked.url}`)
  return withText('missing', 'it was not posted.')
}

// Whole and with its indents, since this may be the only copy left.
const ownText = (text: string): string[] =>
  text.split('\n').map((line) => `  ${line.replace(/\t/g, '    ').replace(INVISIBLE, '')}`)

async function clearReplies(ctx: CommandContext): Promise<string> {
  let removed = 0
  for (const { key, version, post } of await listPosts(ctx.kv)) {
    if (post.isMissing && await ctx.kv.del(key, version)) removed++
  }
  if (removed === 0) return 'Nothing to remove.'
  return `Removed ${removed} ${removed === 1 ? 'reply' : 'replies'}.`
}

async function clearAllReplies(ctx: CommandContext): Promise<string> {
  const removed = await clearAllPosts(ctx.kv, await ctx.now())
  if (removed === 0) return 'Nothing to remove.'
  return `Removed ${removed} ${removed === 1 ? 'reply' : 'replies'}. Any of them may have been posted.`
}

const NOT_TYPED = 'Fixes can only be asked for by typing the command in Claude Code.'

async function handle(ref: string, ctx: CommandContext): Promise<string> {
  if (!ctx.isTyped) return NOT_TYPED
  const s = visible(await peekState(ctx.kv), ctx.cfg.hosts)
  const found = findPr(s, ref, USAGE)
  return 'text' in found ? found.text : ctx.fixer.handle(found.rec, s)
}

const STAGES = { working: 'Claude is working on it', ready: 'ready', sending: 'being sent', failed: "Claude couldn't finish" }

async function fixes(ctx: CommandContext): Promise<string> {
  if (!ctx.isTyped) return NOT_TYPED
  const stages = new Map((await jobStages(ctx.kv, await ctx.now())).map((j) => [j.pr, j.stage]))
  const lines = (await listJobs(ctx.kv)).map((j) => `${prName(j)}: ${STAGES[stages.get(j.pr) ?? j.stage]}`)
  return lines.length > 0 ? lines.join('\n') : 'No fixes.'
}

async function fix(ref: string, job: string | undefined, ctx: CommandContext): Promise<string> {
  if (!ctx.isTyped) return NOT_TYPED
  const s = visible(await peekState(ctx.kv), ctx.cfg.hosts)
  // A fix outlives its PR's place in the list: the PR may be merged, or left out of the settings since.
  const kept = (await listJobs(ctx.kv)).map((j): PrRef => ({ key: j.pr, host: j.host, owner: j.owner, repo: j.repo, number: j.number }))
  const found = (matching(kept, ref) ?? []).length > 0 ? pick(kept, ref, USAGE) : findPr(s, ref, USAGE)
  if ('text' in found) return found.text
  return job === 'push' ? sendFix(ctx, found.rec) : job === 'drop' ? dropFix(ctx, found.rec) : showFix(ctx, found.rec, s)
}

async function dismiss(ref: string, ctx: CommandContext): Promise<string> {
  const s = visible(await peekState(ctx.kv), ctx.cfg.hosts)
  const found = findPr(s, ref, USAGE)
  if ('text' in found) return found.text
  const { rec } = found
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

const hostsDiffer = (records: PrRef[]): boolean => new Set(records.map((r) => r.host)).size > 1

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
