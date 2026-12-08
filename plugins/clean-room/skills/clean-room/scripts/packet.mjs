import crypto from 'node:crypto';
import {parseDoc} from './markdown.mjs';

const bare = line => line.replace(/\r?\n$/, '');
const reEscape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wholeLabel = label => new RegExp(`(?<!\\w)${reEscape(label)}(?!\\w)`, 'gi');
// A label where the judge wrote it: its word in any letter case, its letter or number as the packet prints it.
// With the letter in any case too, "this approach a better fit" became "this the original better fit".
const labelAsWritten = label => {
  const cut = label.lastIndexOf(' ');
  const word = [...label.slice(0, cut)].map(c => (/[a-z]/i.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : reEscape(c))).join('');
  return new RegExp(`(?<!\\w)${word} ${reEscape(label.slice(cut + 1))}(?!\\w)`, 'g');
};

// The lines of the first level-2 section with this heading: [first body line, last body line], or null.
function sectionSpan(doc, heading) {
  const start = doc.headings.find(h => h.level === 2 && h.text === heading);
  if (!start) return null;
  const next = doc.headings.find(h => h.line > start.line && h.level <= 2);
  return [start.line + 1, next ? next.line - 1 : doc.raw.length];
}

/** The body under the first `## <heading>`, without blank lines at either end; null when absent. */
export function sectionBody(text, heading) {
  const doc = parseDoc(text);
  const span = sectionSpan(doc, heading);
  if (!span) return null;
  const lines = doc.raw.slice(span[0] - 1, span[1]).map(bare);
  while (lines.length > 0 && lines[0].trim() === '') lines.shift();
  while (lines.length > 0 && lines.at(-1).trim() === '') lines.pop();
  return lines.join('\n');
}

/** What a later blind author is shown of the earlier ones: their Approach paragraphs and nothing else. */
export function takenText(alternatives) {
  return alternatives.map(({name, text}, i) => {
    const body = sectionBody(text, 'Approach');
    if (body === null) throw new Error(`${name} has no ## Approach section`);
    return `## Approach already being developed (${i + 1})\n\n${body}\n`;
  }).join('\n');
}

export function isNoAlternative(text) {
  const body = sectionBody(text, 'Approach');
  return body !== null && body.startsWith('No structurally different approach found.');
}

/** An approach without the two sections that would tell the judge who wrote it and how. */
export function stripForJudge(text) {
  const doc = parseDoc(text);
  const drop = new Set();
  for (const heading of ['Files read', 'Excluded paths seen']) {
    for (const h of doc.headings.filter(x => x.level === 2 && x.text === heading)) {
      const next = doc.headings.find(x => x.line > h.line && x.level <= 2);
      for (let n = h.line; n <= (next ? next.line - 1 : doc.raw.length); n++) drop.add(n);
    }
  }
  const kept = doc.raw.filter((_, i) => !drop.has(i + 1));
  while (kept.length > 0 && kept.at(-1).trim() === '') kept.pop();
  return kept.join('');
}

const FAMILIES = [
  n => `Approach ${'ABCDE'[n]}`,
  n => `Candidate ${'PQRST'[n]}`,
  n => `Proposal ${n + 1}`,
];

/** Labels none of the texts already uses, so a label always means one thing in the judgement. */
export function chooseLabels(texts, count) {
  for (const family of FAMILIES) {
    const labels = Array.from({length: count}, (_, n) => family(n));
    if (!labels.some(label => texts.some(text => wholeLabel(label).test(text)))) return labels;
  }
  throw new Error('every label family already occurs in the texts');
}

export const nameFor = approach => (approach === 'original' ? 'the original' : approach.replace('-', ' '));

const closed = text => (text.endsWith('\n') ? text : text + '\n');

/**
 * @param {{brief: string, original: string, alternatives: {n: number, text: string}[],
 *   order?: string[], random?: () => number, token?: string}} input
 * @returns {{packet: string, key: Record<string, string>}} key maps label to 'original' or 'alternative-<n>'
 */
export function buildPacket({brief, original, alternatives, order, random, token}) {
  if (alternatives.length === 0) throw new Error('a packet needs at least two approaches');
  const approaches = new Map([['original', original], ...alternatives.map(a => [`alternative-${a.n}`, stripForJudge(a.text)])]);
  const texts = [brief, ...approaches.values()];

  let names = [...approaches.keys()];
  if (order) {
    const valid = order.length === names.length && names.every(name => order.includes(name));
    if (!valid) throw new Error(`--order must name each of ${names.join(', ')} exactly once`);
    names = order;
  } else {
    const pick = random ?? (() => crypto.randomInt(2 ** 32) / 2 ** 32);
    for (let i = names.length - 1; i > 0; i--) {
      const j = Math.floor(pick() * (i + 1));
      [names[i], names[j]] = [names[j], names[i]];
    }
  }

  // A spec can hold a line of ===== (a setext heading), so a delimiter carries a token no text contains.
  if (token !== undefined && texts.some(text => text.includes(token))) throw new Error(`the token ${token} occurs in a text`);
  while (token === undefined) {
    const drawn = crypto.randomBytes(3).toString('hex');
    if (!texts.some(text => text.includes(drawn))) token = drawn;
  }

  const labels = chooseLabels(texts, names.length);
  const key = {};
  const section = (title, text) => `===== [${token}] ${title} =====\n${closed(text)}===== [${token}] END ${title} =====\n`;
  const parts = [section('BRIEF', brief)];
  names.forEach((name, i) => {
    key[labels[i]] = name;
    parts.push(section(labels[i].toUpperCase(), approaches.get(name)));
  });
  return {packet: parts.join('\n'), key};
}

/** The judgement in the person's terms: labels become "the original", "alternative 1"… */
export function unblind(text, key) {
  let out = text;
  for (const label of Object.keys(key).sort((a, b) => b.length - a.length)) {
    out = out.replace(labelAsWritten(label), nameFor(key[label]));
  }
  return out;
}
