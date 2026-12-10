import { expect, test } from 'claude-code/testing'

import { parseConfig } from '../hooks/config'
import { makeNotify, notifyArgv } from '../hooks/notify'
import { fakeRun, item } from './support'
import type { RunAnswer } from './support'

const SCRIPT = 'C:\\plugins\\pr-watch\\scripts\\toast.ps1'

function harness(platform: string, answer: (argv: string[]) => RunAnswer | 'reject', o: { notify?: string; ui?: boolean | 'reject' } = {}) {
  const run = fakeRun(answer)
  const shown: { text: string; title: string }[] = []
  const notify = makeNotify({
    run, platform, scriptPath: SCRIPT, cfg: parseConfig({ notify: o.notify ?? 'on' }),
    uiNotify: async (text, title) => {
      shown.push({ text, title })
      if (o.ui === 'reject') throw new Error('refused')
      return o.ui ?? true
    },
  })
  return { run, shown, notify }
}

test('notifyArgv passes Windows and WSL text on stdin and keeps Linux text after --', () => {
  const title = 'PR watch'
  const body = 'acme/api#1 needs you: feedback'
  for (const platform of ['windows', 'wsl']) {
    expect(notifyArgv(platform, SCRIPT, title, body)).toEqual([{
      argv: ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT],
      stdin: JSON.stringify({ title, body }),
    }])
  }
  expect(notifyArgv('linux', SCRIPT, title, body)).toEqual([{ argv: ['notify-send', '--', title, body] }])
  expect(notifyArgv('macos', SCRIPT, title, body)).toEqual([{
    argv: ['osascript', '-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, body],
  }])
  expect(notifyArgv('unknown', SCRIPT, title, body)).toEqual([])
})

test('a Windows or WSL notifier with no script path is left out', () => {
  expect(notifyArgv('wsl', '', 'PR watch', 'x')).toEqual([])
  expect(notifyArgv('windows', '', 'PR watch', 'x')).toEqual([])
})

test('notifications carry no title or comment text', async () => {
  const { run, notify } = harness('linux', () => ({ exitCode: 0 }))
  const feedback = item('github.com/acme/api#1', 'feedback', { reason: 'secret plan from alice', commentIds: ['secret plan'] })
  const result = await notify({ items: [feedback] })
  expect(result).toEqual({ ok: true, failures: [] })
  expect(run.calls).toEqual([['notify-send', '--', 'PR watch', 'acme/api#1 needs you: feedback']])
})

test('each item is its own notification, in words for its kind', async () => {
  const { run, notify } = harness('linux', () => ({ exitCode: 0 }))
  await notify({ items: [
    item('ghe.example.test/octo-org/web#12', 'changes-requested'),
    item('github.com/acme/api#3', 'ready-to-merge'),
  ] })
  expect(run.calls.map((a) => a[3])).toEqual([
    'octo-org/web#12 needs you: changes requested',
    'acme/api#3 needs you: ready to merge',
  ])
})

test('a summary names only the count', async () => {
  const { run, notify } = harness('linux', () => ({ exitCode: 0 }))
  await notify({ summaryPrs: 4 })
  expect(run.calls).toEqual([['notify-send', '--', 'PR watch', '4 PRs need you']])
})

test('Windows sends through the toast script with the text on stdin', async () => {
  const seen: { argv: string[]; stdin?: string }[] = []
  const run = Object.assign(async (argv: string[], init?: { stdin?: string }) => {
    seen.push({ argv, stdin: init?.stdin })
    return { exitCode: 0, stdout: '', stderr: '' }
  }, {})
  const notify = makeNotify({ run, platform: 'windows', scriptPath: SCRIPT, cfg: parseConfig({}), uiNotify: async () => true })
  await notify({ test: true })
  expect(seen).toEqual([{
    argv: ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT],
    stdin: JSON.stringify({ title: 'PR watch', body: 'Test notification' }),
  }])
})

test('a channel that works stops there', async () => {
  const { shown, notify } = harness('linux', () => ({ exitCode: 0 }))
  expect((await notify({ test: true })).ok).toBe(true)
  expect(shown).toEqual([])
})

test('the notifier falls back to $.ui.notify and reports failure when everything fails', async () => {
  const failing = harness('linux', () => ({ exitCode: 2, stderr: 'no daemon\nmore detail\n' }), { ui: false })
  expect(await failing.notify({ test: true })).toEqual({
    ok: false,
    failures: [
      { channel: 'notify-send', exitCode: 2, stderrLine: 'no daemon' },
      { channel: 'Claude Code', exitCode: null, stderrLine: 'not sent' },
    ],
  })
  expect(failing.shown).toEqual([{ text: 'Test notification', title: 'PR watch' }])

  const rejecting = harness('macos', () => 'reject', { ui: 'reject' })
  expect(await rejecting.notify({ test: true })).toEqual({
    ok: false,
    failures: [
      { channel: 'osascript', exitCode: null, stderrLine: 'did not start or timed out' },
      { channel: 'Claude Code', exitCode: null, stderrLine: 'not sent' },
    ],
  })

  const rescued = harness('linux', () => ({ exitCode: 1 }), { ui: true })
  expect(await rescued.notify({ test: true })).toEqual({
    ok: true, failures: [{ channel: 'notify-send', exitCode: 1, stderrLine: '' }],
  })
})

test('an unknown platform goes straight to $.ui.notify', async () => {
  const { run, shown, notify } = harness('unknown', () => ({ exitCode: 0 }))
  expect(await notify({ summaryPrs: 2 })).toEqual({ ok: true, failures: [] })
  expect(run.calls).toEqual([])
  expect(shown).toEqual([{ text: '2 PRs need you', title: 'PR watch' }])
})

test('notifications off sends nothing but a test', async () => {
  const { run, notify } = harness('linux', () => ({ exitCode: 0 }), { notify: 'off' })
  expect(await notify({ items: [item('github.com/acme/api#1')] })).toEqual({ ok: true, failures: [] })
  expect(run.calls).toEqual([])
  await notify({ test: true })
  expect(run.calls).toEqual([['notify-send', '--', 'PR watch', 'Test notification']])
})

test('an item whose key is not owner/repo#N is not sent', async () => {
  const { run, notify } = harness('linux', () => ({ exitCode: 0 }))
  await notify({ items: [item('github.com/-evil/x y#1'), item('github.com/acme/api#2', 'conflict')] })
  expect(run.calls.map((a) => a[3])).toEqual(['acme/api#2 needs you: conflict'])
})

test('an owner with an underscore is sent', async () => {
  const { run, notify } = harness('linux', () => ({ exitCode: 0 }))
  await notify({ items: [item('github.com/jane_acme/api#3', 'conflict')] })
  expect(run.calls.map((a) => a[3])).toEqual(['jane_acme/api#3 needs you: conflict'])
})

test('a hostile stderr line is cut to one safe line', async () => {
  const { notify } = harness('linux', () => ({ exitCode: 1, stderr: '\u202eevil\u0007 ' + 'x'.repeat(500) }), { ui: true })
  const [failure] = (await notify({ test: true })).failures
  expect(failure!.stderrLine.startsWith('evil x')).toBe(true)
  expect(failure!.stderrLine.length).toBeLessThanOrEqual(120)
})
