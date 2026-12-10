import { INVISIBLE } from './view'

// Every quantifier is bounded, so no text can make a pattern backtrack for long.
const KEYS = [
  /(?<![A-Za-z0-9])(?:gh[pousr]_|github_pat_|sk-)[A-Za-z0-9_]{20}/,
  /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{20}/,
  /(?<![A-Za-z0-9])sk-[a-z]{2,10}-[A-Za-z0-9_-]{20}/,
  /(?<![A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{10}/,
  /(?<![A-Za-z0-9])AKIA[A-Z0-9]{16}/,
  /(?<![A-Za-z0-9])AIza[A-Za-z0-9_-]{35}/,
  /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{5,2000}\.eyJ/,
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY/,
  /:\/\/[^\s/:@]{1,64}:[^\s/@]{1,128}@/,
  /(?:password|passwd)["']?\s{0,3}[:=]\s{0,3}["']?[^\s"']{8}/i,
  // Code and prose name tokens all day; a value with no digit in it is most likely one of those.
  /(?:secret|token|api[ _-]?key)["']?\s{0,3}[:=]\s{0,3}["']?(?=[^\s"'()]{0,100}\d)[^\s"'()]{8}/i,
]
const EMAIL = /([\p{L}\p{N}._%+-]{1,64})@[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63}){0,4}\.\p{L}{2,24}/gu
const PHONES = [
  /(?<![\w+])\+\d(?:(?: ?\(\d{1,4}\)[ -]?|[ .-])?\d){7,14}(?!\d)/g,
  /(?<!\d)(?:\(\d{3}\) ?\d{3}[-. ]|\d{3}([-.])\d{3}\1)\d{4}(?!\d)/g,
]
// Only a path that starts here: `/users/` inside a web address or a source path is no home folder.
const HOMES = [
  // Nor is a build machine's own, or a route named after its verb.
  /(?:^|[^\w./\\-]|file:\/\/)(?<!\b(?:GET|POST|PUT|PATCH|DELETE|HEAD) )(?:\/mnt)?(?:\/[A-Za-z])?\/(?:home|Users)\/(?!(?:runner|node|vscode)\b)[^\s/<]/m,
  /(?<![A-Za-z])[A-Za-z]:[\\/]{1,2}Users[\\/]{1,2}(?!(?:runneradmin|public)\b)[^\s\\/<]/i,
]
const RUN = /[A-Za-z0-9+_-]{32,}/g
const MIN_ENTROPY = 4
// A long name in code has a digit or two; a random string has several, and goes to and from them often.
const MIN_DIGITS = 3
const MIN_SWITCHES = 4
// A commit or file hash, with the line a GitHub link ends in.
const HASH = /^[0-9a-f]{7,}(?:[LR]\d+)?$/

function entropy(s: string): number {
  const counts = new Map<string, number>()
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1)
  return [...counts.values()].reduce((sum, n) => sum - (n / s.length) * Math.log2(n / s.length), 0)
}

function isRandom(run: string): boolean {
  const s = run.split('-').filter((piece) => !HASH.test(piece)).join('-')
  const count = (pattern: RegExp) => (s.match(pattern) ?? []).length
  return !/^[0-9a-f]+$/i.test(s) && /[a-z]/.test(s) && /[A-Z]/.test(s)
    && count(/\d/g) >= MIN_DIGITS && count(/[A-Za-z](?=\d)|\d(?=[A-Za-z])/g) >= MIN_SWITCHES && entropy(s) >= MIN_ENTROPY
}

const NOT_MAILBOXES = new Set(['git', 'this', 'super'])
const isEmail = (m: RegExpMatchArray): boolean => !NOT_MAILBOXES.has(m[1]!.toLowerCase()) && !/@\d+\.\d/.test(m[0])

const matches = (text: string, pattern: RegExp): RegExpMatchArray[] => [...text.matchAll(pattern)]

function isPhone(found: string): boolean {
  const digits = found.replace(/\D/g, '').length
  return digits >= 8 && digits <= 15
}

// The kinds of thing found, for the person to read; never what was found.
export function scanText(raw: string): string[] {
  const text = raw.normalize('NFKC').replace(INVISIBLE, (c) => (c === '\n' || c === '\t' ? c : ''))
    .replace(/\p{Default_Ignorable_Code_Point}/gu, '')
  const kinds: [string, boolean][] = [
    ['a key or token', KEYS.some((p) => p.test(text))],
    ['a long random string', matches(text, RUN).some((m) => isRandom(m[0]))],
    ['an email address', matches(text, EMAIL).some(isEmail)],
    ['a phone number', PHONES.some((p) => matches(text, p).some((m) => isPhone(m[0])))],
    ['a home-folder path', HOMES.some((p) => p.test(text))],
  ]
  return kinds.filter(([, isFound]) => isFound).map(([kind]) => kind)
}
