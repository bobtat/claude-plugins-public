import { expect, mock, test } from 'claude-code/testing'

import { memoryKv, desk, item, job, lock, MIN, PANE, record, startSession, storeOver, T0, watchState } from './support'
import { jobKey } from '../hooks/job'
import { newPost, POST_PREFIX } from '../hooks/outbox'
import { linkFor, openerArgv, safeLine, statusText, visible } from '../hooks/view'
import type { Health, HostError, HostErrorKind, Item, ItemKind } from '../hooks/types'

const HOSTS = ['github.com', 'ghe.example.test']
const NO_HEALTH: Health = { saveFailedAt: null, notifyFailing: false, tookOver: false, pollFailing: null }
const K7 = 'github.com/acme/api#7'
const K8 = 'github.com/acme/api#8'
const K9 = 'github.com/octo-org/web#9'

// One PR needing me, one waiting on reviewers, one approved and quiet.
const busy = (over = {}) => watchState(
  [record(), record({ number: 8 }), record({ owner: 'octo-org', repo: 'web', number: 9, decision: 'APPROVED' })],
  [item(K7, 'feedback'), item(K7, 'conflict', { anchor: 'aaa111' })],
  over,
)
const fresh = lock({ heartbeat: T0 - MIN, startedAt: T0 - 60 * MIN })
const error = (kind: HostErrorKind): HostError => ({ kind, detail: '', since: T0 - MIN })

const FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{E0000}-\u{E007F}]/u

// Wide: East Asian ranges and the symbol and emoji blocks, written out here so the
// test does not measure with the code it checks.
const WIDE_RANGES = [[0x1100, 0x115f], [0x231a, 0x231b], [0x2329, 0x232a], [0x23e9, 0x23f3], [0x25fd, 0x25fe],
  [0xfe10, 0xfe19], [0x2600, 0x27bf], [0x2b00, 0x2bff], [0x2e80, 0xa4cf], [0xac00, 0xd7a3],
  [0xf900, 0xfaff], [0xff00, 0xff60], [0xffe0, 0xffe6], [0x1f000, 0x1faff], [0x20000, 0x3fffd]]
const width = (s: string) => [...s].reduce((n, c) => {
  const cp = c.codePointAt(0)!
  return n + (WIDE_RANGES.some(([lo, hi]) => cp >= lo! && cp <= hi!) ? 2 : 1)
}, 0)

test('statusText: nothing watched and no lock is no status line', () => {
  expect(statusText(watchState([]), null, null, T0, 5)).toBeUndefined()
})

test('statusText: nothing watched and a released lock is no status line', () => {
  expect(statusText(watchState([]), lock({ released: true }), null, T0, 5)).toBeUndefined()
})

test('statusText: counts who needs me and who is waiting', () => {
  expect(statusText(busy(), fresh, null, T0, 5)).toBe('PR watch: 1 need you · 1 waiting')
})

test('statusText: a PR whose items are all dismissed goes back to waiting', () => {
  const s = busy({ dismissed: { [`feedback:${K7}:c1`]: T0, [`conflict:${K7}:aaa111`]: T0 } })
  expect(statusText(s, fresh, null, T0, 5)).toBe('PR watch: 0 need you · 2 waiting')
  const one = busy({ dismissed: { [`feedback:${K7}:c1`]: T0 } })
  expect(statusText(one, fresh, null, T0, 5)).toBe('PR watch: 1 need you · 1 waiting')
})

test('statusText: a running watcher with nothing watched shows zero counts', () => {
  expect(statusText(watchState([]), fresh, null, T0, 5)).toBe('PR watch: 0 need you · 0 waiting')
})

test('statusText: 1. the watcher session cannot save', () => {
  const h = { ...NO_HEALTH, saveFailedAt: T0 - MIN, tookOver: true }
  expect(statusText(busy(), null, h, T0, 5)).toBe("PR watch: can't save state")
})

test('statusText: 2. another session took over', () => {
  expect(statusText(busy(), fresh, { ...NO_HEALTH, tookOver: true }, T0, 5)).toBe('PR watch: another session took over')
})

test('statusText: 3. no lock or a released one counts from the last poll', () => {
  const s = busy({ lastPoll: T0 - 42 * MIN })
  expect(statusText(s, null, null, T0, 5)).toBe('PR watch: watcher stopped 42 min ago')
  expect(statusText(s, lock({ released: true, heartbeat: T0 - MIN }), null, T0, 5)).toBe('PR watch: watcher stopped 42 min ago')
})

test('statusText: 3. a stale lock counts from its heartbeat', () => {
  const s = busy({ lastPoll: T0 - 42 * MIN })
  expect(statusText(s, lock({ heartbeat: T0 - 7 * MIN }), null, T0, 5)).toBe('PR watch: watcher stopped 7 min ago')
})

test('statusText: 4. a fresh lock whose polls stopped is stalled', () => {
  const s = busy({ lastPoll: T0 - 15 * MIN })
  expect(statusText(s, fresh, null, T0, 5)).toBe('PR watch: watcher stalled, last poll 15 min ago')
})

test('statusText: 4. a poll within twice the interval plus a minute is not stalled', () => {
  const s = busy({ lastPoll: T0 - 11 * MIN })
  expect(statusText(s, fresh, null, T0, 5)).toBe('PR watch: 1 need you · 1 waiting')
})

test('statusText: 4. a watcher that has just started or resumed is not stalled', () => {
  const s = busy({ lastPoll: T0 - 60 * MIN })
  expect(statusText(s, lock({ startedAt: T0 - MIN, heartbeat: T0 - MIN }), null, T0, 5)).toBe('PR watch: 1 need you · 1 waiting')
  expect(statusText(busy({ lastPoll: 0 }), lock({ startedAt: T0 - MIN, heartbeat: T0 - MIN }), null, T0, 5))
    .toBe('PR watch: 1 need you · 1 waiting')
})

test('statusText: 5. each host error has its words', () => {
  const words: [HostErrorKind, string][] = [
    ['gh-missing', 'gh not found'],
    ['auth', 'gh login expired (github.com)'],
    ['rate-limit', 'rate limited (github.com), retrying'],
    ['network', "can't reach github.com"],
    ['timeout', 'github.com timed out'],
    ['partial', 'some orgs need SSO (github.com)'],
    ['bad-answer', 'GitHub answered unexpectedly (github.com)'],
  ]
  for (const [kind, text] of words) {
    const s = busy({ errors: { 'github.com': error(kind) } })
    expect(statusText(s, fresh, null, T0, 5)).toBe(`PR watch: 1 need you · 1 waiting · ${text}`)
  }
})

test('statusText: 5. the first host error is the first host by name', () => {
  const s = busy({ errors: { 'github.com': error('timeout'), 'b.example.test': error('auth') } })
  expect(statusText(s, fresh, null, T0, 5)).toBe('PR watch: 1 need you · 1 waiting · gh login expired (b.example.test)')
})

test('statusText: 5. a short list and failing notifications are added in order', () => {
  const s = busy({ watchedOf: { 'github.com': { shown: 200, total: 250 }, 'ghe.example.test': { shown: 3, total: 3 } } })
  expect(statusText(s, fresh, { ...NO_HEALTH, notifyFailing: true }, T0, 5))
    .toBe('PR watch: 1 need you · 1 waiting · showing 203 of 253 · notifications failing')
})

test('statusText: 5. a line too long for 80 columns is cut with an ellipsis', () => {
  const s = busy({
    errors: { 'ghe.example.test': error('network') },
    watchedOf: { 'github.com': { shown: 200, total: 250 } },
  })
  expect(statusText(s, fresh, { ...NO_HEALTH, notifyFailing: true }, T0, 5))
    .toBe("PR watch: 1 need you · 1 waiting · can't reach ghe.example.test · showing 200 o…")
})

test('statusText: precedence runs from saving to stalled to counts', () => {
  const s = busy({ lastPoll: T0 - 30 * MIN, errors: { 'github.com': error('auth') } })
  expect(statusText(s, fresh, { ...NO_HEALTH, saveFailedAt: T0, tookOver: true }, T0, 5)).toBe("PR watch: can't save state")
  expect(statusText(s, fresh, { ...NO_HEALTH, tookOver: true }, T0, 5)).toBe('PR watch: another session took over')
  expect(statusText(s, null, NO_HEALTH, T0, 5)).toBe('PR watch: watcher stopped 30 min ago')
  expect(statusText(s, fresh, NO_HEALTH, T0, 5)).toBe('PR watch: watcher stalled, last poll 30 min ago')
})

test('statusText: stays under 80 characters with 999 items and a 200-character host', () => {
  const host = 'h'.repeat(190) + '.example.test'
  const records = Array.from({ length: 999 }, (_, i) => record({ number: i + 1 }))
  const items = records.map((r) => item(r.key))
  const s = watchState(records, items, {
    errors: { [host]: error('rate-limit') },
    watchedOf: { 'github.com': { shown: 999, total: 1500 } },
  })
  const text = statusText(s, fresh, { ...NO_HEALTH, notifyFailing: true }, T0, 5)!
  expect(text.startsWith('PR watch: 999 need you · 0 waiting · rate limited (hhh')).toBe(true)
  expect(text.length).toBeLessThanOrEqual(80)
})

test('visible hides the records, items, errors and counts of hosts no longer configured', () => {
  const G3 = 'ghe.example.test/acme/api#3'
  const s = watchState(
    [record(), record({ host: 'ghe.example.test', number: 3 })],
    [item(K7), item(G3)],
    {
      errors: { 'ghe.example.test': error('auth') },
      watchedOf: { 'github.com': { shown: 1, total: 1 }, 'ghe.example.test': { shown: 200, total: 300 } },
    },
  )
  const v = visible(s, ['github.com'])
  expect(Object.keys(v.prs)).toEqual([K7])
  expect(v.items.map((i) => i.pr)).toEqual([K7])
  expect(v.errors).toEqual({})
  expect(v.watchedOf).toEqual({ 'github.com': { shown: 1, total: 1 } })
  expect(statusText(v, fresh, null, T0, 5)).toBe('PR watch: 1 need you · 0 waiting')
  expect(visible(s, ['github.com', 'ghe.example.test'])).toEqual(s)
  // Nothing is lost: the stored state is untouched.
  expect(Object.keys(s.prs)).toHaveLength(2)
})

test('statusText: a heartbeat far in the future reads as a stopped watcher', () => {
  const s = busy({ lastPoll: T0 - 30 * MIN })
  expect(statusText(s, lock({ heartbeat: T0 + 6 * MIN, startedAt: T0 - 60 * MIN }), null, T0, 5))
    .toBe('PR watch: watcher stopped 30 min ago')
  expect(statusText(s, lock({ heartbeat: T0 + 4 * MIN, startedAt: T0 - 60 * MIN }), null, T0, 5))
    .toBe('PR watch: watcher stalled, last poll 30 min ago')
})

test('statusText: a state from a newer pr-watch says so first', () => {
  expect(statusText(watchState([]), fresh, { ...NO_HEALTH, saveFailedAt: T0 }, T0, 5, true))
    .toBe('PR watch: state is from a newer pr-watch')
  expect(statusText(watchState([]), null, null, T0, 5, true)).toBe('PR watch: state is from a newer pr-watch')
})

test('safeLine strips controls, bidi, invisible and tag characters and keeps one line', () => {
  expect(safeLine('a\u202eb\u2066c\u200bd\u00ade\ufefff\u{E0041}g\u0007h\u0085i', 80)).toBe('abcdefghi')
  expect(safeLine(' one\n\ttwo \r\n three ', 80)).toBe('one two three')
  expect(safeLine('abcdef', 4)).toBe('abc…')
  expect(safeLine('漢字漢字', 5)).toBe('漢字…')
  expect(safeLine('漢字', 4)).toBe('漢字')
})

test('linkFor allows only https URLs on configured hosts', () => {
  expect(linkFor('https://github.com/acme/api/pull/7', HOSTS)).toBe('https://github.com/acme/api/pull/7')
  expect(linkFor('https://GHE.example.test/acme/api/pull/7', HOSTS)).toBe('https://GHE.example.test/acme/api/pull/7')
  for (const bad of [
    'http://github.com/acme/api/pull/7',
    'https://evil.test/acme/api/pull/7',
    'https://github.com@evil.test/x',
    'https://github.com.evil.test/x',
    'https://github.com:8443/x',
    'https://user@github.com/x',
    'https://github.com\\@evil.test/x',
    'https://github.com/x y',
    'https://github.com/x\u0007',
    'javascript:alert(1)//github.com',
    'file:///etc/passwd',
    '',
  ]) {
    expect(linkFor(bad, HOSTS)).toBeNull()
  }
})

test('linkFor allows only a pull request path, with no shell or opener metacharacters', () => {
  expect(linkFor('https://github.com/octo-org/web.site_2/pull/12', HOSTS)).toBe('https://github.com/octo-org/web.site_2/pull/12')
  expect(linkFor('https://github.com/jane_acme/api/pull/3', HOSTS)).toBe('https://github.com/jane_acme/api/pull/3')
  expect(linkFor('https://github.com/_acme/api/pull/3', HOSTS)).toBeNull()
  // rundll32, explorer, wslview and xdg-open each read some of these.
  for (const c of ['"', "'", '`', '$', '(', ')', ';', '&', '|', ',', '%', '<', '>', '!', '*', '^', '~', '{', '}', '[', ']']) {
    expect(linkFor(`https://github.com/acme/api/pull/7${c}`, HOSTS)).toBeNull()
    expect(linkFor(`https://github.com/acme/a${c}pi/pull/7`, HOSTS)).toBeNull()
  }
  for (const bad of [
    'https://me:pw@github.com/acme/api/pull/7',
    'https://github.com/acme/api/pull/7/files',
    'https://github.com/acme/api/pull/7?x=1',
    'https://github.com/acme/api/pull/7#top',
    'https://github.com/acme/api/issues/7',
    'https://github.com/acme/api/pull/',
    'https://github.com/-acme/api/pull/7',
    'https://github.com/acme/api/pull/7\n',
    `https://github.com/acme/api/pull/7${String.fromCodePoint(0x202e)}`,
    `https://github.com/acme/${String.fromCodePoint(0x0430)}pi/pull/7`,
    'https://github.com/acme/../pull/7',
  ]) {
    expect(linkFor(bad, HOSTS)).toBeNull()
  }
})

test('safeLine counts the emoji outside the symbol blocks as two columns', () => {
  for (const cp of [0x231a, 0x231b, 0x2329, 0x232a, 0x23e9, 0x23f3, 0x25fd, 0x25fe, 0xfe10, 0xfe19]) {
    expect(safeLine(String.fromCodePoint(cp).repeat(10), 9)).toBe(String.fromCodePoint(cp).repeat(4) + '…')
  }
})

test('openerArgv lists candidates per platform', () => {
  const u = 'https://github.com/acme/api/pull/7'
  expect(openerArgv('windows', u)).toEqual([['rundll32', 'url.dll,FileProtocolHandler', u]])
  expect(openerArgv('macos', u)).toEqual([['open', u]])
  expect(openerArgv('wsl', u)).toEqual([['wslview', u], ['explorer.exe', u]])
  expect(openerArgv('linux', u)).toEqual([['xdg-open', u]])
  expect(openerArgv('unknown', u)).toEqual([])
})

test('panel row sanitises hostile titles', async ($, on) => {
  mock.clock(on, { now: T0 })
  const kv = memoryKv()
  const title = 'evil\u202eexe.\n\u0007\u200b' + '漢'.repeat(100) + 'x'.repeat(10_000)
  kv.seed('state', watchState([record({ title })], [item(K7)]))
  kv.seed('lock', fresh)
  storeOver(on, kv)
  desk(on)
  await startSession($)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const texts = await ui.findAll({ type: 'Text' })
  expect(texts.length).toBeGreaterThan(0)
  for (const t of texts) {
    expect(FORBIDDEN.test(t.text)).toBe(false)
    expect(t.text.includes('\n')).toBe(false)
  }
  const row = texts.find((t) => t.text.includes('evilexe.'))!
  expect(row).toBeDefined()
  const titlePart = row.text.trim()
  expect(titlePart.startsWith('evilexe. 漢漢')).toBe(true)
  expect(width(titlePart)).toBeLessThanOrEqual(60)
  await ui.unmount()
})

// Built from code points: a literal emoji in the source is easy to mangle.
const SPARKLES = String.fromCodePoint(0x2728)
const RINGED_PLANET = String.fromCodePoint(0x1fa90)
const EMOJI = [0x2728, 0x2705, 0x274c, 0x26a1, 0x2b50, 0x2615, 0x1f004, 0x1f201, 0x1f7e2, 0x1fa90, 0x1fae1]
  .map((cp) => String.fromCodePoint(cp))

test('safeLine counts emoji as two columns', () => {
  for (const e of EMOJI) {
    const line = safeLine(e.repeat(100), 60)
    expect(width(line)).toBeLessThanOrEqual(60)
    expect(line).toBe(e.repeat(29) + '…')
  }
})

for (const [name, glyph] of [['sparkles', SPARKLES], ['ringed planet', RINGED_PLANET]] as const) {
  test(`panel row keeps a title of 100 ${name} emoji to one line of 60 columns`, async ($, on) => {
    mock.clock(on, { now: T0 })
    const kv = memoryKv()
    kv.seed('state', watchState([record({ title: 'go ' + glyph.repeat(100) })], [item(K7)]))
    kv.seed('lock', fresh)
    storeOver(on, kv)
    desk(on)
    await startSession($)

    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    const row = (await ui.findAll({ type: 'Text' })).find((t) => t.text.includes('go ' + glyph))!
    expect(row).toBeDefined()
    expect(row.text.includes('\n')).toBe(false)
    expect(width(row.text.trim())).toBeLessThanOrEqual(60)
    await ui.unmount()
  })
}

test('links and open buttons only for https URLs on configured hosts', async ($, on) => {
  mock.clock(on, { now: T0 })
  const kv = memoryKv()
  kv.seed('state', watchState([
    record(),
    record({ number: 8, url: 'http://github.com/acme/api/pull/8' }),
    record({ owner: 'octo-org', repo: 'web', number: 9, url: 'https://github.com@evil.test/octo-org/web/pull/9' }),
  ], [item(K7), item(K8), item(K9)]))
  kv.seed('lock', fresh)
  storeOver(on, kv)
  const d = desk(on, { platform: 'linux', run: (argv) => (argv[0] === 'xdg-open' ? { exitCode: 0 } : undefined) })
  await startSession($)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const links = await ui.findAll({ type: 'Link' })
    expect(links.map((l) => l.props.href)).toEqual(['https://github.com/acme/api/pull/7'])
    const buttons = await ui.findAll({ type: 'Button', text: /^Open$/ })
    expect(buttons).toHaveLength(1)
    expect((await ui.find({ type: 'Text', text: /acme\/api #8/ }))?.text).toContain('acme/api #8')
    expect((await ui.find({ type: 'Text', text: /octo-org\/web #9/ }))?.text).toContain('octo-org/web #9')
    await ui.press({ key: buttons[0]!.key! })
    await ui.unmount()
  }
  expect(d.runs.filter((a) => a[0] === 'xdg-open')).toEqual([
    ['xdg-open', 'https://github.com/acme/api/pull/7'],
    ['xdg-open', 'https://github.com/acme/api/pull/7'],
  ])
})

test('the panel groups PRs and marks a partial read', async ($, on) => {
  mock.clock(on, { now: T0 })
  const kv = memoryKv()
  kv.seed('state', busy({ prs: { ...busy().prs, [K8]: record({ number: 8, isTruncated: true }) } }))
  kv.seed('lock', fresh)
  storeOver(on, kv)
  desk(on)
  await startSession($)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  // A linked row's head is a Link, so the order is read over Text and Link alike.
  const texts = (await ui.findAll({})).filter((t) => t.type === 'Text' || t.type === 'Link').map((t) => t.text)
  const at = (s: string) => texts.findIndex((t) => t.includes(s))
  expect(at('Needs you')).toBeLessThan(at('acme/api #7'))
  expect(at('acme/api #7')).toBeLessThan(at('Waiting on reviewers'))
  expect(at('Waiting on reviewers')).toBeLessThan(at('acme/api #8'))
  expect(at('acme/api #8')).toBeLessThan(at('Quiet'))
  expect(at('Quiet')).toBeLessThan(at('octo-org/web #9'))
  expect(texts.some((t) => t.includes('feedback [auto], conflict [auto]') && t.includes('30m'))).toBe(true)
  expect(texts.some((t) => t.includes('(partial)'))).toBe(true)
  await ui.unmount()
})

test('the panel and status line leave out a host removed from the settings', async ($, on) => {
  mock.clock(on, { now: T0 })
  const kv = memoryKv()
  const G3 = 'ghe.example.test/acme/api#3'
  kv.seed('state', watchState([record({ host: 'ghe.example.test', number: 3 })], [item(G3)], {
    errors: { 'ghe.example.test': error('network') },
  }))
  kv.seed('lock', fresh)
  storeOver(on, kv)
  const d = desk(on)
  await startSession($)
  expect(d.lastStatus()).toBe('PR watch: 0 need you · 0 waiting')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text' }))?.text).toBe('Not watching anything yet.')
  await ui.unmount()
  expect(Object.keys((kv.peek('state') as { prs: object }).prs)).toEqual([G3])
})

test('an empty panel says nothing is watched', async ($, on) => {
  mock.clock(on, { now: T0 })
  storeOver(on, memoryKv())
  desk(on)
  await startSession($)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text' }))?.text).toBe('Not watching anything yet.')
  await ui.unmount()
})

test('safeLine drops fillers and annotation marks', () => {
  for (const c of ['\u115f', '\u1160', '\u3164', '\uffa0', '\u180e', '\u034f', '\u206a', '\u206f', '\ufff9', '\ufffb']) {
    expect(safeLine(`a${c}b`, 20)).toBe('ab')
  }
})

test('a failing poll names its stage', () => {
  const at = lock({ startedAt: T0 - MIN, heartbeat: T0 })
  expect(statusText(watchState([]), at, { ...NO_HEALTH, pollFailing: 'polling' }, T0, 5)).toBe('PR watch: poll failed while polling')
  expect(statusText(watchState([]), at, { ...NO_HEALTH, pollFailing: 'polling', tookOver: true }, T0, 5))
    .toBe('PR watch: another session took over')
})

const NOTE = '[auto]: a later version will handle this itself. Nothing is done by itself yet.'
async function panelTexts($: Parameters<typeof startSession>[0], on: Parameters<typeof storeOver>[0], items: Item[]): Promise<string[]> {
  mock.clock(on, { now: T0 })
  const kv = memoryKv()
  kv.seed('state', watchState([record()], items))
  kv.seed('lock', fresh)
  storeOver(on, kv)
  desk(on)
  await startSession($)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const texts = (await ui.findAll({ type: 'Text' })).map((t) => t.text)
  await ui.unmount()
  return texts
}

test('an auto item is marked and explained', async ($, on) => {
  const texts = await panelTexts($, on, [item(K7)])
  expect(texts.some((t) => t.includes('· feedback [auto] ·'))).toBe(true)
  expect(texts[texts.length - 1]).toBe(NOTE)
})

test('a reason is shown in brackets, and with no auto item there is no explanation', async ($, on) => {
  const texts = await panelTexts($, on, [item(K7, 'feedback', { hold: 'maybe-handled' })])
  expect(texts.some((t) => t.includes('· feedback (possibly handled by you) ·'))).toBe(true)
  expect(texts).not.toContain(NOTE)
})

test('rebaseApproved off keeps a conflict on an approved PR for the person', { options: { rebaseApproved: false } }, async ($, on) => {
  mock.clock(on, { now: T0 })
  const kv = memoryKv()
  kv.seed('state', watchState([record({ decision: 'APPROVED' })], [item(K7, 'conflict')]))
  kv.seed('lock', fresh)
  storeOver(on, kv)
  desk(on)
  await startSession($)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.findAll({ type: 'Text' })).some((t) => t.text.includes('conflict (approved)'))).toBe(true)
  await ui.unmount()
})

test('a row with every kind of item stays one line', async ($, on) => {
  const kinds: ItemKind[] = ['feedback', 'untrusted-comment', 'changes-requested', 'conflict', 'checks-failed', 'ready-to-merge', 'pending-at-start']
  const texts = await panelTexts($, on, kinds.map((k) => item(K7, k)))
  const row = texts.find((t) => t.includes('feedback [auto]'))!
  expect(row.length).toBeLessThanOrEqual(75)
  expect(row).toContain('…')
})

test('the status line counts unconfirmed replies', () => {
  const at = (s: ReturnType<typeof watchState>, l: ReturnType<typeof lock> | null, n: number) => statusText(s, l, null, T0, 5, false, n)
  expect(at(busy(), fresh, 1)).toBe('PR watch: 1 need you · 1 waiting · 1 reply unconfirmed')
  expect(at(busy(), fresh, 2)).toBe('PR watch: 1 need you · 1 waiting · 2 replies unconfirmed')
  expect(at(watchState([record()]), lock({ heartbeat: T0 - 12 * MIN }), 1)).toBe('PR watch: watcher stopped 12 min ago · 1 reply unconfirmed')
  expect(at(watchState([]), null, 1)).toBe('PR watch: 1 reply unconfirmed')
  expect(at(watchState([]), null, 0)).toBeUndefined()
})

for (const [name, prs] of [['beside the list', [record()]], ['with nothing watched', []]] as const) {
  test(`the panel says how many replies are unconfirmed, ${name}`, async ($, on) => {
    mock.clock(on, { now: T0 })
    const kv = memoryKv()
    kv.seed('state', watchState([...prs], []))
    kv.seed('lock', fresh)
    kv.seed(`${POST_PREFIX}x`, newPost(record(), { subject: 'PR_7', isThread: false, label: '' }, 'x', T0 - 2 * MIN))
    storeOver(on, kv)
    desk(on)
    await startSession($)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    const texts = (await ui.findAll({ type: 'Text' })).map((t) => t.text)
    await ui.unmount()
    expect(texts[texts.length - 1]).toBe('1 reply unconfirmed: /pr-watch replies')
  })
}

test('the status line counts fixes that are ready', () => {
  const at = (l: ReturnType<typeof lock> | null, ready: number, unconfirmed = 0) => statusText(l ? busy() : watchState([]), l, null, T0, 5, false, unconfirmed, ready)
  expect(at(fresh, 1)).toBe('PR watch: 1 need you · 1 waiting · 1 fix ready')
  expect(at(fresh, 2, 1)).toBe('PR watch: 1 need you · 1 waiting · 2 fixes ready · 1 reply unconfirmed')
  expect(at(null, 1)).toBe('PR watch: 1 fix ready')
  expect(at(null, 0)).toBeUndefined()
})

async function panelWith($: Parameters<typeof startSession>[0], on: Parameters<typeof storeOver>[0], items: Item[], stage?: Parameters<typeof job>[0]) {
  mock.clock(on, { now: T0 })
  const kv = memoryKv()
  kv.seed('state', watchState([record()], items))
  kv.seed('lock', fresh)
  if (stage) kv.seed(jobKey(K7), job(stage))
  storeOver(on, kv)
  const d = desk(on)
  await startSession($)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const buttons = (await ui.findAll({ type: 'Button' })).map((b) => b.props.label)
  const texts = (await ui.findAll({ type: 'Text' })).map((t) => t.text)
  return { ui, buttons, texts, d }
}

for (const [name, kinds, stage, want] of [
  ['feedback', ['feedback'], undefined, true], ['comments there at the start', ['pending-at-start'], undefined, true], ['feedback and a stranger', ['untrusted-comment', 'feedback'], undefined, true],
  ['a stranger alone', ['untrusted-comment'], undefined, false], ['a conflict', ['conflict'], undefined, false], ['work under way', ['feedback'], { stage: 'working' }, false],
  ['a fix that is ready', ['feedback'], { stage: 'ready' }, false], ['a fix that failed', ['feedback'], { stage: 'failed' }, true],
] as const) {
  test(`the Handle button, with ${name}`, async ($, on) => {
    const { ui, buttons } = await panelWith($, on, kinds.map((k) => item(K7, k)), stage)
    expect(buttons.includes('Handle')).toBe(want)
    await ui.unmount()
  })
}

for (const [stage, want] of [
  ['working', 'Claude is working'], ['ready', 'fix ready: /pr-watch fix acme/api#7'], ['sending', 'being sent'], ['failed', "Claude couldn't finish"],
] as const) {
  test(`a row says its fix is ${stage}`, async ($, on) => {
    const { ui, texts } = await panelWith($, on, [item(K7)], { stage })
    expect(texts.some((t) => t.includes(`· ${want} `))).toBe(true)
    await ui.unmount()
  })
}

test('pressing Handle asks for a fix in this session', async ($, on) => {
  const { ui, d: { toasts } } = await panelWith($, on, [item(K7, 'feedback', { commentIds: ['C_1'] })])
  await ui.press({ key: `handle ${K7}` })
  for (let i = 0; i < 50 && toasts.length === 0; i++) await Promise.resolve()
  expect(toasts).toEqual(["Couldn't read acme/api#7 from GitHub."])
  await ui.unmount()
})
