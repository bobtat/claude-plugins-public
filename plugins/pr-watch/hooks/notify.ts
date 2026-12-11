import type { Config } from './config'
import type { Notice, Notify, NotifyResult, Run } from './deps'
import type { Item } from './types'
import { category, safeLine } from './view'

const TITLE = 'PR watch'
const SEND_TIMEOUT_MS = 15_000
const FALLBACK = 'Claude Code'
// Owner and repository as GitHub allows them, so nothing else reaches a notifier's argv.
const PR_KEY = /^[^/]+\/([A-Za-z0-9][A-Za-z0-9_-]*\/[A-Za-z0-9._-]+#\d+)$/

type Failure = NotifyResult['failures'][number]

export function notifyArgv(platform: string, scriptPath: string, title: string, body: string): { argv: string[]; stdin?: string }[] {
  switch (platform) {
    case 'windows':
    case 'wsl':
      if (scriptPath === '') return []
      return [{
        argv: ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
        stdin: JSON.stringify({ title, body }),
      }]
    case 'macos':
      return [{
        argv: ['osascript', '-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, body],
      }]
    case 'linux':
      return [{ argv: ['notify-send', '--', title, body] }]
    default:
      return []
  }
}

function itemBody(i: Item): string | null {
  const m = PR_KEY.exec(i.pr)
  return m ? `${m[1]} needs you: ${category(i.kind)}` : null
}

function bodies(n: Notice): string[] {
  if ('test' in n) return ['Test notification']
  if ('summaryPrs' in n) return [`${n.summaryPrs} PRs need you`]
  if ('says' in n) {
    const m = PR_KEY.exec(n.pr)
    return m ? [`${m[1]}: ${n.says}`] : []
  }
  return n.items.map(itemBody).filter((b): b is string => b !== null)
}

export function makeNotify(deps: {
  run: Run; platform: string; scriptPath: string; cfg: Config
  uiNotify: (text: string, title: string) => Promise<boolean>
}): Notify {
  const sendOne = async (body: string, failures: Failure[]): Promise<boolean> => {
    for (const { argv, stdin } of notifyArgv(deps.platform, deps.scriptPath, TITLE, body)) {
      try {
        const out = await deps.run(argv, { stdin, timeoutMs: SEND_TIMEOUT_MS })
        if (out.exitCode === 0) return true
        failures.push({ channel: argv[0]!, exitCode: out.exitCode, stderrLine: safeLine(out.stderr.split('\n')[0] ?? '', 120) })
      } catch {
        failures.push({ channel: argv[0]!, exitCode: null, stderrLine: 'did not start or timed out' })
      }
    }
    let sent: boolean
    try {
      sent = await deps.uiNotify(body, TITLE)
    } catch {
      sent = false
    }
    if (!sent) failures.push({ channel: FALLBACK, exitCode: null, stderrLine: 'not sent' })
    return sent
  }

  return async (n) => {
    if (!deps.cfg.notify && !('test' in n)) return { ok: true, failures: [] }
    const failures: Failure[] = []
    let ok = true
    for (const body of bodies(n)) {
      if (!(await sendOne(body, failures))) ok = false
    }
    return { ok, failures }
  }
}
