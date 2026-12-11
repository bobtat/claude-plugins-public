import type { Run } from './deps'
import type { PrRecord } from './types'

export type PrRef = Pick<PrRecord, 'key' | 'host' | 'owner' | 'repo' | 'number'>

const READ_TIMEOUT_MS = 30_000
const CLONE_TIMEOUT_MS = 600_000
const GIT_TIMEOUT_MS = 60_000
const PUSH_TIMEOUT_MS = 300_000
const REMOVE_TIMEOUT_MS = 120_000

// The two helper settings: the first clears the person's own, so gh alone answers for the password.
const GIT = ['git', '-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential']
// Nothing may stop to ask; there is nobody at this process's keyboard.
const ENV = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_LFS_SKIP_SMUDGE: '1' }

const PR_QUERY =
  'query($owner: String!, $repo: String!, $n: Int!) { repository(owner: $owner, name: $repo) { defaultBranchRef { name } pullRequest(number: $n) { id state viewerDidAuthor headRefOid headRefName baseRefName headRepository { nameWithOwner } files(first: 100) { nodes { path } } commits(last: 50) { nodes { commit { author { name email user { login } } } } } reviewThreads(last: 50) { nodes { id isResolved path line comments(last: 20) { nodes { id body diffHunk author { login } editor { login } } } } } comments(last: 50) { nodes { id body author { login } editor { login } } } reviews(last: 30) { nodes { id body author { login } editor { login } } } } } }'

const SHA = /^[0-9a-f]{40}$/
const REPO = /^[A-Za-z0-9_][A-Za-z0-9_-]*\/(?!\.\.?$)[A-Za-z0-9._-]+$/
const BRANCH = /^(?!.*(?:\.\.|@\{|\/\/))[A-Za-z0-9_][A-Za-z0-9._/#+@-]{0,199}$/
const isBranch = (ref: string): boolean => BRANCH.test(ref) && !/(?:[/.]|\.lock)$/.test(ref)

export interface FoundComment {
  id: string; author: string; editor: string | null; threadId: string | null
  path: string | null; line: number | null; hunk: string; body: string
}
// What GitHub says of the PR now.
export interface Found {
  prNode: string; head: string; headRef: string; headRepo: string
  isOpen: boolean; isSafeBranch: boolean      // false when headRef is the base or default branch
  files: string[]                             // paths in the PR, at most 100
  me: { name: string; email: string } | null  // from the person's latest commit on the PR
  comments: FoundComment[]
}
export interface Work { run: Run; dir: string }
export interface Changed { path: string; mode: string; isNew: boolean }

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const at = (v: unknown, ...path: string[]): unknown => path.reduce<unknown>((o, k) => (isObject(o) ? o[k] : undefined), v)
const text = (v: unknown): string => (typeof v === 'string' ? v : '')
const nodesOf = (v: unknown): Json[] => (isObject(v) && Array.isArray(v.nodes) ? v.nodes.filter(isObject) : [])
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

async function tryRun(run: Run, argv: string[], init: Parameters<Run>[1]): Promise<Awaited<ReturnType<Run>> | null> {
  try {
    return await run(argv, init)
  } catch {
    return null
  }
}

async function git(w: Work, argv: string[], init: Parameters<Run>[1] = {}): Promise<Awaited<ReturnType<Run>> | null> {
  const out = await tryRun(w.run, argv, { cwd: w.dir, env: ENV, timeoutMs: GIT_TIMEOUT_MS, ...init })
  return out?.exitCode === 0 ? out : null
}

function comment(c: Json, where: Pick<FoundComment, 'threadId' | 'path' | 'line'>): FoundComment[] {
  const id = text(c.id)
  if (id === '') return []
  return [{ id, author: text(at(c.author, 'login')) || 'ghost', editor: text(at(c.editor, 'login')) || null, ...where, hunk: text(c.diffHunk), body: text(c.body) }]
}

function identity(commits: Json[], login: string): Found['me'] {
  const author = commits.map((c) => at(c, 'commit', 'author')).filter((a) => same(text(at(a, 'user', 'login')), login)).pop()
  const [name, email] = [text(at(author, 'name')).trim(), text(at(author, 'email')).trim()]
  return [name, email].every((s) => s !== '' && !/[\x00-\x1f\x7f<>]/.test(s)) ? { name, email } : null
}

// Null when GitHub could not say, or said something no command should be built from.
export async function readPr(run: Run, rec: PrRef, login: string): Promise<Found | null> {
  const out = await tryRun(run, [
    'gh', 'api', 'graphql', '--hostname', rec.host, '-f', 'query=' + PR_QUERY,
    '-f', 'owner=' + rec.owner, '-f', 'repo=' + rec.repo, '-F', 'n=' + String(rec.number),
  ], { timeoutMs: READ_TIMEOUT_MS })
  let root: unknown
  try {
    root = JSON.parse(out?.stdout ?? '')
  } catch {
    return null
  }
  const pr = at(root, 'data', 'repository', 'pullRequest')
  if (!isObject(pr) || at(root, 'errors') !== undefined || pr.viewerDidAuthor !== true) return null
  const [prNode, head, headRef, headRepo] = [text(pr.id), text(pr.headRefOid), text(pr.headRefName), text(at(pr, 'headRepository', 'nameWithOwner'))]
  if (prNode === '' || !SHA.test(head) || !isBranch(headRef) || !REPO.test(headRepo)) return null
  const threads = nodesOf(pr.reviewThreads).flatMap((t) => nodesOf(t.comments).flatMap((c) => comment(c, {
    threadId: text(t.id) || null, path: text(t.path) || null, line: typeof t.line === 'number' ? t.line : null,
  })))
  const loose = [...nodesOf(pr.comments), ...nodesOf(pr.reviews)].flatMap((c) => comment(c, { threadId: null, path: null, line: null }))
  return {
    prNode, head, headRef, headRepo, isOpen: pr.state === 'OPEN',
    isSafeBranch: ![text(pr.baseRefName), text(at(root, 'data', 'repository', 'defaultBranchRef', 'name'))].some((b) => same(b, headRef)),
    files: nodesOf(pr.files).map((f) => text(f.path)).filter((p) => p !== ''),
    me: identity(nodesOf(pr.commits), login),
    comments: [...threads, ...loose],
  }
}

export const jobDir = (home: string, id: string): string => `${home.replace(/\\/g, '/').replace(/\/+$/, '')}/.pr-watch/jobs/${id}`

// The only folders pr-watch may delete.
export const isJobDir = (dir: string): boolean =>
  /^(?:[A-Za-z]:)?\/(?!\/)[^\x00-\x1f]*(?<=\/)\.pr-watch\/jobs\/[0-9a-f]{16}$/.test(dir) && !dir.split('/').includes('..')

const urlOf = (host: string, repo: string): string => `https://${host}/${repo}.git`

export async function clone(
  run: Run, o: { host: string; repo: string; ref: string; head: string; dir: string },
): Promise<'ok' | 'failed' | 'moved'> {
  if (!isJobDir(o.dir)) return 'failed'
  const out = await tryRun(run, [
    ...GIT, 'clone', '--depth', '1', '--single-branch', '--no-tags', '--no-recurse-submodules',
    // A link checked out as a plain file cannot lead out of the clone; the files keep the bytes they have on GitHub.
    '-c', 'core.symlinks=false', '-c', 'core.autocrlf=false', '-c', 'core.longpaths=true',
    '--branch', o.ref, '--', urlOf(o.host, o.repo), o.dir,
  ], { env: ENV, timeoutMs: CLONE_TIMEOUT_MS })
  if (out?.exitCode !== 0) return 'failed'
  const at = await headOf({ run, dir: o.dir })
  return at === null ? 'failed' : at === o.head ? 'ok' : 'moved'
}

async function headOf(w: Work): Promise<string | null> {
  const sha = (await git(w, ['git', 'rev-parse', 'HEAD'], { timeoutMs: READ_TIMEOUT_MS }))?.stdout.trim() ?? ''
  return SHA.test(sha) ? sha : null
}

// Path to mode. An entry cut off by the output's limit is left out, so it counts as not tracked.
export async function tracked(w: Work): Promise<Map<string, string> | null> {
  const out = await git(w, ['git', 'ls-files', '-s', '-z'])
  if (out === null) return null
  const found = new Map<string, string>()
  for (const entry of out.stdout.split('\0').slice(0, -1)) {
    const m = /^(\d{6}) [0-9a-f]+ \d\t([\s\S]+)$/.exec(entry)
    if (m) found.set(m[2]!, m[1]!)
  }
  return found
}

export async function commit(w: Work, me: { name: string; email: string }, message: string, paths: string[]): Promise<string | 'nothing' | null> {
  if ((await git(w, ['git', '--literal-pathspecs', 'add', '--', ...paths])) === null) return null
  const staged = await tryRun(w.run, ['git', 'diff', '--cached', '--quiet'], { cwd: w.dir, env: ENV, timeoutMs: GIT_TIMEOUT_MS })
  if (staged?.exitCode === 0) return 'nothing'
  if (staged?.exitCode !== 1) return null
  // Variables, since they win over every setting that could put another address on it.
  const env = { ...ENV, GIT_AUTHOR_NAME: me.name, GIT_AUTHOR_EMAIL: me.email, GIT_COMMITTER_NAME: me.name, GIT_COMMITTER_EMAIL: me.email }
  if ((await git(w, ['git', 'commit', '-q', '-F', '-'], { stdin: `${message}\n`, env })) === null) return null
  const by = await git(w, ['git', 'log', '-1', '--format=%an%x00%ae%x00%cn%x00%ce'])
  return by?.stdout.trim() === [me.name, me.email, me.name, me.email].join('\0') ? headOf(w) : null
}

export const uncommit = async (w: Work, head: string): Promise<boolean> => (await git(w, ['git', 'reset', '-q', '--soft', head])) !== null

export async function changeOf(w: Work, head: string, sha: string): Promise<{ files: Changed[]; diff: string; isCut: boolean } | null> {
  // As text and plain: a file marked binary, or a setting, must not hide a change from the person.
  const common = ['--text', '--no-color', '--no-renames', '--no-ext-diff', '--no-textconv', '--abbrev=40', head, sha]
  const raw = await git(w, ['git', 'diff', '--raw', '-z', ...common])
  const patch = await git(w, ['git', 'diff', '-p', ...common])
  if (raw === null || patch === null) return null
  const parts = raw.stdout.split('\0')
  const files: Changed[] = []
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const m = /^:\d{6} (\d{6}) \S+ \S+ ([A-Z])/.exec(parts[i]!)
    if (!m) return null
    files.push({ path: parts[i + 1]!, mode: m[1]!, isNew: m[2] === 'A' })
  }
  if (files.length === 0) return null
  return { files, diff: patch.stdout, isCut: patch.isStdoutTruncated === true }
}

// The commit by its name, not HEAD: what was shown is what is sent.
export async function push(w: Work, o: { host: string; repo: string; ref: string; commit: string }): Promise<'ok' | 'refused' | 'unknown'> {
  const out = await tryRun(w.run, [...GIT, 'push', '--porcelain', '--', urlOf(o.host, o.repo), `${o.commit}:refs/heads/${o.ref}`], { cwd: w.dir, env: ENV, timeoutMs: PUSH_TIMEOUT_MS })
  if (out === null) return 'unknown'
  if (out.exitCode === 0) return 'ok'
  return /^!/m.test(out.stdout) ? 'refused' : 'unknown'
}

export async function removeDir(run: Run, platform: string, dir: string): Promise<boolean> {
  if (!isJobDir(dir)) return false
  // The path goes in a variable: PowerShell would read it as code on the command line.
  const out = platform === 'windows'
    ? await tryRun(run, ['powershell', '-NoProfile', '-NonInteractive', '-Command', 'Remove-Item -LiteralPath $env:PRW_DIR -Recurse -Force'], { env: { ...ENV, PRW_DIR: dir }, timeoutMs: REMOVE_TIMEOUT_MS })
    : await tryRun(run, ['rm', '-rf', '--', dir], { timeoutMs: REMOVE_TIMEOUT_MS })
  return out?.exitCode === 0
}
