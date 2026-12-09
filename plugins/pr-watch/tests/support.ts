import type { Clock, Kv, Notice, Notify, NotifyResult, Run } from '../hooks/deps'

const copy = (value: unknown): unknown => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))

// The store as $.store behaves: values are JSON data, every write gives the key
// a new version, and a version may also change with no write.
export function memoryKv(): Kv & {
  seed(key: string, value: unknown): void
  peek(key: string): unknown
  bump(key: string): void
  refuseWrites(on: boolean): void
} {
  const entries = new Map<string, { value: unknown; version: number }>()
  let counter = 0
  let refusing = false
  const refuse = () => {
    if (refusing) throw new Error('store: could not get the lock')
  }
  return {
    async get(key) {
      return copy(entries.get(key)?.value)
    },
    async getVersioned(key) {
      const held = entries.get(key)
      return held ? { value: copy(held.value), version: held.version } : { value: undefined, version: 0 }
    },
    async set(key, value, ifVersion) {
      refuse()
      const current = entries.get(key)?.version ?? 0
      if (current !== ifVersion) return { isSet: false, version: current }
      const version = ++counter
      entries.set(key, { value: copy(value), version })
      return { isSet: true, version }
    },
    async del(key, ifVersion) {
      refuse()
      if (ifVersion !== undefined && (entries.get(key)?.version ?? 0) !== ifVersion) return false
      return entries.delete(key) || ifVersion === undefined
    },
    async keys() {
      return [...entries.keys()]
    },
    seed(key, value) {
      entries.set(key, { value: copy(value), version: ++counter })
    },
    peek(key) {
      return copy(entries.get(key)?.value)
    },
    bump(key) {
      const held = entries.get(key)
      if (held) held.version = ++counter
    },
    refuseWrites(on) {
      refusing = on
    },
  }
}

export type RunAnswer = { exitCode?: number; stdout?: string; stderr?: string }

export function fakeRun(
  answers: (argv: string[]) => RunAnswer | 'reject' | Promise<RunAnswer | 'reject'>,
): Run & { calls: string[][] } {
  const calls: string[][] = []
  const run = (async (argv: string[]) => {
    calls.push(argv)
    const answer = await answers(argv)
    if (answer === 'reject') throw new Error('process failed to start or timed out')
    return { exitCode: answer.exitCode ?? 0, stdout: answer.stdout ?? '', stderr: answer.stderr ?? '' }
  }) as Run & { calls: string[][] }
  run.calls = calls
  return run
}

// Lets a test hold a call in flight, e.g. `answers: async () => { await g.promise; return {...} }`.
export function gate(): { promise: Promise<void>; open(): void } {
  let open = () => {}
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

export function fakeClock(start: number): Clock & { advance(ms: number): Promise<void> } {
  let now = start
  const timers = new Set<{ ms: number; next: number; fn: () => void }>()
  return {
    async now() {
      return now
    },
    every(ms, fn) {
      const timer = { ms, next: now + ms, fn }
      timers.add(timer)
      return { cancel: () => void timers.delete(timer) }
    },
    async advance(ms) {
      const target = now + ms
      for (;;) {
        const due = [...timers].filter((t) => t.next <= target).sort((a, b) => a.next - b.next)[0]
        if (!due) break
        now = due.next
        due.next += due.ms
        await due.fn()
      }
      now = target
    },
  }
}

export function recordingNotify(ok = true): Notify & { sent: Notice[] } {
  const sent: Notice[] = []
  const notify = (async (n: Notice): Promise<NotifyResult> => {
    sent.push(n)
    return ok ? { ok: true, failures: [] } : { ok: false, failures: [{ channel: 'fake', exitCode: 1, stderrLine: 'failed' }] }
  }) as Notify & { sent: Notice[] }
  notify.sent = sent
  return notify
}
