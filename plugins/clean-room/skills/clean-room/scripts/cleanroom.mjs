#!/usr/bin/env node
// Command line only: parses arguments and calls the modules. No document logic lives here.
import fs from 'node:fs';
import path from 'node:path';
import {parseDoc} from './markdown.mjs';
import {parseRanges, extract, assertDisjoint, outline} from './extract.mjs';
import {
  Refusal, runsRoot, canon, same, findDefaultTarget, initRun, loadRun, addSources, setReferences,
  markRebuild, closeRun, claim, takeOver, release, STALE_CLAIM_MS, sleep, localDate, writeCheckFile, stamps, denials,
} from './run.mjs';
import {nextStep, stuck, unguarded, writePacket, readyForJudge, writtenAlternatives} from './steps.mjs';
import {decideOutcome, buildRecord, appendNote, withoutHome} from './outcome.mjs';

const USAGE = `usage: cleanroom.mjs <command>
  init [<target>] [--alternatives <1-4>] [--rebuild <run> | --replay <run>]
  list <file>
  extract <run> --brief <file> <ranges> [--brief ...] [--original <file> <ranges> ...] [--reference <file> ...]
  outline <run> <plan>
  next <run>
  packet <run> --order <name,name,...>
  record <run> [--failed | --unplaceable <ranges>]
  note <run> --considered | --corrections     (the text comes on stdin)
  close <run>`;

class UsageError extends Error {}

const print = value => process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value) + '\n');
const readText = file => fs.readFileSync(file, 'utf8');
const inRun = (run, name) => path.join(run.dir, name);

// Read as UTF-8 whatever it is, a UTF-16 file reaches the brief as letters with NUL between them and no heading found,
// and a Windows-1252 one with its accented letters replaced.
function readDocument(file) {
  const bytes = fs.readFileSync(file);
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) throw new Refusal(`${file} is UTF-16; save it as UTF-8 and start again`);
  let text;
  try {
    text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
  } catch {
    throw new Refusal(`${file} is not UTF-8; save it as UTF-8 and start again`);
  }
  if (text.includes('\0')) throw new Refusal(`${file} holds NUL characters, as a UTF-16 file does; save it as UTF-8 and start again`);
  return text;
}

const has = (run, name) => fs.existsSync(inRun(run, name));
const EMPTY_SELECTION = {brief: [], original: [], references: [], outline: null};
const readSelection = run => (has(run, 'selection.json') ? JSON.parse(readText(inRun(run, 'selection.json'))) : EMPTY_SELECTION);

function need(value, what) {
  if (value === undefined || String(value).startsWith('--')) throw new UsageError(`${what} is missing`);
  return value;
}

function openRun(dir) {
  const run = loadRun(canon(need(dir, 'the run directory')));
  if (run.state === 'closed') throw new Refusal(`${run.dir} is closed`);
  if (run.state === 'rebuild') throw new Refusal(`${run.dir} is waiting for a rebuild: init <target> --rebuild ${run.dir}, or close ${run.dir}`);
  return run;
}

// The selection may change only while no agent has been spawned on it.
function notStarted(run) {
  if (stamps(run).length > 0) throw new Refusal('an agent has already been spawned on this run; its brief cannot change');
}

function loadDoc(file) {
  const c = canon(file);
  if (!fs.existsSync(c) || !fs.statSync(c).isFile()) throw new Refusal(`${c} does not exist`);
  return {file: c, doc: parseDoc(readDocument(c))};
}

function rangesOf(file, doc, spec) {
  try {
    return parseRanges(spec, doc.raw.length);
  } catch (e) {
    throw new Refusal(`${file}: ${e.message}`);
  }
}

function init(args) {
  const options = {cwd: process.cwd(), root: runsRoot()};
  let target;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--alternatives') {
      const n = need(args[++i], 'the number after --alternatives');
      if (!/^[1-4]$/.test(n)) throw new Refusal('--alternatives takes a whole number from 1 to 4');
      options.alternatives = Number(n);
    } else if (args[i] === '--rebuild') options.rebuild = canon(need(args[++i], 'the run after --rebuild'));
    else if (args[i] === '--replay') options.replay = canon(need(args[++i], 'the run after --replay'));
    else if (args[i].startsWith('--')) throw new UsageError(`unknown option ${args[i]}`);
    else if (target === undefined) target = args[i];
    else throw new UsageError(`unexpected argument ${args[i]}`);
  }
  if (options.rebuild && options.replay) throw new UsageError('--rebuild and --replay cannot be combined');
  target ??= findDefaultTarget(options.cwd);
  if (!target) throw new Refusal('no spec or plan found under docs/superpowers; give the path of the file to check');
  // Read before the run is made: a refusal after it would leave the repository locked by a check nobody started.
  const absolute = canon(target, options.cwd);
  const text = fs.existsSync(absolute) && fs.statSync(absolute).isFile() ? readDocument(absolute) : null;
  const run = initRun({target, ...options});
  let specLine = null;
  if (run.kind === 'plan') {
    const line = parseDoc(text).raw.map(l => /^\*\*Spec:\*\*\s*(.*?)\s*$/.exec(l)).find(Boolean);
    specLine = line ? line[1] : null;
  }
  print({run: run.dir, target: run.target, kind: run.kind, alternatives: run.alternatives, excluded: run.excluded, specLine});
}

function list(args) {
  const {doc} = loadDoc(need(args[0], 'the file'));
  print(doc.headings.map(h => `${h.line}\t${h.level}\t${h.text}\n`).join('') + `lines\t${doc.raw.length}\n`);
}

function extractCommand(args) {
  const run = openRun(args[0]);
  notStarted(run);
  const sides = {brief: [], original: []};
  const references = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--brief' || args[i] === '--original') {
      const side = args[i].slice(2);
      const {file, doc} = loadDoc(need(args[++i], `the file after --${side}`));
      sides[side].push({file, doc, ranges: rangesOf(file, doc, need(args[++i], `the line ranges after ${file}`))});
    } else if (args[i] === '--reference') references.push(canon(need(args[++i], 'the file after --reference')));
    else throw new UsageError(`unexpected argument ${args[i]}`);
  }
  if (sides.brief.length === 0) throw new UsageError('extract needs at least one --brief');
  if (run.kind === 'design' && sides.original.length === 0) throw new Refusal('a design check needs --original: the lines that hold the chosen approach');
  // A reference is readable in full by the blind agents, so it must not be a way to hand them the document.
  for (const file of references) {
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Refusal(`${file} does not exist`);
    if (/\.(md|markdown|mdx)$/i.test(file)) throw new Refusal(`${file}: a reference is a file that is not Markdown, such as a mockup or data; give Markdown as --brief lines`);
    if ([run.target, ...sides.brief.map(s => s.file), ...sides.original.map(s => s.file)].some(used => same(used, file))) {
      throw new Refusal(`${file}: a reference cannot be a file the check takes its brief or original from`);
    }
  }
  const selection = side => sides[side].map(({file, ranges}) => ({file, ranges}));
  let texts;
  try {
    assertDisjoint(selection('brief'), selection('original'));
    texts = Object.fromEntries(['brief', 'original'].map(side => [side, sides[side].map(s => extract(s.doc, s.ranges)).join('\n')]));
  } catch (e) {
    throw new Refusal(e.message);
  }
  if (texts.brief.trim() === '') throw new Refusal('the brief would be empty');

  addSources(run, [...sides.brief, ...sides.original].map(s => s.file));
  setReferences(run, references);
  fs.writeFileSync(inRun(run, 'brief.md'), texts.brief);
  if (sides.original.length > 0) fs.writeFileSync(inRun(run, 'original.md'), texts.original);
  // A plan's original comes from outline, which must follow whatever was just selected.
  else fs.rmSync(inRun(run, 'original.md'), {force: true});
  for (const built of ['packet.md', 'key.json']) fs.rmSync(inRun(run, built), {force: true});
  fs.writeFileSync(inRun(run, 'selection.json'), JSON.stringify({brief: selection('brief'), original: selection('original'), references: run.references, outline: null}, null, 2));
}

function outlineCommand(args) {
  const run = openRun(args[0]);
  const {file, doc} = loadDoc(need(args[1], 'the plan'));
  notStarted(run);
  if (run.kind !== 'plan') throw new Refusal('outline is for a plan check; a design check gives its original with extract --original');
  if (!same(file, run.target)) throw new Refusal(`${file} is not the plan this run checks`);
  if (!has(run, 'selection.json')) throw new Refusal('run extract first');
  const selection = readSelection(run);
  const skip = selection.brief.filter(s => same(s.file, file)).flatMap(s => s.ranges);
  const result = outline(doc, skip);
  fs.writeFileSync(inRun(run, 'original.md'), result.text);
  fs.writeFileSync(inRun(run, 'selection.json'), JSON.stringify({...selection, outline: {file, hasTasks: result.hasTasks}}, null, 2));
  print({hasTasks: result.hasTasks});
}

function next(args) {
  print(nextStep(openRun(args[0])));
}

function packet(args) {
  const run = openRun(args[0]);
  if (args[1] !== '--order') throw new UsageError('packet needs --order');
  const order = need(args[2], 'the order').split(',').map(s => s.trim());
  // In a real check the order is the script's random choice; the session is the one party with a stake in it.
  if (run.replay === null) throw new Refusal('packet --order is only for a replay of a finished check');
  if (has(run, 'packet.md')) throw new Refusal('the packet is already built');
  if (!readyForJudge(run)) throw new Refusal('the alternatives are not all in; run next');
  // A key left without its packet keeps its own order, and a trial must not be scored under an order it did not have.
  if (has(run, 'key.json')) {
    let kept = null;
    try { kept = Object.values(JSON.parse(readText(inRun(run, 'key.json')))).join(','); } catch { /* writePacket deals with a key that cannot be read */ }
    if (kept !== null && kept !== order.join(',')) throw new Refusal(`the key already has the order ${kept}`);
  }
  writePacket(run, order);
}

// Everything the record needs from a run that came before this one.
function firstRun(run) {
  if (run.previous === null) return undefined;
  // The first run sits in the temporary folder, which the system may clear. The second run must still end, or it holds the repository's lock for good.
  try {
    const first = loadRun(run.previous);
    return {
      selection: readSelection(first),
      alternatives: writtenAlternatives(first),
      problems: has(first, 'problems.json') ? JSON.parse(readText(inRun(first, 'problems.json'))) : [],
    };
  } catch {
    return {missing: true};
  }
}

function writeRecord(run, {outcome, reason, problems = [], judgement = null, key = null, unplaceable}) {
  const text = buildRecord({
    run, selection: readSelection(run), alternatives: writtenAlternatives(run), judgement, key, outcome, reason, problems,
    denials: denials(run), previous: firstRun(run), unplaceable, date: localDate(),
  });
  run.checkFile = writeCheckFile(run, text);
  closeRun(run);
  return run.checkFile;
}

// Runs `work` as the one command recording this run. A failure gives the claim back, so the
// command can be run again; without that, a full disk would leave a run nothing could end.
function recording(run, work) {
  if (!claim(run, 'record') && !takeOver(run, 'record', STALE_CLAIM_MS)) {
    throw new Refusal('this run is already being recorded; if that command has died, try again in a minute');
  }
  try {
    return work();
  } catch (e) {
    release(run, 'record');
    throw e;
  }
}

function record(args) {
  const run = openRun(args[0]);
  const flag = args[1];
  if (flag !== undefined && flag !== '--failed' && flag !== '--unplaceable') throw new UsageError(`unknown option ${flag}`);

  if (flag === '--unplaceable') {
    if (has(run, 'brief.md') || stamps(run).length > 0) throw new Refusal('--unplaceable is for a run with no brief and no agent spawned');
    const {file, doc} = loadDoc(run.target);
    const unplaceable = rangesOf(file, doc, need(args[2], 'the line ranges')).map(([a, b]) => {
      const heading = doc.headings.filter(h => h.line <= a).at(-1);
      return `${a === b ? a : `${a}-${b}`}${heading ? ` (under the heading on line ${heading.line})` : ''}`;
    });
    const reason = 'nothing in the target could be placed as a statement of what is wanted';
    const checkFile = recording(run, () => writeRecord(run, {outcome: 'brief-insufficient', reason, unplaceable}));
    return print({outcome: 'brief-insufficient', reason, checkFile, verdict: null, problems: []});
  }

  if (flag === '--failed') {
    // The outcome is the script's to name: an agent that wrote with no guard stamp is a check that cannot show isolation.
    const bare = unguarded(run);
    if (bare !== null) {
      const checkFile = recording(run, () => writeRecord(run, {outcome: 'void', reason: bare}));
      return print({outcome: 'void', reason: bare, checkFile, verdict: null, problems: []});
    }
    const reason = stuck(run);
    if (reason === null) throw new Refusal('nothing has failed: --failed is for a run whose agent left no usable output');
    const checkFile = recording(run, () => writeRecord(run, {outcome: 'failed', reason}));
    return print({outcome: 'failed', reason, checkFile, verdict: null, problems: []});
  }

  if (!has(run, 'judgement.md') || !has(run, 'key.json')) {
    throw new Refusal('judgement.md is missing: run next, or record --failed when an agent left nothing');
  }
  const judgement = readText(inRun(run, 'judgement.md'));
  const key = JSON.parse(readText(inRun(run, 'key.json')));
  const decided = decideOutcome({
    alternatives: writtenAlternatives(run), judgement, key, stamps: stamps(run), replay: run.replay !== null, hasPrevious: run.previous !== null,
  });
  const checkFile = recording(run, () => {
    if (decided.outcome === 'rebuild') {
      // Kept for the second run's record; the lock stays held so the brief problem cannot be dropped by starting over.
      fs.writeFileSync(inRun(run, 'problems.json'), JSON.stringify(decided.problems));
      markRebuild(run);
      return null;
    }
    const shown = decided.outcome === 'verdict' ? {judgement, key} : {};
    return writeRecord(run, {outcome: decided.outcome, reason: decided.reason, problems: decided.problems, ...shown});
  });
  print({outcome: decided.outcome, reason: decided.reason, checkFile, verdict: decided.verdict, problems: decided.problems});
}

function close(args) {
  const run = loadRun(canon(need(args[0], 'the run directory')));
  if (run.state === 'closed') throw new Refusal(`${run.dir} is already closed`);
  // The same claim record or a rebuild would take, so closing cannot race either of them.
  const what = run.state === 'rebuild' ? 'rebuild' : 'record';
  const fresh = claim(run, what);
  if (!fresh && !takeOver(run, what, STALE_CLAIM_MS)) {
    throw new Refusal('this run is being recorded or rebuilt right now; if that command has died, try again in a minute');
  }
  try {
    return closing(run);
  } catch (e) {
    // A rebuild claim that was taken over may be the mark of a rebuild that did start, so that one is kept.
    if (fresh || what === 'record') release(run, what);
    throw e;
  }
}

function closing(run) {
  let checkFile = null;
  const judged = has(run, 'judgement.md');
  // A second run carries the first run's judge with it, so closing it early must leave a record as well.
  if (judged || run.previous !== null) {
    const problems = has(run, 'problems.json') ? JSON.parse(readText(inRun(run, 'problems.json'))) : [];
    let shown = {};
    try {
      if (judged) shown = {judgement: readText(inRun(run, 'judgement.md')), key: JSON.parse(readText(inRun(run, 'key.json')))};
    } catch { /* without a readable key the labels cannot be named, and the record goes without the judgement */ }
    const reason = judged ? 'closed by command after the judge had written' : "closed by command after the first run's judge had written";
    checkFile = writeRecord(run, {outcome: 'abandoned', reason, problems, ...shown});
  } else {
    closeRun(run);
  }
  print({closed: true, checkFile});
}

function note(args) {
  const run = loadRun(canon(need(args[0], 'the run directory')));
  const section = {'--considered': 'considered', '--corrections': 'corrections'}[args[1]];
  if (!section) throw new UsageError('note needs --considered or --corrections');
  if (run.state !== 'closed' || !run.checkFile || !fs.existsSync(run.checkFile)) throw new Refusal('this run has no check file yet; run record first');
  const added = fs.readFileSync(0, 'utf8');
  // Two notes at once would each read the record as it was, and the later one would replace the other's paragraph.
  // A note takes a moment, so a second one waits for it.
  let mine = false;
  for (let tries = 0; !mine && tries < 100; tries++) {
    try {
      mine = claim(run, 'note') || takeOver(run, 'note', STALE_CLAIM_MS);
    } catch (e) {
      // Another note is taking a dead one's claim over at this moment; that is one more reason to wait.
      if (!(e instanceof Refusal)) throw e;
    }
    if (!mine) sleep(20);
  }
  if (!mine) throw new Refusal('another note is being written to this record; if that command has died, try again in a minute');
  try {
    let text;
    try {
      text = appendNote(readText(run.checkFile), section, withoutHome(run, added));
    } catch (e) {
      throw new Refusal(e.message);
    }
    // Replaced in one step: the record above the note must survive a crash in the middle of this.
    const temp = `${run.checkFile}.${process.pid}.tmp`;
    fs.writeFileSync(temp, text);
    fs.renameSync(temp, run.checkFile);
  } finally {
    release(run, 'note');
  }
}

const COMMANDS = {init, list, extract: extractCommand, outline: outlineCommand, next, packet, record, note, close};

try {
  const [command, ...args] = process.argv.slice(2);
  if (!Object.hasOwn(COMMANDS, command ?? '')) throw new UsageError(command ? `unknown command ${command}` : 'no command given');
  COMMANDS[command](args);
} catch (e) {
  if (e instanceof UsageError) process.stderr.write(`clean-room: ${e.message}\n${USAGE}\n`);
  else if (e instanceof Refusal) process.stderr.write(`clean-room: ${e.message}\n`);
  else process.stderr.write(`clean-room: internal error: ${e.message}\n`);
  process.exitCode = 2;
}
