import type { Item, PrRecord } from './types'

// `why` is shown to the person; empty where the item's own name says enough.
export type Verdict = { auto: true } | { auto: false; why: string }

const HOLD_REASONS = new Map<string, string>([
  ['maybe-handled', 'possibly handled by you'],
  ['stopped-long', 'arrived while not watching'],
])
const AUTO: Verdict = { auto: true }
const yours = (why = ''): Verdict => ({ auto: false, why })

// `ofPr` is the PR's items that are still up, dismissed ones left out.
export function verdict(item: Item, rec: PrRecord, ofPr: Item[], rebaseApproved: boolean): Verdict {
  if (rec.closedAt !== null) return yours()
  switch (item.kind) {
    case 'feedback':
      if (item.hold !== undefined) return yours(HOLD_REASONS.get(item.hold))
      return rec.isTruncated ? yours('not all comments were read') : AUTO
    case 'changes-requested':
      return ofPr.some((i) => i.kind === 'feedback' && verdict(i, rec, ofPr, rebaseApproved).auto) ? AUTO : yours()
    case 'conflict':
      return rec.decision === 'APPROVED' && !rebaseApproved ? yours('approved') : AUTO
    case 'checks-failed':
      return AUTO
    default:
      return yours()
  }
}
