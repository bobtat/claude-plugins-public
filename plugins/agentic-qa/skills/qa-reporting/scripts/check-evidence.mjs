// Checks what step-results.md records as observed against the files in evidence/.
// Dependency-free Node, used by render-report.mjs.
//
// A verdict is a model's account of what it saw, and nothing else in the run says
// whether it saw it. A user reported a run that recorded what a request had carried
// without reading the request, and recorded steps that never ran as observed. That run's
// files were not available, so what follows is built from the report of it and from what
// the pipeline allowed: every evidence path in an entry could point at a real file while
// nothing in the file was what the entry said. So an entry now quotes what it judged, in
// `Seen` lines, and this script looks for each quote in the file it names.
//
// What it can show is narrow, and the report says so in these words: that a quote is in
// a file, and that the file is the step's own. It cannot show that the quote means what
// the entry concludes from it, or that a file came from the tool the entry says.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const CHECK_FILE = 'evidence-check.md';
// Verdicts that say a step ran and something was seen.
const JUDGED = new Set(['pass', 'fail', 'observed']);
const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
const EVIDENCE_PATH = /evidence\/[A-Za-z0-9._/-]*[A-Za-z0-9_-]/g;
// More of a file than this is not searched for a quote.
const READ_LIMIT = 5_000_000;

// An evidence file counts only if it really is inside the run's evidence folder. The
// path is a claim written by a model from text the system under test supplied, so
// `evidence/../../../home/me/.ssh/id_rsa` must name nothing.
export function evidenceFile(dir, relative) {
  const root = path.join(dir, 'evidence');
  let real;
  try {
    real = fs.realpathSync(path.resolve(dir, relative));
    const inside = path.relative(fs.realpathSync(root), real);
    if (inside === '' || inside.startsWith('..') || path.isAbsolute(inside)) return null;
    if (!fs.statSync(real).isFile()) return null;
  } catch {
    return null;
  }
  return real;
}

const FIELD = /^\s*[-*]\s*\*{0,2}([A-Za-z][A-Za-z ]*?)\*{0,2}:\*{0,2}\s*(.*)$/;

// Sections headed by a step, each a map from a field's name to every value it was
// given. `heading` is the level that starts one: ## in step-results.md, ### in a plan.
function sections(text, heading) {
  const start = new RegExp(`^${heading}\\s+(S\\d+)\\b`);
  const other = /^#{1,6}\s/;
  const out = [];
  let current = null;
  for (const line of String(text).replace(/\r\n?/g, '\n').split('\n')) {
    const head = start.exec(line);
    if (head) {
      current = {step: head[1].toUpperCase(), fields: new Map()};
      out.push(current);
      continue;
    }
    if (other.test(line)) { current = null; continue; }
    const field = current && FIELD.exec(line);
    if (!field) continue;
    const name = field[1].trim().toLowerCase();
    current.fields.set(name, [...(current.fields.get(name) ?? []), field[2].trim()]);
  }
  return out;
}

export function verdictOf(text) {
  const found = /\b(not verified|pass(?:ed)?|fail(?:ed)?|observed|blocked|skipped|pending)\b/i.exec(String(text ?? ''));
  return found ? found[1].toLowerCase().replace(/^pass(ed)?$/, 'pass').replace(/^fail(ed)?$/, 'fail') : '';
}

// The last entry for a step is its result: step-results.md is append-only.
export function stepResults(text) {
  const steps = new Map();
  for (const {step, fields} of sections(text, '##')) {
    steps.set(step, {
      step,
      verdict: verdictOf(fields.get('verdict')?.at(-1)),
      evidence: [...new Set((fields.get('evidence') ?? []).flatMap(value => value.match(EVIDENCE_PATH) ?? []))],
      seen: fields.get('seen') ?? [],
    });
  }
  return steps;
}

function tableRows(text) {
  const rows = [];
  let head = null;
  for (const line of String(text).split('\n')) {
    if (!/^\s*\|/.test(line)) { head = null; continue; }
    const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map(cell => cell.trim());
    if (!head) { head = cells.map(cell => cell.toLowerCase()); continue; }
    if (cells.every(cell => /^:?-+:?$/.test(cell))) continue;
    rows.push(Object.fromEntries(head.map((name, n) => [name, cells[n] ?? ''])));
  }
  return rows;
}

// What the plan says of each step: its surface and whether it runs. The detail section
// is read first, and the Traceability table for whatever it leaves out.
export function planSteps(text) {
  const steps = new Map();
  for (const row of tableRows(text)) {
    const step = /^S\d+$/i.exec(row.step ?? '');
    if (step) steps.set(step[0].toUpperCase(), {surface: row.surface ?? '', status: row.status ?? ''});
  }
  for (const {step, fields} of sections(text, '###')) {
    const known = steps.get(step) ?? {surface: '', status: ''};
    steps.set(step, {surface: fields.get('surface')?.at(-1) || known.surface, status: fields.get('status')?.at(-1) || known.status});
  }
  for (const plan of steps.values()) {
    plan.surface = (/\b(browser|api|cli)\b/i.exec(plan.surface)?.[1] ?? '').toLowerCase();
    plan.status = (/^\W*(ready|observe|blocked)/i.exec(plan.status)?.[1] ?? '').toLowerCase();
  }
  return steps;
}

// A `Seen` line names a file and quotes it: `evidence/s3-page.yml — \`status: "Saved"\``.
export function parseSeen(value) {
  const found = EVIDENCE_PATH.exec(value);
  EVIDENCE_PATH.lastIndex = 0;
  if (!found) return {file: null, quote: ''};
  const rest = value.slice(found.index + found[0].length).replace(/^`/, '').replace(/^\s*[—–:,-]+\s*/, '');
  const first = rest.indexOf('`');
  const last = rest.lastIndexOf('`');
  const quote = first >= 0 && last > first ? rest.slice(first + 1, last) : rest.trim().replace(/^["“']|["”']$/g, '');
  return {file: found[0], quote: quote.trim()};
}

const squeeze = text => text.replace(/[\s"'`\\]/g, '');
const words = text => text.match(/[\p{L}\p{N}_]+/gu) ?? [];

function runAt(hay, needle, from) {
  outer: for (let i = from; i + needle.length <= hay.length; i++) {
    for (let k = 0; k < needle.length; k++) if (hay[i + k] !== needle[k]) continue outer;
    return i;
  }
  return -1;
}

// Whether a quote is in a text. Quoting marks and white space are ignored, since jq
// spreads a body over lines and an entry is one line; failing that, the quote's words
// must appear together and in order, whatever punctuation sits between them. An ellipsis
// stands for anything. Letters keep their case: `orderId` is not `order_id`, and that
// can be the whole finding.
export function quoted(quote, text) {
  const parts = String(quote).split(/…|\.{3,}/).map(part => part.trim()).filter(Boolean);
  if (!parts.length) return false;
  const exact = parts.map(squeeze);
  if (exact.every(Boolean)) {
    const hay = squeeze(text);
    let at = 0;
    if (exact.every(part => { const i = hay.indexOf(part, at); at = i + part.length; return i >= 0; })) return true;
  }
  const runs = parts.map(words);
  if (!runs.every(run => run.length)) return false;
  const hay = words(text);
  let at = 0;
  return runs.every(run => { const i = runAt(hay, run, at); at = i + run.length; return i >= 0; });
}

function readText(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(fs.fstatSync(fd).size, READ_LIMIT));
    fs.readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, 8000).includes(0) ? null : buffer.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

const read = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };
const number = step => Number(step.slice(1));
const short = text => text.length > 120 ? `${text.slice(0, 117)}…` : text;

// The step a file's name gives it to: evidence/s3-page.yml is S3's.
function namedFor(relative) {
  const found = /^s(\d+)(?![0-9])/i.exec(path.basename(relative));
  return found ? `S${Number(found[1])}` : null;
}

export function checkEvidence(dir) {
  const results = read(path.join(dir, 'step-results.md'));
  const planText = read(path.join(dir, 'step-plan.md'));
  const plan = planText === null ? null : planSteps(planText);
  const steps = stepResults(results ?? '');
  const judged = [...steps.values()].filter(step => JUDGED.has(step.verdict)).sort((a, b) => number(a.step) - number(b.step));

  // Which steps name each file, so one step's reading cannot stand in for another's.
  const namedBy = new Map();
  for (const step of judged) {
    for (const relative of new Set([...step.evidence, ...step.seen.map(line => parseSeen(line).file).filter(Boolean)])) {
      const file = evidenceFile(dir, relative);
      if (file) namedBy.set(file, [...(namedBy.get(file) ?? []), step.step]);
    }
  }
  const hashes = new Map();

  const report = [];
  for (const step of judged) {
    const problems = [];
    const notes = [];
    // A file is the step's own if it is named for it, or is named for no step and no
    // earlier step names it too.
    const own = relative => {
      const owner = namedFor(relative);
      if (owner) return owner === step.step;
      const file = evidenceFile(dir, relative);
      return !file || namedBy.get(file)[0] === step.step;
    };
    const owner = relative => namedFor(relative) ?? namedBy.get(evidenceFile(dir, relative))?.[0];

    const planned = plan?.get(step.step);
    if (plan && !planned) problems.push('step-plan.md has no such step');
    if (planned?.status === 'blocked') problems.push(`step-plan.md marks it blocked, and a blocked step is not run: it cannot be ${step.verdict}`);
    else if (planned?.status === 'observe' && step.verdict !== 'observed') problems.push(`step-plan.md states no expected result for it, so it cannot ${step.verdict}: its verdict is \`observed\``);
    else if (planned?.status === 'ready' && step.verdict === 'observed') problems.push('step-plan.md gives it an expected result, so it is judged pass or fail: `observed` is only for a step the plan marks `observe`');

    const usable = [];
    const empty = new Set();
    let absent = 0;
    for (const relative of step.evidence) {
      const file = evidenceFile(dir, relative);
      if (!file) { absent++; problems.push(`${relative} is not in the run's evidence folder`); continue; }
      if (!fs.statSync(file).size) { empty.add(relative); continue; }
      if (!own(relative)) { notes.push(`${relative} is ${owner(relative)}'s evidence, not this step's`); continue; }
      usable.push(relative);
      const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      const twin = hashes.get(hash);
      if (twin && twin.step !== step.step) notes.push(`${relative} is byte for byte the same as ${twin.relative}, ${twin.step}'s evidence`);
      else hashes.set(hash, {step: step.step, relative});
    }
    if (!step.evidence.length) problems.push('it names no evidence file');
    else if (!usable.length && !absent) problems.push(`it has no evidence of its own: ${step.evidence.map(relative => empty.has(relative) ? `${relative} is empty` : `${relative} is ${owner(relative)}'s`).join(', ')}`);
    else for (const relative of empty) notes.push(`${relative} is empty`);
    if (planned?.surface === 'browser' && usable.length && !usable.some(relative => IMAGE.test(relative))) problems.push('it is a browser step with no screenshot of its own');

    // Quotes found in a text file, and `Seen` lines that point at a picture instead.
    let found = 0;
    let looked = 0;
    if (!step.seen.length) problems.push('it has no `Seen` line, so nothing ties what it says it observed to its evidence');
    for (const line of step.seen) {
      const {file: relative, quote} = parseSeen(line);
      if (!relative) { problems.push(`a \`Seen\` line names no evidence file: ${short(line)}`); continue; }
      const file = evidenceFile(dir, relative);
      if (!file) { problems.push(`\`Seen\` cites ${relative}, which is not in the run's evidence folder`); continue; }
      if (!own(relative)) { problems.push(`\`Seen\` cites ${relative}, which is ${owner(relative)}'s evidence: a step is judged from what was read when it ran`); continue; }
      if (IMAGE.test(relative)) { looked++; continue; }
      const text = readText(file);
      if (text === null) { problems.push(`\`Seen\` cites ${relative}, which is not text and cannot be quoted`); continue; }
      if (!quote) { problems.push(`a \`Seen\` line quotes nothing from ${relative}`); continue; }
      if (quoted(quote, text)) found++;
      else problems.push(`\`Seen\` quotes \`${short(quote)}\`, which is not in ${relative}`);
    }
    const pictureOnly = !problems.length && looked > 0 && found === 0;
    if (pictureOnly) notes.push('it was judged from a screenshot alone, which this check cannot read');
    report.push({step: step.step, verdict: step.verdict, problems, notes, pictureOnly});
  }

  const unbacked = report.filter(step => step.problems.length);
  const pictureOnly = report.filter(step => step.pictureOnly);
  const noEntry = plan ? [...plan.keys()].filter(step => !steps.has(step)).sort((a, b) => number(a) - number(b)) : [];
  const names = list => list.map(step => step.step).join(', ');
  // pass, fail and observed each say the step ran, which is what is being checked.
  let summary;
  if (results === null) summary = 'there is no step-results.md, so nothing was checked';
  else if (!report.length) summary = 'no step is recorded as run, so there was nothing to check';
  else if (!unbacked.length) summary = `✅ ${report.length === 1 ? 'the 1 step' : `all ${report.length} steps`} recorded as run ${report.length === 1 ? 'quotes its' : 'quote their'} own evidence`;
  else summary = `⚠️ ${unbacked.length} of ${report.length} steps recorded as run ${unbacked.length === 1 ? 'is' : 'are'} not backed by evidence — ${names(unbacked)}`;
  if (pictureOnly.length) summary += `; ${pictureOnly.length} judged from a screenshot alone — ${names(pictureOnly)}`;

  // claude-in-chrome saves no page text, so on that driver the executor writes the file
  // a quote is then found in. The check still runs, and is worth less: say so.
  const copied = /^\*{0,2}Browser driver:?\*{0,2}:?\s*claude-in-chrome/im.test(read(path.join(dir, 'intake.md')) ?? '') && report.length > 0;
  const lines = [
    ...unbacked.flatMap(step => step.problems.map(problem => `${step.step} (recorded as ${step.verdict}): ${problem}`)),
    ...report.flatMap(step => step.notes.map(note => `${step.step}, a note: ${note}`)),
    ...(copied ? ['a note: this run used claude-in-chrome, whose tools save no page text, so the page text in evidence is the executor\'s own copy of what they returned'] : []),
    ...(noEntry.length ? [`no entry in step-results.md for ${noEntry.join(', ')}`] : []),
  ];
  return {
    summary, lines, steps: report,
    unbacked: new Map(unbacked.map(step => [step.step, step])),
    counts: {judged: report.length, unbacked: unbacked.length, pictureOnly: pictureOnly.length},
  };
}

// What the script leaves in the working directory, for the reporter to copy from and
// for an orchestrator to read without reading the report: its first line is the result.
export function checkFile(check) {
  return `**Evidence check:** ${check.summary}\n${check.lines.length ? `\n${check.lines.map(line => `- ${line}`).join('\n')}\n` : ''}`;
}
