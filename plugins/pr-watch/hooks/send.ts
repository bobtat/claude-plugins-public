import type { Kv, Run } from './deps'
import { prName, stageText } from './fixer'
import { dropJob, readJob, saveJob } from './job'
import type { Held } from './job'
import { newPost, sendPost } from './outbox'
import type { Job, JobReply } from './types'
import { safeLine } from './view'
import { push, readPr, removeDir } from './workspace'
import type { PrRef } from './workspace'

// Longer than a push and the replies after it can take between two saves.
const SENDING_MS = 15 * 60_000
const DONT_SEND = "Don't send"

export interface SendContext {
  kv: Kv; run: Run; platform: string
  now: () => Promise<number>
  ask: (question: string, options: string[], header?: string) => Promise<string | null>
}

const OTHER_SESSION = 'Another session is sending this.'
const repliesOf = (n: number): string => `${n} ${n === 1 ? 'reply' : 'replies'}`
const isBeingSent = (job: Job, now: number): boolean => job.stage === 'sending' && now >= job.at && now - job.at < SENDING_MS

// Null when it changed since, or the store refused.
async function save(ctx: SendContext, held: Held, over: Partial<Job>): Promise<Held | null> {
  try {
    return await saveJob(ctx.kv, held, { ...held.job, ...over, at: await ctx.now() })
  } catch {
    return null
  }
}

async function discard(ctx: SendContext, held: Held): Promise<boolean> {
  if (!(await dropJob(ctx.kv, held))) return false
  await removeDir(ctx.run, ctx.platform, held.job.dir)
  return true
}

// What keeps the change from being sent to the PR as it is now, if anything; and whether it is there already.
async function look(ctx: SendContext, rec: PrRef, job: Job): Promise<string | { isThere: boolean }> {
  const name = prName(rec)
  const found = await readPr(ctx.run, rec, job.login)
  if (found === null) return `Couldn't read ${name} from GitHub. Nothing was sent.`
  if (!found.isOpen) return `${name} is no longer open; nothing was sent.`
  if (!found.isSafeBranch) return `${name} is on its repository's main branch; pr-watch won't push there. Nothing was sent.`
  const isThere = job.commit !== null && found.head === job.commit
  if (found.headRef !== job.headRef || found.headRepo !== job.headRepo || (!isThere && found.head !== job.head)) {
    return `${name} has changed since; nothing was sent. Ask again with /pr-watch handle ${name}.`
  }
  return { isThere }
}

export async function sendFix(ctx: SendContext, rec: PrRef): Promise<string> {
  const name = prName(rec)
  let held = await readJob(ctx.kv, rec.key)
  if (held === null || held === 'unreadable') return `No fix for ${name}.`
  const start = held.job
  const stage = stageText(start, name)
  if (stage !== null) return stage
  if (isBeingSent(start, await ctx.now())) return OTHER_SESSION
  if (start.shown !== (start.commit ?? 'replies')) return `Look at it first: /pr-watch fix ${name}`

  let isPushed = start.isPushed
  if (!isPushed) {
    const seen = await look(ctx, rec, start)
    if (typeof seen === 'string') return seen
    isPushed = seen.isThere
  }
  let willPush = start.commit !== null && !isPushed
  const toPost = start.replies.filter((r) => r.sent === 'no').length
  const isUnsure = start.replies.some((r) => r.sent === 'sending')
  if (!willPush && toPost === 0 && !isUnsure && !isPushed) return `There is nothing to send. To throw it away: /pr-watch fix ${name} drop`

  let isPushOnly = false
  if (willPush || toPost > 0) {
    const what = `Push "${safeLine(start.summary, 80)}" to ${safeLine(start.headRef, 60)}`
    const [question, yes] = !willPush ? [`Post ${repliesOf(toPost)} on ${name}?`, 'Post']
      : toPost > 0 ? [`${what} and post ${repliesOf(toPost)} on ${name}?`, 'Push and reply']
        : [`${what} on ${name}?`, 'Push']
    const answer = await ctx.ask(question, [DONT_SEND, yes, ...(willPush && toPost > 0 ? ['Push only'] : [])], 'Fix')
    if (answer === 'Push only' && willPush && toPost > 0) isPushOnly = true
    else if (answer !== yes) return 'Nothing was sent.'
    // The dialog may have stood open for hours.
    if (!start.isPushed) {
      const seen = await look(ctx, rec, start)
      if (typeof seen === 'string') return seen
      isPushed ||= seen.isThere
      willPush &&= !seen.isThere
    }
  }

  held = await save(ctx, held, { stage: 'sending', isPushed })
  if (held === null) return OTHER_SESSION

  if (willPush) {
    const pushed = await push({ run: ctx.run, dir: start.dir }, { host: start.host, repo: start.headRepo, ref: start.headRef, commit: start.commit! })
    const isThere = pushed === 'ok' || (pushed === 'unknown' && (await readPr(ctx.run, rec, start.login))?.head === start.commit)
    if (!isThere) {
      await save(ctx, held, { stage: 'ready' })
      return pushed === 'refused' ? 'GitHub refused the push; nothing was sent.' : "Couldn't confirm the push; nothing else was sent. Try again."
    }
    held = await save(ctx, held, { isPushed: true })
    if (held === null) return `Pushed to ${name}, but that couldn't be saved, so no more was sent.`
  }

  const posted = isPushOnly ? { held, count: 0, notes: [] } : await postReplies(ctx, rec, held)
  const done = willPush && posted.count > 0 ? `Pushed to ${name} and posted ${repliesOf(posted.count)}.`
    : willPush ? `Pushed to ${name}.`
      : posted.count > 0 ? `Posted ${repliesOf(posted.count)} on ${name}.`
        : posted.notes.length === 0 ? `${name} already has this change.` : ''
  if (posted.held !== null) {
    const isDone = isPushOnly || posted.held.job.replies.every((r) => r.sent === 'yes')
    if (isDone) await discard(ctx, posted.held).catch(() => false)
    else await save(ctx, posted.held, { stage: 'ready' })
  }
  return [done, ...posted.notes].filter((l) => l !== '').join('\n')
}

// One at a time, each marked before it goes out: a reply found marked was cut short, and is never sent again.
async function postReplies(ctx: SendContext, rec: PrRef, first: Held): Promise<{ held: Held | null; count: number; notes: string[] }> {
  const { job } = first
  const notes: string[] = []
  let held: Held | null = first
  let count = 0
  const mark = async (i: number, sent: JobReply['sent']) => {
    held = held && await save(ctx, held, { replies: held.job.replies.map((r, j) => (j === i ? { ...r, sent } : r)) })
    return held !== null
  }
  for (const [i, reply] of job.replies.entries()) {
    if (reply.sent === 'yes') continue
    const c = job.comments.find((x) => x.ref === reply.ref)
    const to = `The reply to ${safeLine(c?.author ?? 'someone', 40)}`
    if (reply.sent === 'sending') {
      notes.push(`${to} may already be posted; check on GitHub.`)
      if (!(await mark(i, 'yes'))) break
      continue
    }
    if (!(await mark(i, 'sending'))) {
      notes.push("The rest couldn't be saved, so no more was sent.")
      break
    }
    const isThread = c?.threadId != null
    const text = `${isThread || !c || c.author === 'ghost' ? '' : `@${c.author} `}${reply.text}\n\nReply written by ${job.login}'s Claude session`
    const place = { subject: c?.threadId ?? job.prNode, isThread, label: '' }
    const sent = await sendPost(ctx.kv, ctx.run, newPost(rec, place, text, await ctx.now()))
    let isGone = true
    switch (sent.kind) {
      case 'posted':
        if (sent.isPending) notes.push(`${to} was added to your unsubmitted review; submit it on GitHub to publish it.`)
        else count++
        break
      case 'refused':
        notes.push(`${to} wasn't posted: ${sent.why}.`)
        isGone = false
        break
      case 'not-saved':
        notes.push(`${to} couldn't be saved first, so it wasn't posted.`)
        isGone = false
        break
      // 2B's own record of it stays, and says whether it arrived.
      default: notes.push(`GitHub didn't confirm the reply to ${safeLine(c?.author ?? 'someone', 40)}; /pr-watch replies checks it.`)
    }
    if (!(await mark(i, isGone ? 'yes' : 'no'))) {
      notes.push("The rest couldn't be saved, so no more was sent.")
      break
    }
  }
  return { held, count, notes }
}

export async function dropFix(ctx: SendContext, rec: PrRef): Promise<string> {
  const name = prName(rec)
  const held = await readJob(ctx.kv, rec.key)
  if (held === null || held === 'unreadable') return `No fix for ${name}.`
  if (isBeingSent(held.job, await ctx.now())) return OTHER_SESSION
  if (!(await discard(ctx, held))) return `The fix for ${name} just changed; try again.`
  return held.job.isPushed ? 'Thrown away. The change was already pushed.' : 'Thrown away.'
}
