import fs from 'node:fs';
import {Refusal, canon, same, isInside, excludedBy, hasStamp} from '../skills/clean-room/scripts/run.mjs';
import {stepFromPrompt, agentFor, stepName, taskFile, outputFile, spawnedStep} from '../skills/clean-room/scripts/steps.mjs';

/** @typedef {import('../skills/clean-room/scripts/run.mjs').Run} Run */

const OURS = 'clean-room:';
const deny = reason => ({action: 'deny', reason});
const PASS = {action: 'pass'};
// A model, an isolation mode or anything else the session sets would make the agent differ from the one the record describes.
const SPAWN_FIELDS = ['prompt', 'subagent_type', 'description', 'run_in_background'];

// The excluded path, or the runs folder, that a walk down from this place would reach.
const covers = (run, root, from) => run.excluded.find(e => isInside(e, from)) ?? (isInside(root, from) ? root : undefined);

/**
 * The rules that depend on the path alone: what no clean-room agent may read
 * or search, whatever its turn. A refusal reason, or null.
 */
export function pathVerdict(run, root, tool, input, cwd) {
  if (tool === 'Read') {
    const file = canon(input.file_path, cwd);
    if (isInside(file, root)) return 'that file belongs to the check, not to you';
    if (run.references.some(r => same(r, file))) return null;
    const why = excludedBy(run, file);
    return why === null ? null : `${file} is out of bounds (${why})`;
  }
  const from = canon(input.path ?? cwd, cwd);
  const why = excludedBy(run, from);
  if (why !== null) return `${from} is out of bounds (${why})`;
  if (tool === 'Grep') {
    // A search returns lines, so it must not start above anything excluded.
    const covered = covers(run, root, from);
    return covered === undefined ? null : `this search would cover ${covered}; search a directory that does not contain it`;
  }
  // A listing starts where the pattern's fixed leading folders end. From there a wildcard reaches any depth,
  // and a name alone is enough for an agent to report it as seen, which voids the check.
  const pattern = String(input.pattern ?? '');
  const segments = pattern.split(/[\\/]/);
  if (segments.includes('..')) return 'a pattern may not contain ..';
  const literal = [];
  for (const segment of segments) {
    if (/[*?[\]{}]/.test(segment)) break;
    literal.push(segment);
  }
  const start = literal.length > 0 ? canon(literal.join('/'), from) : from;
  const startWhy = excludedBy(run, start);
  if (startWhy !== null) return `${start} is out of bounds (${startWhy})`;
  const shown = covers(run, root, start);
  return shown === undefined ? null : `a listing from ${start} would show names under ${shown}; list one of the folders the task file names`;
}

// A spawn of one of this plugin's agents, by anyone: only the script's own prompt, in order, once.
function spawn(input, run, root) {
  const args = input.tool_input;
  if (run === null) return deny(`no open check found under ${root} for ${input.cwd}; start one with init`);
  if (run.state !== 'open') return deny('this check is waiting for a rebuild, so nothing more runs on it');
  if (args.run_in_background) return deny('clean-room agents run in the foreground, one after another');
  const extra = Object.keys(args).find(name => args[name] !== undefined && !SPAWN_FIELDS.includes(name));
  if (extra !== undefined) return deny(`a clean-room agent is spawned with its type and its prompt only; leave out ${extra}`);
  const step = stepFromPrompt(run, args.prompt);
  if (step === null) return deny('the prompt must be the one line that next printed, unchanged');
  if (args.subagent_type !== agentFor(run, step)) return deny(`this task is for ${agentFor(run, step)}`);
  if (!fs.existsSync(`${run.dir}/${taskFile(step)}`)) return deny(`${taskFile(step)} has not been written; run next`);
  if (hasStamp(run, `${stepName(step)}.spawn`)) return deny(`${stepName(step)} has already been spawned; run next to see what follows`);
  return {action: 'pass', stamp: `${stepName(step)}.spawn`};
}

function agentCall(input, run, root) {
  if (run === null) return deny(`no open check found under ${root} for ${input.cwd}`);
  const role = {'clean-room:blind-designer': 'alternative', 'clean-room:blind-planner': 'alternative', 'clean-room:judge': 'judge'}[input.agent_type];
  const step = role === undefined ? null : spawnedStep(run, role);
  if (step === null) return deny('no task is waiting for this agent');

  const tool = input.tool_name;
  const args = input.tool_input;
  const mine = name => same(canon(args.file_path, input.cwd), `${run.dir}/${name}`);
  if (tool === 'Read') {
    if (mine(taskFile(step))) return {action: 'allow', stamp: `${stepName(step)}.read`};
    const readable = step.role === 'judge' ? ['packet.md'] : ['brief.md', ...(step.n > 1 ? ['taken.md'] : [])];
    if (readable.some(mine)) return {action: 'allow'};
    const why = pathVerdict(run, root, tool, args, input.cwd);
    if (why !== null) return deny(`${why}. Go on without it`);
    // A reference may sit outside the repo, where nothing else would let the read through.
    return run.references.some(r => same(r, canon(args.file_path, input.cwd))) ? {action: 'allow'} : PASS;
  }
  if (tool === 'Write') {
    if (mine(outputFile(step)) && !fs.existsSync(`${run.dir}/${outputFile(step)}`)) return {action: 'allow'};
    return deny(`the only file you write is ${run.dir}/${outputFile(step)}, once`);
  }
  if (tool === 'Grep' || tool === 'Glob') {
    const why = pathVerdict(run, root, tool, args, input.cwd);
    return why === null ? PASS : deny(why);
  }
  return deny(`${tool} is not a tool these agents use`);
}

/**
 * Writes the stamp a decision carries. Two hook processes can both decide to let the same spawn
 * through before either writes, so the one that finds the stamp already taken refuses.
 * @param {(run: Run, name: string) => boolean} stamp true for the caller that created it
 */
export function settle(result, run, stamp) {
  if (!result.stamp) return result;
  const first = stamp(run, result.stamp);
  return !first && result.stamp.endsWith('.spawn') ? deny('this agent has already been spawned; run next to see what follows') : result;
}

/**
 * @param {{agent_type?: string, tool_name: string, tool_input: object, cwd: string}} input
 * @param {Run|null} run the open run for input.cwd
 * @returns {{action: 'pass'|'allow', stamp?: string} | {action: 'deny', reason: string}}
 * Reads the run directory; writes nothing. The caller writes the stamp, with settle.
 */
export function decide(input, run, root) {
  try {
    if (input.tool_name === 'Agent' && String(input.tool_input?.subagent_type ?? '').startsWith(OURS)) return spawn(input, run, root);
    if (!input.agent_type?.startsWith(OURS)) return PASS;
    return agentCall(input, run, root);
  } catch (e) {
    return deny(e instanceof Refusal ? e.message : `guard failed: ${e.message}`);
  }
}
