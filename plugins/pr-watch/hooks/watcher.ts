import { isWatched } from './config'
import type { Config } from './config'
import { keptEvery } from './deps'
import type { Clock, Kept, Kv, Notify, Run } from './deps'
import {
  classifyGhError, loginArgv, parsePrState, parseReviewers, parseSearch, partialDetail, prStateArgv, reviewersArgv,
  searchArgv, teamMembersArgv, versionArgv,
} from './github'
import type { Lookup, Reviewers, SearchResult, Team } from './github'
import { applyDismiss, nextState, prune } from './items'
import {
  beat, clearRequests, HEARTBEAT_MS, isStale, ownsLock, peekLock, pendingRequests, readLock, readState, releaseLock,
  STALE_MS, takeLock, writeState,
} from './store'
import type { Health, HostError, HostErrorKind, Item, PollStage, PrKey, PrRecord, PrSnapshot, WatchState } from './types'
import { safeLine } from './view'

export interface WatcherDeps {
  kv: Kv; run: Run; clock: Clock; notify: Notify
  sessionId: string; machine: string; holder: string
}

type Me = { holder: string; generation: number }
// `ticking` lives here, not on the watcher, so a tick left over from before a stop
// and start can neither block the new run's ticks nor clear its flag.
type Mutex = { chain: Promise<void>; ticking: boolean }
type Timer = { cancel(): void }
type Begun = { ok: true } | { ok: false; holder: { machine: string; startedAt: number; heartbeat: number } | null }

const MAX_PAGES = 10
const SEARCH_TIMEOUT_MS = 60_000
// The first poll waits for it.
const VERSION_TIMEOUT_MS = 10_000
const MAX_BACKOFF_MS = 30 * 60_000
const LOOKUPS_PER_POLL = 10
const LOOKUP_EVERY_MS = 60 * 60_000
const REVIEWER_QUERIES_PER_POLL = 10
const REVIEWERS_EVERY_MS = 60 * 60_000
const REVIEWERS_TIMEOUT_MS = 30_000
const TEAM_EVERY_MS = 24 * 60 * 60_000
const SUMMARY_OVER = 3
// Enterprise managed users carry an underscore and a short code.
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/

// A question to gh that went unanswered, and why no more should be asked in this poll.
class StopAsking extends Error {
  readonly rateLimit: string | null
  constructor(rateLimit: string | null) {
    super()
    this.rateLimit = rateLimit
  }
}

const newMutex = (): Mutex => ({ chain: Promise.resolve(), ticking: false })
const healthy = (): Health => ({ saveFailedAt: null, notifyFailing: false, tookOver: false, pollFailing: null })

function hhmm(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function withError(s: WatchState, host: string, kind: HostErrorKind, detail: string, now: number): WatchState {
  const prev = s.errors[host]
  // An error that persists keeps its first time, so the status can say how long it has lasted.
  const since = prev && prev.kind === kind && prev.detail === detail ? prev.since : now
  const error: HostError = { kind, detail, since }
  return { ...s, errors: { ...s.errors, [host]: error } }
}

// Absent in records stored before it existed; a time ahead of now (a clock set back) is ignored.
const lookedAt = (rec: PrRecord, now: number): number =>
  Number.isFinite(rec.lastLookupAt) && rec.lastLookupAt! <= now ? rec.lastLookupAt! : 0

function withoutError(s: WatchState, host: string): WatchState {
  const { [host]: _error, ...errors } = s.errors
  const { [host]: _backoff, ...backoff } = s.backoff
  return { ...s, errors, backoff }
}

export class Watcher {
  private readonly deps: WatcherDeps
  private readonly cfg: Config
  private running = false
  private gen: number | null = null
  private timers: { beat: Kept | null; tick: Timer | null } = { beat: null, tick: null }
  // Replaced on every start, so a tick left over from an earlier run never blocks the new one.
  private mutex: Mutex = newMutex()
  private beating: Promise<void> | null = null
  private applying: Promise<void> | null = null
  private beginning: Promise<Begun> | null = null
  private lastTickStartedAt = 0
  private state: Health = healthy()
  // Null until the first poll of a run asks gh.
  private ghMissing: boolean | null = null
  private readonly logins = new Map<string, string>()
  // When each PR's reviewers were last asked for, whatever came of it.
  private readonly asked = new Map<PrKey, { head: string; at: number }>()
  private readonly teams = new Map<string, { members: string[]; at: number }>()
  // Items raised by a save that was refused; sent once a save succeeds, since a refused
  // write may still have landed and then no later poll raises them again.
  private readonly owed = new Map<string, Item>()

  constructor(deps: WatcherDeps, cfg: Config) {
    this.deps = deps
    this.cfg = cfg
  }

  isRunning(): boolean {
    return this.running
  }

  generation(): number | null {
    return this.gen
  }

  health(): Health {
    return { ...this.state }
  }

  async start(): Promise<string> {
    const hosts = this.cfg.hosts.join(', ')
    if (this.running) return `Already watching ${hosts}.`
    this.state = healthy()
    const taken = await this.begin()
    if (taken.ok) return `Watching ${hosts}; the first poll is running.`
    if (taken.holder === null) return 'Couldn\'t take the watch lock; try again.'
    const { machine, startedAt, heartbeat } = taken.holder
    return `Another session is watching (${safeLine(machine, 64)}, since ${hhmm(startedAt)}); `
      + `if that session is gone, you can start here after ${hhmm(heartbeat + STALE_MS)}.`
  }

  async resume(): Promise<boolean> {
    if (this.running) return true
    return (await this.begin()).ok
  }

  async stop(): Promise<string> {
    // A stop sent while a start is still taking the lock must stop what that start sets up.
    if (this.beginning) await this.beginning
    const gen = this.gen
    const was = this.running
    this.halt()
    if (gen !== null) await releaseLock(this.deps.kv, { holder: this.deps.holder, generation: gen })
    if (was) return 'Stopped watching.'
    const lock = await peekLock(this.deps.kv)
    let now: number
    try {
      now = await this.deps.clock.now()
    } catch {
      return 'Not watching.'
    }
    if (lock === null || isStale(lock, now) || lock.holder === this.deps.holder) return 'Not watching.'
    return `Not watching here; another session is watching (${safeLine(lock.machine, 64)}, since ${hhmm(lock.startedAt)}).`
  }

  // Resolves once the requests waiting now are applied or found unappliable. Calls
  // made while one is still queued share it, so a burst of heartbeats queues one job.
  applyRequestsSoon(): Promise<void> {
    if (!this.running) return Promise.resolve()
    if (this.applying) return this.applying
    const applying = this.exclusive(this.mutex, async () => {
      if (this.applying === applying) this.applying = null
      if (!this.running || this.gen === null) return
      const me = this.me(this.gen)
      const now = await this.deps.clock.now()
      // Asked first: on most heartbeats there is nothing, and the state is not read.
      const requests = await pendingRequests(this.deps.kv, now)
      if (requests.length === 0) return
      let read: { state: WatchState; version: number; newer: boolean }
      try {
        read = await readState(this.deps.kv)
      } catch {
        this.state.saveFailedAt = now
        return
      }
      if (read.newer) return
      let s = read.state
      for (const { r } of requests) s = applyDismiss(s, r, now)
      if (!(await ownsLock(this.deps.kv, me))) return
      const written = await writeState(this.deps.kv, s, read.version)
      if (written.ok) {
        this.state.saveFailedAt = null
        await clearRequests(this.deps.kv, requests.map((q) => q.key))
      } else if (written.reason === 'refused') {
        this.state.saveFailedAt = now
      }
    })
    this.applying = applying
    return applying
  }

  private me(generation: number): Me {
    return { holder: this.deps.holder, generation }
  }

  private current(me: Me): boolean {
    return this.running && this.gen === me.generation
  }

  // Two starts in quick succession share one attempt, so only one set of timers exists.
  private begin(): Promise<Begun> {
    this.beginning ??= this.takeAndArm().finally(() => {
      this.beginning = null
    })
    return this.beginning
  }

  private async takeAndArm(): Promise<Begun> {
    const { kv, clock } = this.deps
    let now: number
    let taken: Awaited<ReturnType<typeof takeLock>>
    // Only the store is touched here: stop() waits for a start in progress, and a
    // session's end gives its hooks little time, so gh is first asked on the first poll.
    try {
      now = await clock.now()
      taken = await takeLock(kv, { holder: this.deps.holder, sessionId: this.deps.sessionId, machine: this.deps.machine }, now)
    } catch {
      return { ok: false, holder: null }
    }
    if (!taken.ok) return taken
    this.gen = taken.generation
    this.running = true
    this.mutex = newMutex()
    this.beating = null
    this.applying = null
    this.ghMissing = null
    // Items owed by an earlier run may since have been sent by another watcher.
    this.owed.clear()
    this.lastTickStartedAt = now
    try {
      this.timers.beat = keptEvery(clock, HEARTBEAT_MS, now, () => this.onBeat())
      this.armTick()
    } catch {
      const gen = taken.generation
      this.halt()
      await releaseLock(kv, this.me(gen))
      return { ok: false, holder: null }
    }
    this.onTick()
    return { ok: true }
  }

  // Requests from other sessions wait for this, so a dismissal there shows within a minute.
  private onBeat(): void {
    void this.heartbeat()
    void this.applyRequestsSoon()
  }

  private async ghFound(): Promise<boolean> {
    try {
      return (await this.deps.run(versionArgv(), { timeoutMs: VERSION_TIMEOUT_MS })).exitCode === 0
    } catch {
      return false
    }
  }

  private armTick(): void {
    this.timers.tick?.cancel()
    this.timers.tick = this.deps.clock.every(this.cfg.pollMinutes * 60_000, () => this.onTick())
  }

  private halt(): void {
    this.timers.beat?.cancel()
    this.timers.tick?.cancel()
    this.timers = { beat: null, tick: null }
    this.running = false
    this.gen = null
  }

  private lose(me: Me): void {
    if (!this.current(me)) return
    this.halt()
    this.state.tookOver = true
  }

  // Never throws or rejects: timer callbacks have nowhere to report to.
  private heartbeat(): Promise<void> {
    if (this.beating) return this.beating
    if (!this.running || this.gen === null) return Promise.resolve()
    const me = this.me(this.gen)
    // Never rejects: every step is inside the try.
    const run = (async () => {
      try {
        const now = await this.deps.clock.now()
        const result = await beat(this.deps.kv, me, now)
        if (result === 'lost') return this.lose(me)
        // A timer can end without a word (d.ts 4987); a silent tick timer is replaced.
        if (this.current(me) && now - this.lastTickStartedAt >= 2 * this.cfg.pollMinutes * 60_000) {
          this.lastTickStartedAt = now
          this.armTick()
          this.onTick()
        }
      } catch {
        // The next heartbeat tries again.
      }
    })()
    this.beating = run
    // Not a finally inside run: a body that ends before its first await would clear
    // the flag before it is set. Only this run's own flag is cleared, since a stop
    // and start may have begun another beat meanwhile.
    void run.then(() => {
      if (this.beating === run) this.beating = null
    })
    return run
  }

  private exclusive(mutex: Mutex, job: () => Promise<void>): Promise<void> {
    const run = mutex.chain.then(job).catch(() => {})
    mutex.chain = run
    return run
  }

  private onTick(): void {
    if (!this.running || this.gen === null) return
    const mutex = this.mutex
    // Only a tick skips a tick: a dismissal queued ahead of it delays it instead.
    if (mutex.ticking) {
      // A skipped tick still shows the timer is alive.
      void Promise.resolve().then(() => this.deps.clock.now()).then((now) => {
        this.lastTickStartedAt = now
      }, () => {})
      return
    }
    mutex.ticking = true
    const me = this.me(this.gen)
    const beating = this.heartbeat()
    void this.exclusive(mutex, async () => {
      const now = await this.deps.clock.now()
      this.lastTickStartedAt = now
      if (this.current(me)) {
        try {
          this.timers.beat?.check(now)
        } catch {
          // The next tick tries again.
        }
      }
      await beating
      if (!this.current(me)) return
      let stage: PollStage = 'reading state'
      let failed: PollStage | null = null
      try {
        await this.tick(me, now, (next) => {
          stage = next
        })
      } catch {
        failed = stage
      }
      if (this.current(me)) this.state.pollFailing = failed
    }).then(() => {
      mutex.ticking = false
    })
  }

  private async tick(me: Me, now: number, entering: (stage: PollStage) => void): Promise<void> {
    const { kv } = this.deps
    let read: { state: WatchState; version: number; newer: boolean }
    try {
      read = await readState(kv)
    } catch {
      this.state.saveFailedAt = now
      return
    }
    // Written by a later pr-watch: polling would only lead to overwriting it. The status line says so.
    if (read.newer) return
    entering('reading requests')
    const requests = await pendingRequests(kv, now)
    let s = read.state
    for (const { r } of requests) s = applyDismiss(s, r, now)

    entering('polling')
    if (this.ghMissing !== false) this.ghMissing = !(await this.ghFound())
    const raised: Item[] = []
    for (const host of this.cfg.hosts) {
      if (this.ghMissing) {
        s = withError(s, host, 'gh-missing', '', now)
        continue
      }
      const backoff = s.backoff[host]
      if (backoff && backoff.until > now) continue
      s = await this.pollHost(s, host, now, raised)
    }
    s = { ...s, lastPoll: now }

    entering('saving')
    if (!this.current(me) || !(await ownsLock(kv, me))) return
    const written = await writeState(kv, s, read.version)
    if (written.ok) {
      await clearRequests(kv, requests.map((q) => q.key))
      this.state.saveFailedAt = null
      entering('notifying')
      await this.send(s, raised)
      return
    }
    if (written.reason === 'refused') {
      this.state.saveFailedAt = now
      for (const item of raised) this.owed.set(item.id, item)
      return
    }
    if (!(await this.stillOurs(me))) this.lose(me)
  }

  // After a lost compare-and-set: only a lock that names someone else is a loss.
  private async stillOurs(me: Me): Promise<boolean> {
    try {
      const { lock } = await readLock(this.deps.kv)
      return lock !== null && lock.holder === me.holder && lock.generation === me.generation && !lock.released
    } catch {
      return true
    }
  }

  private async send(saved: WatchState, raised: Item[]): Promise<void> {
    const live = new Set(saved.items.map((i) => i.id))
    const due = new Map<string, Item>()
    for (const item of [...this.owed.values(), ...raised]) {
      if (live.has(item.id) && !(item.id in saved.dismissed)) due.set(item.id, item)
    }
    this.owed.clear()
    if (due.size === 0) return
    const items = [...due.values()]
    const notice = items.length > SUMMARY_OVER ? { summaryPrs: new Set(items.map((i) => i.pr)).size } : { items }
    let ok: boolean
    try {
      ok = (await this.deps.notify(notice)).ok
    } catch {
      ok = false
    }
    this.state.notifyFailing = !ok
  }

  private async login(host: string): Promise<{ login: string } | { kind: HostErrorKind; detail: string }> {
    const cached = this.logins.get(host)
    if (cached !== undefined) return { login: cached }
    let out: { exitCode: number; stdout: string; stderr: string }
    try {
      out = await this.deps.run(loginArgv(host), { timeoutMs: SEARCH_TIMEOUT_MS })
    } catch {
      return { kind: 'timeout', detail: '' }
    }
    if (out.exitCode !== 0) {
      const kind = classifyGhError(out.exitCode, out.stderr, null)
      return { kind, detail: kind === 'partial' ? partialDetail(null) : `exit ${out.exitCode}` }
    }
    const login = out.stdout.trim()
    if (!LOGIN.test(login)) return { kind: 'bad-answer', detail: 'login' }
    this.logins.set(host, login)
    return { login }
  }

  private failed(
    s: WatchState, host: string, kind: HostErrorKind, detail: string, now: number, prev = s.backoff[host],
  ): WatchState {
    const next = withError(s, host, kind, detail, now)
    // After `gh auth login` the account may be another one.
    if (kind === 'auth') this.logins.delete(host)
    if (kind !== 'rate-limit') return next
    const pollMs = this.cfg.pollMinutes * 60_000
    const intervalMs = Math.min(MAX_BACKOFF_MS, 2 * (prev?.intervalMs ?? pollMs))
    return { ...next, backoff: { ...next.backoff, [host]: { intervalMs, until: now + intervalMs } } }
  }

  // A host that fails keeps its records and items as they were; only its error changes.
  private async pollHost(s: WatchState, host: string, startedAt: number, raised: Item[]): Promise<WatchState> {
    const who = await this.login(host)
    if (!('login' in who)) return this.failed(s, host, who.kind, who.detail, startedAt)
    const me = who.login

    const prs = new Map<PrKey, PrSnapshot>()
    let issueCount = 0
    let partial: SearchResult | null = null
    let after: string | null = null
    for (let page = 0; page < MAX_PAGES; page++) {
      let out: { exitCode: number; stdout: string; stderr: string }
      try {
        out = await this.deps.run(searchArgv(host, me, after), { timeoutMs: SEARCH_TIMEOUT_MS })
      } catch {
        return this.failed(s, host, 'timeout', '', startedAt)
      }
      const parsed = parseSearch(host, me, out.stdout)
      if (out.exitCode !== 0 || parsed === null) {
        const kind = classifyGhError(out.exitCode, out.stderr, parsed, out.stdout)
        if (kind !== 'partial') return this.failed(s, host, kind, `exit ${out.exitCode}`, startedAt)
        if (parsed === null) return this.failed(s, host, kind, partialDetail(parsed), startedAt)
        partial = parsed
      }
      for (const pr of parsed.prs) if (!prs.has(pr.key)) prs.set(pr.key, pr)
      issueCount = Math.max(issueCount, parsed.issueCount)
      after = parsed.next
      if (after === null) break
    }

    // The machine may have slept since the poll began, and what came back is from after that.
    const now = await this.deps.clock.now()
    const { learned, limited: reviewersLimited } = await this.learnReviewers(host, me, [...prs.values()], now)

    // A PR the search stops returning but that stays open (an archived repository, an
    // org behind SSO) would otherwise cost a lookup on every poll for as long as it lasts.
    const due = Object.values(s.prs)
      .filter((rec) => rec.host === host && rec.closedAt === null && !prs.has(rec.key)
        && now - lookedAt(rec, now) >= LOOKUP_EVERY_MS)
      .sort((a, b) => lookedAt(a, now) - lookedAt(b, now) || (a.key < b.key ? -1 : 1))
      .slice(0, LOOKUPS_PER_POLL)
    const missing: Record<PrKey, Lookup | null> = {}
    let limited = reviewersLimited
    for (const rec of due) {
      if (limited !== null) break
      const found = await this.lookUp(host, me, rec.owner, rec.repo, rec.number)
      if (typeof found === 'object' && found !== null) {
        limited = found.detail
        break
      }
      missing[rec.key] = found
    }

    const next = nextState(s, host, me, [...prs.values()], missing, this.cfg, now, learned)
    raised.push(...next.raised)
    let out = prune(next.state, now)
    out = withoutError(out, host)
    if (partial) out = withError(out, host, 'partial', partialDetail(partial), now)
    // withoutError dropped this host's back-off, so it grows from the one the poll began with.
    if (limited !== null) out = this.failed(out, host, 'rate-limit', limited, now, s.backoff[host])
    return {
      ...out,
      login: { ...out.login, [host]: me },
      watchedOf: { ...out.watchedOf, [host]: { shown: prs.size, total: Math.max(issueCount, prs.size) } },
    }
  }

  // Never fails a poll: what could not be learned now is asked again later.
  private async learnReviewers(
    host: string, me: string, prs: PrSnapshot[], now: number,
  ): Promise<{ learned: Record<PrKey, string[]>; limited: string | null }> {
    const learned: Record<PrKey, string[]> = {}
    const due = prs
      .filter((p) => p.state === 'OPEN' && isWatched(this.cfg, p))
      .map((p) => ({ p, last: this.asked.get(p.key) }))
      .filter(({ p, last }) => !last || last.head !== p.headSha || now - last.at >= REVIEWERS_EVERY_MS)
      .sort((a, b) => (a.last?.at ?? 0) - (b.last?.at ?? 0))
      .slice(0, REVIEWER_QUERIES_PER_POLL)
    try {
      for (const { p } of due) {
        this.asked.set(p.key, { head: p.headSha, at: now })
        const found = await this.reviewersOf(host, me, p)
        if (found === null) continue
        const logins = learned[p.key] = [...found.logins]
        for (const team of found.teams) logins.push(...await this.membersOf(host, team, now))
      }
    } catch (error) {
      if (!(error instanceof StopAsking)) throw error
      return { learned, limited: error.rateLimit }
    }
    return { learned, limited: null }
  }

  private async ask(argv: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    try {
      return await this.deps.run(argv, { timeoutMs: REVIEWERS_TIMEOUT_MS })
    } catch {
      throw new StopAsking(null)
    }
  }

  private async reviewersOf(host: string, me: string, p: PrSnapshot): Promise<Reviewers | null> {
    const out = await this.ask(reviewersArgv(host, p.owner, p.repo, p.number))
    // gh exits 1 when GraphQL answers errors beside data, as for a team the token may not read.
    const found = parseReviewers(out.stdout, me)
    if (found === null) this.stopIfLimited(out)
    return found
  }

  private async membersOf(host: string, team: Team, now: number): Promise<string[]> {
    const limit = this.cfg.teamExpansionLimit
    const argv = limit > 0 ? teamMembersArgv(host, team, limit) : null
    if (argv === null) return []
    const key = `${host}/${team.org}/${team.slug}`.toLowerCase()
    const known = this.teams.get(key)
    if (known && now - known.at < TEAM_EVERY_MS) return known.members
    const out = await this.ask(argv)
    if (out.exitCode !== 0) this.stopIfLimited(out)
    const lines = out.exitCode === 0 ? out.stdout.split('\n').map((l) => l.trim()).filter((l) => l !== '') : []
    const members = lines.length > limit ? [] : lines.filter((l) => LOGIN.test(l))
    this.teams.set(key, { members, at: now })
    return members
  }

  private stopIfLimited(out: { exitCode: number; stdout: string; stderr: string }): void {
    if (classifyGhError(out.exitCode, out.stderr, null, out.stdout) === 'rate-limit') throw new StopAsking(`exit ${out.exitCode}`)
  }

  // Null when the state could not be learned; a rate limit is told apart so the lookups stop.
  private async lookUp(host: string, me: string, owner: string, repo: string, n: number): Promise<Lookup | null | { detail: string }> {
    // The number comes from the store and goes with -F, which reads a value starting with @ as a file.
    if (!Number.isSafeInteger(n) || n <= 0) return null
    let out: { exitCode: number; stdout: string; stderr: string }
    try {
      out = await this.deps.run(prStateArgv(host, owner, repo, n), { timeoutMs: SEARCH_TIMEOUT_MS })
    } catch {
      return null
    }
    if (out.exitCode === 0) return parsePrState(out.stdout, me)
    return classifyGhError(out.exitCode, out.stderr, null, out.stdout) === 'rate-limit' ? { detail: `exit ${out.exitCode}` } : null
  }
}
