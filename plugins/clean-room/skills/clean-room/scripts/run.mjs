import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * @typedef {{version: 1, dir: string, created: string, repo: string, target: string,
 *   kind: 'design'|'plan', alternatives: number, excluded: string[], hidden?: string[], references: string[],
 *   checksDir: string, state: 'open'|'rebuild'|'closed', previous: string|null,
 *   replay: string|null, checkFile: string|null}} Run
 * Every path is absolute with forward slashes and keeps its letter case.
 */

/** A refusal the command line prints and exits 2 on. */
export class Refusal extends Error {}

const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';
const key = p => (CASE_INSENSITIVE ? p.toLowerCase() : p);
const slashes = p => p.replaceAll('\\', '/');
// The platform's dirname stops at a drive root; the posix one goes on from C: to the working directory.
const parent = p => slashes(path.dirname(p));
const base = p => path.posix.basename(p);

export function runsRoot(env = process.env) {
  // Linux shares one temporary folder between its users, so the default folder carries the user's id.
  const own = process.getuid ? `clean-room-${process.getuid()}` : 'clean-room';
  return canon(env.CLEAN_ROOM_RUNS || path.join(os.tmpdir(), own));
}

/** False when the folder exists and belongs to another user. Windows gives each user a temporary folder and has no user id to compare. */
export function ownedByUs(dir, uid = process.getuid?.()) {
  if (uid === undefined) return true;
  try { return fs.statSync(dir).uid === uid; } catch { return true; }
}

/**
 * Absolute, forward slashes, letter case kept. The deepest existing ancestor is
 * resolved by the operating system, which expands Windows short names; the
 * JavaScript resolver does not.
 */
export function canon(p, relativeTo) {
  const given = String(p);
  // Read, Grep and Glob trim a path and expand a leading ~ before they open it, so the string judged here
  // would not be the file that is opened.
  if (given !== given.trim()) throw new Refusal('a path that starts or ends with a space');
  if (given.startsWith('~')) throw new Refusal('a path that starts with ~');
  // A network-style path to a local file never resolves to its drive-letter form,
  // so it could not be compared with an excluded path.
  if (/^[\\/]{2}/.test(given)) throw new Refusal(`network or device path: ${given}`);
  // Paths are written into task files and the record, one to a line, so a line break in one could pass for a line of its own.
  if (/[\x00-\x1f\x7f]/.test(given)) throw new Refusal('a path with a control character');
  if (process.platform === 'win32') {
    // Windows opens "x.md::$DATA" as x.md, and some programs open "x.md." as x.md; neither spelling compares equal to it.
    const afterDrive = given.replace(/^[A-Za-z]:/, '');
    if (afterDrive.includes(':')) throw new Refusal(`a path with a stream or device name: ${given}`);
    if (afterDrive.split(/[\\/]/).some(part => part !== '.' && part !== '..' && /[. ]$/.test(part))) {
      throw new Refusal(`a path segment that ends in a dot or a space: ${given}`);
    }
  }
  let existing = path.resolve(relativeTo ?? process.cwd(), given);
  const rest = [];
  for (;;) {
    try {
      existing = fs.realpathSync.native(existing);
      break;
    } catch {
      const up = path.dirname(existing);
      if (up === existing) break;
      rest.unshift(path.basename(existing));
      existing = up;
    }
  }
  return slashes(path.join(existing, ...rest));
}

export function same(a, b) {
  return key(canon(a)) === key(canon(b));
}

/** The calendar day where the person is. toISOString gives the day in UTC, which is tomorrow for an evening west of it. */
export function localDate(date = new Date()) {
  const two = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/** A path under root, measured from it. A root such as C:/ or / already ends in the slash. */
export const below = (root, p) => p.slice(root.endsWith('/') ? root.length : root.length + 1);

/** A path is inside itself. */
export function isInside(child, parentDir) {
  const c = key(canon(child));
  const p = key(canon(parentDir));
  return c === p || c.startsWith(p.endsWith('/') ? p : p + '/');
}

// .superpowers is where superpowers keeps its working files: brainstorm screens, task briefs that quote the plan, review diffs.
const EXCLUDED_NAMES = ['.git', '.claude', '.superpowers'];

/** A `.git`, `.claude` or `.superpowers` segment, or the segments `docs`, `superpowers` in a row. */
export function hasExcludedSegment(relative) {
  const parts = slashes(relative).toLowerCase().split('/');
  return parts.some((part, i) => EXCLUDED_NAMES.includes(part) || (part === 'docs' && parts[i + 1] === 'superpowers'));
}

/** Why a clean-room agent may not read this path, or null when it may. */
export function excludedBy(run, p) {
  const c = canon(p);
  if (!isInside(c, run.repo)) return `outside the repository ${run.repo}`;
  const entry = run.excluded.find(e => isInside(c, e));
  if (entry) return entry;
  const relative = below(canon(run.repo), c);
  // Measured from the repo, so a repo that itself lives under .claude/worktrees stays readable.
  if (hasExcludedSegment(relative)) return 'a .git, .claude, .superpowers or docs/superpowers folder';
  return null;
}

export function isExcluded(run, p) {
  return excludedBy(run, p) !== null;
}

export function findRepo(target, cwd) {
  const t = canon(target);
  let repo = null;
  for (let dir = parent(t); ; dir = parent(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) { repo = dir; break; }
    if (parent(dir) === dir) break;
  }
  if (repo === null && isInside(t, cwd)) repo = canon(cwd);
  if (repo === null) throw new Refusal(`${t} is not inside a git repository or the working directory`);
  // The guard finds the open check from the working directory of each call it judges.
  if (!isInside(cwd, repo)) throw new Refusal(`run the check from a session inside ${repo}`);
  return repo;
}

export function kindOf(target) {
  const folder = base(parent(slashes(String(target)))).toLowerCase();
  if (folder === 'specs') return 'design';
  if (folder === 'plans') return 'plan';
  throw new Refusal(`${target} is not in a folder named specs or plans`);
}

export function findDefaultTarget(cwd) {
  const here = canon(cwd);
  const found = newestDocument(here);
  if (found !== null) return found;
  // init takes any working directory inside the repository when a path is given, so the same holds without one.
  // Outside a repository nothing above the working directory is looked at: it could be anyone's folder.
  let top = null;
  for (let dir = here; top === null; dir = parent(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) top = dir;
    else if (parent(dir) === dir) return null;
  }
  for (let dir = here; !same(dir, top);) {
    dir = parent(dir);
    const above = newestDocument(dir);
    if (above !== null) return above;
  }
  return null;
}

function newestDocument(base) {
  let newest = null;
  for (const folder of ['specs', 'plans']) {
    const dir = path.join(base, 'docs', 'superpowers', folder);
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!name.toLowerCase().endsWith('.md')) continue;
      const file = path.join(dir, name);
      let stat;
      // A link whose target is gone cannot be read, and is not the document anyone means.
      try { stat = fs.statSync(file); } catch { continue; }
      if (stat.isFile() && (newest === null || stat.mtimeMs > newest.mtimeMs)) newest = {file, mtimeMs: stat.mtimeMs};
    }
  }
  return newest === null ? null : canon(newest.file);
}

// A folder that is out of bounds by its name alone, wherever it sits.
const namedOut = (name, dir) => {
  const n = name.toLowerCase();
  return EXCLUDED_NAMES.includes(n) || (n === 'superpowers' && path.basename(dir).toLowerCase() === 'docs');
};

// Well inside the guard's own time limit: a hook that runs out of time lets its call through unchecked.
const BELOW_LIMITS = {dirs: 5000, ms: 2000};

/**
 * The first folder under this one that is out of bounds by its name, or undefined. Looked for when a
 * search or a listing is asked for: the list made at init misses a folder made since, and everything
 * under node_modules. Refuses a folder too large to answer for in time.
 */
export function excludedBelow(from, limits = BELOW_LIMITS) {
  const started = Date.now();
  const waiting = [from];
  for (let seen = 0; waiting.length > 0; seen++) {
    if (seen >= limits.dirs || Date.now() - started > limits.ms) {
      throw new Refusal(`${from} holds too many folders to check for out-of-bounds ones; start in a folder inside it`);
    }
    const dir = waiting.pop();
    let entries;
    try { entries = fs.readdirSync(dir, {withFileTypes: true}); } catch { continue; }
    for (const entry of entries) {
      // isDirectory() is false for a link, which also keeps the walk out of loops.
      if (!entry.isDirectory()) continue;
      const full = slashes(path.join(dir, entry.name));
      if (namedOut(entry.name, dir)) return full;
      waiting.push(full);
    }
  }
  return undefined;
}

/**
 * Every directory under the repo whose path ends docs/superpowers, every .superpowers directory,
 * and every .git or .claude directory below the root. The path rules exclude all of these by name
 * anyway; they are listed so that a search starting above one can be refused.
 */
export function findExcludedFolders(repo) {
  const found = [];
  const walk = dir => {
    let entries;
    try { entries = fs.readdirSync(dir, {withFileTypes: true}); } catch { return; }
    for (const entry of entries) {
      // isDirectory() is false for a link, which also keeps the walk out of loops.
      if (!entry.isDirectory() || entry.name === 'node_modules') continue;
      const name = entry.name.toLowerCase();
      const full = path.join(dir, entry.name);
      if (!namedOut(name, dir)) { walk(full); continue; }
      // The root's own .git and .claude are always listed by the caller.
      if (dir === repo && (name === '.git' || name === '.claude')) continue;
      // A name canon refuses cannot go into a task file; the path rules still exclude it.
      try { found.push(canon(full)); } catch { /* left out of the list */ }
    }
  };
  walk(repo);
  return found.sort();
}

const MAX_LISTED_FILES = 60;
// Where most folders have one that is out of bounds beside them, each is named on its own, and a repository of
// many packages would fill every agent's task file with them.
const MAX_LISTED_FOLDERS = 200;

/**
 * The folders an agent is told it may list and search, and the files beside them. A folder is named only when the
 * guard's own check at call time would pass it: nothing out of bounds anywhere under it, node_modules included, and
 * no more folders than excludedBelow will walk. Where that fails, the folders inside it are tried instead.
 * @returns {{folders: string[], moreFolders: number, files: string[], more: number}} the two counts are of what the lists leave out
 */
export function listable(run, limits = BELOW_LIMITS) {
  // Every path here is already canonical, so they are compared as text: asking the file system
  // for each pair took 40 seconds on a repository of 200 packages.
  const repo = key(run.repo);
  const excluded = [...run.excluded, parent(run.dir)].map(e => key(e));
  const isOut = k => excluded.some(e => k === e || k.startsWith(e + '/')) || hasExcludedSegment(below(repo, k));
  const holdsExcluded = k => excluded.some(e => e.startsWith(k + '/'));
  // Shared by every node_modules in the repository, so that a repository of many packages costs no more than one
  // large one. Past it a node_modules counts as too large, and the folders beside it are named instead of the one above.
  let spare = limits.dirs;
  const packages = top => {
    const waiting = [top];
    let count = 0;
    while (waiting.length > 0) {
      if (spare-- <= 0) return {count: Infinity, open: false};
      count++;
      const dir = waiting.pop();
      let entries;
      try { entries = fs.readdirSync(dir, {withFileTypes: true}); } catch { continue; }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (namedOut(entry.name, dir)) return {count, open: false};
        waiting.push(path.join(dir, entry.name));
      }
    }
    return {count, open: true};
  };
  const look = dir => {
    const node = {dir, count: 1, open: !holdsExcluded(key(dir)), files: [], folders: []};
    let entries;
    try { entries = fs.readdirSync(dir, {withFileTypes: true}); } catch { return node; }
    for (const entry of entries) {
      // Both are false for a link, whose target could be anywhere.
      if (!entry.isDirectory() && !entry.isFile()) continue;
      const full = slashes(path.join(dir, entry.name));
      if (entry.isFile()) {
        if (!isOut(key(full))) node.files.push(full);
        continue;
      }
      if (isOut(key(full))) { node.open = false; continue; }
      const under = entry.name === 'node_modules' ? packages(full) : look(full);
      node.count += under.count;
      if (!under.open) node.open = false;
      if (under.dir) node.folders.push(under);
    }
    return node;
  };
  // A name canon refuses would be a line of its own in the task file.
  const named = p => { try { return canon(p); } catch { return null; } };
  const folders = [];
  const files = [];
  const list = node => {
    for (const file of node.files) {
      const full = named(file);
      if (full !== null) files.push(full);
    }
    for (const under of node.folders) {
      const full = named(under.dir);
      if (full === null) continue;
      if (under.open && under.count <= limits.dirs) folders.push(full);
      else list(under);
    }
  };
  list(look(canon(run.repo)));
  files.sort();
  // The shallowest are kept: a folder near the root tells an agent more about where the code is.
  const depth = f => f.split('/').length;
  folders.sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : 1));
  return {
    folders: folders.slice(0, MAX_LISTED_FOLDERS).sort(), moreFolders: Math.max(0, folders.length - MAX_LISTED_FOLDERS),
    files: files.slice(0, MAX_LISTED_FILES), more: Math.max(0, files.length - MAX_LISTED_FILES),
  };
}

const lockFile = (root, repo) =>
  path.join(root, 'open', crypto.createHash('sha256').update(key(canon(repo))).digest('hex').slice(0, 16) + '.json');

function readLock(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).run; } catch { return null; }
}

const alternativeFiles = dir =>
  fs.readdirSync(dir).filter(n => /^alternative-\d+\.md$/.test(n)).sort((a, b) => parseInt(a.slice(12), 10) - parseInt(b.slice(12), 10));

export const sleep = ms => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** @returns {Run} */
export function initRun({target, cwd, alternatives, root = runsRoot(), now = new Date(), rebuild, replay, pause = sleep}) {
  const t = canon(target, cwd);
  if (!fs.existsSync(t) || !fs.statSync(t).isFile()) throw new Refusal(`${t} does not exist`);
  const kind = kindOf(t);
  const repo = findRepo(t, canon(cwd));
  if (alternatives !== undefined && (!Number.isInteger(alternatives) || alternatives < 1 || alternatives > 4)) {
    throw new Refusal('--alternatives takes a whole number from 1 to 4');
  }
  const superpowers = parent(parent(t));
  // The folder above specs or plans is excluded whole, so one that holds the repository would hide all the code.
  if (isInside(repo, superpowers)) {
    throw new Refusal(`${t} is in a ${base(parent(t))} folder at the top of the repository, which would put the whole repository out of the blind agents' reach; keep it in a folder of its own, such as docs/superpowers/${base(parent(t))}`);
  }
  // For this user alone: the brief and the original of a document that may be private are kept here.
  fs.mkdirSync(root, {recursive: true, mode: 0o700});
  if (!ownedByUs(root)) throw new Refusal(`${slashes(String(root))} belongs to another user; set CLEAN_ROOM_RUNS to a folder of your own`);
  const stampName = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const dir = slashes(path.join(canon(root), `${stampName}-${crypto.randomBytes(3).toString('hex')}`));

  /** @type {Run} */
  const run = {
    version: 1, dir, created: now.toISOString(), repo, target: t, kind,
    alternatives: alternatives ?? (kind === 'design' ? 2 : 1),
    excluded: [...new Set([superpowers, ...findExcludedFolders(repo), canon(path.join(repo, '.git')), canon(path.join(repo, '.claude'))])],
    references: [], checksDir: superpowers + '/checks', state: 'open', previous: null, replay: null, checkFile: null,
  };

  let first = null;
  if (rebuild !== undefined) {
    first = loadRun(rebuild);
    if (!same(first.target, t)) throw new Refusal(`${first.dir} checked a different file`);
    if (first.previous !== null) throw new Refusal(`${first.dir} was already rebuilt once; the outcome is brief-insufficient`);
    if (first.state !== 'rebuild') throw new Refusal(`${first.dir} is not marked for rebuild`);
    // The lock is looked for under the folder given here, so under another one the first run's lock would never move.
    if (!same(parent(first.dir), root)) throw new Refusal(`${first.dir} was opened under another runs folder; set CLEAN_ROOM_RUNS to ${parent(first.dir)}`);
    if (!claim(first, 'rebuild')) {
      // The lock moves to the second run in one step, and that is the mark that a rebuild began. While it still names
      // the first run, an old claim was left by an init that died before that step, and one command may take it over.
      const held = readLock(lockFile(root, repo));
      const began = held === null || !same(held, first.dir);
      if (began || !takeOver(first, 'rebuild', STALE_CLAIM_MS)) throw new Refusal(`${first.dir} is already being rebuilt`);
    }
    run.previous = first.dir;
    if (alternatives === undefined) run.alternatives = first.alternatives;
  }
  let source = null;
  if (replay !== undefined) {
    source = loadRun(replay);
    if (!same(source.target, t)) throw new Refusal(`${source.dir} checked a different file`);
    if (source.state !== 'closed') throw new Refusal(`${source.dir} is not closed`);
    const copied = alternativeFiles(source.dir).slice(0, alternatives ?? Infinity);
    Object.assign(run, {replay: source.dir, checksDir: dir, alternatives: Math.max(copied.length, 1), excluded: source.excluded, hidden: source.hidden ?? [], references: source.references});
  }

  if (first !== null) {
    try {
      fs.mkdirSync(dir, {recursive: true});
      saveRun(run);
      const lock = lockFile(root, repo);
      const temp = `${lock}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({run: dir}));
      fs.renameSync(temp, lock);
    } catch (e) {
      // The first run keeps the lock and can be rebuilt again or closed.
      release(first, 'rebuild');
      throw e;
    }
    first.state = 'closed';
    saveRun(first);
  } else {
    // The run is written before the lock is taken, so a lock never points at a run that cannot be read.
    fs.mkdirSync(dir, {recursive: true});
    saveRun(run);
    const lock = lockFile(root, repo);
    fs.mkdirSync(path.dirname(lock), {recursive: true});
    const content = JSON.stringify({run: dir});
    try {
      fs.writeFileSync(lock, content, {flag: 'wx'});
    } catch (e) {
      fs.rmSync(dir, {recursive: true, force: true});
      if (e.code !== 'EEXIST') throw e;
      let open = readLock(lock);
      // The init that won makes the lock file and then fills it, so for a moment the file reads as empty.
      for (let tries = 0; open === null && tries < 10; tries++) { pause(20); open = readLock(lock); }
      let held = null;
      try { held = loadRun(open); } catch { /* a run that is gone holds nothing */ }
      // close cannot end a run that is gone or already closed, so the person is told what can.
      if (held === null || held.state === 'closed') {
        throw new Refusal(`the lock ${slashes(lock)} is left over from a check that has ended; delete that file to go on`);
      }
      throw new Refusal(`a check is already open for this repo (run ${open}, started ${held.created}); finish it, or end it with: close ${open}`);
    }
  }
  if (source !== null) {
    for (const name of ['brief.md', 'original.md', 'selection.json', ...alternativeFiles(source.dir).slice(0, alternatives ?? Infinity)]) {
      const from = path.join(source.dir, name);
      if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dir, name));
    }
  }
  return run;
}

/** @returns {Run} */
export function loadRun(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8'));
  } catch {
    throw new Refusal(`no run found at ${dir}`);
  }
}

export function saveRun(run) {
  const file = path.join(run.dir, 'run.json');
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(run, null, 2));
  fs.renameSync(temp, file);
}

/**
 * A file the brief or the original is taken from hides its superpowers folder, or itself when it
 * is kept somewhere else or when that folder would take the whole repository with it.
 */
export function addSources(run, files) {
  for (const file of files) {
    const c = canon(file);
    if (!fs.existsSync(c)) throw new Refusal(`${c} does not exist`);
    const folder = base(parent(c)).toLowerCase();
    const entry = (folder === 'specs' || folder === 'plans') && !isInside(run.repo, parent(parent(c))) ? parent(parent(c)) : c;
    if (!run.excluded.some(e => same(e, entry))) run.excluded.push(entry);
    // A file excluded on its own, whose name an agent is never shown.
    if (entry === c && !(run.hidden ?? []).includes(c)) run.hidden = [...(run.hidden ?? []), c];
  }
  saveRun(run);
}

/**
 * An excluded entry in the words an agent is given. A source of the brief or the original kept outside specs and
 * plans is excluded as one file, and a name such as queue-based-export.md tells a designer what the original is.
 * @returns {{file: boolean, text: string}}
 */
export function entryShown(run, entry) {
  return (run.hidden ?? []).includes(entry) ? {file: true, text: `one file in ${parent(entry)}`} : {file: false, text: entry};
}

/** Replaces the list: a reference left out of a later selection is no longer readable. */
export function setReferences(run, files) {
  run.references = [];
  for (const file of files) {
    const c = canon(file);
    if (!fs.existsSync(c)) throw new Refusal(`${c} does not exist`);
    if (!run.references.some(r => same(r, c))) run.references.push(c);
  }
  saveRun(run);
}

/** @returns {Run[]} */
export function openRuns(root) {
  let names;
  try { names = fs.readdirSync(path.join(root, 'open')); } catch { return []; }
  const runs = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const run = loadRun(readLock(path.join(root, 'open', name)));
      if (run.state !== 'closed') runs.push(run);
    } catch { /* a lock that cannot be followed holds nothing open */ }
  }
  return runs;
}

/** The open run whose repo contains cwd; the deepest repo when a worktree sits inside another. */
export function openRunFor(cwd, root) {
  const matches = openRuns(root).filter(run => isInside(cwd, run.repo));
  matches.sort((a, b) => b.repo.length - a.repo.length);
  return matches[0] ?? null;
}

export function markRebuild(run) {
  run.state = 'rebuild';
  saveRun(run);
}

export function closeRun(run) {
  run.state = 'closed';
  saveRun(run);
  // Under the folder the run lives in: CLEAN_ROOM_RUNS may not be what it was when the run was opened.
  const lock = lockFile(parent(run.dir), run.repo);
  const held = readLock(lock);
  if (held !== null && same(held, run.dir)) fs.rmSync(lock, {force: true});
}

// A record or the start of a rebuild takes well under a second, so a claim this old belongs to a command that died.
export const STALE_CLAIM_MS = 60_000;

/** True for the first caller only, so two commands at once cannot both write. */
export function claim(run, what) {
  try {
    fs.writeFileSync(path.join(run.dir, `claimed-${what}`), new Date().toISOString(), {flag: 'wx'});
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  }
}

/**
 * Takes a claim over from a command that died holding it. True for one caller, however many ask at once.
 * @param {number} staleMs the age past which a claim belongs to a command that is no longer running
 */
export function takeOver(run, what, staleMs) {
  // A claim its holder gave back is nobody's. Commands waiting on it would otherwise all come here to take it
  // over, and all but one would be refused for colliding.
  if (claimAge(run, what) === Infinity) return claim(run, what);
  if (claimAge(run, what) < staleMs) return false;
  const file = path.join(run.dir, `claimed-${what}`);
  const taking = `${file}.taking-over`;
  // Removing the dead claim and making a new one are two steps. Without this, a second command could
  // remove the first one's new claim as if it were the dead one, and both would go on.
  try {
    fs.writeFileSync(taking, new Date().toISOString(), {flag: 'wx'});
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    throw new Refusal(`another command is taking this run over right now; if none is running, delete ${slashes(taking)}`);
  }
  try {
    if (claimAge(run, what) < staleMs) return false;
    fs.rmSync(file, {force: true});
    return claim(run, what);
  } finally {
    fs.rmSync(taking, {force: true});
  }
}

/** Gives a claim back, so the command that failed while holding it can be run again. */
export function release(run, what) {
  fs.rmSync(path.join(run.dir, `claimed-${what}`), {force: true});
}

/** Milliseconds since the claim was taken; Infinity when nobody holds it. */
export function claimAge(run, what) {
  try {
    return Date.now() - fs.statSync(path.join(run.dir, `claimed-${what}`)).mtimeMs;
  } catch {
    return Infinity;
  }
}

/** Creates the check file under a name nothing else has; never overwrites. */
export function writeCheckFile(run, text) {
  fs.mkdirSync(run.checksDir, {recursive: true});
  const stem = path.join(run.checksDir, base(run.target).replace(/\.md$/i, ''));
  for (let n = 1; ; n++) {
    const file = `${stem}-check${n === 1 ? '' : '-' + n}.md`;
    try {
      fs.writeFileSync(file, text, {flag: 'wx'});
      return slashes(file);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
}

const stampsDir = run => path.join(run.dir, 'stamps');

/** True for the caller that created the stamp, false when it was already there. */
export function stamp(run, name) {
  fs.mkdirSync(stampsDir(run), {recursive: true});
  try {
    fs.writeFileSync(path.join(stampsDir(run), name), new Date().toISOString(), {flag: 'wx'});
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    return false;
  }
}

export function hasStamp(run, name) {
  return fs.existsSync(path.join(stampsDir(run), name));
}

/** Milliseconds since the stamp was written; Infinity when there is none. */
export function stampAge(run, name) {
  try {
    return Date.now() - fs.statSync(path.join(stampsDir(run), name)).mtimeMs;
  } catch {
    return Infinity;
  }
}

/** The id of the agent that holds this step, or null. */
export function owner(run, step) {
  try {
    return fs.readFileSync(path.join(stampsDir(run), `${step}.owner`), 'utf8') || null;
  } catch {
    return null;
  }
}

/** True when this agent id is recorded against any step of the run. */
export function ownsAStep(run, id) {
  return stamps(run).some(name => name.endsWith('.owner') && owner(run, name.slice(0, -'.owner'.length)) === id);
}

/** Ties a step to the first agent to ask for it. True for that agent, then and afterwards; false for any other. */
export function own(run, step, id, again = false) {
  const file = path.join(stampsDir(run), `${step}.owner`);
  fs.mkdirSync(stampsDir(run), {recursive: true});
  try {
    fs.writeFileSync(file, id, {flag: 'wx'});
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const holder = owner(run, step);
    if (holder !== null || again) return holder === id;
    // The file is made and then filled. Empty for more than a moment, its writer died in between, and left alone
    // it would refuse every agent this step for good.
    if (Date.now() - fs.statSync(file).mtimeMs < 2000) return false;
    fs.rmSync(file, {force: true});
    return own(run, step, id, true);
  }
}

export function stamps(run) {
  try { return fs.readdirSync(stampsDir(run)).filter(n => n !== 'denied.log'); } catch { return []; }
}

/**
 * A refused call as the guard logs it: whose it was, the tool, and what it was aimed at. The fields are joined by
 * tabs and go into the record, so none may add a field or a line.
 */
export function denialFields(agentType, tool, toolInput) {
  const subject = toolInput?.file_path ?? toolInput?.path ?? toolInput?.prompt ?? toolInput?.pattern ?? '';
  return [agentType ?? 'session', tool, subject].map(value => String(value).replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 200));
}

export function logDenial(run, line) {
  fs.mkdirSync(stampsDir(run), {recursive: true});
  fs.appendFileSync(path.join(stampsDir(run), 'denied.log'), line.replace(/[\r\n]+/g, ' ') + '\n');
}

export function denials(run) {
  try {
    return fs.readFileSync(path.join(stampsDir(run), 'denied.log'), 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}
