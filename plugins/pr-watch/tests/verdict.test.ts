import { expect, test } from 'claude-code/testing'

import type { Item, ItemKind, PrRecord } from '../hooks/types'
import { verdict } from '../hooks/verdict'
import { item, record, T0 } from './support'

const K7 = 'github.com/acme/api#7'
const AUTO = { auto: true }
const no = (why = '') => ({ auto: false, why })
const of = (kind: ItemKind, over: Partial<Item> = {}, rec: Partial<PrRecord> = {}, beside: Item[] = [], rebaseApproved = true) => {
  const it = item(K7, kind, over)
  return verdict(it, record(rec), [it, ...beside], rebaseApproved)
}

test('feedback is automatic unless held or only partly read', () => {
  expect(of('feedback')).toEqual(AUTO)
  expect(of('feedback', { hold: 'maybe-handled' })).toEqual(no('possibly handled by you'))
  expect(of('feedback', { hold: 'stopped-long' })).toEqual(no('arrived while not watching'))
  expect(of('feedback', { hold: 'later-hold' as 'maybe-handled' })).toEqual(no())
  expect(of('feedback', {}, { isTruncated: true })).toEqual(no('not all comments were read'))
})

test('requested changes follow the feedback beside them', () => {
  expect(of('changes-requested', {}, {}, [item(K7, 'feedback')])).toEqual(AUTO)
  expect(of('changes-requested')).toEqual(no())
  expect(of('changes-requested', {}, {}, [item(K7, 'feedback', { hold: 'maybe-handled' })])).toEqual(no())
  expect(of('changes-requested', {}, {}, [item(K7, 'untrusted-comment')])).toEqual(no())
})

test('a conflict is automatic unless the PR is approved and rebaseApproved is off', () => {
  expect(of('conflict')).toEqual(AUTO)
  expect(of('conflict', {}, { decision: 'APPROVED' })).toEqual(AUTO)
  expect(of('conflict', {}, {}, [], false)).toEqual(AUTO)
  expect(of('conflict', {}, { decision: 'APPROVED' }, [], false)).toEqual(no('approved'))
})

test('failed checks are automatic', () => {
  expect(of('checks-failed')).toEqual(AUTO)
})

test('nothing on a closed PR is automatic', () => {
  for (const kind of ['feedback', 'conflict', 'checks-failed', 'changes-requested'] as const) {
    expect(of(kind, {}, { closedAt: T0 }, [item(K7, 'feedback')])).toEqual(no())
  }
})

test('every other kind, known or not, is the person\'s', () => {
  for (const kind of ['pending-at-start', 'untrusted-comment', 'ready-to-merge', 'merged', 'closed', 'later-kind', 'toString']) {
    expect(of(kind as ItemKind)).toEqual(no())
  }
})
