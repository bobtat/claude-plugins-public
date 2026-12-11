import { expect, test } from 'claude-code/testing'

import { claimJob, dropJob, jobStages, isOver, JOB_PREFIX, jobKey, listJobs, readJob, saveJob, WORKING_MS } from '../hooks/job'
import type { Held } from '../hooks/job'
import { job, memoryKv, T0 } from './support'

const P7 = 'github.com/acme/api#7'
const P8 = 'github.com/acme/api#8'
const held = async (kv: ReturnType<typeof memoryKv>) => (await readJob(kv, P7)) as Held

test('a job is claimed once per PR', async () => {
  const kv = memoryKv()
  expect(await claimJob(kv, job(), T0)).toBe(true)
  expect(await claimJob(kv, job({ id: 'f'.repeat(16) }), T0)).toBe(false)
  expect((await held(kv)).job).toEqual(job())
  expect(await claimJob(kv, job({ pr: P8, number: 8 }), T0)).toBe(true)
  expect(jobKey(P7).startsWith(JOB_PREFIX)).toBe(true)
  expect(jobKey(P7)).not.toBe(jobKey(P8))
})

test('a job that stopped without finishing can be claimed over', async () => {
  const cases: [Parameters<typeof job>[0], boolean][] = [
    [{ at: T0 - WORKING_MS }, true], [{ at: T0 - WORKING_MS + 1 }, false], [{ at: T0 + 1 }, true],
    [{ at: T0, stage: 'failed' }, true],
  ]
  for (const [over, want] of cases) {
    const kv = memoryKv()
    kv.seed(jobKey(P7), job(over))
    expect(isOver(job(over), T0)).toBe(want)
    expect(await claimJob(kv, job({ id: 'f'.repeat(16) }), T0)).toBe(want)
  }
})

test('a ready or sending job is never claimed over', async () => {
  for (const stage of ['ready', 'sending'] as const) {
    const kv = memoryKv()
    kv.seed(jobKey(P7), job({ stage }))
    expect(await claimJob(kv, job(), T0 + 24 * WORKING_MS)).toBe(false)
  }
})

test('two sessions claiming at once: one wins', async () => {
  const kv = memoryKv()
  kv.seed(jobKey(P7), job({ stage: 'failed' }))
  const read = kv.getVersioned
  kv.getVersioned = async (key) => {
    const found = await read(key)
    kv.bump(key)
    return found
  }
  expect(await claimJob(kv, job(), T0)).toBe(false)
})

test('a claim rejects when the store does', async () => {
  const kv = memoryKv()
  kv.refuseWrites(true)
  let threw = false
  await claimJob(kv, job(), T0).catch(() => { threw = true })
  expect(threw).toBe(true)
})

test('a save over a changed job fails', async () => {
  const kv = memoryKv()
  await claimJob(kv, job(), T0)
  const first = await held(kv)
  const second = await saveJob(kv, first, job({ stage: 'ready' }))
  expect(second?.job.stage).toBe('ready')
  expect(await saveJob(kv, first, job({ stage: 'failed' }))).toBe(null)
  expect((await saveJob(kv, second!, job({ stage: 'sending' })))?.job.stage).toBe('sending')
  expect(await dropJob(kv, first)).toBe(false)
  expect(await dropJob(kv, await held(kv))).toBe(true)
  expect(await readJob(kv, P7)).toBe(null)
})

test('a stored job of the wrong shape is unreadable, and kept', async () => {
  const bad = [
    'x', [], {}, { ...job(), version: 2 }, { ...job(), id: 'x' }, { ...job(), id: '../etc' }, { ...job(), stage: 'done' }, { ...job(), at: 'x' },
    { ...job(), replies: [{ text: 'x', sent: 'no' }] }, { ...job(), replies: [{ ref: 'c1', text: 'x', sent: 'maybe' }] },
    { ...job(), comments: [{ ref: 'c1' }] }, { ...job(), comments: null }, { ...job(), left: [7] }, { ...job(), commit: 7 }, { ...job(), dir: undefined },
    { ...job(), pr: P8 },
  ]
  for (const value of bad) {
    const kv = memoryKv()
    kv.seed(jobKey(P7), value)
    expect([value, await readJob(kv, P7)]).toEqual([value, 'unreadable'])
    expect(await claimJob(kv, job(), T0)).toBe(false)
    expect(kv.peek(jobKey(P7))).toEqual(value)
  }
})

test('listJobs skips the unreadable, and answers [] when the store fails', async () => {
  const kv = memoryKv()
  kv.seed(jobKey(P7), job({ at: T0 + 1 }))
  kv.seed(jobKey(P8), job({ pr: P8 }))
  kv.seed(`${JOB_PREFIX}x`, 'junk')
  kv.seed('post:x', job())
  expect((await listJobs(kv)).map((j) => j.pr)).toEqual([P8, P7])
  kv.keys = async () => { throw new Error('no') }
  expect(await listJobs(kv)).toEqual([])
})

test('jobStages says where each has got to, and a dead one as failed', async () => {
  const kv = memoryKv()
  kv.seed(jobKey(P7), job({ at: T0 - WORKING_MS }))
  kv.seed(jobKey(P8), job({ pr: P8, stage: 'ready' }))
  expect(await jobStages(kv, T0)).toEqual([{ pr: P7, stage: 'failed' }, { pr: P8, stage: 'ready' }])
})
