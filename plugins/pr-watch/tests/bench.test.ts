import { expect, test } from 'claude-code/testing'

import { isTestPath, TOOLS, useTool } from '../hooks/bench'
import type { Bench } from '../hooks/bench'
import { fromBase64, toBase64 } from '../hooks/deps'
import { fakeRun, gate, isAllowedGit } from './support'
import type { RunAnswer } from './support'

const DIR = '/home/me/.pr-watch/jobs/0123456789abcdef'
const ch = (...codes: number[]) => String.fromCharCode(...codes)
const bytes = (text: string) => new TextEncoder().encode(text)
const all = (input: object) => input as Record<string, unknown>

function bench(files: Record<string, string | Uint8Array> = {}, o: { run?: (argv: string[]) => RunAnswer | 'reject'; modes?: Record<string, string>; inPr?: string[] } = {}) {
  const disk = new Map(Object.entries(files).map(([path, data]) => [`${DIR}/${path}`, typeof data === 'string' ? bytes(data) : data]))
  const held = (path: string) => {
    const data = disk.get(path)
    if (!data) throw new Error(`ENOENT: ${path}`)
    return data
  }
  const run = fakeRun(o.run ?? (() => ({ exitCode: 1 })))
  const b: Bench = {
    work: { run, dir: DIR },
    files: {
      read: async (path) => toBase64(held(path)),
      write: async (path, base64) => void disk.set(path, fromBase64(base64)),
      size: async (path) => held(path).length,
    },
    inPr: new Set(o.inPr ?? Object.keys(files)),
    tracked: new Map(Object.keys(files).map((path) => [path, o.modes?.[path] ?? '100644'])),
    refs: ['c1', 'c2'], touched: new Set(), created: new Set(), finished: null, isClosed: false,
  }
  const use = (tool: string, input: object = {}, check: () => Promise<string | null> = async () => null) => useTool(b, tool, all(input), check)
  const now = (path: string) => disk.get(`${DIR}/${path}`)
  const textOf = (path: string) => new TextDecoder().decode(now(path))
  return { b, run, disk, use, now, textOf }
}
const before = { 'src/app.ts': 'one\ntwo\nthree\n', 'src/b.ts': 'b', 'README.md': 'hi' }
const answers = (...list: object[]) => ({ summary: 'Fix the check', answers: list })
const done = answers({ comment: 'c1', kind: 'fixed', reply: ' Fixed. ' }, { comment: 'c2', kind: 'leave', reply: 'Not sure.' })

test('the six tools are registered up front, and nothing else', () => {
  expect(TOOLS.map((t) => t.name)).toEqual(['list', 'read', 'search', 'edit', 'create', 'finish'])
  for (const t of TOOLS) expect(t.isDeferred).toBe(false)
})

test('list gives the tracked files', async () => {
  const { use } = bench({ ...before, link: 'x' }, { modes: { link: '120000' } })
  expect(await use('list')).toBe('src/app.ts\nsrc/b.ts\nREADME.md')
  expect(await use('list', { prefix: 'src/' })).toBe('src/app.ts\nsrc/b.ts')
  expect(await use('list', { prefix: 'zzz' })).toBe('No files.')
  const many = bench(Object.fromEntries(Array.from({ length: 502 }, (_, i) => [`f${i}`, ''])))
  expect((await many.use('list')).split('\n').slice(-1)).toEqual(['… 2 more; give a longer prefix.'])
})

test('read gives numbered lines', async () => {
  const { use } = bench({ 'a.ts': 'one\r\ntwo\r\nthree', 'w.ts': 'w'.repeat(600) })
  expect(await use('read', { path: 'a.ts' })).toBe('1\tone\n2\ttwo\n3\tthree')
  expect(await use('read', { path: 'a.ts', from: 2, lines: 1 })).toBe('2\ttwo\n… 1 more line.')
  expect(await use('read', { path: 'a.ts', from: 9 })).toBe('No such lines; the file has 3.')
  expect((await use('read', { path: 'w.ts' })).length).toBeLessThan(510)
  const long = bench({ 'l.ts': 'x\n'.repeat(5_000) })
  expect((await long.use('read', { path: 'l.ts', lines: 9_999 })).split('\n')).toHaveLength(2_001)
})

test('search looks for plain text in the tracked files', async () => {
  const { use, run } = bench(before, { run: (argv) => (argv.includes('two') ? { stdout: `src/app.ts:2:two${'x'.repeat(400)}\n` } : { exitCode: 1 }) })
  const found = await use('search', { text: 'two' })
  expect(found.startsWith('src/app.ts:2:two')).toBe(true)
  expect(found.length).toBeLessThanOrEqual(300)
  expect(run.calls).toEqual([['git', 'grep', '-n', '-I', '-F', '-e', 'two', '--']])
  expect(run.inits[0]?.cwd).toBe(DIR)
  expect(isAllowedGit(run.calls[0]!)).toBe(true)
  expect(await use('search', { text: '--open-files-in-pager=x' })).toBe('Nothing found.')
  for (const text of ['', 'a\nb', 'x'.repeat(201)]) expect(await use('search', { text })).toContain('one line')
  expect(run.calls).toHaveLength(2)
  const many = bench(before, { run: () => ({ stdout: 'a:1:x\n'.repeat(150) }) })
  expect((await many.use('search', { text: 'x' })).split('\n')).toHaveLength(101)
  expect(await bench(before, { run: () => 'reject' }).use('search', { text: 'x' })).toContain('did not work')
})

test('edit replaces the one place', async () => {
  const t = bench(before)
  expect(await t.use('edit', { path: 'src/app.ts', old: 'two', new: 'TWO' })).toBe('Changed src/app.ts.')
  expect(t.textOf('src/app.ts')).toBe('one\nTWO\nthree\n')
  expect([...t.b.touched]).toEqual(['src/app.ts'])
})

test('no path leads outside the tracked files', async () => {
  const { use, b, disk } = bench({ ...before, 'C:\\x': 'x', link: 'x', sub: 'x' }, { modes: { link: '120000', sub: '160000' } })
  b.tracked.delete('C:\\x')
  const held = [...disk.entries()]
  for (const path of ['../x', '/etc/passwd', 'C:\\x', '.git/config', '.GIT/config', 'src/../README.md', './README.md', 'src//app.ts', 'readme.md', 'link', 'sub', '', 'src']) {
    b.inPr.add(path)
    for (const [tool, input] of [['read', { path }], ['edit', { path, old: 'x', new: 'y' }]] as const) {
      expect([path, await use(tool, input)]).toEqual([path, 'There is no such file in the repository.'])
    }
  }
  expect([...disk.entries()]).toEqual(held)
})

test('only the PR\'s own files can be edited', async () => {
  const t = bench(before, { inPr: ['src/b.ts'] })
  expect(await t.use('edit', { path: 'src/app.ts', old: 'two', new: 'x' })).toContain('not part of this pull request')
  expect(t.textOf('src/app.ts')).toBe(before['src/app.ts'])
})

test('a new file must be a test, and safe to create', async () => {
  const t = bench({ 'src/app.ts': 'x', 'docs/a.cs': 'x', 'test/file': 'x' })
  for (const path of [
    'src/new.ts', '../tests/x.test.ts', '/tests/x.ts', 'tests/../x.test.ts', 'tests/./x.ts', 'tests//x.ts', 'tests\\x.test.ts', 'tests/.git/x', 'tests/.github/x.test.ts', 'tests/con.ts',
    'tests/NUL', 'tests/x.', 'tests/a b.ts', 'tests/conftest.py', 'tests/__init__.py', 'tests/jest.config.ts', 'tests/x.json', 'tests/x.yml', 'tests/x.toml', 'test/file/x.test.ts',
    'TEST/FILE', 'SRC/app.test.ts', `tests/${'x'.repeat(200)}.ts`, 'tests/x\n.ts', 'tests/x:y.ts',
  ]) expect([path, (await t.use('create', { path, content: 'x' })).startsWith('Only a new test file')]).toEqual([path, true])
  expect(t.disk.size).toBe(3)
  for (const path of ['tests/x.ts', 'src/app.test.ts', 'src/__tests__/x.ts', 'pkg/x_test.go', 'py/test_x.py', 'Api.Tests/New.cs', 'src/OrderTests.cs']) {
    expect(await t.use('create', { path, content: `for ${path}` })).toBe(`Created ${path}.`)
    expect(t.textOf(path)).toBe(`for ${path}`)
  }
  expect(await t.use('create', { path: 'tests/X.ts', content: 'x' })).toContain('Only a new test file')
  expect(await t.use('create', { path: 'tests/big.ts', content: 'x'.repeat(1_000_001) })).toContain('too large')
})

test('isTestPath', () => {
  for (const p of ['spec/x.rb', 'a/tests/b.js', 'a.spec.ts', 'XTest.java']) expect([p, isTestPath(p)]).toEqual([p, true])
  for (const p of ['latest/x.js', 'src/contest.ts', 'testing.ts', 'src/attest.cs']) expect([p, isTestPath(p)]).toEqual([p, false])
})

test('an edit keeps line endings, a BOM, and everything else', async () => {
  const bom = [0xef, 0xbb, 0xbf]
  const start = new Uint8Array([...bom, ...bytes(`a\r\nb ${ch(0xe9)}\r\nc\n`)])
  const t = bench({ 'a.cs': start })
  expect(await t.use('edit', { path: 'a.cs', old: `a\nb ${ch(0xe9)}\n`, new: 'x\ny\nz\n' })).toBe('Changed a.cs.')
  expect([...t.now('a.cs')!]).toEqual([...bom, ...bytes('x\r\ny\r\nz\r\nc\n')])
  const plain = bench({ 'a.ts': 'a\nb\n' })
  await plain.use('edit', { path: 'a.ts', old: 'a', new: '$&$1\\n' })
  expect(plain.textOf('a.ts')).toBe('$&$1\\n\nb\n')
})

test('a file that is not UTF-8 is refused, not changed', async () => {
  for (const data of [[0xff, 0xfe, 0x78, 0], [0x78, 0xe9, 0x78], [0x78, 0, 0x78], [0xed, 0xa0, 0x80]]) {
    const t = bench({ 'a.ts': new Uint8Array(data) })
    for (const [tool, input] of [['read', { path: 'a.ts' }], ['edit', { path: 'a.ts', old: 'x', new: 'y' }]] as const) {
      expect(await t.use(tool, input)).toContain('not plain UTF-8 text')
    }
    expect([...t.now('a.ts')!]).toEqual(data)
  }
  expect(await bench({ 'a.ts': 'x'.repeat(1_000_001) }).use('read', { path: 'a.ts' })).toContain('too large')
})

test('an edit that fits twice, or nowhere, changes nothing', async () => {
  const t = bench({ 'a.ts': 'aaa b' })
  expect(await t.use('edit', { path: 'a.ts', old: 'aa', new: 'x' })).toContain('more than once')
  expect(await t.use('edit', { path: 'a.ts', old: 'zz', new: 'x' })).toContain('not in the file')
  expect(await t.use('edit', { path: 'a.ts', old: '', new: 'x' })).toContain('old')
  expect(await t.use('edit', { path: 'a.ts', old: 'b', new: 'b' })).toContain('same')
  expect(await t.use('edit', { path: 'a.ts', old: 'b', new: 'x'.repeat(1_000_001) })).toContain('too large')
  expect(t.textOf('a.ts')).toBe('aaa b')
  expect(t.b.touched.size).toBe(0)
})

test('a file it created can be read and edited again', async () => {
  const t = bench(before)
  await t.use('create', { path: 'tests/x.test.ts', content: 'one' })
  expect(await t.use('read', { path: 'tests/x.test.ts' })).toBe('1\tone')
  expect(await t.use('edit', { path: 'tests/x.test.ts', old: 'one', new: 'two' })).toBe('Changed tests/x.test.ts.')
  expect([...t.b.created]).toEqual(['tests/x.test.ts'])
})

test('finish ends the job with one answer for every comment', async () => {
  const t = bench(before)
  expect(await t.use('finish', done)).toBe('Done.')
  expect(t.b.finished).toEqual({ summary: 'Fix the check', replies: [{ ref: 'c1', text: 'Fixed.' }], left: [{ ref: 'c2', text: 'Not sure.' }] })
  for (const [tool, input] of [['finish', done], ['read', { path: 'README.md' }], ['edit', { path: 'README.md', old: 'hi', new: 'x' }]] as const) {
    expect(await t.use(tool, input)).toBe('The job is already finished.')
  }
})

test('finish needs a fit answer for every comment', async () => {
  const c = (comment: unknown, kind: unknown = 'fixed', reply: unknown = 'x') => ({ comment, kind, reply })
  for (const input of [
    answers(), answers(c('c1')), answers(c('c1'), c('c1'), c('c2')), answers(c('c1'), c('c2'), c('c3')), answers(c('c1'), c('c2', 'fixed', ' ')), answers(c('c1'), c('c2', 'done')),
    answers(c('c1'), c('c2', 'fixed', 7)), answers(c(1), c('c2')), { ...done, summary: '' }, { ...done, summary: 'x'.repeat(73) }, { ...done, summary: 'a\nb' }, { ...done, answers: 'x' }, { ...done, answers: [null, 'x'] },
  ]) {
    const t = bench(before)
    expect([input, (await t.use('finish', input)) === 'Done.', t.b.finished]).toEqual([input, false, null])
  }
})

test('finish is refused with what the check says, and may be tried again', async () => {
  const t = bench(before)
  expect(await t.use('finish', done, async () => 'That reply has a link.')).toBe('That reply has a link.')
  expect(t.b.finished).toBe(null)
  expect(await t.use('finish', done, async () => { throw new Error(DIR) })).toContain('did not work')
  expect(await t.use('finish', done)).toBe('Done.')
})

test('nothing changes while a finish is being checked', async () => {
  const t = bench(before)
  const g = gate()
  const finishing = t.use('finish', done, async () => {
    await g.promise
    return null
  })
  expect(await t.use('edit', { path: 'README.md', old: 'hi', new: 'x' })).toBe('The job is already finished.')
  expect(await t.use('finish', done)).toBe('The job is already finished.')
  g.open()
  expect(await finishing).toBe('Done.')
  expect(t.textOf('README.md')).toBe('hi')
})

test('input of the wrong type is refused, not thrown', async () => {
  const t = bench(before)
  for (const bad of [undefined, null, 7, [], {}, true]) {
    for (const [tool, input] of [
      ['read', { path: bad }], ['read', { path: 'README.md', from: bad === 7 ? -1 : bad, lines: 'x' }], ['search', { text: bad }], ['edit', { path: 'README.md', old: bad, new: 'x' }],
      ['edit', { path: 'README.md', old: 'hi', new: bad }], ['create', { path: bad, content: 'x' }], ['create', { path: 'tests/x.ts', content: bad }], ['finish', { summary: bad, answers: bad }],
      ['nonsense', {}],
    ] as const) expect(typeof (await t.use(tool, input as object))).toBe('string')
  }
  expect(t.textOf('README.md')).toBe('hi')
  expect(t.disk.size).toBe(3)
})

test('no answer carries the job folder\'s path', async () => {
  const t = bench(before)
  t.disk.clear()
  for (const [tool, input] of [['read', { path: 'README.md' }], ['edit', { path: 'README.md', old: 'hi', new: 'x' }]] as const) {
    const said = await t.use(tool, input)
    expect(said).toContain('did not work')
    expect(said).not.toContain('.pr-watch')
  }
})
