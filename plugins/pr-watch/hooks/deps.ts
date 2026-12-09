import type { EngineInterface } from 'claude-code'

import type { Item } from './types'

export interface Kv {
  get(key: string): Promise<unknown>
  getVersioned(key: string): Promise<{ value: unknown; version: number }>
  set(key: string, value: unknown, ifVersion: number): Promise<{ isSet: boolean; version: number }>
  del(key: string, ifVersion?: number): Promise<boolean>
  keys(): Promise<string[]>
}
export type Run = (argv: string[], init?: { stdin?: string; timeoutMs?: number }) =>
  Promise<{ exitCode: number; stdout: string; stderr: string }>
export interface Clock { now(): Promise<number>; every(ms: number, fn: () => void): { cancel(): void } }
export type Notice = { items: Item[] } | { summaryPrs: number } | { test: true }
export interface NotifyResult { ok: boolean; failures: { channel: string; exitCode: number | null; stderrLine: string }[] }
export type Notify = (n: Notice) => Promise<NotifyResult>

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

export function runFrom($: EngineInterface): Run {
  return (argv, init) => $.process.run(argv, init)
}

export function clockFrom($: EngineInterface): Clock {
  return {
    now: () => $.clock.now(),
    every: (ms, fn) => $.clock.every(ms, fn),
  }
}
