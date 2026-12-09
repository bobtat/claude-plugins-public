import os from 'node:os';
import path from 'node:path';
import {parseDoc} from './markdown.mjs';
import {sectionBody, unblind, nameFor} from './packet.mjs';
import {isInside, canon, below} from './run.mjs';

/** @typedef {'verdict'|'void'|'failed'|'brief-insufficient'|'abandoned'|'rebuild'} Outcome */

const JUDGE_SECTIONS = ['Per requirement', 'Material differences', 'Feasibility', 'Brief problems', 'Verdict', 'Excluded paths seen'];
// The one word, with the list marker or emphasis an agent may put around it. Anything looser is read as a report.
const isNone = body => /^(?:[-*+]\s+)?[*_`]*none[*_`]*\.?[*_`]*$/i.test(body.trim());

/**
 * What an agent says it saw from an excluded path: [] for "none", the lines
 * otherwise, and null when the section is missing or empty, which answers nothing.
 */
export function seenExcluded(text) {
  const body = sectionBody(text, 'Excluded paths seen');
  if (body === null || body.trim() === '') return null;
  if (isNone(body)) return [];
  return body.split('\n').filter(line => line.trim() !== '');
}

/**
 * @returns {{verdict: {kind: 'label', label: string}|{kind: 'none'}|{kind: 'combine'},
 *   problems: {severity: 'material'|'minor', text: string}[]}}
 */
export function parseJudgement(text, labels) {
  const bodies = {};
  for (const heading of JUDGE_SECTIONS) {
    bodies[heading] = sectionBody(text, heading);
    if (bodies[heading] === null) throw new Error(`no ## ${heading} section`);
  }

  const problems = [];
  if (!isNone(bodies['Brief problems'])) {
    for (const line of bodies['Brief problems'].split('\n')) {
      // A judge decorates as it likes: "* material:", "- **Material:**". The verdict line is read as loosely.
      const item = /^[-*+] +[*_`]*(material|minor)[*_`]* *:[*_`]* */i.exec(line);
      if (item) problems.push({severity: item[1].toLowerCase(), text: `- ${item[1].toLowerCase()}: ${line.slice(item[0].length)}`});
      else if (line.trim() === '' || (/^\s/.test(line) && problems.length > 0)) {
        if (problems.length > 0 && line.trim() !== '') problems[problems.length - 1].text += '\n' + line;
      } else {
        throw new Error('## Brief problems must be "none" or items that start "- material:" or "- minor:"');
      }
    }
  }

  const first = bodies.Verdict.split('\n').find(line => line.trim() !== '') ?? '';
  const said = first.trim().replace(/^[*_`]+|[*_`]+$/g, '').replace(/\.$/, '').replace(/[*_`]+$/, '').trim().toLowerCase();
  const label = labels.find(l => l.toLowerCase() === said);
  let verdict;
  if (label) verdict = {kind: 'label', label};
  else if (said === 'no material difference') verdict = {kind: 'none'};
  else if (said === 'combine') verdict = {kind: 'combine'};
  else throw new Error('the first line of ## Verdict must be a label, "no material difference" or "combine", and nothing else');
  return {verdict, problems};
}

/**
 * The outcome of a run whose judge has written. The caller supplies facts read
 * from the run; nothing here is the session's opinion.
 * @returns {{outcome: Outcome, reason: string, problems: string[],
 *   verdict: {label: string, approach: string}|{approach: 'none'|'combine'}|null}}
 */
export function decideOutcome({alternatives, judgement, key, stamps, replay, hasPrevious}) {
  if (judgement === null || key === null) throw new Error('judgement.md or key.json is missing');
  const noVerdict = (outcome, reason, problems = []) => ({outcome, reason, problems, verdict: null});
  // A label means something under this run's shuffle only. What the judge reports is shown to the person at once, kept
  // for the second run's record, and printed where there is no label table, so it leaves here in the person's terms.
  const named = text => unblind(text, key);

  // Without the guard's stamps nothing shows that the agents were held to their files.
  const judged = Object.values(key).filter(name => name !== 'original').sort();
  const needed = [...(replay ? [] : judged), 'judge'].flatMap(name => [`${name}.spawn`, `${name}.read`]);
  const missing = needed.find(name => !stamps.includes(name));
  if (missing) return noVerdict('void', `the guard left no ${missing} stamp, so isolation cannot be shown`);

  const outputs = [...alternatives.map(a => ({file: `alternative-${a.n}.md`, text: a.text})), {file: 'judgement.md', text: judgement}];
  const seen = outputs.map(o => ({file: o.file, lines: seenExcluded(o.text)}));
  const silent = seen.find(s => s.lines === null);
  if (silent) return noVerdict('failed', `${silent.file} has no ## Excluded paths seen section, or it is empty`);
  const reported = seen.filter(s => s.lines.length > 0);
  if (reported.length > 0) {
    return noVerdict('void', `${reported.map(s => s.file).join(', ')} reports an excluded path`, reported.flatMap(s => (s.file === 'judgement.md' ? s.lines.map(named) : s.lines)));
  }

  let parsed;
  try {
    parsed = parseJudgement(judgement, Object.keys(key));
  } catch (e) {
    return noVerdict('failed', `judgement.md: ${e.message}`);
  }

  const material = parsed.problems.filter(p => p.severity === 'material').map(p => named(p.text));
  if (material.length > 0 && hasPrevious) return noVerdict('brief-insufficient', 'a material problem with the brief remained after one rebuild', material);
  if (material.length > 0 && !replay) return noVerdict('rebuild', 'the judge found a material problem with the brief', material);

  if (parsed.verdict.kind === 'label') {
    const approach = key[parsed.verdict.label];
    return {outcome: 'verdict', reason: nameFor(approach), problems: [], verdict: {label: parsed.verdict.label, approach}};
  }
  if (parsed.verdict.kind === 'none') return {outcome: 'verdict', reason: 'no material difference', problems: [], verdict: {approach: 'none'}};
  return {outcome: 'verdict', reason: 'combine', problems: [], verdict: {approach: 'combine'}};
}

/**
 * An agent's text as it goes under a heading of level `under` in the record. Every heading outside a fence moves
 * down by the depth of that heading, and one that would still reach its level is put one below it.
 */
export function demote(text, under = 2) {
  const doc = parseDoc(text);
  const lines = [...doc.raw];
  // An agent's own title is a level-1 heading, which the shift alone would leave beside the heading it is under.
  // Seven # are not a heading, so nothing goes deeper than six.
  const level = from => Math.min(6, Math.max(from + under - 1, under + 1));
  for (const h of doc.headings) lines[h.line - 1] = lines[h.line - 1].replace(/#+/, '#'.repeat(level(h.level)));
  // A line of = or - under a line of text makes that text a heading as well, of level 1 or 2. It becomes a # heading.
  const underline = line => /^ {0,3}(=+|-+)[ \t]*\r?\n?$/.exec(line);
  const fenced = n => doc.fences.some(f => n >= f.start && n <= f.end);
  for (let n = 2; n <= doc.raw.length; n++) {
    const rule = underline(doc.raw[n - 1]);
    const above = doc.raw[n - 2];
    if (!rule || fenced(n) || fenced(n - 1) || above.trim() === '' || underline(above) || /^ {0,3}([-*+>|#]|\d+[.)])/.test(above)) continue;
    lines[n - 2] = `${'#'.repeat(level(rule[1][0] === '=' ? 1 : 2))} ${above.trimStart()}`;
    lines[n - 1] = '';
  }
  return lines.join('');
}

const closed = text => (text.endsWith('\n') ? text : text + '\n');
const showRanges = ranges => ranges.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(',');

function relative(run, file) {
  const c = canon(file);
  return isInside(c, run.repo) ? below(canon(run.repo), c) : c;
}

function selectionLines(run, selection) {
  const lines = [];
  for (const s of selection.brief) lines.push(`- brief — ${relative(run, s.file)}: ${showRanges(s.ranges)}`);
  for (const s of selection.original) lines.push(`- original — ${relative(run, s.file)}: ${showRanges(s.ranges)}`);
  if (selection.outline) {
    lines.push(`- original — outline of ${relative(run, selection.outline.file)}${selection.outline.hasTasks ? '' : ' (no tasks found: the whole plan)'}`);
  }
  for (const r of selection.references) lines.push(`- reference — ${relative(run, r)}`);
  return lines.length > 0 ? lines : ['- nothing was selected'];
}

const list = lines => lines.join('\n') + '\n';
// A reported line is an agent's or the judge's own words. One that would read as a heading in the check file gets a backslash.
const reportedLines = problems => problems.map(p => p.split('\n').map(l => l.replace(/^(\s*)(?=#|=+\s*$|-+\s*$)/, '$1\\')).join('\n'));
const AUTHORS_NOTE = "## Author's note";
const CONSIDERED = '### Previously considered';
const CORRECTIONS = '### Factual corrections';

/**
 * Text for the check file with the person's folders taken out of it. The record is written to be committed, and an
 * agent names files by the absolute paths its task file gave it, which hold the name of the person's user folder.
 * A path under the repository becomes relative to it; the run folder and the home folder are named, not spelled.
 */
export function withoutHome(run, text, home = os.homedir()) {
  const flags = process.platform === 'win32' ? 'gi' : 'g';
  // Either slash between folders, and a backslash doubled, as JSON and code write it.
  const sep = String.raw`(?:/|\\{1,2})`;
  const folders = p => p.replaceAll('\\', '/').split('/').filter(part => part !== '');
  const spelled = p => (p.startsWith('/') ? '/' : '') + folders(p).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(sep);
  // Not in the middle of a longer path, as /root is in /var/root.
  const start = String.raw`(?<![\w.-])`;
  const swap = (out, p, inside, alone) => {
    // A drive root or / is too short to tell from ordinary text.
    if (folders(p).filter(part => !/^[A-Za-z]:$/.test(part)).length === 0) return out;
    const within = inside === null ? out : out.replace(new RegExp(`${start}${spelled(p)}${sep}(?=[^\\s/\\\\])`, flags), inside);
    // Not where the name goes on, as in a neighbouring folder called repo-old.
    return within.replace(new RegExp(`${start}${spelled(p)}(?![\\w.-])`, flags), alone);
  };
  let out = swap(text, run.repo, '', '.');
  out = swap(out, run.dir, null, '<run>');
  return swap(out, home, null, '~');
}

/**
 * The check file. Alternatives and the judgement are embedded below the heading they sit under,
 * so the record's own level-2 headings are the only ones at that level.
 */
export function buildRecord({run, selection, alternatives, judgement, key, outcome, reason, problems, denials, previous, unplaceable, date, home}) {
  const parts = [
    `# Independent check: ${path.posix.basename(run.target)}\n`,
    `Date: ${date}\nTarget: ${relative(run, run.target)}\nKind: ${run.kind}\nOutcome: ${outcome} — ${reason}\n`,
    `## Brief selection\n\n${list(selectionLines(run, selection))}`,
  ];
  if (unplaceable && unplaceable.length > 0) parts.push(`## Could not be placed\n\n${list(unplaceable.map(u => `- ${u}`))}`);
  if (problems.length > 0) parts.push(`## Problems reported\n\n${list(reportedLines(problems))}`);
  for (const a of alternatives) parts.push(`## Alternative ${a.n}\n\n${closed(demote(a.text))}`);
  if (key !== null) {
    const rows = Object.entries(key).map(([label, approach]) => `| ${label} | ${nameFor(approach)} |`);
    parts.push(`## Labels\n\n| Label | Approach |\n| --- | --- |\n${list(rows)}`);
  }
  if (judgement !== null && key !== null) {
    // Outside a verdict the judgement is shown so that it is not lost, and the heading says the script did not accept it.
    const heading = outcome === 'verdict' ? '## Judgement' : '## Judgement (not recorded as a verdict)';
    parts.push(`${heading}\n\n${closed(demote(unblind(judgement, key)))}`);
  }
  parts.push(`## Guard denials\n\n${denials.length > 0 ? list(denials.map(d => `- ${d}`)) : 'none\n'}`);
  if (previous?.missing) {
    parts.push(`## First run (brief rebuilt)\n\nThe first run's folder could not be read, so its brief, problems and alternatives are not shown.\n`);
  } else if (previous) {
    const first = [`## First run (brief rebuilt)\n`, `### Brief selection\n\n${list(selectionLines(run, previous.selection))}`];
    if (previous.problems.length > 0) first.push(`### Problems reported\n\n${list(reportedLines(previous.problems))}`);
    for (const a of previous.alternatives) first.push(`### Alternative ${a.n}\n\n${closed(demote(a.text, 3))}`);
    parts.push(first.join('\n'));
  }
  parts.push(`${AUTHORS_NOTE}\n\n${CONSIDERED}\n\n${CORRECTIONS}\n`);
  return withoutHome(run, parts.join('\n'), home);
}

/** Adds a paragraph to one part of the author's note. Everything above the note is returned untouched. */
export function appendNote(record, section, text) {
  if (section !== 'considered' && section !== 'corrections') throw new Error('the section must be considered or corrections');
  const body = text.trim();
  if (body === '') throw new Error('the note is empty');
  // Markdown ends a line at a bare carriage return too.
  for (const line of body.split(/\r\n|\r|\n/)) {
    if (/^\s*#/.test(line)) throw new Error('a note cannot contain a heading');
    if (/^\s*=====/.test(line)) throw new Error('a note cannot contain a delimiter line');
    // A line of = or - under a line of text turns that text into a heading.
    if (/^\s*(=+|-+)\s*$/.test(line)) throw new Error('a note cannot contain a heading, and a line of = or - makes one');
  }
  const at = record.lastIndexOf(`\n${AUTHORS_NOTE}\n`);
  if (at < 0) throw new Error("the check file has no author's note");
  const head = record.slice(0, at + 1);
  const note = record.slice(at + 1);
  const split = note.indexOf(`\n${CORRECTIONS}\n`);
  if (!note.includes(`${CONSIDERED}\n`) || split < 0) throw new Error("the author's note is not in the form the script wrote");
  const paragraphs = part => part.split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
  const considered = paragraphs(note.slice(note.indexOf(`${CONSIDERED}\n`) + CONSIDERED.length, split));
  const corrections = paragraphs(note.slice(split + CORRECTIONS.length + 1));
  (section === 'considered' ? considered : corrections).push(body);
  const block = items => items.map(p => `${p}\n\n`).join('');
  return `${head}${AUTHORS_NOTE}\n\n${CONSIDERED}\n\n${block(considered)}${CORRECTIONS}\n${corrections.length > 0 ? '\n' + corrections.join('\n\n') + '\n' : ''}`;
}
