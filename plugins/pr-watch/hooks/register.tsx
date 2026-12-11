import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import { runCommand } from './commands'
import type { CommandContext } from './commands'
import { parseConfig } from './config'
import type { Config } from './config'
import { clockFrom, filesFrom, keptEvery, kvFrom, runFrom } from './deps'
import type { Kept, Run } from './deps'
import { TOOLS } from './bench'
import { Fixer, FIXER_AGENT, TOOL_PREFIX } from './fixer'
import { emptyState } from './items'
import { makeNotify } from './notify'
import { countUnconfirmed, hex16 } from './outbox'
import { jobStages } from './job'
import { peekLock, peekState, peekStateOf } from './store'
import type { PrKey, PrWatchView } from './types'
import { groups, openUrl, Panel, statusText, visible } from './view'
import { Watcher } from './watcher'

const PANE = { id: 'pr-watch', title: 'PR watch' }
const VIEW_MS = 15_000
const HOSTNAME_TIMEOUT_MS = 5_000
const MACHINE = /^[A-Za-z0-9._-]{1,64}$/

// Change a tag when that value's fields change: a reload then reads what the
// old code stored as absent instead of misreading it.
const holderAtom = atom({ plugin: 'pr-watch', key: 'holder' } as const, '', { shape: 'holder-1' })
const NO_VIEW: PrWatchView = { state: emptyState(), lock: null, health: null, unconfirmed: 0, jobs: [] }
const viewAtom = atom({ plugin: 'pr-watch', key: 'view' } as const, NO_VIEW, { shape: 'view-4' })

interface App { ctx: CommandContext; watcher: Watcher; fixer: Fixer; run: Run; platform: string; refresh: () => Promise<void>; timer: Kept; holder: string }

async function attempt<T>(job: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await job()
  } catch {
    return fallback
  }
}

// The holder outlives a reload of this module, so the reloaded code can resume the lock it held.
// $.state is the session's, and /clear starts a new session without it while this module
// goes on, so keepHolder writes it back; otherwise a reload after /clear loses the lock.
async function keepHolder($: EngineInterface, holder: string): Promise<void> {
  const held = await attempt(() => read($, holderAtom), holder)
  if (held !== holder) await attempt(() => update($, holderAtom, () => holder), holder)
}

async function holderOf($: EngineInterface): Promise<string> {
  const held = await attempt(() => read($, holderAtom), '')
  if (held !== '') return held
  return attempt(() => update($, holderAtom, (h) => (h !== '' ? h : hex16())), hex16())
}

async function machineOf($: EngineInterface, run: Run): Promise<string> {
  const named = [
    await attempt(() => $.env.get('COMPUTERNAME'), undefined),
    await attempt(() => $.env.get('HOSTNAME'), undefined),
  ]
  for (const value of named.map((v) => v?.trim())) {
    if (value && MACHINE.test(value)) return value
  }
  const out = await attempt(() => run(['hostname'], { timeoutMs: HOSTNAME_TIMEOUT_MS }), null)
  const first = out?.exitCode === 0 ? (out.stdout.split(/\r?\n/)[0] ?? '').trim() : ''
  return MACHINE.test(first) ? first : 'this machine'
}

async function toastScript($: EngineInterface, run: Run, platform: string): Promise<string> {
  const script = `${$.plugin.root}/scripts/toast.ps1`
  if (platform === 'windows') return script
  if (platform !== 'wsl') return ''
  const out = await attempt(() => run(['wslpath', '-w', script], { timeoutMs: HOSTNAME_TIMEOUT_MS }), null)
  return out?.exitCode === 0 ? out.stdout.trim() : ''
}

async function homeOf($: EngineInterface): Promise<string> {
  return await attempt(() => $.env.get('USERPROFILE'), undefined) || await attempt(() => $.env.get('HOME'), undefined) || ''
}

// Not before they are needed: every session would otherwise carry the tools in its prompt.
async function startFixer($: EngineInterface, prompt: string): Promise<{ agentId?: string; deny?: string }> {
  for (const tool of TOOLS) await $.tool.register(tool)
  const { agent } = await $.agent.register(FIXER_AGENT)
  return $.agent.spawn({ subagentType: agent, description: 'prepare review fixes', prompt })
}

// A press is the person's own request, as a typed command is.
async function pressHandle($: EngineInterface, app: App, pr: PrKey): Promise<void> {
  const text = await attempt(async () => {
    const s = visible(await peekState(app.ctx.kv), app.ctx.cfg.hosts)
    const rec = s.prs[pr]
    return rec ? app.fixer.handle(rec, s) : 'That PR is no longer watched.'
  }, 'PR watch: that failed; try again.')
  $.ui.toast(text)
  void app.refresh()
}

async function boot($: EngineInterface, cfg: Config, ended: () => boolean): Promise<App> {
  const kv = kvFrom($)
  const run = runFrom($)
  const clock = clockFrom($)
  const holder = await holderOf($)
  const sessionId = await attempt(() => $.session.id(), 'unknown')
  const platform = (await attempt(() => $.session.info(), null))?.platform ?? 'unknown'
  const machine = await machineOf($, run)
  const scriptPath = await toastScript($, run, platform)
  const uiNotify = async (text: string, title: string) => (await $.ui.notify(text, { title })).isSent
  const notify = makeNotify({ run, platform, scriptPath, cfg, uiNotify })
  const watcher = new Watcher({ kv, run, clock, notify, sessionId, machine, holder }, cfg)
  const fixer = new Fixer({
    kv, run, files: filesFrom($), notify, cfg, platform, sessionId, home: await homeOf($), newId: hex16,
    now: () => $.clock.now(), spawn: (prompt) => startFixer($, prompt),
  })
  const isWatcher = () => watcher.isRunning() || watcher.health().tookOver

  let lastView = ''
  let lastCount: number | null = null
  let timer: Kept | null = null
  // The only writer of the status line. Never throws: a timer has nowhere to report to.
  const refreshOnce = async () => {
    // A backstop for a swap whose session.load this module missed.
    await keepHolder($, holder)
    try {
      const [stored, lock, now] = await Promise.all([peekStateOf(kv), peekLock(kv), $.clock.now()])
      try {
        timer?.check(now)
      } catch {
        // The next refresh tries again.
      }
      const state = visible(stored.state, cfg.hosts)
      const [unconfirmed, jobs] = [await countUnconfirmed(kv, now), await jobStages(kv, now)]
      const health = isWatcher() ? watcher.health() : null
      $.ui.status(statusText(state, lock, health, now, cfg.pollMinutes, stored.newer, unconfirmed, jobs.filter((j) => j.stage === 'ready').length))
      const view: PrWatchView = { state, lock, health, unconfirmed, jobs }
      // The heartbeat moves every minute and the panel does not show it.
      const json = JSON.stringify({ ...view, lock: lock && { ...lock, heartbeat: 0 } })
      if (json !== lastView) {
        // $.state may refuse a value this size; the status line is set already, and the next tick retries.
        try {
          await update($, viewAtom, () => view)
          lastView = json
        } catch {
          // The panel shows the last view it got.
        }
      }
      const count = groups(state).needs.length
      const opens = cfg.openPanel === 'all' || (cfg.openPanel === 'watcher' && watcher.isRunning())
      if (opens && lastCount !== null && count > lastCount) void $.ui.open(PANE).catch(() => {})
      lastCount = count
    } catch {
      // The next tick tries again.
    }
  }
  // A command's refresh and the timer's run one after the other, so an older
  // read never lands after a newer one and one rise opens the panel once.
  let queue = Promise.resolve()
  const refresh = (): Promise<void> => (queue = queue.then(refreshOnce))

  const ctx: CommandContext = {
    watcher, kv, run, cfg, notify, fixer, platform, isWatcher, refresh,
    openPanel: () => void $.ui.open(PANE).catch(() => {}),
    now: () => $.clock.now(),
    isTyped: false,
    ask: async () => null,
  }
  await refresh()
  const lock = await peekLock(kv)
  const kept = keptEvery(clock, VIEW_MS, await $.clock.now(), () => void refresh())
  timer = kept
  // Last, so nothing after it can fail and leave a watcher running that no command reaches.
  // A session that ended while this ran must not take the watch back.
  if (!ended() && lock !== null && lock.holder === holder && !lock.released) {
    void watcher.resume().then(refresh, () => {})
  }
  return { ctx, watcher, fixer, run, platform, refresh, timer: kept, holder }
}

export const register: Register = (on, options) => {
  const cfg = parseConfig(options)
  let app: App | null = null
  let ended = false
  let booting: Promise<App | null> | null = null

  const close = async (a: App) => {
    a.timer.cancel()
    await attempt(() => a.watcher.stop(), '')
  }

  on('session.start', async ($, e, next) => {
    ended = false
    await $.command.register({
      name: 'pr-watch',
      description: 'Watch the pull requests you author: start, stop, status, dismiss <owner/repo#N>, reply <owner/repo#N> post:<text>, replies, handle <owner/repo#N>, fix <owner/repo#N>, setup',
      argumentHint: '[start|stop|status|dismiss <ref>|reply <ref> post:<text>|replies|handle <ref>|fix <ref> [push, drop]|setup]',
    })
    booting ??= attempt(() => boot($, cfg, () => ended), null)
    app = await booting
    booting = null
    if (app && ended) await close(app)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    // After /clear or a resume the process and this module go on under a new
    // session id with no session.start, so the watcher keeps running.
    if (e.reason !== 'clear' && e.reason !== 'resume') {
      ended = true
      const a = app
      if (a) await Promise.all([close(a), attempt(() => a.fixer.stop(), undefined)])
    }
    return next(e)
  })

  // /clear, a resume, a branch or a rewind binds a new session; once it is bound, give it the holder.
  on('session.load', async ($, e, next) => {
    const r = await next(e)
    if (app && r.id !== undefined) await keepHolder($, app.holder)
    return r
  })

  on('command.run', { command: 'pr-watch' }, async ($, e) => {
    if (!app) {
      booting ??= attempt(() => boot($, cfg, () => ended), null)
      const started = await booting
      booting = null
      app ??= started
    }
    if (!app) return { text: "PR watch couldn't start in this session; try again, or restart Claude Code.", isTextDisplayOnly: true }
    const ctx: CommandContext = {
      ...app.ctx,
      openPanel: () => void $.ui.open(PANE).catch(() => {}),
      isTyped: e.origin.kind === 'composer',
      ask: (question, choices, header = 'Reply') => attempt<string | null>(() => $.ui.ask(question, { options: choices, header }), null),
    }
    const text = await attempt(() => runCommand(e.args, ctx), 'PR watch: that command failed; try again.')
    void app.refresh()
    return { text, isTextDisplayOnly: true }
  })

  on('tool.call', async (_$, e, next) => {
    const tool = TOOLS.find((t) => TOOL_PREFIX + t.name === e.tool)
    if (tool) return app ? app.fixer.call(e.agentId, tool.name, { ...e }) : { deny: 'pr-watch is not running.' }
    // Claude Code may give an agent tools nobody listed for it.
    if (e.agentId !== undefined && app?.fixer.isMine(e.agentId) && (e.tool as string) !== 'SubagentHandback') return { deny: 'That tool is not for this job.' }
    return next(e)
  })

  on('agent.offer', { agent: 'pr-watch:fixer' }, () => ({ isOffered: false }))

  on('turn.complete', async (_$, e, next) => {
    if (app) void app.fixer.ended(e.agentId).catch(() => {})
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: 'pr-watch' }, async ($, e) => {
    const view = await read($, viewAtom)
    const now = await $.clock.now()
    const current = app
    const onOpen = (url: string) => {
      if (current) void openUrl(current.run, current.platform, url)
    }
    const onHandle = (pr: PrKey) => {
      if (current) void pressHandle($, current, pr)
    }
    return Panel($.ui.resolve(e), { view, now, hosts: cfg.hosts, columns: e.props.bodyColumns, rebaseApproved: cfg.rebaseApproved, onOpen, onHandle })
  })
}
