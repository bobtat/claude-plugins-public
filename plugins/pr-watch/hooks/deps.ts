import type { EngineInterface } from 'claude-code'

import type { Item, PrKey } from './types'

export interface Kv {
  get(key: string): Promise<unknown>
  getVersioned(key: string): Promise<{ value: unknown; version: number }>
  set(key: string, value: unknown, ifVersion: number): Promise<{ isSet: boolean; version: number }>
  del(key: string, ifVersion?: number): Promise<boolean>
  keys(): Promise<string[]>
}
export type Run = (argv: string[], init?: { stdin?: string; timeoutMs?: number; cwd?: string; env?: Record<string, string> }) =>
  Promise<{ exitCode: number; stdout: string; stderr: string; isStdoutTruncated?: boolean }>
export interface Clock { now(): Promise<number>; every(ms: number, fn: () => void): { cancel(): void } }
export type Notice = { items: Item[] } | { summaryPrs: number } | { test: true } | { pr: PrKey; says: string }
export interface NotifyResult { ok: boolean; failures: { channel: string; exitCode: number | null; stderrLine: string }[] }
export type Notify = (n: Notice) => Promise<NotifyResult>

export interface Kept { check(now: number): boolean; cancel(): void }

// $.clock.every can end without a word (a refused period, d.ts 4987). A caller that
// runs anyway calls check(), which arms the timer again once it has missed two periods.
// keptEvery and check throw when clock.every does.
export function keptEvery(clock: Clock, ms: number, now: number, fn: () => void): Kept {
  let last = now
  let cancelled = false
  let handle: { cancel(): void } | null = null
  const arm = () => {
    handle?.cancel()
    handle = clock.every(ms, () => {
      void Promise.resolve().then(() => clock.now()).then((t) => {
        last = t
      }, () => {})
      fn()
    })
  }
  arm()
  return {
    check(t) {
      if (cancelled || t - last < 2 * ms) return false
      last = t
      arm()
      return true
    },
    cancel() {
      cancelled = true
      handle?.cancel()
    },
  }
}

export function kvFrom($: EngineInterface): Kv {
  return {
    get: (key) => $.store.get(key),
    getVersioned: async (key) => {
      const read = await $.store.get(key, { isVersioned: true })
      return { value: read.value, version: read.version }
    },
    set: (key, value, ifVersion) => $.store.set(key, value, { ifVersion }),
    del: async (key, ifVersion) => {
      if (ifVersion === undefined) {
        await $.store.delete(key)
        return true
      }
      return (await $.store.delete(key, { ifVersion })).isDeleted
    },
    keys: () => $.store.keys(),
  }
}

// Newer than the type library the mod is checked against.
export const fromBase64 = (s: string): Uint8Array => (Uint8Array as unknown as { fromBase64(s: string): Uint8Array }).fromBase64(s)
export const toBase64 = (bytes: Uint8Array): string => (bytes as unknown as { toBase64(): string }).toBase64()

// Bytes as base64, so nothing is decoded wrongly on the way.
export interface Files {
  read(path: string): Promise<string>
  write(path: string, base64: string): Promise<void>
  size(path: string): Promise<number>
}

export function filesFrom($: EngineInterface): Files {
  return {
    read: async (path) => (await $.fs.read(path, { as: 'bytes' })).base64,
    write: (path, base64) => $.fs.write(path, { base64 }),
    size: async (path) => (await $.fs.stat(path)).size,
  }
}

export function runFrom($: EngineInterface): Run {
  return (argv, init) => $.process.run(argv, init)
}

export function clockFrom($: EngineInterface): Clock {
  return {
    now: () => $.clock.now(),
    every: (ms, fn) => $.clock.every(ms, fn),
  }
}
