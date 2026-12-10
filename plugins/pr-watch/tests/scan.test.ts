import { expect, test } from 'claude-code/testing'

import { scanText } from '../hooks/scan'

const KEY = 'a key or token'
const RANDOM = 'a long random string'
const EMAIL = 'an email address'
const PHONE = 'a phone number'
const HOME = 'a home-folder path'
const ch = (code: number) => String.fromCharCode(code)
const mixed = 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'

test('clean replies pass', () => {
  for (const text of [
    '', 'Good catch, fixed in 1a2b3c4d5e6f7a8b9c0d1a2b3c4d5e6f7a8b9c0d.',
    'See https://docs.example.test/a/b?c=1', 'https://github.com/acme/api/pull/7#discussion_r1234567890',
    'git@github.com:acme/api.git', '@alice see ~/notes and /home/<name>/x', 'run 1234567890123',
    'the token: short', 'GET /users/123 and src/users/list.ts', 'left-pad@1.3.0, 1.2.3.4, 2026-12-10',
    'stays_open_when_another_comment_joins_the_item', 'the task-list-for-the-next-release-of-the-tool',
  ]) expect([text, scanText(text)]).toEqual([text, []])
})

test('each kind is found, and the match is never in the answer', () => {
  // Built from parts, so no scanner takes this file to hold a real one.
  const cases: [string, string][] = [
    ['gh' + 'p_' + 'a1B2'.repeat(9), KEY], ['github' + '_pat_' + 'a1B2'.repeat(6), KEY], ['gl' + 'pat-' + 'a1B2'.repeat(5), KEY],
    ['sk' + '-' + 'a1B2'.repeat(6), KEY], ['xo' + 'xb-' + '1234567890', KEY], ['AK' + 'IA' + 'ABCD'.repeat(4), KEY],
    ['AI' + 'za' + 'a1B2c'.repeat(7), KEY], ['ey' + 'Jabcdefgh.' + 'ey' + 'Jabcdefgh.abc', KEY],
    ['-----BEGIN RSA ' + 'PRIVATE KEY-----', KEY], ['https://bob:' + 'hunter2x@db.example.test/x', KEY],
    ['pass' + 'word = "hunter2hunter2"', KEY], ['API_' + 'KEY=abcdefgh1', KEY], [mixed, RANDOM],
    ['bob.smith+x@mail.example.test', EMAIL], ['call +44 20 7946 0958', PHONE], ['(555) 555-0100', PHONE], ['555-555-0100', PHONE],
    ['/home/bob/x', HOME], ['see /Users/bob', HOME], ['C:\\Users\\bob\\x', HOME], ['c:/users/bob', HOME],
    ['/c/Users/bob', HOME], ['/mnt/c/Users/bob', HOME], ['file:///Users/bob/x', HOME],
  ]
  for (const [text, kind] of cases) {
    const found = scanText(`before ${text} after`)
    expect([text, found.includes(kind)]).toEqual([text, true])
    expect(found.join(' ')).not.toContain(text)
  }
})

test('a disguise does not hide it', () => {
  expect(scanText(`bob${ch(0x200b)}@mail.example${ch(0xad)}.test`)).toEqual([EMAIL])
  expect(scanText(`bob${ch(0xff20)}mail.example.test`)).toEqual([EMAIL])
  expect(scanText('gh' + `p_${ch(0x2060)}` + 'a1B2'.repeat(9))).toContain(KEY)
})

test('several kinds are listed once each, in order', () => {
  expect(scanText('/home/bob a@mail.example.test b@mail.example.test +44 20 7946 0958')).toEqual([EMAIL, PHONE, HOME])
})

test('hostile text ends quickly', () => {
  for (const text of ['a@'.repeat(10_000), '+1-'.repeat(7_000), 'A1b'.repeat(7_000), '://a:'.repeat(4_000), 'password:'.repeat(2_000), 'a.'.repeat(10_000)]) {
    const start = Date.now()
    scanText(text)
    expect(Date.now() - start).toBeLessThan(500)
  }
})

test('ordinary replies at work pass', () => {
  const sha = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08'
  for (const text of [
    `https://github.com/acme/api/pull/7/files#diff-${sha}R12`, `https://github.com/acme/api/pull/7/files#diff-${sha}L3-R120`,
    'feature/PROJ-1234-Add-support-for-the-new-orders', 'GetOrder_Returns404_WhenOrderId123IsMissing',
    'https://docs.example.test/Team-Planning-Notes-2026-d41d8cd98f00b204e9800998ecf8427e',
    'Invalid token: Unexpected identifier', 'cancellationToken: cancellationToken', 'token = getToken()', 'the secret: rotating it monthly',
    'sizes 256 512 1024', '+1024 -2048 lines', 'UTC+1 2026-12-10',
    'GET /home/dashboard fails', 'failed in /home/runner/work/api/api', 'C:\\Users\\runneradmin\\x',
    'call this@MainActivity.finish()', 'pkg@1.3.0-beta.rc',
  ]) expect([text, scanText(text)]).toEqual([text, []])
})

test('an invisible character of any kind does not hide it', () => {
  for (const code of [0xfe0f, 0xe0100, 0x180b, 0x17b5, 0x2065]) {
    const c = String.fromCodePoint(code)
    expect(scanText(`bob${c}@mail.example.test`)).toEqual([EMAIL])
    expect(scanText(`/ho${c}me/bob`)).toEqual([HOME])
    expect(scanText('gh' + `p_a1${c}B2` + 'a1B2'.repeat(9))).toContain(KEY)
  }
})

test('a token with dashes in it is found', () => {
  expect(scanText('gl' + 'pat-' + 'a1B2-'.repeat(4))).toContain(KEY)
})
