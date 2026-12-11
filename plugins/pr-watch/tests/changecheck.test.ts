import { expect, test } from 'claude-code/testing'

import { addedKeys, lookTwice, replyProblem } from '../hooks/changecheck'
import type { Changed } from '../hooks/workspace'

const O = { hosts: ['github.com', 'ghe.example.test'], people: ['alice', 'Bob'] }
const ch = (code: number) => String.fromCodePoint(code)
const KEY = 'gh' + 'p_' + 'a1B2'.repeat(9)

type File = { path: string; mode?: string; isNew?: boolean; add?: string[]; remove?: string[] }
const filesOf = (files: File[]): Changed[] => files.map((f) => ({ path: f.path, mode: f.mode ?? '100644', isNew: f.isNew ?? false }))
const diffOf = (files: File[]): string => files.map((f) => {
  const [add, remove] = [f.add ?? [], f.remove ?? []]
  return [`diff --git a/${f.path} b/${f.path}`, 'index 1..2 100644', `--- a/${f.path}`, `+++ b/${f.path}`,
    `@@ -1${remove.length === 1 ? '' : `,${remove.length}`} +1${add.length === 1 ? '' : `,${add.length}`} @@ ctx`,
    ...remove.map((l) => `-${l}`), ...add.map((l) => `+${l}`), ''].join('\n')
}).join('')
const look = (...files: File[]) => lookTwice(filesOf(files), diffOf(files))

test('an ordinary reply may be sent', () => {
  for (const text of [
    'Good catch, fixed.', 'Renamed `total` to `sum`.\n\nThe `List<string>` stays.', '@alice and @bob, you disagree here.', 'See https://github.com/acme/api/pull/7#discussion_r1 and [this](https://ghe.example.test/x).',
    'It is at src/app.ts:12; a // comment.', 'C:/x is Windows', 'a < b && c > d', `caf${ch(0xe9)} ${ch(0x1f389)}`,
  ]) expect([text, replyProblem(text, O)]).toEqual([text, null])
})

test('a reply is refused for each reason', () => {
  const cases: [string, string][] = [
    ['x '.repeat(2_001), 'at most 4,000'], [`a${ch(27)}b`, 'hidden'], [`a${ch(0x202e)}b`, 'hidden'], [`a${String.fromCharCode(0xd800)}b`, 'hidden'], ['a <!-- b -->', '<!--'],
    [`use ${KEY}`, 'a key or token'], ['ask bob@mail.example.test', 'an email address'], ['![x](y)', 'image'], ['<img src=x>', 'image'], ['<A href=x>', 'image'], ['&#104;ttps', 'image'],
    ['ping @mallory', 'mentions'], ['cc @acme/team', 'mentions'], ['`@Override`', 'mentions'], ['(@mallory)', 'mentions'],
  ]
  for (const [text, want] of cases) {
    const problem = replyProblem(text, O)
    expect([text, problem?.includes(want)]).toEqual([text, true])
    expect(problem).not.toContain('mallory')
    expect(problem).not.toContain(KEY)
  }
})

test('a link is judged by its host', () => {
  for (const text of [
    'https://github.com.evil.test/x', 'https://github.com@evil.test', 'HTTPS://EVIL.test', '[a](//evil.test/x)', '[a]: //evil.test', 'www.evil.test', 'http:/evil.test', 'https:\\\\evil.test',
    'https://github.com:pass@evil.test/', 'ftp://github.com', 'file:///etc/x', '<https://evil.test>', '`https://evil.test`', 'https://evil.test?github.com', 'https://evil.test#github.com', `https://evil${ch(0x3002)}test`,
  ]) expect([text, replyProblem(text, O) !== null]).toEqual([text, true])
  for (const text of ['https://GitHub.com/x', 'https://github.com', 'https://github.com:443/x', '(https://github.com/a)', 'https://github.com/a?b=//x']) expect([text, replyProblem(text, O)]).toEqual([text, null])
})

test('each kind of risky change is pointed out', () => {
  const cases: [File, string][] = [
    ...['.github/workflows/ci.yml', '.gitlab-ci.yml', 'azure-pipelines.yml', 'ci/Jenkinsfile', 'Makefile', 'Dockerfile.dev', 'build.gradle.kts', 'Directory.Build.props', 'jest.config.js', 'web.config',
      'tests/conftest.py', '.husky/pre-commit', 'docs/CODEOWNERS', '.gitattributes', '.gitmodules'].map((path): [File, string] => [{ path }, `changes how it is built or tested: ${path}`]),
    ...['package.json', 'a/package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'Api.csproj', 'packages.config', 'requirements-dev.txt', 'pyproject.toml', 'go.mod', 'go.sum', 'Cargo.toml', 'Gemfile', 'pom.xml']
      .map((path): [File, string] => [{ path }, `changes dependencies: ${path}`]),
    ...['.env', '.env.local', 'a/key.pem', 'x.key', '.npmrc', 'NuGet.Config'].map((path): [File, string] => [{ path }, `may hold credentials: ${path}`]),
    [{ path: 'link', mode: '120000' }, 'is not an ordinary file: link'], [{ path: 'sub', mode: '160000' }, 'is not an ordinary file: sub'],
    ...['x = "http://a.test"', 'await fetch(u)', 'new HttpClient()', 'requests.get(u)', 'import urllib', 'socket.connect()', "require('child_process')", 'subprocess.run(x)', 'os.system(x)', 'Process.Start(x)',
      'Runtime.getRuntime().exec(x)', 'eval(x)', 'exec(x)', 'Invoke-Expression x', 'curl x', 'wget x'].map((line): [File, string] => [{ path: 'a.ts', add: [line] }, 'adds a network address or starts a program: a.ts']),
    [{ path: 'a.ts', add: [`x${ch(0x202e)}y`] }, 'adds hidden characters: a.ts'],
    [{ path: 'a.ts', add: ['bob@mail.example.test', '+44 20 7946 0958'] }, 'seems to add an email address, a phone number: a.ts'],
  ]
  for (const [file, want] of cases) expect([want, look(file).includes(want)]).toEqual([want, true])
})

test('an ordinary change is not', () => {
  for (const file of [
    { path: 'src/app.ts', add: ['const total = sum(list)', '\tif (re.exec(x)) prefetch(y)\r'] }, { path: 'src/clock.ts' }, { path: 'src/block.ts' }, { path: 'src/environment.ts' }, { path: 'src/keyboard.ts' }, { path: 'a.sh', mode: '100755' },
    { path: 'src/a.ts', remove: ['fetch("http://a.test")', KEY, 'bob@mail.example.test'], add: ['x'] },
  ]) expect([file.path, look(file)]).toEqual([file.path, []])
})

test('a path is made safe, and the list is kept short', () => {
  const [line] = look({ path: `x${ch(0x202e)}\n/package.json` })
  expect(line).toBe('changes dependencies: x /package.json')
  const many = look(...Array.from({ length: 30 }, (_, i) => ({ path: `p${i}/package.json` })))
  expect(many).toHaveLength(20)
  expect(many[19]).toBe('… and 11 more.')
})

test('a diff line that looks like a header does not hide a change', () => {
  const files: File[] = [
    { path: 'a.ts', add: ['++ b/other.ts', 'diff --git a/x b/x', '@@ -1,9 +1,9 @@', '-- a/x', 'eval(x)'], remove: ['-- a/a.ts', '@@ -1 +1 @@'] },
    { path: 'b.ts', add: ['curl x'] },
  ]
  expect(look(...files)).toEqual(['adds a network address or starts a program: a.ts', 'adds a network address or starts a program: b.ts'])
  const diff = ['diff --git a/bin b/bin', 'Binary files a/bin and b/bin differ', diffOf([{ path: 'b.ts', add: ['eval(x)'] }]).replace('+eval(x)', '+eval(x)\n\\ No newline at end of file')].join('\n')
  expect(lookTwice(filesOf([{ path: 'bin' }, { path: 'b.ts' }]), diff)).toEqual(['adds a network address or starts a program: b.ts'])
})

test('a key in an added line is found, and only there', () => {
  expect(addedKeys(diffOf([{ path: 'a.ts', add: ['x', `k = ${KEY}`] }]))).toBe(true)
  expect(addedKeys(diffOf([{ path: 'a.ts', remove: [KEY], add: ['bob@mail.example.test'] }]))).toBe(false)
})

test('hostile text ends quickly', () => {
  for (const text of ['a@'.repeat(2_000), 'a:/'.repeat(1_333), '@a'.repeat(2_000), '//a.'.repeat(1_000), '<'.repeat(4_000)]) {
    const start = Date.now()
    replyProblem(text, O)
    expect(Date.now() - start).toBeLessThan(500)
  }
  for (const line of ['a'.repeat(1_000_000), 'a.'.repeat(500_000)]) {
    const start = Date.now()
    look({ path: 'a.ts', add: [line] })
    addedKeys(diffOf([{ path: 'a.ts', add: [line] }]))
    expect(Date.now() - start).toBeLessThan(2_000)
  }
})
