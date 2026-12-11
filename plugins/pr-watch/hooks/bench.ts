import type { ToolSpec } from 'claude-code'

import { fromBase64, toBase64 } from './deps'
import type { Files } from './deps'
import type { Work } from './workspace'

export interface Finished {
  summary: string
  replies: { ref: string; text: string }[]
  left: { ref: string; text: string }[]
}
// One job's tools, open for the one agent working on it.
export interface Bench {
  work: Work; files: Files
  inPr: Set<string>; tracked: Map<string, string>   // path → mode
  refs: string[]                                    // the comments it must answer
  touched: Set<string>; created: Set<string>
  finished: Finished | null
  isClosed: boolean                                 // finishing or finished: nothing may change any more
}

const MAX_BYTES = 1_000_000
const LISTED = 500
const LINES = 500
const MAX_LINES = 2_000
const LINE_CHARS = 500
const HITS = 100
const HIT_CHARS = 300
const SEARCH_CHARS = 200
const SUMMARY_CHARS = 72
const SEARCH_TIMEOUT_MS = 60_000

const object = (properties: Record<string, unknown>, required: string[]) => ({ type: 'object', properties, required, additionalProperties: false })
const string = { type: 'string' }
const number = { type: 'integer', minimum: 1 }

export const TOOLS: ToolSpec[] = [
  { name: 'list', isDeferred: false, description: 'Lists the files of the repository whose path starts with prefix.', inputSchema: object({ prefix: string }, []) },
  { name: 'read', isDeferred: false, description: 'Reads a file of the repository, as numbered lines.', inputSchema: object({ path: string, from: number, lines: number }, ['path']) },
  { name: 'search', isDeferred: false, description: 'Finds plain text (not a pattern) on one line in the repository.', inputSchema: object({ text: string }, ['text']) },
  { name: 'edit', isDeferred: false, description: 'Replaces old, which must occur exactly once, with new. Only in files this pull request already changes, or that you created.', inputSchema: object({ path: string, old: string, new: string }, ['path', 'old', 'new']) },
  { name: 'create', isDeferred: false, description: 'Writes a new test file.', inputSchema: object({ path: string, content: string }, ['path', 'content']) },
  {
    name: 'finish', isDeferred: false,
    description: 'Ends the job. summary: one line of at most 72 characters saying what was changed, for the commit. answers: one for every comment. kind is fixed (you changed the code), answered (no change needed), or leave (the person must decide; reply then says why, to them).',
    inputSchema: object({
      summary: string,
      answers: { type: 'array', items: object({ comment: string, kind: { enum: ['fixed', 'answered', 'leave'] }, reply: string }, ['comment', 'kind', 'reply']) },
    }, ['summary', 'answers']),
  },
]

// Said to the agent, in words it can act on.
class Refusal extends Error {}
const refuse = (why: string): never => { throw new Refusal(why) }

const asText = (v: unknown, name: string): string => (typeof v === 'string' ? v : refuse(`${name} must be text.`))
const asCount = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : fallback)
const cut = (s: string, most: number): string => (s.length > most ? `${s.slice(0, most - 1)}…` : s)
const isRegular = (mode: string | undefined): boolean => mode === '100644' || mode === '100755'

const TEST_FOLDER = /^(?:tests?|__tests__|spec)$|Tests$/
const TEST_FILE = /\.(?:test|spec)\.[a-z]+$|_test\.[a-z]+$|^test_|Tests?\.(?:cs|java|kt)$/
const NOT_A_TEST = /^(?:conftest\.py|__init__\.py)$|\.config\.|\.(?:json|toml|ini|ya?ml)$/i

export function isTestPath(path: string): boolean {
  const folders = path.split('/')
  const name = folders.pop()!
  return (folders.some((f) => TEST_FOLDER.test(f)) || TEST_FILE.test(name)) && !NOT_A_TEST.test(name)
}

const SAFE_PATH = /^[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)*$/
const UNSAFE_PART = /^\.{1,2}$|^\.git|\.$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i

function mayCreate(b: Bench, path: string): boolean {
  if (path.length > 200 || !SAFE_PATH.test(path) || path.split('/').some((part) => UNSAFE_PART.test(part)) || !isTestPath(path)) return false
  const taken = [...b.tracked.keys(), ...b.created]
  const folders = new Map<string, string>()
  for (const t of taken) for (let i = t.indexOf('/'); i > 0; i = t.indexOf('/', i + 1)) folders.set(t.slice(0, i).toLowerCase(), t.slice(0, i))
  const names = new Set(taken.map((t) => t.toLowerCase()))
  const lower = path.toLowerCase()
  if (names.has(lower) || folders.has(lower)) return false
  for (let i = path.indexOf('/'); i > 0; i = path.indexOf('/', i + 1)) {
    const parent = path.slice(0, i)
    // On a disk that ignores case, another spelling would land in a file or folder git knows by its own.
    if (names.has(parent.toLowerCase()) || (folders.get(parent.toLowerCase()) ?? parent) !== parent) return false
  }
  return true
}

// Whole paths from git's own list: no other spelling, and nothing outside the clone, can match.
function known(b: Bench, path: string): string {
  if (!b.created.has(path) && !isRegular(b.tracked.get(path))) refuse('There is no such file in the repository.')
  return path
}

const BOM = [0xef, 0xbb, 0xbf]
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, i) => byte === b[i])

async function load(b: Bench, path: string): Promise<{ text: string; hasBom: boolean }> {
  const full = `${b.work.dir}/${path}`
  if (await b.files.size(full) > MAX_BYTES) refuse('That file is too large.')
  const bytes = fromBase64(await b.files.read(full))
  const hasBom = BOM.every((byte, i) => bytes[i] === byte)
  const body = hasBom ? bytes.subarray(BOM.length) : bytes
  const text = new TextDecoder().decode(body)
  // Anything that would not come back byte for byte must not be written back at all.
  if (text.includes('\0') || !sameBytes(new TextEncoder().encode(text), body)) refuse('That file is not plain UTF-8 text.')
  return { text, hasBom }
}

async function save(b: Bench, path: string, text: string, hasBom = false): Promise<void> {
  const body = new TextEncoder().encode(text)
  if (body.length > MAX_BYTES) refuse('That would make the file too large.')
  const bytes = hasBom ? new Uint8Array([...BOM, ...body]) : body
  await b.files.write(`${b.work.dir}/${path}`, toBase64(bytes))
}

function list(b: Bench, input: Record<string, unknown>): string {
  const prefix = input.prefix === undefined ? '' : asText(input.prefix, 'prefix')
  const paths = [...b.tracked].filter(([path, mode]) => isRegular(mode) && path.startsWith(prefix)).map(([path]) => path)
  if (paths.length === 0) return 'No files.'
  const more = paths.length - LISTED
  return [...paths.slice(0, LISTED), ...(more > 0 ? [`… ${more} more; give a longer prefix.`] : [])].join('\n')
}

async function read(b: Bench, input: Record<string, unknown>): Promise<string> {
  const { text } = await load(b, known(b, asText(input.path, 'path')))
  const lines = text.split(/\r?\n/)
  const from = asCount(input.from, 1)
  const shown = lines.slice(from - 1, from - 1 + Math.min(MAX_LINES, asCount(input.lines, LINES)))
  if (shown.length === 0) return `No such lines; the file has ${lines.length}.`
  const more = lines.length - (from - 1) - shown.length
  return [...shown.map((l, i) => `${from + i}\t${cut(l, LINE_CHARS)}`), ...(more > 0 ? [`… ${more} more ${more === 1 ? 'line' : 'lines'}.`] : [])].join('\n')
}

async function search(b: Bench, input: Record<string, unknown>): Promise<string> {
  const text = asText(input.text, 'text')
  if (text === '' || text.length > SEARCH_CHARS || /[\r\n\0]/.test(text)) refuse(`text must be one line of 1 to ${SEARCH_CHARS} characters.`)
  const out = await b.work.run(['git', 'grep', '-n', '-I', '-F', '-e', text, '--'], { cwd: b.work.dir, timeoutMs: SEARCH_TIMEOUT_MS })
  const hits = out.stdout.split('\n').filter((l) => l !== '')
  if (hits.length === 0) return 'Nothing found.'
  return [...hits.slice(0, HITS).map((l) => cut(l, HIT_CHARS)), ...(hits.length > HITS ? [`… ${hits.length - HITS} more.`] : [])].join('\n')
}

async function edit(b: Bench, input: Record<string, unknown>): Promise<string> {
  const path = known(b, asText(input.path, 'path'))
  if (!b.inPr.has(path) && !b.created.has(path)) refuse('That file is not part of this pull request, so it must stay as it is.')
  const { text, hasBom } = await load(b, path)
  const asHere = (s: string) => (text.includes('\r\n') ? s.replace(/\r?\n/g, '\r\n') : s)
  const [from, to] = [asHere(asText(input.old, 'old')), asHere(asText(input.new, 'new'))]
  if (from === '') refuse('old must not be empty.')
  if (from === to) refuse('old and new are the same.')
  const i = text.indexOf(from)
  if (i < 0) refuse('old is not in the file.')
  if (text.indexOf(from, i + 1) >= 0) refuse('old is in the file more than once; give more of the lines around it.')
  await save(b, path, text.slice(0, i) + to + text.slice(i + from.length), hasBom)
  b.touched.add(path)
  return `Changed ${path}.`
}

async function create(b: Bench, input: Record<string, unknown>): Promise<string> {
  const path = asText(input.path, 'path')
  const content = asText(input.content, 'content')
  if (!mayCreate(b, path)) refuse('Only a new test file can be created, in a plain path that is not taken.')
  await save(b, path, content)
  b.created.add(path)
  return `Created ${path}.`
}

function asFinished(b: Bench, input: Record<string, unknown>): Finished {
  const summary = asText(input.summary, 'summary').trim()
  if (summary === '' || summary.length > SUMMARY_CHARS || /[\x00-\x1f\x7f]/.test(summary)) refuse(`summary must be one line of 1 to ${SUMMARY_CHARS} characters.`)
  const given = Array.isArray(input.answers) ? (input.answers as unknown[]) : refuse('answers must be a list.')
  const found: Finished = { summary, replies: [], left: [] }
  const open = new Set(b.refs)
  for (const answer of given) {
    const { comment, kind, reply } = (answer ?? {}) as Record<string, unknown>
    const ref = asText(comment, 'comment')
    if (!open.delete(ref)) refuse(`There must be one answer for each of ${b.refs.join(', ')}, and no other.`)
    const text = asText(reply, 'reply').trim()
    if (kind !== 'fixed' && kind !== 'answered' && kind !== 'leave') refuse('kind must be fixed, answered or leave.')
    if (kind !== 'leave' && text === '') refuse(`The answer to ${ref} needs a reply.`)
    ;(kind === 'leave' ? found.left : found.replies).push({ ref, text })
  }
  if (open.size > 0) refuse(`There is no answer for ${[...open].join(', ')}.`)
  return found
}

async function finish(b: Bench, input: Record<string, unknown>, check: (f: Finished) => Promise<string | null>): Promise<string> {
  const found = asFinished(b, input)
  // Closed before the check, so nothing changes between what it sees and what is kept.
  b.isClosed = true
  try {
    const problem = await check(found)
    if (problem !== null) return problem
    b.finished = found
    return 'Done.'
  } finally {
    if (b.finished === null) b.isClosed = false
  }
}

// Never rejects: what went wrong is said to the agent, without the folder's path.
export async function useTool(
  b: Bench, tool: string, input: Record<string, unknown>, check: (f: Finished) => Promise<string | null>,
): Promise<string> {
  if (b.isClosed) return 'The job is already finished.'
  try {
    switch (tool) {
      case 'list': return list(b, input)
      case 'read': return await read(b, input)
      case 'search': return await search(b, input)
      case 'edit': return await edit(b, input)
      case 'create': return await create(b, input)
      case 'finish': return await finish(b, input, check)
      default: return 'There is no such tool.'
    }
  } catch (error) {
    return error instanceof Refusal ? error.message : 'That did not work; try another way.'
  }
}
