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
// the entry concludes from it. That is the verifier's question, an agent that reads the
// finished run, and this script reads its findings from verification.md and reports them
// beside its own. That a file came from a tool and not from the executor's typing is
// the guard's to hold: see checkTyped in hooks/target-guard.mjs.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const CHECK_FILE = 'evidence-check.md';
export const VERIFICATION_FILE = 'verification.md';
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
export function sections(text, heading) {
  const start = new RegExp(`^${heading}\\s+(S\\d+)\\b`);
  const other = /^#{1,6}\s/;
  const out = [];
  let current = null;
  for (const line of String(text).replace(/\r\n?/g, '\n').split('\n')) {
    const head = start.exec(line);
    if (head) {
      current = {step: head[1].toUpperCase(), title: line.slice(head[0].length).trim(), fields: new Map()};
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

export function tableRows(text) {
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

// A text as the things a quote is made of: words, numbers and marks of punctuation.
// White space, quoting marks and backslashes only separate them, since jq spreads a
// body over lines and an entry is one line. A word is whole or it is another word:
// `"count": 1` is not in `"count": 12`, nor `admin` in `administrator`. A number keeps
// its sign and its decimals, so `50` is not `-50` and `1` is not `1.5`. Each token is
// kept with where it stands, so that what is next to a match can be looked at.
const TOKEN = /-?[\p{L}\p{N}_]+(?:\.[\p{L}\p{N}_]+)*|[^\s"'`\\]/gu;
const WORD = /^-?[\p{L}\p{N}_]/u;
function tokens(text) {
  // A formatted amount is often written with the minus sign U+2212, which is the same sign.
  const source = String(text).replace(/\u2212/g, '-');
  const out = [];
  const marks = [...source.matchAll(TOKEN)];
  for (let n = 0; n < marks.length; n++) {
    let token = marks[n][0];
    let at = marks[n].index;
    const joined = /[\p{L}\p{N}_]/u.test(source[at - 1] ?? '');
    // A minus in front of a currency sign belongs to the amount: -$5 is not $5.
    const sign = marks[n + 1];
    const amount = marks[n + 2];
    if (token === '-' && !joined && sign && amount && /^\p{Sc}$/u.test(sign[0]) && sign.index === at + 1 && amount.index === at + 2 && /^\p{N}/u.test(amount[0])) {
      out.push({text: sign[0], at: sign.index, end: sign.index + 1}, {text: `-${amount[0]}`, at: amount.index, end: amount.index + amount[0].length});
      n += 2;
      continue;
    }
    // A hyphen is a sign only in front of a number that nothing is joined to.
    if (token.length > 1 && token.startsWith('-') && (!/^-\p{N}/u.test(token) || joined)) {
      out.push({text: '-', at, end: at + 1});
      token = token.slice(1);
      at += 1;
    }
    out.push({text: token, at, end: at + token.length});
  }
  return {source, list: out};
}

// A number written with separators is one number: `1` is not in `1,200`, nor `200`.
// A match that starts or ends inside one is no match. `[1,200]` reads the same way,
// and a quote of its `1` alone is refused too: nothing in the text tells them apart.
const NUMBER = /^-?\p{N}+(?:\.\p{N}+)*$/u;
function insideNumber(hay, first, last) {
  const a = hay.list[first];
  const z = hay.list[last];
  if (NUMBER.test(z.text) && /^,\p{N}{3}(?!\p{N})/u.test(hay.source.slice(z.end))) return true;
  return /^\p{N}{3}(?!\p{N})/u.test(a.text) && /\p{N},$/u.test(hay.source.slice(Math.max(0, a.at - 2), a.at));
}

function runAt(hay, needle, from) {
  outer: for (let i = from; i + needle.length <= hay.list.length; i++) {
    for (let k = 0; k < needle.length; k++) if (hay.list[i + k].text !== needle[k]) continue outer;
    if (insideNumber(hay, i, i + needle.length - 1)) continue;
    return i;
  }
  return -1;
}

// In JSON a line break inside a value is written \n, and the word after it starts
// where the escape ends: `x\nError` holds `Error`. An escaped backslash is taken
// first, so the `n` of `C:\\new` stays a letter of its word.
const unescaped = text => String(text).replace(/\\(\\|[nrt])/g, (whole, mark) => mark === '\\' ? whole : '  ');

// Whether a quote is in a text: its words, numbers and punctuation, together and in
// order; failing that, its words and numbers alone, whatever punctuation sits between
// them. An ellipsis stands for anything. Letters keep their case: `orderId` is not
// `order_id`, and that can be the whole finding.
function holds(quote, text) {
  const parts = String(quote).split(/…|\.{3,}/).map(part => part.trim()).filter(Boolean);
  if (!parts.length) return false;
  const all = tokens(text);
  const inOrder = (runs, hay) => {
    let at = 0;
    return runs.every(run => { const i = runAt(hay, run, at); at = i + run.length; return i >= 0; });
  };
  const exact = parts.map(part => tokens(part).list.map(token => token.text));
  if (exact.every(run => run.length) && inOrder(exact, all)) return true;
  const words = exact.map(run => run.filter(token => WORD.test(token)));
  return words.every(run => run.length) && inOrder(words, {source: all.source, list: all.list.filter(token => WORD.test(token.text))});
}

// The text is read as it stands, and then with its JSON escapes read as the line
// breaks and tabs they are. A quote found either way is in the file.
export function quoted(quote, text) {
  if (holds(quote, text)) return true;
  const plain = unescaped(text);
  return plain !== String(text) && holds(unescaped(quote), plain);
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

// What the verifier found, step by step. verification.md is written by a model, so its
// own count is not taken: each step's heading says `confirmed` or `not confirmed`, and
// the summary is counted here from those. The verifier only ever withholds: it gives no
// verdict of its own, and a step it does not confirm is reported as not verified.
export function readVerification(dir, judged, steps = new Map()) {
  const text = read(path.join(dir, VERIFICATION_FILE));
  const names = list => list.map(step => step.step).join(', ');
  if (text === null) {
    return {present: false, unconfirmed: new Map(), questioned: new Map(), unread: [], lines: [],
      summary: 'not done — there is no verification.md, so no agent has checked that each step was run and that its evidence supports its verdict'};
  }
  const found = new Map();
  for (const {step, title, fields} of sections(text, '##')) {
    // Exactly one of the two, as the skill gives them. "could not be confirmed" and
    // "not-confirmed" each read as confirmed to a search for the word, so anything
    // else is no finding, and a step with no finding is not counted as confirmed.
    const status = /^[\s—–:-]*(not confirmed|confirmed)\s*$/i.exec(title)?.[1].toLowerCase() ?? '';
    found.set(step, {status, why: (fields.get('why') ?? []).join('; ')});
  }
  const unconfirmed = judged.filter(step => found.get(step.step)?.status === 'not confirmed')
    .map(step => ({step: step.step, verdict: step.verdict, why: found.get(step.step).why || 'the verifier gave no reason'}));
  const unread = judged.filter(step => !found.get(step.step)?.status);
  // A step that was not run can be wrong too: skipped for a failure that did not happen.
  const others = [...found].filter(([step, {status}]) => status === 'not confirmed' && !judged.some(one => one.step === step))
    .map(([step, {why}]) => ({step, verdict: steps.get(step)?.verdict || 'no entry', why: why || 'the verifier gave no reason'}))
    .sort((a, b) => number(a.step) - number(b.step));
  let summary;
  if (!judged.length) summary = 'no step is recorded as run, so there was nothing to verify';
  else if (unconfirmed.length) summary = `⚠️ the verifier did not confirm ${unconfirmed.length} of ${judged.length} steps recorded as run — ${names(unconfirmed)}`;
  else if (unread.length === judged.length) summary = '⚠️ verification.md gives no finding for any step recorded as run';
  else summary = `✅ the verifier confirmed ${unread.length ? `${judged.length - unread.length} of ${judged.length} steps` : judged.length === 1 ? 'the 1 step' : `all ${judged.length} steps`} recorded as run`;
  if (unread.length && unread.length < judged.length) summary += `; it gave no finding for ${unread.length} — ${names(unread)}`;
  if (others.length) summary += `; and questioned ${others.length} recorded as not run — ${names(others)}`;
  return {
    present: true, unread: unread.map(step => step.step), summary,
    unconfirmed: new Map(unconfirmed.map(step => [step.step, step])),
    questioned: new Map(others.map(step => [step.step, step])),
    lines: [...unconfirmed, ...others].map(step => `${step.step} (recorded as ${step.verdict}), not confirmed by the verifier: ${step.why}`),
  };
}

export function checkEvidence(dir) {
  return checkRun(dir, read(path.join(dir, 'step-results.md')));
}

// The entries a command is about to add to step-results.md, checked as they would
// stand once added: the same check, at the moment an observation is recorded and
// while the step can still be read. The guard calls this, and refuses an entry it
// returns. Only the steps the added text names are returned, each with its problems.
export function checkEntries(dir, added) {
  const unreadable = unreadableEntries(added);
  if (unreadable.length) return [{step: 'the entry', verdict: '', unreadable: true, problems: unreadable, notes: []}];
  const check = checkRun(dir, `${read(path.join(dir, 'step-results.md')) ?? ''}\n${added}`, {twins: false});
  const named = new Set(sections(added, '##').map(entry => entry.step));
  return check.steps.filter(step => named.has(step.step) && step.problems.length);
}

export const VERDICTS = 'pass, fail, observed, not verified, blocked, skipped, pending';

// Why text about to be added to step-results.md cannot be read as entries, if it
// cannot. An entry under `### S2`, `## Step S2` or `## **S2**`, or with a verdict
// written as a mark, is one no check sees: it was added unchecked, and the step then
// had no result anything could hold to its evidence. So what is added is entries this
// script can read, a title line, and nothing else.
export function unreadableEntries(added) {
  const problems = [];
  let entry = null;
  const close = () => {
    if (entry && !verdictOf(entry.verdict)) problems.push(`${entry.step} has ${entry.verdict === null ? 'no `Verdict` line' : `a \`Verdict\` that is none of ${VERDICTS}: \`${short(entry.verdict)}\``}`);
  };
  for (const line of String(added).replace(/\r\n?/g, '\n').split('\n')) {
    if (!line.trim()) continue;
    const head = /^(#{1,6})\s*(.*)$/.exec(line);
    if (head) {
      close();
      entry = null;
      const step = /^##\s+(S\d+)\b/.exec(line);
      if (step) entry = {step: step[1].toUpperCase(), verdict: null};
      else if (head[1].length !== 1) problems.push(`the heading \`${short(line.trim())}\` is not an entry's: an entry is headed \`## S<n> — <title>\`, with nothing between \`## \` and the step's number`);
      continue;
    }
    if (!entry) { problems.push(`\`${short(line.trim())}\` is under no \`## S<n>\` heading, so it is no step's`); continue; }
    const field = FIELD.exec(line);
    if (field && field[1].trim().toLowerCase() === 'verdict') entry.verdict = field[2].trim();
  }
  close();
  return [...new Set(problems)].slice(0, 6);
}

function checkRun(dir, results, {twins = true} = {}) {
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
      if (!twins) continue;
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
      // What was saved before an irreversible step's action shows the record as it was, not what the action did.
      if (/(^|[/\\])s\d+-before\.[a-z0-9]+$/i.test(relative)) { problems.push(`\`Seen\` cites ${relative}, which was saved before the step's action and shows nothing of its result`); continue; }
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
  // A step of the plan with no entry this script can read, and an entry whose verdict
  // it cannot read. Neither is recorded as anything, so whatever the report says of
  // such a step has no entry behind it.
  const unread = [
    ...[...steps.values()].filter(step => !step.verdict).map(step => ({step: step.step, verdict: 'no verdict this check can read', problems: [`its entry in step-results.md has no \`Verdict\` that is one of ${VERDICTS}`]})),
    ...(plan ? [...plan.keys()].filter(step => !steps.has(step)) : []).map(step => ({step, verdict: 'nothing', problems: ['step-results.md has no entry for it under a heading `## S<n>`']})),
  ].sort((a, b) => number(a.step) - number(b.step));
  const names = list => list.map(step => step.step).join(', ');
  // pass, fail and observed each say the step ran, which is what is being checked.
  let summary;
  if (results === null) summary = 'there is no step-results.md, so nothing was checked';
  else if (!report.length) summary = 'no step is recorded as run, so there was nothing to check';
  else if (!unbacked.length) summary = `✅ ${report.length === 1 ? 'the 1 step' : `all ${report.length} steps`} recorded as run ${report.length === 1 ? 'quotes its' : 'quote their'} own evidence`;
  else summary = `⚠️ ${unbacked.length} of ${report.length} steps recorded as run ${unbacked.length === 1 ? 'is' : 'are'} not backed by evidence — ${names(unbacked)}`;
  if (pictureOnly.length) summary += `; ${pictureOnly.length} judged from a screenshot alone — ${names(pictureOnly)}`;
  if (unread.length && results !== null) summary = `${summary.replace(/^✅ /, '⚠️ ')}; ${unread.length === 1 ? '1 step has' : `${unread.length} steps have`} no entry this check can read — ${names(unread)}`;

  const verification = readVerification(dir, report, steps);
  const lines = [
    ...unbacked.flatMap(step => step.problems.map(problem => `${step.step} (recorded as ${step.verdict}): ${problem}`)),
    ...verification.lines,
    ...(results === null ? [] : unread.map(step => `${step.step}: ${step.problems[0]}`)),
    ...report.flatMap(step => step.notes.map(note => `${step.step}, a note: ${note}`)),
  ];
  return {
    summary, lines, steps: report, verification,
    unbacked: new Map(unbacked.map(step => [step.step, step])),
    unread: new Map(results === null ? [] : unread.map(step => [step.step, step])),
    counts: {judged: report.length, unbacked: unbacked.length, unconfirmed: verification.unconfirmed.size, questioned: verification.questioned.size, unread: results === null ? 0 : unread.length, pictureOnly: pictureOnly.length},
  };
}

// What the script leaves in the working directory, for the reporter to copy from and
// for an orchestrator to read without reading the report: its first two lines are the
// result, this script's and the verifier's.
export function checkFile(check) {
  return `**Evidence check:** ${check.summary}\n**Verification:** ${check.verification.summary}\n${check.lines.length ? `\n${check.lines.map(line => `- ${line}`).join('\n')}\n` : ''}`;
}
