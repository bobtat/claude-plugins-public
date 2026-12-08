// Shared helpers for the test files. Nothing here ships as plugin behaviour.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

export const SPEC = [
  '# Widget — design',
  '',
  '## Goals',
  '- Export widgets as CSV.',
  '- No new dependencies.',
  '',
  '## Design',
  'A streaming writer in `src/export.js`.',
  '',
  '```js',
  '## not a heading',
  '```',
  '',
].join('\n');

export const PLAN = [
  '# Widget Implementation Plan',
  '',
  '**Goal:** Export widgets as CSV.',
  '',
  '**Spec:** `docs/superpowers/specs/2026-01-01-widget-design.md`',
  '',
  '## File Structure',
  '- `a.mjs` parses',
  '',
  '## Owner decisions',
  '- CSV only, no Excel.',
  '',
  '### Task 1: Parser',
  '',
  '**Files:**',
  '- Create: `a.mjs`',
  '',
  '**Interfaces:**',
  '- Produces: `parse()`',
  '',
  '- [ ] **Step 1: Write the failing test**',
  '',
  '### Task 2: Writer',
  '',
  '**Files:**',
  '- Modify: `b.mjs`',
  '',
  '- [ ] **Step 1: Implement**',
  '',
].join('\n');

/** Lines of PLAN that record what the person decided during planning. */
export const OWNER_DECISIONS = [10, 12];

export const reEscape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The space is deliberate: every path the script handles must survive one.
const made = [];
export const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clean room '));
  made.push(dir);
  return dir;
};
// Each test file runs in a process of its own, and one run of the suite made more than two hundred of these folders.
process.on('exit', () => {
  for (const dir of made) {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 3}); } catch { /* still in use; the system clears it later */ }
  }
});

export const alt = (n, {seen = 'none'} = {}) =>
  `## Approach\nUse a queue ${n}.\n\n## Components\n- q\n\n## Files read\n- src/a.js\n\n## Excluded paths seen\n${seen}\n`;

export const judgement = (verdictLine, {problems = 'none', seen = 'none'} = {}) => [
  '## Per requirement', '- Export: no difference', '',
  '## Material differences', '- queue or stream', '',
  '## Feasibility', 'none', '',
  '## Brief problems', problems, '',
  '## Verdict', verdictLine, 'It serves the export goal with fewer parts.', '',
  '## Excluded paths seen', seen, '',
].join('\n');

/** Leaves a run directory as it is after the named step's agent ran under the guard and wrote `text`. */
export function agentRan(dir, name, text) {
  fs.mkdirSync(path.join(dir, 'stamps'), {recursive: true});
  for (const kind of ['spawn', 'read']) fs.writeFileSync(path.join(dir, 'stamps', `${name}.${kind}`), 'test');
  fs.writeFileSync(path.join(dir, name === 'judge' ? 'judgement.md' : `${name}.md`), text);
}

/** The 8.3 form of an existing Windows path; the path unchanged where short names are off. */
export function shortNameOf(p) {
  const r = spawnSync('cmd', ['/d', '/c', `for %I in ("${p}") do @echo %~sI`], {encoding: 'utf8', windowsVerbatimArguments: true});
  return r.stdout.trim() || p;
}

export function makeRepo(dir) {
  const put = (rel, text = '') => {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, text);
    return file;
  };
  fs.mkdirSync(path.join(dir, '.git'), {recursive: true});
  return {
    repo: dir,
    spec: put('docs/superpowers/specs/2026-01-01-widget-design.md', SPEC),
    plan: put('docs/superpowers/plans/2026-01-01-widget.md', PLAN),
    mockup: put('docs/superpowers/specs/mockup.png'),
    review: put('docs/superpowers/reviews/review.md', '# Review\n'),
    nested: put('packages/x/docs/superpowers/specs/old.md', '# Old\n'),
    elsewhere: put('design/notes/spec.md', SPEC),
    source: put('src/a.js', 'export const a = 1;\n'),
  };
}

export const script = fileURLToPath(new URL('./cleanroom.mjs', import.meta.url));

/** Runs the command line with its runs folder pointed at `runs`, so tests never share the real one. */
export const cli = (args, cwd, runs, input) =>
  spawnSync(process.execPath, [script, ...args], {cwd, input, encoding: 'utf8', env: {...process.env, CLEAN_ROOM_RUNS: runs}});

export const ok = r => {
  assert.equal(r.status, 0, r.stderr);
  return r;
};
