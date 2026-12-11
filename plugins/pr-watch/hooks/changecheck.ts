import { scanText } from './scan'
import { INVISIBLE, safeLine } from './view'
import type { Changed } from './workspace'

const REPLY_CHARS = 4_000
const WARNINGS = 20
const PATH_COLUMNS = 80

const isHidden = (text: string): boolean => text.replace(/[\t\r\n]/g, '').search(INVISIBLE) >= 0 || /\p{Cs}/u.test(text)

// Only an ordinary web link to a host the person has configured.
function linksOut(text: string, hosts: string[]): boolean {
  const allowed = new Set(hosts.map((h) => h.toLowerCase()))
  for (const m of text.matchAll(/\b([a-z][a-z0-9+.-]{0,20}):[\\/]{2}([^\s/\\?#)>\]"'`<]*)|\bhttps?:[\\/]/gi)) {
    const scheme = m[1]?.toLowerCase()
    if (scheme !== 'http' && scheme !== 'https') return true
    // Anything before an @ is not the host, whatever it looks like, so a link with one is never sent.
    if (!allowed.has(m[2]!.toLowerCase().replace(/:\d+$/, ''))) return true
  }
  return /\bwww\./i.test(text) || [...text.matchAll(/(?<![:\w/?=])\/\/([a-z0-9-]+\.[a-z0-9.-]+)/gi)].some((m) => !allowed.has(m[1]!.toLowerCase()))
}

// Why this reply, which Claude wrote, may not be sent; null when it may. Never holds the reply's own words.
export function replyProblem(text: string, o: { hosts: string[]; people: string[] }): string | null {
  if (text.length > REPLY_CHARS) return 'A reply may be at most 4,000 characters.'
  if (isHidden(text)) return 'A reply has a hidden or control character in it.'
  if (text.includes('<!--')) return 'A reply may not hold <!--.'
  const kinds = scanText(text)
  if (kinds.length > 0) return `A reply seems to hold ${kinds.join(', ')}.`
  if (/!\[|&#|<(?:img|a|picture|video|audio|source|svg|iframe)\b/i.test(text)) return 'A reply may not hold an image or HTML.'
  if (linksOut(text, o.hosts)) return 'A reply may not link outside GitHub.'
  const people = new Set(o.people.map((p) => p.toLowerCase()))
  for (const m of text.matchAll(/(?<![A-Za-z0-9])@([A-Za-z0-9][A-Za-z0-9_-]*(?:\/[A-Za-z0-9_-]+)?)/g)) {
    if (!people.has(m[1]!.toLowerCase())) return 'A reply mentions someone who is not in this pull request.'
  }
  return null
}

// The added lines of each file, in the diff's order. Hunks are read by their line
// counts: an added line may look like any header.
function addedOf(diff: string): string[][] {
  const files: string[][] = []
  let [removed, added] = [0, 0]
  for (const line of diff.split('\n')) {
    if (removed > 0 || added > 0) {
      if (line.startsWith('+')) {
        files[files.length - 1]?.push(line.slice(1))
        added--
      } else if (line.startsWith('-')) removed--
      else if (!line.startsWith('\\')) {
        removed--
        added--
      }
    } else if (line.startsWith('diff --git ')) files.push([])
    else {
      const m = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line)
      if (m) [removed, added] = [Number(m[1] ?? 1), Number(m[2] ?? 1)]
    }
  }
  return files
}

export const addedKeys = (diff: string): boolean => addedOf(diff).some((lines) => scanText(lines.join('\n')).includes('a key or token'))

const BUILD = /^\.github\/|(?:^|\/)(?:\.gitlab-ci|azure-pipelines|Dockerfile|Directory\.Build\.)[^/]*$|(?:^|\/)(?:Jenkinsfile|Makefile|conftest\.py|CODEOWNERS|\.gitattributes|\.gitmodules)$|\.gradle[^/]*$|\.config(?:\.[^/]*)?$|(?:^|\/)\.husky\//i
const DEPENDENCIES = /(?:^|\/)(?:package\.json|packages\.config|requirements[^/]*\.txt|pyproject\.toml|go\.mod|go\.sum|Cargo\.toml|Gemfile|pom\.xml)$|\.csproj$|[.-]lock(?:[.-][^/]*)?$/i
const CREDENTIALS = /(?:^|\/)(?:\.env[^/]*|\.npmrc|nuget\.config)$|\.(?:pem|key)$/i
const REACHES_OUT = /https?:\/\/|\bfetch\(|HttpClient|\brequests\.|\burllib|\bsocket|child_process|\bsubprocess|os\.system|Process\.Start|Runtime\.getRuntime|\beval\(|(?<![.\w])exec\(|Invoke-Expression|\bcurl |\bwget /

// What the person should look at before the change is sent.
export function lookTwice(files: Changed[], diff: string): string[] {
  const added = addedOf(diff)
  const found = files.flatMap(({ path, mode }, i) => {
    const lines = added[i] ?? []
    const kinds = scanText(lines.join('\n'))
    const rules: [boolean, string][] = [
      [BUILD.test(path) && !/(?:^|\/)(?:packages|nuget)\.config$/i.test(path), 'changes how it is built or tested'],
      [DEPENDENCIES.test(path), 'changes dependencies'],
      [CREDENTIALS.test(path), 'may hold credentials'],
      [mode !== '100644' && mode !== '100755', 'is not an ordinary file'],
      [lines.some((l) => REACHES_OUT.test(l)), 'adds a network address or starts a program'],
      [lines.some(isHidden), 'adds hidden characters'],
      [kinds.length > 0, `seems to add ${kinds.join(', ')}`],
    ]
    return rules.filter(([applies]) => applies).map(([, what]) => `${what}: ${safeLine(path, PATH_COLUMNS)}`)
  })
  return found.length > WARNINGS ? [...found.slice(0, WARNINGS - 1), `… and ${found.length - WARNINGS + 1} more.`] : found
}
