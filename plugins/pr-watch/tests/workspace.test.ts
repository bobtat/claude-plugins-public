import { expect, test } from 'claude-code/testing'

import { changeOf, clone, commit, isJobDir, jobDir, push, readPr, removeDir, tracked, uncommit } from '../hooks/workspace'
import { fakeRun, isAllowedGit, isReadOnlyGh, record } from './support'
import type { RunAnswer } from './support'

const HEAD = 'a'.repeat(40)
const NEW = 'b'.repeat(40)
const DIR = '/home/me/.pr-watch/jobs/0123456789abcdef'
const ME = { name: 'Me Person', email: 'me@mail.example.test' }
const ENV = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_LFS_SKIP_SMUDGE: '1' }
const HELPER = ['git', '-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential']
const FROM = { host: 'github.com', repo: 'acme/api', ref: 'fix-it', head: HEAD, dir: DIR }
const TO = { host: 'github.com', repo: 'acme/api', ref: 'fix-it', commit: NEW }
const BY = { GIT_AUTHOR_NAME: ME.name, GIT_AUTHOR_EMAIL: ME.email, GIT_COMMITTER_NAME: ME.name, GIT_COMMITTER_EMAIL: ME.email }
const LOG = `${ME.name}\0${ME.email}\0${ME.name}\0${ME.email}\n`

const mine = { commit: { author: { name: ME.name, email: ME.email, user: { login: 'Me' } } } }
const theirs = { commit: { author: { name: 'Bot', email: 'bot@mail.example.test', user: { login: 'bot' } } } }
const nodes = (...list: unknown[]) => ({ nodes: list })
const said = (id: string, login: string | null, body = 'x', over: object = {}) => ({ id, body, author: login === null ? null : { login }, editor: null, ...over })

const pull = (over: object = {}) => ({
  id: 'PR_7', state: 'OPEN', viewerDidAuthor: true, headRefOid: HEAD, headRefName: 'fix-it', baseRefName: 'dev', headRepository: { nameWithOwner: 'acme/api' },
  files: nodes({ path: 'src/app.ts' }, { path: 'a b.ts' }), commits: nodes(mine, theirs),
  reviewThreads: nodes({ id: 'T_1', isResolved: false, path: 'src/app.ts', line: 3, comments: nodes(said('C_1', 'alice', 'why?', { diffHunk: '@@ -1 +1 @@' }), said('C_2', 'bob', 'y', { editor: { login: 'mallory' } })) }),
  comments: nodes(said('C_3', null)), reviews: nodes(said('R_1', 'alice', 'Please fix.')), ...over,
})
const answer = (pr: unknown, extra: object = {}): RunAnswer =>
  ({ stdout: JSON.stringify({ data: { repository: { defaultBranchRef: { name: 'main' }, pullRequest: pr } }, ...extra }) })
const reading = (out: RunAnswer | 'reject') => readPr(fakeRun(() => out), record(), 'me')

test('readPr reads the PR, its files, its comments and my identity', async () => {
  const run = fakeRun(() => answer(pull()))
  expect(await readPr(run, record(), 'me')).toEqual({
    prNode: 'PR_7', head: HEAD, headRef: 'fix-it', headRepo: 'acme/api', isOpen: true, isSafeBranch: true,
    files: ['src/app.ts', 'a b.ts'], me: ME,
    comments: [
      { id: 'C_1', author: 'alice', editor: null, threadId: 'T_1', path: 'src/app.ts', line: 3, hunk: '@@ -1 +1 @@', body: 'why?' },
      { id: 'C_2', author: 'bob', editor: 'mallory', threadId: 'T_1', path: 'src/app.ts', line: 3, hunk: '', body: 'y' },
      { id: 'C_3', author: 'ghost', editor: null, threadId: null, path: null, line: null, hunk: '', body: 'x' },
      { id: 'R_1', author: 'alice', editor: null, threadId: null, path: null, line: null, hunk: '', body: 'Please fix.' },
    ],
  })
  for (const argv of run.calls) expect(isReadOnlyGh(argv)).toBe(true)
  expect((await reading(answer(pull({ state: 'MERGED' }))))?.isOpen).toBe(false)
  const newer = { commit: { author: { ...mine.commit.author, email: 'new@mail.example.test' } } }
  expect((await reading(answer(pull({ commits: nodes(mine, newer) }))))?.me?.email).toBe('new@mail.example.test')
})

test('readPr has no identity for me when none of the commits is mine, or it is unfit', async () => {
  const as = (author: object) => nodes({ commit: { author: { ...mine.commit.author, ...author } } })
  for (const commits of [nodes(), nodes(theirs), as({ email: '' }), as({ name: ' ' }), as({ name: 'a\nb' }), as({ email: 'a<b' }), as({ user: null }), as({ name: 7 })]) {
    expect((await reading(answer(pull({ commits }))))?.me).toBe(null)
  }
})

test('readPr gives null for what it cannot trust', async () => {
  for (const bad of [
    'reject', { exitCode: 1 }, { stdout: 'x' }, answer(null), answer(pull(), { errors: [{ type: 'X' }] }), answer(pull({ viewerDidAuthor: false })),
    answer(pull({ headRepository: null })), answer(pull({ headRefOid: 'abc' })), answer(pull({ headRefOid: 7 })), answer(pull({ id: '' })),
    answer(pull({ headRepository: { nameWithOwner: '-x/api' } })), answer(pull({ headRepository: { nameWithOwner: 'acme/..' } })), answer(pull({ headRepository: { nameWithOwner: 'a/b/c' } })),
  ] as const) expect([bad, await reading(bad)]).toEqual([bad, null])
})

test('a branch name that could be an option, or is odd, is refused', async () => {
  for (const headRefName of ['-x', '--force', 'a..b', 'a@{1}', 'a/', 'a.', 'x.lock', 'a b', 'a//b', '', 'a\nb', 'a:b', '+x', 'caf' + String.fromCharCode(0xe9), 'x'.repeat(201)]) {
    expect([headRefName, await reading(answer(pull({ headRefName })))]).toEqual([headRefName, null])
  }
  for (const headRefName of ['feature/x-1', 'a.b', 'user@x', 'fix#12', 'c++', '_x']) expect((await reading(answer(pull({ headRefName }))))?.headRef).toBe(headRefName)
})

test('the base and default branches are not safe', async () => {
  for (const headRefName of ['main', 'Main', 'dev']) {
    expect((await reading(answer(pull({ headRefName, headRepository: { nameWithOwner: 'me/api' } }))))?.isSafeBranch).toBe(false)
  }
})

test('cloning runs exactly this', async () => {
  const run = fakeRun((argv) => ({ stdout: argv.includes('rev-parse') ? `${HEAD}\n` : '' }))
  expect(await clone(run, FROM)).toBe('ok')
  expect(run.calls).toEqual([
    [...HELPER, 'clone', '--depth', '1', '--single-branch', '--no-tags', '--no-recurse-submodules', '-c', 'core.symlinks=false', '-c', 'core.autocrlf=false',
      '-c', 'core.longpaths=true', '--branch', 'fix-it', '--', 'https://github.com/acme/api.git', DIR],
    ['git', 'rev-parse', 'HEAD'],
  ])
  expect(run.inits).toEqual([{ env: ENV, timeoutMs: 600_000 }, { cwd: DIR, env: ENV, timeoutMs: 30_000 }])
  for (const argv of run.calls) expect(isAllowedGit(argv)).toBe(true)
})

test('a clone that fails, or of a branch that moved, says so', async () => {
  expect(await clone(fakeRun(() => ({ exitCode: 128 })), FROM)).toBe('failed')
  expect(await clone(fakeRun(() => 'reject'), FROM)).toBe('failed')
  expect(await clone(fakeRun((argv) => (argv.includes('rev-parse') ? 'reject' : {})), FROM)).toBe('failed')
  expect(await clone(fakeRun(() => ({ stdout: NEW })), FROM)).toBe('moved')
  const run = fakeRun(() => ({ stdout: HEAD }))
  expect(await clone(run, { ...FROM, dir: '/home/me' })).toBe('failed')
  expect(run.calls).toEqual([])
})

test('tracked lists every whole entry with its mode', async () => {
  const out = [`100644 ${HEAD} 0\tsrc/app.ts`, `120000 ${HEAD} 0\tlink`, `100755 ${HEAD} 0\ta b\tc.sh`, `160000 ${HEAD} 0\tsub`, `100644 ${HEAD} 0\tcut-off`].join('\0')
  const run = fakeRun(() => ({ stdout: out }))
  expect([...(await tracked({ run, dir: DIR }))!]).toEqual([['src/app.ts', '100644'], ['link', '120000'], ['a b\tc.sh', '100755'], ['sub', '160000']])
  expect(run.calls).toEqual([['git', 'ls-files', '-s', '-z']])
  expect(run.inits[0]?.cwd).toBe(DIR)
  for (const bad of ['reject', { exitCode: 1 }] as const) expect(await tracked({ run: fakeRun(() => bad), dir: DIR })).toBe(null)
})

test('commit stages those paths and commits as me', async () => {
  const run = fakeRun((argv) => (argv.includes('--quiet') ? { exitCode: 1 } : { stdout: argv.includes('rev-parse') ? `${NEW}\n` : argv.includes('log') ? LOG : '' }))
  expect(await commit({ run, dir: DIR }, ME, 'Fix the check', ['src/app.ts', ':(top)x'])).toBe(NEW)
  expect(run.calls).toEqual([
    ['git', '--literal-pathspecs', 'add', '--', 'src/app.ts', ':(top)x'],
    ['git', 'diff', '--cached', '--quiet'],
    ['git', 'commit', '-q', '-F', '-'],
    ['git', 'log', '-1', '--format=%an%x00%ae%x00%cn%x00%ce'],
    ['git', 'rev-parse', 'HEAD'],
  ])
  expect(run.inits[2]).toEqual({ cwd: DIR, env: { ...ENV, ...BY }, stdin: 'Fix the check\n', timeoutMs: 60_000 })
  for (const argv of run.calls) expect(isAllowedGit(argv)).toBe(true)
  for (const word of ['add', 'commit', 'log', 'rev-parse']) {
    expect(await commit({ run: fakeRun((argv) => (argv.includes(word) ? { exitCode: 1 } : argv.includes('--quiet') ? { exitCode: 1 } : { stdout: argv.includes('log') ? LOG : NEW })), dir: DIR }, ME, 'x', ['a'])).toBe(null)
  }
})

test('a commit of nothing is not made', async () => {
  const run = fakeRun(() => ({ stdout: NEW }))
  expect(await commit({ run, dir: DIR }, ME, 'x', ['a'])).toBe('nothing')
  expect(run.calls.some((argv) => argv.includes('commit'))).toBe(false)
  expect(await commit({ run: fakeRun((argv) => (argv.includes('--quiet') ? { exitCode: 128 } : {})), dir: DIR }, ME, 'x', ['a'])).toBe(null)
})

test('uncommit goes back to the head and keeps the files', async () => {
  const run = fakeRun(() => ({}))
  expect(await uncommit({ run, dir: DIR }, HEAD)).toBe(true)
  expect(run.calls).toEqual([['git', 'reset', '-q', '--soft', HEAD]])
  expect(isAllowedGit(run.calls[0]!)).toBe(true)
  expect(await uncommit({ run: fakeRun(() => ({ exitCode: 1 })), dir: DIR }, HEAD)).toBe(false)
})

test('changeOf gives the files and the diff', async () => {
  const raw = `:100644 100755 ${HEAD} ${NEW} M\0src/app.ts\0:000000 100644 ${HEAD} ${NEW} A\0tests/a b.ts\0`
  const run = fakeRun((argv) => ({ stdout: argv.includes('--raw') ? raw : 'the diff' }))
  expect(await changeOf({ run, dir: DIR }, HEAD, NEW)).toEqual({
    files: [{ path: 'src/app.ts', mode: '100755', isNew: false }, { path: 'tests/a b.ts', mode: '100644', isNew: true }], diff: 'the diff', isCut: false,
  })
  for (const argv of run.calls) expect(isAllowedGit(argv)).toBe(true)
  expect(await changeOf({ run: fakeRun(() => ({ exitCode: 1 })), dir: DIR }, HEAD, NEW)).toBe(null)
  expect(await changeOf({ run: fakeRun(() => ({ stdout: 'junk' })), dir: DIR }, HEAD, NEW)).toBe(null)
})

test('push runs exactly this, and never carries a force flag', async () => {
  const run = fakeRun(() => ({}))
  expect(await push({ run, dir: DIR }, TO)).toBe('ok')
  expect(run.calls).toEqual([[...HELPER, 'push', '--porcelain', '--', 'https://github.com/acme/api.git', `${NEW}:refs/heads/fix-it`]])
  expect(run.inits[0]).toEqual({ cwd: DIR, env: ENV, timeoutMs: 300_000 })
  expect(isAllowedGit(run.calls[0]!)).toBe(true)
  for (const arg of run.calls[0]!) expect(/force|^\+/.test(arg)).toBe(false)
})

test('push tells a refusal from no clear answer', async () => {
  const as = (out: RunAnswer | 'reject') => push({ run: fakeRun(() => out), dir: DIR }, TO)
  expect(await as({ exitCode: 1, stdout: 'To x\n!\tHEAD:refs/heads/fix-it\t[rejected] (fetch first)\nDone\n' })).toBe('refused')
  expect(await as({ exitCode: 128, stderr: 'fatal: could not read Username' })).toBe('unknown')
  expect(await as('reject')).toBe('unknown')
})

test('a job folder is recognised, and only that', () => {
  expect(jobDir('/home/me', '0123456789abcdef')).toBe(DIR)
  expect(jobDir('C:\\Users\\me\\', '0123456789abcdef')).toBe('C:/Users/me/.pr-watch/jobs/0123456789abcdef')
  for (const dir of [DIR, 'C:/Users/a b/.pr-watch/jobs/0123456789abcdef']) expect([dir, isJobDir(dir)]).toEqual([dir, true])
  for (const dir of [
    '', '/', '/home/me', '/home/me/.pr-watch/jobs', '/home/me/.pr-watch/jobs/', `${DIR}/`, `${DIR}0`, DIR.slice(0, -1), `${DIR}/x`, '/home/../.pr-watch/jobs/0123456789abcdef',
    '.pr-watch/jobs/0123456789abcdef', '//host/.pr-watch/jobs/0123456789abcdef', `-rf ${DIR}`, '/home/me/.pr-watch/jobs/0123456789ABCDEF', '/home/me\n/.pr-watch/jobs/0123456789abcdef',
  ]) expect([dir, isJobDir(dir)]).toEqual([dir, false])
})

test('removeDir removes a job folder and runs nothing for any other', async () => {
  const run = fakeRun(() => ({}))
  expect(await removeDir(run, 'linux', DIR)).toBe(true)
  expect(await removeDir(run, 'windows', 'C:/Users/me/.pr-watch/jobs/0123456789abcdef')).toBe(true)
  expect(run.calls).toEqual([
    ['rm', '-rf', '--', DIR],
    ['powershell', '-NoProfile', '-NonInteractive', '-Command', 'Remove-Item -LiteralPath $env:PRW_DIR -Recurse -Force'],
  ])
  expect(run.inits[1]?.env?.PRW_DIR).toBe('C:/Users/me/.pr-watch/jobs/0123456789abcdef')
  for (const dir of ['', '/', '/home/me', '/home/me/.pr-watch/jobs']) expect(await removeDir(run, 'linux', dir)).toBe(false)
  expect(run.calls).toHaveLength(2)
  expect(await removeDir(fakeRun(() => 'reject'), 'linux', DIR)).toBe(false)
})

test('a commit under any other name or address is not accepted', async () => {
  for (const log of [LOG.replace('me@', 'home@'), `${ME.name}\0${ME.email}\0${ME.name}\0other@mail.example.test\n`, LOG.replace(ME.name, 'Somebody'), '']) {
    const run = fakeRun((argv) => (argv.includes('--quiet') ? { exitCode: 1 } : { stdout: argv.includes('log') ? log : NEW }))
    expect(await commit({ run, dir: DIR }, ME, 'x', ['a'])).toBe(null)
  }
})

test('the diff is read whole, whatever the repository or the settings say', async () => {
  const run = fakeRun(() => ({ stdout: '' }))
  await changeOf({ run, dir: DIR }, HEAD, NEW)
  for (const argv of run.calls) for (const flag of ['--text', '--no-color']) expect(argv).toContain(flag)
})
