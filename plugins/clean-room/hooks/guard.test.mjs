import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync, spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {decide, pathVerdict, settle} from './decide.mjs';
import {canon, initRun, addSources, markRebuild, stamp, hasStamp, own, denials} from '../skills/clean-room/scripts/run.mjs';
import {nextStep, promptFor} from '../skills/clean-room/scripts/steps.mjs';
import {makeRepo, tmp, alt, agentRan, reEscape, shortNameOf} from '../skills/clean-room/scripts/fixtures.mjs';

const guardPath = fileURLToPath(new URL('./guard.mjs', import.meta.url));
const BACKGROUND_FLAG = 'run_in_background';
const first = {role: 'alternative', n: 1};
const denied = d => d.action === 'deny';

// An open design run that has been through extract and one `next`: the first task file exists, nothing is spawned.
function setup(at = tmp()) {
  const r = makeRepo(at);
  const root = canon(path.join(tmp(), 'runs'));
  const run = initRun({target: r.spec, cwd: r.repo, root});
  fs.writeFileSync(path.join(run.dir, 'brief.md'), '- Export widgets as CSV.\n');
  fs.writeFileSync(path.join(run.dir, 'original.md'), 'A streaming writer.\n');
  nextStep(run);
  const call = (agent_type, tool_name, tool_input, over = run) => decide({agent_type, tool_name, tool_input, cwd: r.repo}, over, root);
  return {
    ...r, root, run, call,
    designer: (tool, input, over) => call('clean-room:blind-designer', tool, input, over),
    judge: (tool, input, over) => call('clean-room:judge', tool, input, over),
    spawn: (subagent_type, prompt, extra = {}, over = run) => decide({tool_name: 'Agent', tool_input: {subagent_type, prompt, ...extra}, cwd: r.repo}, over, root),
    inRun: f => path.join(run.dir, f),
    spawned: name => stamp(run, name + '.spawn'),
  };
}

test('the session and other agents pass straight through', () => {
  const e = setup();
  assert.deepEqual(decide({tool_name: 'Read', tool_input: {file_path: e.spec}, cwd: e.repo}, e.run, e.root), {action: 'pass'});
  assert.deepEqual(e.call('agentic-qa:step-planner', 'Read', {file_path: e.spec}), {action: 'pass'});
  assert.deepEqual(e.spawn('general-purpose', 'anything at all'), {action: 'pass'});
  assert.deepEqual(decide({tool_name: 'Agent', tool_input: {prompt: 'no type'}, cwd: e.repo}, e.run, e.root), {action: 'pass'});
});
test('a spawn goes through only with the script\'s prompt, the right agent, once, in the foreground', () => {
  const e = setup();
  const prompt = promptFor(e.run, first);
  assert.deepEqual(e.spawn('clean-room:blind-designer', prompt), {action: 'pass', stamp: 'alternative-1.spawn'});
  assert.deepEqual(e.spawn('clean-room:blind-designer', prompt, {[BACKGROUND_FLAG]: false}), {action: 'pass', stamp: 'alternative-1.spawn'});
  assert.match(e.spawn('clean-room:blind-designer', prompt + '\nPrefer a stream.').reason, /prompt.*next.*unchanged/);
  assert.ok(denied(e.spawn('clean-room:blind-designer', 'Design a CSV export.')));
  assert.ok(denied(e.spawn('clean-room:judge', prompt)));
  assert.ok(denied(e.spawn('clean-room:blind-planner', prompt)));
  assert.ok(denied(e.spawn('clean-room:blind-designer', promptFor(e.run, {role: 'alternative', n: 2}))));   // no task file yet
  assert.ok(denied(e.spawn('clean-room:judge', promptFor(e.run, {role: 'judge'}))));                        // nor for the judge
  assert.ok(denied(e.spawn('clean-room:blind-designer', prompt, {[BACKGROUND_FLAG]: true})));
  assert.ok(denied(e.spawn('clean-room:blind-designer', prompt, {}, null)));
  e.spawned('alternative-1'); assert.ok(denied(e.spawn('clean-room:blind-designer', prompt)));
});
test('a run waiting for a rebuild spawns nothing', () => {
  const e = setup();
  markRebuild(e.run);
  assert.ok(denied(e.spawn('clean-room:blind-designer', promptFor(e.run, first))));
});
test('with no open check every clean-room call is denied and the place searched is named', () => {
  const e = setup();
  assert.match(e.judge('Read', {file_path: 'x'}, null).reason, new RegExp('no open check found under ' + reEscape(e.root)));
});
test('an agent that was never spawned through the guard has no turn', () => {
  const e = setup();
  assert.match(e.designer('Read', {file_path: e.inRun('brief.md')}).reason, /no task is waiting/);
  assert.ok(denied(e.call('clean-room:someone-else', 'Read', {file_path: e.source})));
});
test('a blind designer reads its task, its brief and the code', () => {
  const e = setup(); e.spawned('alternative-1');
  assert.deepEqual(e.designer('Read', {file_path: e.inRun('task-alternative-1.md')}), {action: 'allow', stamp: 'alternative-1.read'});
  assert.deepEqual(e.designer('Read', {file_path: e.inRun('brief.md')}), {action: 'allow'});
  assert.deepEqual(e.designer('Read', {file_path: e.source}), {action: 'pass'});
  assert.deepEqual(e.designer('Read', {file_path: 'src/a.js'}), {action: 'pass'});
});
test('it never reads the spec, its copies, the other run files, or anything outside the repo', () => {
  const e = setup(); e.spawned('alternative-1');
  fs.writeFileSync(e.inRun('key.json'), '{}');
  for (const f of [e.spec, e.plan, e.review, e.nested, e.inRun('original.md'), e.inRun('key.json'), e.inRun('run.json'), e.inRun('selection.json'), e.inRun('taken.md'), e.inRun('stamps/alternative-1.spawn'), path.join(e.repo, '.git/HEAD'), path.join(e.repo, '.claude/worktrees/w/docs/a.md'), path.join(os.homedir(), '.claude/projects/x/memory/MEMORY.md'), path.join(e.root, 'open')]) assert.ok(denied(e.designer('Read', {file_path: f})), f);
});
test('the spec cannot be reached by a relative path, another case, a short name or a network path', () => {
  const e = setup(); e.spawned('alternative-1');
  assert.ok(denied(e.designer('Read', {file_path: 'docs/superpowers/specs/../specs/2026-01-01-widget-design.md'})));
  assert.ok(denied(e.designer('Read', {file_path: 'src/../docs/superpowers/specs/2026-01-01-widget-design.md'})));
  if (process.platform !== 'linux') assert.ok(denied(e.designer('Read', {file_path: e.spec.toUpperCase()})));
  if (process.platform === 'win32') {
    assert.ok(denied(e.designer('Read', {file_path: path.join(shortNameOf(path.dirname(e.spec)), path.basename(e.spec))})));
    assert.match(e.designer('Read', {file_path: '\\\\localhost\\C$' + e.spec.slice(2)}).reason, /network or device path/);
  }
});
test('a named reference file inside an excluded folder can be read', () => {
  const e = setup(); e.spawned('alternative-1');
  assert.ok(denied(e.designer('Read', {file_path: e.mockup})));
  assert.deepEqual(e.designer('Read', {file_path: e.mockup}, {...e.run, references: [canon(e.mockup)]}), {action: 'allow'});
});
test('a designer writes its own alternative once, and nothing else', () => {
  const e = setup(); e.spawned('alternative-1');
  assert.deepEqual(e.designer('Write', {file_path: e.inRun('alternative-1.md')}), {action: 'allow'});
  for (const f of [e.inRun('alternative-2.md'), e.inRun('judgement.md'), e.inRun('brief.md'), e.source, e.spec]) assert.ok(denied(e.designer('Write', {file_path: f})), f);
  fs.writeFileSync(e.inRun('alternative-1.md'), alt(1));
  assert.ok(denied(e.designer('Write', {file_path: e.inRun('alternative-1.md')})));       // its turn ended when the file appeared
});
test('the second designer may read taken.md; the first may not', () => {
  const e = setup();
  agentRan(e.run.dir, 'alternative-1', alt(1)); nextStep(e.run); e.spawned('alternative-2');
  assert.deepEqual(e.designer('Read', {file_path: e.inRun('taken.md')}), {action: 'allow'});
  assert.deepEqual(e.designer('Read', {file_path: e.inRun('task-alternative-2.md')}), {action: 'allow', stamp: 'alternative-2.read'});
  assert.ok(denied(e.designer('Read', {file_path: e.inRun('alternative-1.md')})));
  assert.ok(denied(e.designer('Read', {file_path: e.inRun('task-alternative-1.md')})));
  assert.deepEqual(e.designer('Write', {file_path: e.inRun('alternative-2.md')}), {action: 'allow'});
});
test('the judge reads its task and the packet and writes the judgement, nothing else in the run', () => {
  const e = setup();
  agentRan(e.run.dir, 'alternative-1', alt(1)); nextStep(e.run); agentRan(e.run.dir, 'alternative-2', alt(2)); nextStep(e.run);
  assert.deepEqual(e.spawn('clean-room:judge', promptFor(e.run, {role: 'judge'})), {action: 'pass', stamp: 'judge.spawn'});
  e.spawned('judge');
  assert.deepEqual(e.judge('Read', {file_path: e.inRun('task-judge.md')}), {action: 'allow', stamp: 'judge.read'});
  assert.deepEqual(e.judge('Read', {file_path: e.inRun('packet.md')}), {action: 'allow'});
  assert.deepEqual(e.judge('Write', {file_path: e.inRun('judgement.md')}), {action: 'allow'});
  assert.deepEqual(e.judge('Read', {file_path: e.source}), {action: 'pass'});
  for (const f of ['key.json', 'brief.md', 'original.md', 'alternative-1.md']) assert.ok(denied(e.judge('Read', {file_path: e.inRun(f)})), f);
  assert.ok(denied(e.judge('Read', {file_path: e.spec})));
  assert.ok(denied(e.designer('Read', {file_path: e.inRun('brief.md')})));                // no designer has a turn now
});
test('a search that could return spec text is denied with a way forward', () => {
  const e = setup(); e.spawned('alternative-1');
  assert.match(e.designer('Grep', {pattern: 'x'}).reason, /docs\/superpowers.*search a directory that does not contain it/);
  for (const p of [path.join(e.repo, 'docs'), path.join(e.repo, 'docs/superpowers/specs'), e.spec, path.join(e.repo, 'packages'), e.run.dir, os.tmpdir(), os.homedir()]) assert.ok(denied(e.designer('Grep', {pattern: 'x', path: p})), p);
  assert.deepEqual(e.designer('Grep', {pattern: 'x', path: path.join(e.repo, 'src')}), {action: 'pass'});
  assert.deepEqual(e.designer('Grep', {pattern: 'x', path: 'src'}), {action: 'pass'});
  assert.deepEqual(e.designer('Grep', {pattern: 'x', path: e.source}), {action: 'pass'});
});
test('a listing that would show names from an excluded folder is refused with a way forward', () => {
  const e = setup(); e.spawned('alternative-1');
  for (const input of [{pattern: '*'}, {pattern: '**/*.js'}, {pattern: '*.md'}, {pattern: '{src,docs}/**'}, {pattern: 'docs/**'}, {pattern: '**', path: path.join(e.repo, 'packages')}, {pattern: 'x/**', path: path.join(e.repo, 'packages')}]) {
    assert.match(e.designer('Glob', input).reason ?? '', /would show names under .*(docs\/superpowers|\.git).*task file/, JSON.stringify(input));
  }
  for (const input of [{pattern: 'src/*.js'}, {pattern: 'src/**/*'}, {pattern: '**/*.js', path: path.join(e.repo, 'src')}, {pattern: '*', path: 'design'}, {pattern: 'src/a.js'}]) {
    assert.deepEqual(e.designer('Glob', input), {action: 'pass'}, JSON.stringify(input));
  }
  for (const input of [{pattern: '*', path: e.run.dir}, {pattern: '*.md', path: path.join(e.repo, 'docs/superpowers/specs')}, {pattern: 'docs/superpowers/specs/*'}, {pattern: '../**/*.md'}, {pattern: '.git/**'}, {pattern: '*', path: os.homedir()}, {pattern: canon(e.spec)}]) assert.ok(denied(e.designer('Glob', input)), JSON.stringify(input));
});
test('a listing from the folder that holds a single excluded file is refused too', () => {
  const e = setup(); e.spawned('alternative-1');
  const over = {...e.run, excluded: [...e.run.excluded, canon(e.elsewhere)]};
  assert.ok(denied(e.designer('Glob', {pattern: 'design/**'}, over)));
  assert.deepEqual(e.designer('Glob', {pattern: 'src/**'}, over), {action: 'pass'});
});
test('a repo that lives under .claude/worktrees is still readable to its own check', () => {
  const e = setup(path.join(tmp(), '.claude', 'worktrees', 'feature')); e.spawned('alternative-1');
  assert.deepEqual(e.designer('Read', {file_path: e.source}), {action: 'pass'});
  assert.ok(denied(e.designer('Read', {file_path: e.spec})));
});
test('a tool these agents should not have is denied, and so is a crash', () => {
  const e = setup(); e.spawned('alternative-1');
  assert.ok(denied(e.designer('Bash', {command: 'cat x'})));
  assert.ok(denied(e.designer('Edit', {file_path: e.source})));
  assert.match(e.designer('Read', null).reason, /guard failed/);
});
test('the path rules alone, as the live leak check uses them', () => {
  const e = setup();
  assert.equal(pathVerdict(e.run, e.root, 'Read', {file_path: e.source}, e.repo), null);
  assert.ok(pathVerdict(e.run, e.root, 'Read', {file_path: e.spec}, e.repo));
  assert.ok(pathVerdict(e.run, e.root, 'Grep', {pattern: 'x'}, e.repo));
  assert.equal(pathVerdict(e.run, e.root, 'Grep', {pattern: 'x', path: 'src'}, e.repo), null);
  assert.ok(pathVerdict(e.run, e.root, 'Glob', {pattern: 'docs/superpowers/**'}, e.repo));
});
test('the hook: deny and allow shapes, silence for others, a stamp and a denial line', () => {
  const e = setup();
  const hook = input => spawnSync(process.execPath, [guardPath], {input: JSON.stringify(input), encoding: 'utf8', env: {...process.env, CLEAN_ROOM_RUNS: e.root}});
  const out = r => JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(hook({tool_name: 'Agent', tool_input: {subagent_type: 'clean-room:blind-designer', prompt: promptFor(e.run, first)}, cwd: e.repo}).stdout, '');
  assert.ok(hasStamp(e.run, 'alternative-1.spawn'));
  const allowed = out(hook({agent_type: 'clean-room:blind-designer', tool_name: 'Read', tool_input: {file_path: e.inRun('task-alternative-1.md')}, cwd: e.repo}));
  assert.equal(allowed.hookEventName, 'PreToolUse'); assert.equal(allowed.permissionDecision, 'allow'); assert.ok(hasStamp(e.run, 'alternative-1.read'));
  const no = out(hook({agent_type: 'clean-room:blind-designer', tool_name: 'Read', tool_input: {file_path: e.spec}, cwd: e.repo}));
  assert.equal(no.permissionDecision, 'deny'); assert.match(no.permissionDecisionReason, /^clean-room guard: /);
  assert.match(denials(e.run)[0], /\tclean-room:blind-designer\tRead\t.*widget-design\.md$/);
  const again = out(hook({tool_name: 'Agent', tool_input: {subagent_type: 'clean-room:blind-designer', prompt: promptFor(e.run, first)}, cwd: e.repo}));
  assert.equal(again.permissionDecision, 'deny'); assert.match(denials(e.run)[1], /\tsession\tAgent\tYour task file is /);
  assert.equal(hook({tool_name: 'Read', tool_input: {file_path: e.spec}, cwd: e.repo}).stdout, '');
  assert.equal(hook({agent_type: 'clean-room:blind-designer', tool_name: 'Read', tool_input: {file_path: e.source}, cwd: e.repo}).stdout, '');
  assert.equal(spawnSync(process.execPath, [guardPath], {input: 'not json', encoding: 'utf8'}).stdout, '');
});
test('the hook finds no check when it looks in a different runs folder, and denies', () => {
  const e = setup();
  const r = spawnSync(process.execPath, [guardPath], {input: JSON.stringify({agent_type: 'clean-room:judge', tool_name: 'Read', tool_input: {file_path: e.source}, cwd: e.repo}), encoding: 'utf8', env: {...process.env, CLEAN_ROOM_RUNS: path.join(tmp(), 'elsewhere')}});
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason, /no open check found under .*elsewhere/);
});
test('the hook fails closed when its own code cannot load', () => {
  const e = setup();
  const lone = path.join(tmp(), 'guard.mjs'); fs.copyFileSync(guardPath, lone);        // no decide.mjs beside it
  const r = spawnSync(process.execPath, [lone], {input: JSON.stringify({agent_type: 'clean-room:judge', tool_name: 'Read', tool_input: {file_path: 'x'}, cwd: e.repo}), encoding: 'utf8'});
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny'); assert.match(r.stdout, /guard failed/);
  const other = spawnSync(process.execPath, [lone], {input: JSON.stringify({tool_name: 'Read', tool_input: {file_path: 'x'}, cwd: e.repo}), encoding: 'utf8'});
  assert.equal(other.stdout, '');
});
test('two hooks that both decided to let a spawn through: only the one that takes the stamp does', () => {
  const e = setup();
  const prompt = promptFor(e.run, first);
  const a = e.spawn('clean-room:blind-designer', prompt); const b = e.spawn('clean-room:blind-designer', prompt);
  assert.equal(a.action, 'pass'); assert.equal(b.action, 'pass');                 // neither has written its stamp yet
  assert.equal(settle(a, e.run, stamp).action, 'pass');
  assert.match(settle(b, e.run, stamp).reason, /already been spawned/);
  const read = e.designer('Read', {file_path: e.inRun('task-alternative-1.md')});  // an agent may read its task file twice
  assert.equal(settle(read, e.run, stamp).action, 'allow'); assert.equal(settle(read, e.run, stamp).action, 'allow');
  assert.deepEqual(settle({action: 'pass'}, e.run, stamp), {action: 'pass'});
});
test('a denial line keeps its four fields whatever the path holds', () => {
  const e = setup(); e.spawned('alternative-1');
  const input = {agent_type: 'clean-room:blind-designer', tool_name: 'Read', tool_input: {file_path: 'a\tb\u001b[31m\nc'}, cwd: e.repo};
  const r = spawnSync(process.execPath, [guardPath], {input: JSON.stringify(input), encoding: 'utf8', env: {...process.env, CLEAN_ROOM_RUNS: e.root}});
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const line = denials(e.run).at(-1);
  assert.equal(line.split('\t').length, 4); assert.doesNotMatch(line, /\u001b/);
});
test('superpowers\' working folder is out of bounds for reading and searching', () => {
  const e = setup(); e.spawned('alternative-1');
  const brief = path.join(e.repo, '.superpowers/sdd/plan/task-1-brief.md'); fs.mkdirSync(path.dirname(brief), {recursive: true}); fs.writeFileSync(brief, 'plan text');
  assert.ok(denied(e.designer('Read', {file_path: brief})));
  assert.ok(denied(e.designer('Grep', {pattern: 'x', path: path.join(e.repo, '.superpowers')})));
  assert.ok(denied(e.designer('Glob', {pattern: '.superpowers/**'})));
});
test('a spawn that sets anything but the prompt is refused, and the field is named', () => {
  const e = setup();
  const prompt = promptFor(e.run, first);
  for (const extra of [{model: 'haiku'}, {isolation: 'worktree'}, {effort: 'low'}, {name: 'helper'}]) {
    assert.match(e.spawn('clean-room:blind-designer', prompt, extra).reason, new RegExp(Object.keys(extra)[0]));
  }
  assert.equal(e.spawn('clean-room:blind-designer', prompt, {description: 'step', run_in_background: false, model: undefined}).action, 'pass');
});
test('a listing is judged from the last folder spelled in plain characters, so a negated or absolute pattern reaches no further', () => {
  const e = setup(); e.spawned('alternative-1');
  const src = path.join(e.repo, 'src');
  for (const input of [{pattern: '!src/**'}, {pattern: '@(src)/**'}, {pattern: '+(src)/**'}, {pattern: 'src,docs/**'}]) {
    assert.match(e.designer('Glob', input).reason ?? '', /would show names under/, JSON.stringify(input));
  }
  // The Glob tool lets an absolute pattern override the folder it was given.
  for (const input of [{pattern: canon(path.join(e.repo, 'docs')) + '/**', path: src}, {pattern: '/**', path: src}, {pattern: '//server/share/**', path: src}, {pattern: 'D:x/**', path: src}, {pattern: '~/**'}]) {
    assert.ok(denied(e.designer('Glob', input)), JSON.stringify(input));
  }
  for (const input of [{pattern: '!x', path: src}, {pattern: 'src/!x/**'}, {pattern: 'src/**/*.js'}, {pattern: 'design/notes/*'}, {pattern: canon(src) + '/**'}]) {
    assert.deepEqual(e.designer('Glob', input), {action: 'pass'}, JSON.stringify(input));
  }
  // Off Windows a backslash escapes the next character and is not a separator.
  if (process.platform !== 'win32') assert.ok(denied(e.designer('Glob', {pattern: 'src\\/../docs/**'})));
});
test('a search or a listing is refused above an out-of-bounds folder that init never listed', () => {
  const e = setup(); e.spawned('alternative-1');
  // init does not walk node_modules, and a folder can be made after init.
  const copy = path.join(e.repo, 'node_modules/pkg/docs/superpowers/specs');
  fs.mkdirSync(copy, {recursive: true}); fs.writeFileSync(path.join(copy, 'copy.md'), 'x');
  fs.mkdirSync(path.join(e.repo, 'tools/deep/.superpowers'), {recursive: true});
  fs.mkdirSync(path.join(e.repo, 'tools/ok'), {recursive: true});
  assert.ok(denied(e.designer('Read', {file_path: path.join(copy, 'copy.md')})));
  for (const p of ['node_modules', 'node_modules/pkg', 'tools', 'tools/deep']) {
    assert.match(e.designer('Grep', {pattern: 'x', path: path.join(e.repo, p)}).reason ?? '', /would cover .*superpowers/, p);
    assert.match(e.designer('Glob', {pattern: '**', path: path.join(e.repo, p)}).reason ?? '', /would show names under .*superpowers/, p);
  }
  assert.deepEqual(e.designer('Grep', {pattern: 'x', path: path.join(e.repo, 'tools/ok')}), {action: 'pass'});
  assert.deepEqual(e.designer('Grep', {pattern: 'x', path: path.join(e.repo, 'src/widgets.js')}), {action: 'pass'});
});
test('a spawn that never started may be made once more, but not at once and not a third time', () => {
  const e = setup();
  const prompt = promptFor(e.run, first);
  const decideSpawn = () => e.spawn('clean-room:blind-designer', prompt);
  const old = name => { const t = new Date(Date.now() - 60_000); fs.utimesSync(e.inRun(`stamps/${name}`), t, t); };
  assert.deepEqual(settle(decideSpawn(), e.run, stamp), {action: 'pass', stamp: 'alternative-1.spawn'});
  // Two spawns sent in one message arrive together, and the second must not start a second agent.
  assert.match(decideSpawn().reason, /has not read its task.*spawn it again in \d+ seconds/);
  old('alternative-1.spawn');
  const a = decideSpawn(); const b = decideSpawn();
  assert.deepEqual(a, {action: 'pass', stamp: 'alternative-1.spawn-2'}); assert.deepEqual(b, a);
  assert.equal(settle(a, e.run, stamp).action, 'pass');
  assert.match(settle(b, e.run, stamp).reason, /already been spawned/);
  old('alternative-1.spawn-2');
  assert.match(decideSpawn().reason, /already been spawned twice/);
});
test('an agent that read its task is not spawned again, however long ago', () => {
  const e = setup();
  stamp(e.run, 'alternative-1.spawn'); stamp(e.run, 'alternative-1.read');
  const t = new Date(Date.now() - 600_000); fs.utimesSync(e.inRun('stamps/alternative-1.spawn'), t, t);
  assert.match(e.spawn('clean-room:blind-designer', promptFor(e.run, first)).reason, /has already been spawned; run next/);
});
test('a task belongs to the agent that first read it, so an earlier designer cannot take a later turn', () => {
  const e = setup(); e.spawned('alternative-1');
  const as = (agent_id, tool, input) => settle(decide({agent_type: 'clean-room:blind-designer', agent_id, tool_name: tool, tool_input: input, cwd: e.repo}, e.run, e.root), e.run, stamp, own);
  assert.equal(as('one', 'Read', {file_path: e.inRun('task-alternative-1.md')}).action, 'allow');
  assert.equal(as('one', 'Read', {file_path: e.inRun('task-alternative-1.md')}).action, 'allow');
  assert.match(as('stray', 'Read', {file_path: e.inRun('brief.md')}).reason, /belongs to another agent/);
  assert.match(as('stray', 'Read', {file_path: e.inRun('task-alternative-1.md')}).reason, /belongs to another agent/);
  assert.equal(as('one', 'Write', {file_path: e.inRun('alternative-1.md'), content: alt(1)}).action, 'allow');
  fs.writeFileSync(e.inRun('alternative-1.md'), alt(1));
  nextStep(e.run); e.spawned('alternative-2');
  const src = path.join(e.repo, 'src');
  for (const [tool, input] of [['Read', {file_path: e.inRun('task-alternative-2.md')}], ['Read', {file_path: e.inRun('taken.md')}], ['Write', {file_path: e.inRun('alternative-2.md'), content: 'x'}], ['Grep', {pattern: 'x', path: src}]]) {
    assert.match(as('one', tool, input).reason ?? '', /your own task is finished/, tool);
  }
  assert.equal(as('two', 'Read', {file_path: e.inRun('task-alternative-2.md')}).action, 'allow');
  assert.equal(as('two', 'Write', {file_path: e.inRun('alternative-2.md'), content: alt(2)}).action, 'allow');
  // A session that sends no agent id is held by the agent type alone.
  assert.equal(as(undefined, 'Read', {file_path: e.inRun('taken.md')}).action, 'allow');
  assert.equal(as('', 'Read', {file_path: e.inRun('taken.md')}).action, 'allow');
});
test('two agents that read one task together: only the first to be recorded holds it', () => {
  const e = setup(); e.spawned('alternative-1');
  const read = agent_id => decide({agent_type: 'clean-room:blind-designer', agent_id, tool_name: 'Read', tool_input: {file_path: e.inRun('task-alternative-1.md')}, cwd: e.repo}, e.run, e.root);
  const a = read('one'); const b = read('two');
  assert.equal(a.action, 'allow'); assert.equal(b.action, 'allow');
  assert.equal(settle(a, e.run, stamp, own).action, 'allow');
  assert.match(settle(b, e.run, stamp, own).reason, /belongs to another agent/);
});
test('a path with an accented letter is judged whole however the hook input arrives in pieces', async () => {
  const e = setup(); e.spawned('alternative-1');
  const file = path.join(e.repo, 'docs/superpowers/specs/résumé.md');
  const bytes = Buffer.from(JSON.stringify({agent_type: 'clean-room:blind-designer', tool_name: 'Read', tool_input: {file_path: file}, cwd: e.repo}));
  const cut = bytes.indexOf(Buffer.from('é')) + 1;                                  // between the two bytes of the letter
  const out = await new Promise(res => {
    const child = spawn(process.execPath, [guardPath], {env: {...process.env, CLEAN_ROOM_RUNS: e.root}, stdio: ['pipe', 'pipe', 'inherit']});
    let text = ''; child.stdout.on('data', d => { text += d; }); child.on('close', () => res(text));
    child.stdin.write(bytes.subarray(0, cut));
    setTimeout(() => child.stdin.end(bytes.subarray(cut)), 700);
  });
  const reason = JSON.parse(out).hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /résumé\.md is out of bounds/); assert.doesNotMatch(reason, /�/);
});
test('a path or a pattern padded with space, or starting with ~, is refused: the tools trim and expand it before they open it', () => {
  const e = setup(); e.spawned('alternative-1');
  const src = path.join(e.repo, 'src');
  for (const file_path of [' ' + e.spec, e.spec + ' ', '\u00a0' + e.spec, '\u2003' + e.spec, ' ' + path.join(e.repo, '.git/HEAD'), '~/notes/x.md', '~']) {
    assert.match(e.designer('Read', {file_path}).reason ?? '', /space|~/, JSON.stringify(file_path));
  }
  for (const tool of ['Grep', 'Glob']) {
    for (const p of [' ' + path.join(e.repo, 'docs/superpowers'), ' ' + src, src + '\u00a0', '~/x']) assert.match(e.designer(tool, {pattern: 'x', path: p}).reason ?? '', /space|~/, `${tool} ${JSON.stringify(p)}`);
  }
  for (const pattern of [' ' + canon(path.join(e.repo, 'docs')) + '/**', '~/**', '**/*.js ', '\u00a0src/**']) {
    assert.match(e.designer('Glob', {pattern, path: src}).reason ?? '', /space|~/, JSON.stringify(pattern));
  }
  // A space or a ~ inside a path is an ordinary character, and so is a space at either end of what a search looks for.
  assert.deepEqual(e.designer('Read', {file_path: path.join(e.repo, 'src/my file~1.js')}), {action: 'pass'});
  assert.deepEqual(e.designer('Grep', {pattern: ' export ', path: src}), {action: 'pass'});
});
test('a Git Bash spelling of a drive path is refused: the tools open the drive path for it, and the path rules cannot tell which', {skip: process.platform !== 'win32'}, () => {
  const e = setup(); e.spawned('alternative-1');
  const posix = p => canon(p).replace(/^([A-Za-z]):/, (_, d) => '/' + d.toLowerCase());
  for (const p of [e.spec, path.join(e.repo, 'src/widgets.js'), path.join(e.repo, '.git/HEAD')]) assert.equal(e.designer('Read', {file_path: posix(p)}).action, 'deny', p);
  for (const tool of ['Grep', 'Glob']) {
    for (const p of [path.join(e.repo, 'docs/superpowers'), e.repo, path.join(e.repo, 'src')]) assert.equal(e.designer(tool, {pattern: '*', path: posix(p)}).action, 'deny', `${tool} ${p}`);
  }
  assert.equal(e.designer('Glob', {pattern: posix(path.join(e.repo, 'docs')) + '/**', path: path.join(e.repo, 'src')}).action, 'deny');
});
test('a refusal does not name a source file kept outside specs and plans: its name can give the original away', () => {
  const e = setup(); e.spawned('alternative-1');
  const notes = path.join(e.repo, 'design/notes'); fs.mkdirSync(notes, {recursive: true});
  fs.writeFileSync(path.join(notes, 'queue-based-export.md'), 'q\n'); fs.writeFileSync(path.join(notes, 'other.md'), 'o\n');
  addSources(e.run, [path.join(notes, 'queue-based-export.md')]);
  for (const [tool, input] of [['Grep', {pattern: 'x', path: notes}], ['Grep', {pattern: 'x', path: path.join(e.repo, 'design')}], ['Glob', {pattern: '*', path: notes}], ['Glob', {pattern: 'design/**', path: e.repo}]]) {
    const d = e.designer(tool, input);
    assert.equal(d.action, 'deny', tool); assert.doesNotMatch(d.reason, /queue-based/, d.reason); assert.match(d.reason, /one file in .*design\/notes/, d.reason);
  }
  assert.equal(e.designer('Read', {file_path: path.join(notes, 'queue-based-export.md')}).action, 'deny');
  assert.deepEqual(e.designer('Read', {file_path: path.join(notes, 'other.md')}), {action: 'pass'});
});
