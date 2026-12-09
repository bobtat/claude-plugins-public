import fs from 'node:fs';
import {Refusal, hasStamp, listable, entryShown, sleep} from './run.mjs';
import {sectionBody, takenText, isNoAlternative, buildPacket} from './packet.mjs';

/** @typedef {import('./run.mjs').Run} Run */
/** @typedef {{role: 'alternative', n: number} | {role: 'judge'}} Step */

const MAX_ALTERNATIVES = 4;

export const stepName = step => (step.role === 'judge' ? 'judge' : `alternative-${step.n}`);
export const outputFile = step => (step.role === 'judge' ? 'judgement.md' : `alternative-${step.n}.md`);
export const taskFile = step => `task-${stepName(step)}.md`;

export function agentFor(run, step) {
  if (step.role === 'judge') return 'clean-room:judge';
  return run.kind === 'design' ? 'clean-room:blind-designer' : 'clean-room:blind-planner';
}

const inRun = (run, name) => `${run.dir}/${name}`;
const exists = (run, name) => fs.existsSync(inRun(run, name));
const read = (run, name) => fs.readFileSync(inRun(run, name), 'utf8');

/** The whole prompt a clean-room agent is spawned with. The guard refuses any other. */
export const promptFor = (run, step) => `Your task file is ${inRun(run, taskFile(step))}`;

// Windows sessions may write the path with backslashes or another letter case; nothing else may differ.
const spelled = text => (process.platform === 'win32' ? text.replaceAll('\\', '/').toLowerCase() : text);

/**
 * The step this prompt belongs to, or null for anything but that one line. The prompt is compared
 * as text: a path that only resolves to the task file could carry words of the session's own.
 */
export function stepFromPrompt(run, prompt) {
  const given = String(prompt ?? '').trim();
  const steps = [{role: 'judge'}];
  for (let n = 1; n <= MAX_ALTERNATIVES; n++) steps.push({role: 'alternative', n});
  return steps.find(step => spelled(given) === spelled(promptFor(run, step))) ?? null;
}

/** Paths only. Nothing from the brief, the target or the session reaches an agent through this file. Reads the repository's folder names. */
export function taskText(run, step) {
  const lines = step.role === 'judge'
    ? [`Packet: ${inRun(run, 'packet.md')}`]
    : [`Brief: ${inRun(run, 'brief.md')}`];
  lines.push(`Write your result to: ${inRun(run, outputFile(step))}`, `Repository root: ${run.repo}`);
  if (step.role === 'alternative' && step.n > 1) lines.push(`Approach already being developed: ${inRun(run, 'taken.md')}`);
  const out = run.excluded.map(e => entryShown(run, e)).map(e => (e.file ? `- ${e.text} (not named here; a search or a listing of that folder is refused)` : `- ${e.text}`));
  lines.push('', 'Do not read or search these paths:', ...new Set(out));
  // A listing from above an excluded folder is refused, so the agent is told where it can start instead.
  const open = listable(run);
  if (open.folders.length > 0) lines.push('', 'Folders you may list and search:', ...open.folders.map(f => `- ${f}`), ...(open.moreFolders > 0 ? [`(${open.moreFolders} more folders are not listed)`] : []));
  if (open.files.length > 0) lines.push('', 'Files beside them:', ...open.files.map(f => `- ${f}`), ...(open.more > 0 ? [`(${open.more} more files are not listed)`] : []));
  if (run.references.length > 0) lines.push('', 'Reference files you may read:', ...run.references.map(r => `- ${r}`));
  return lines.join('\n') + '\n';
}

// The alternatives written so far, which must be numbered 1..k.
function alternativesWritten(run) {
  const found = [];
  for (let n = 1; n <= MAX_ALTERNATIVES; n++) {
    if (exists(run, `alternative-${n}.md`)) found.push({n, name: `alternative-${n}.md`, text: read(run, `alternative-${n}.md`)});
  }
  return found;
}

// Where the run stands, read from its files alone.
function position(run) {
  const written = alternativesWritten(run);
  const k = written.length;
  const inSequence = written.every((a, i) => a.n === i + 1);
  const malformed = written.find(a => sectionBody(a.text, 'Approach') === null);
  const wantsMore = inSequence && !malformed && k < run.alternatives && (k === 0 || !isNoAlternative(written[k - 1].text));
  const usable = malformed ? [] : written.filter(a => !isNoAlternative(a.text));
  return {written, k, inSequence, malformed, wantsMore, usable};
}

/** Reads only. Why the run cannot go on, or null. */
export function stuck(run) {
  if (!exists(run, 'brief.md') || !exists(run, 'original.md')) return null;
  const {k, inSequence, malformed, wantsMore, usable} = position(run);
  if (!inSequence) return 'the alternative files are not numbered in sequence';
  if (malformed) return `${malformed.name} has no ## Approach section`;
  const file = awaited(run, {k, wantsMore});
  if (file !== null) return `${file} is missing after its agent ran`;
  if (wantsMore || exists(run, 'judgement.md')) return null;
  if (usable.length === 0) return 'no alternative to compare';
  return null;
}

/**
 * Reads only. An alternative that is written although the guard stamped no spawn of its agent, or no read of its
 * task: the hook did not run for that agent. The record would be void whatever follows, so nothing more is spawned.
 * A replay's alternatives are copied in and were never spawned.
 * @returns {string | null}
 */
export function unguarded(run) {
  if (run.replay !== null) return null;
  for (const {n} of alternativesWritten(run)) {
    const missing = ['spawn', 'read'].map(kind => `alternative-${n}.${kind}`).find(name => !hasStamp(run, name));
    if (missing) return `the guard left no ${missing} stamp for alternative-${n}.md, so isolation cannot be shown`;
  }
  return null;
}

// The output of an agent that went through the guard and has not written. The files cannot say
// whether that agent has returned or is still at work.
function awaited(run, {k, wantsMore}) {
  if (wantsMore) return hasStamp(run, `alternative-${k + 1}.spawn`) ? `alternative-${k + 1}.md` : null;
  return !exists(run, 'judgement.md') && hasStamp(run, 'judge.spawn') ? 'judgement.md' : null;
}

/** The step of this role that was spawned through the guard and has not written yet. */
export function spawnedStep(run, role) {
  if (role === 'judge') {
    return hasStamp(run, 'judge.spawn') && !exists(run, 'judgement.md') ? {role: 'judge'} : null;
  }
  for (let n = 1; n <= MAX_ALTERNATIVES; n++) {
    if (hasStamp(run, `alternative-${n}.spawn`) && !exists(run, `alternative-${n}.md`)) return {role: 'alternative', n};
  }
  return null;
}

// A guard refusal, a declined call and a retry each account for one more ask; past this the spawn is not reaching the hook.
const MAX_ASKS = 5;

// An unreadable key this old was left by a writer that stopped; a newer one may still be on its way.
const DEAD_KEY_MS = 2000;

/** Writes packet.md and key.json from the original and every alternative that offers an approach. */
export function writePacket(run, order, again = true) {
  const {usable} = position(run);
  const build = wanted => buildPacket({brief: read(run, 'brief.md'), original: read(run, 'original.md'), alternatives: usable, order: wanted});
  // Put in place whole, so that neither the judge nor a second next ever finds half a packet.
  const place = packet => {
    const temp = inRun(run, `packet.md.${process.pid}.tmp`);
    fs.writeFileSync(temp, packet);
    try {
      fs.renameSync(temp, inRun(run, 'packet.md'));
    } catch (e) {
      fs.rmSync(temp, {force: true});
      // Windows refuses to replace a file another command has open; that command's packet is for the same key.
      if (!exists(run, 'packet.md')) throw e;
    }
  };
  let built;
  try {
    built = build(order);
  } catch (e) {
    throw new Refusal(e.message);
  }
  const keyFile = inRun(run, 'key.json');
  // Only the caller that creates the key draws an order. Two callers at once would otherwise
  // each draw one, and could leave one's key beside the other's packet.
  try {
    fs.writeFileSync(keyFile, JSON.stringify(built.key, null, 2), {flag: 'wx'});
    return place(built.packet);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  if (exists(run, 'packet.md')) return;

  // The key is there and the packet is not: its writer is between the two, or stopped there. Either way the
  // packet for that key is the one to write, since a judge given none ends the check as failed.
  const stored = () => { try { return JSON.parse(fs.readFileSync(keyFile, 'utf8')); } catch { return null; } };
  let key = stored();
  for (let tries = 0; key === null && tries < 10; tries++) { sleep(20); key = stored(); }
  if (key === null) {
    let age = 0;
    try { age = Date.now() - fs.statSync(keyFile).mtimeMs; } catch { /* gone: the writer that removes it is rebuilding */ }
    if (!again || age < DEAD_KEY_MS) throw new Refusal('the packet is being built; run next again');
    fs.rmSync(keyFile, {force: true});
    return writePacket(run, order, false);
  }
  const unfit = new Refusal('key.json does not fit the alternatives; run record --failed');
  if (typeof key !== 'object' || Array.isArray(key)) throw unfit;
  let rebuilt;
  try {
    rebuilt = build(Object.values(key));
  } catch {
    throw unfit;
  }
  if (JSON.stringify(rebuilt.key) !== JSON.stringify(key)) throw unfit;
  place(rebuilt.packet);
}

/**
 * What to spawn next, after writing what that agent needs. Asking twice before
 * the spawn gives the same answer.
 * @returns {{agent: string, prompt: string} | {done: true}}
 */
export function nextStep(run, {order} = {}) {
  if (!exists(run, 'brief.md')) throw new Refusal('run extract first');
  if (!exists(run, 'original.md')) throw new Refusal(run.kind === 'plan' ? 'run outline first' : 'run extract first');
  const bare = unguarded(run);
  if (bare !== null) throw new Refusal(`${bare}; the check is void and no other agent is spawned: run record --failed`);
  const reason = stuck(run);
  const {written, k, wantsMore} = position(run);
  if (reason !== null) {
    const file = reason.endsWith('is missing after its agent ran') ? awaited(run, {k, wantsMore}) : null;
    // Some sessions launch every agent in the background, so next can be asked while the agent is still writing.
    if (file !== null) {
      const waiting = wantsMore ? {role: 'alternative', n: k + 1} : {role: 'judge'};
      if (!hasStamp(run, `${stepName(waiting)}.read`) && !hasStamp(run, `${stepName(waiting)}.spawn-2`)) {
        throw new Refusal(`${file} is not written yet, and its agent has not read its task. If the agent is still starting, wait for it and run next again. If the Agent call ended before the agent started, spawn ${agentFor(run, waiting)} once more with the same prompt: ${promptFor(run, waiting)}`);
      }
    }
    if (file !== null) throw new Refusal(`${file} is not written yet. If its agent is still running, wait for it to finish and run next again; if it has returned, run record --failed`);
    throw new Refusal(`${reason}; run record --failed`);
  }
  let step;
  if (wantsMore) {
    step = {role: 'alternative', n: k + 1};
    if (k >= 1) fs.writeFileSync(inRun(run, 'taken.md'), takenText(written));
  } else {
    if (exists(run, 'judgement.md')) return {done: true};
    step = {role: 'judge'};
    if (!exists(run, 'packet.md')) writePacket(run, order);
  }
  if (!hasStamp(run, `${stepName(step)}.spawn`)) {
    // The skill spawns what this prints and asks again. If the hook never sees the spawn, nothing here changes, and
    // every round would cost an agent run.
    const asked = inRun(run, `asked-${stepName(step)}`);
    if (fs.existsSync(asked) && fs.statSync(asked).size >= MAX_ASKS) {
      throw new Refusal(`next has printed the spawn of ${stepName(step)} ${MAX_ASKS} times and the guard has seen none: its hook is not seeing the Agent tool (the plugin's README says what it needs). End this check with: close ${run.dir}`);
    }
    fs.appendFileSync(asked, '.');
  }
  fs.writeFileSync(inRun(run, taskFile(step)), taskText(run, step));
  return {agent: agentFor(run, step), prompt: promptFor(run, step)};
}

/** True when every alternative the run asked for is in, usable, and only the judge remains. */
export function readyForJudge(run) {
  if (!exists(run, 'brief.md') || !exists(run, 'original.md')) return false;
  return stuck(run) === null && !position(run).wantsMore;
}

/** Every alternative file written so far, in order. */
export const writtenAlternatives = run => alternativesWritten(run).map(({n, text}) => ({n, text}));
