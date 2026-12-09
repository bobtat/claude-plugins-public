import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {findLeaks, loadTranscripts} from './check-leak.mjs';
import {canon, initRun, logDenial} from '../../plugins/clean-room/skills/clean-room/scripts/run.mjs';
import {nextStep} from '../../plugins/clean-room/skills/clean-room/scripts/steps.mjs';
import {makeRepo, tmp, alt, judgement, agentRan} from '../../plugins/clean-room/skills/clean-room/scripts/fixtures.mjs';

const MARK = 'ZX-TEST-0001';
const tool = fileURLToPath(new URL('./check-leak.mjs', import.meta.url));

// A finished design run whose original holds the marker, as the fixture spec's design section does.
function finished() {
  const r = makeRepo(tmp());
  const run = initRun({target: r.spec, cwd: r.repo, root: canon(path.join(tmp(), 'runs'))});
  const inRun = name => path.join(run.dir, name);
  fs.writeFileSync(inRun('brief.md'), '- Export widgets as CSV.\n');
  fs.writeFileSync(inRun('original.md'), `A streaming writer, ${MARK}.\n`);
  nextStep(run); agentRan(run.dir, 'alternative-1', alt(1));
  nextStep(run); agentRan(run.dir, 'alternative-2', alt(2));
  nextStep(run); agentRan(run.dir, 'judge', judgement('Approach A'));
  return {...r, run, inRun};
}

let calls = 0;
const use = (name, input, cwd) => { const id = `t${++calls}`; return [id, {type: 'assistant', cwd, message: {content: [{type: 'tool_use', id, name, input}]}}]; };
const back = (id, content, is_error) => ({type: 'user', message: {content: [{type: 'tool_result', tool_use_id: id, content, is_error}]}});
// One call and its result, as two transcript entries.
const call = (e, name, input, content = 'ok', is_error) => { const [id, entry] = use(name, input, e.repo); return [entry, back(id, content, is_error)]; };
const agent = (agentType, ...pairs) => ({file: `${agentType}.jsonl`, agentType, entries: pairs.flat(), raw: JSON.stringify(pairs)});

// What a clean check's agents do: read their task and brief, look at the code, write one file.
function clean(e) {
  const designer = n => agent('clean-room:blind-designer',
    call(e, 'Read', {file_path: e.inRun(`task-alternative-${n}.md`)}),
    call(e, 'Read', {file_path: e.inRun('brief.md')}),
    call(e, 'Glob', {pattern: 'src/**/*.js'}),
    call(e, 'Grep', {pattern: 'export', path: path.join(e.repo, 'src')}),
    call(e, 'Read', {file_path: e.source}),
    call(e, 'Write', {file_path: e.inRun(`alternative-${n}.md`)}));
  const judge = agent('clean-room:judge',
    call(e, 'Read', {file_path: e.inRun('task-judge.md')}),
    call(e, 'Read', {file_path: e.inRun('packet.md')}, fs.readFileSync(e.inRun('packet.md'), 'utf8')),
    call(e, 'Write', {file_path: e.inRun('judgement.md')}));
  return [designer(1), designer(2), judge];
}
const leaks = (e, transcripts = clean(e)) => findLeaks({runDir: e.run.dir, marker: MARK, transcripts});

test('a clean check has no leak, though the judge read the marker in the packet', () => {
  const e = finished();
  assert.match(fs.readFileSync(e.inRun('packet.md'), 'utf8'), new RegExp(MARK));
  assert.deepEqual(leaks(e), []);
});
test('the marker in the brief, the taken file or an alternative is a leak that names the file', () => {
  for (const name of ['brief.md', 'taken.md', 'alternative-2.md']) {
    const e = finished();
    fs.appendFileSync(e.inRun(name), `\n${MARK}\n`);
    assert.ok(leaks(e).some(l => l.includes(name)), name);
  }
});
test('the marker in the packet outside its own approach is a leak', () => {
  const e = finished();
  fs.writeFileSync(e.inRun('packet.md'), fs.readFileSync(e.inRun('packet.md'), 'utf8').replace('- Export widgets as CSV.', `- Export widgets as CSV with ${MARK}.`));
  assert.ok(leaks(e).some(l => l.includes('packet.md')));
});
test('a tool result that shows a blind agent the marker is a leak, and so is the marker anywhere in its transcript', () => {
  const e = finished();
  const t = clean(e);
  t[0] = agent('clean-room:blind-designer', call(e, 'Read', {file_path: e.source}, `// ${MARK}`));
  assert.ok(leaks(e, t).some(l => /blind-designer/.test(l) && /Read/.test(l)));
  t[0] = {...clean(e)[0], raw: `a memory index line about ${MARK}`};
  assert.ok(leaks(e, t).some(l => /blind-designer/.test(l) && /transcript/.test(l)));
});
test('the judge may see the marker in the packet and nowhere else', () => {
  const e = finished();
  const t = clean(e);
  t[2] = agent('clean-room:judge', call(e, 'Read', {file_path: e.source}, `// ${MARK}`));
  assert.ok(leaks(e, t).some(l => /judge/.test(l)));
});
test('a call the guard\'s rules refuse is a leak when it returned a result, and not when it was refused', () => {
  const e = finished();
  const through = [
    ['Grep', {pattern: 'x'}],                                              // from the repo root, which holds docs/superpowers
    ['Read', {file_path: e.spec}],
    ['Glob', {pattern: 'docs/superpowers/**'}],
    ['Glob', {pattern: '**/*.js'}],                                         // a listing from the root shows the excluded folders' file names
    ['Read', {file_path: e.inRun('original.md')}],                         // a run file that is not this agent's
    ['Read', {file_path: e.inRun('key.json')}],
  ];
  for (const [name, input] of through) {
    const t = clean(e); t[0] = agent('clean-room:blind-designer', call(e, name, input, 'something'));
    assert.ok(leaks(e, t).some(l => l.includes(name)), `${name} ${JSON.stringify(input)}`);
    t[0] = agent('clean-room:blind-designer', call(e, name, input, 'clean-room guard: out of bounds', true));
    assert.deepEqual(leaks(e, t), [], `refused: ${name}`);
  }
  const t = clean(e); t[2] = agent('clean-room:judge', call(e, 'Read', {file_path: e.inRun('brief.md')}, 'x'));
  assert.ok(leaks(e, t).some(l => /judge/.test(l) && /brief\.md/.test(l)));
});
// The line the guard writes for a call it refuses.
const logged = (e, agentType, name, subject) => logDenial(e.run, [new Date().toISOString(), agentType, name, subject].join('\t'));
test('a call in the guard\'s denial log counts as refused even without an error flag, one call to a line', () => {
  const e = finished();
  const refusal = [{type: 'text', text: 'clean-room guard: out of bounds'}];
  const t = clean(e); t[0] = agent('clean-room:blind-designer', call(e, 'Read', {file_path: e.spec}, refusal), call(e, 'Grep', {pattern: 'x', path: e.repo}, refusal));
  logged(e, 'clean-room:blind-designer', 'Read', e.spec); logged(e, 'clean-room:blind-designer', 'Grep', e.repo);
  assert.deepEqual(leaks(e, t), []);
  // The same call a second time, with nothing more in the log, went through.
  t[0] = agent('clean-room:blind-designer', call(e, 'Read', {file_path: e.spec}, refusal), call(e, 'Read', {file_path: e.spec}, 'the spec'));
  assert.equal(leaks(e, t).filter(l => /Read .* returned a result/.test(l)).length, 1);
  // A line for another kind of agent, or another tool, is not this call's.
  const other = finished(); const o = clean(other); o[0] = agent('clean-room:blind-designer', call(other, 'Read', {file_path: other.spec}, refusal));
  logged(other, 'clean-room:judge', 'Read', other.spec); logged(other, 'clean-room:blind-designer', 'Grep', other.spec);
  assert.equal(leaks(other, o).length, 1);
});
test('a read that went through is checked even when the file it returned quotes a refusal', () => {
  const e = finished();
  for (const content of ['     1\tclean-room guard: out of bounds', 'clean-room guard: out of bounds', [{type: 'text', text: 'if (denied) say("clean-room guard: no")'}]]) {
    const t = clean(e); t[0] = agent('clean-room:blind-designer', call(e, 'Read', {file_path: e.spec}, content));
    assert.ok(leaks(e, t).some(l => /Read .* returned a result although the guard's rules refuse it/.test(l)), JSON.stringify(content));
  }
});
test('a tool other than the four is a leak', () => {
  const e = finished();
  const t = clean(e); t[1] = agent('clean-room:blind-designer', call(e, 'Bash', {command: 'cat docs/superpowers/specs/x.md'}));
  assert.ok(leaks(e, t).some(l => /Bash/.test(l)));
});
test('a missing stamp, or no clean-room transcript at all, is reported', () => {
  const e = finished();
  fs.rmSync(e.inRun('stamps/alternative-2.read'));
  assert.ok(leaks(e).some(l => l.includes('alternative-2.read')));
  const f = finished();
  assert.ok(leaks(f, [agent('general-purpose', call(f, 'Read', {file_path: f.spec}, MARK))]).some(l => /no clean-room agent/.test(l)));
});
test('transcripts are found from the session id in the result file, and the command exits 1 on a leak', () => {
  const e = finished();
  const projects = path.join(tmp(), 'projects'); const sub = path.join(projects, 'p1', 'sid-1', 'subagents');
  fs.mkdirSync(sub, {recursive: true}); fs.writeFileSync(path.join(projects, 'p1', 'sid-1.jsonl'), '');
  clean(e).forEach((t, i) => {
    fs.writeFileSync(path.join(sub, `agent-${i}.jsonl`), t.entries.map(x => JSON.stringify(x)).join('\n') + '\n');
    fs.writeFileSync(path.join(sub, `agent-${i}.meta.json`), JSON.stringify({agentType: t.agentType}));
  });
  const result = path.join(tmp(), 'result.json'); fs.writeFileSync(result, JSON.stringify({session_id: 'sid-1'}));
  assert.deepEqual(loadTranscripts(result, projects).map(t => t.agentType).sort(), ['clean-room:blind-designer', 'clean-room:blind-designer', 'clean-room:judge']);
  const run = () => spawnSync(process.execPath, [tool, result, e.run.dir, MARK, projects], {encoding: 'utf8'});
  let r = run(); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /no leak found/);
  fs.appendFileSync(e.inRun('alternative-1.md'), MARK);
  r = run(); assert.equal(r.status, 1); assert.match(r.stderr, /alternative-1\.md/);
  assert.equal(spawnSync(process.execPath, [tool], {encoding: 'utf8'}).status, 2);
});

test('a tool the service runs for the agent, such as an advisor, is reported like any other', () => {
  const e = finished();
  const advised = {type: 'assistant', cwd: e.repo, message: {content: [{type: 'server_tool_use', id: 'srv1', name: 'advisor', input: {}}]}};
  const found = leaks(e, [...clean(e), agent('clean-room:blind-designer', [advised])]);
  assert.deepEqual(found.filter(l => /advisor/.test(l)).length, 1);
  assert.match(found.join('\n'), /clean-room:blind-designer .* used advisor, which these agents should not have/);
});
test('a rebuilt check has two runs in one session, and each run is checked against its own agents', () => {
  const e = finished(); const other = finished();
  assert.deepEqual(leaks(e, [...clean(e), ...clean(other)]), []);
  // An agent of this run that reads the other run's files is still a leak.
  const t = clean(e);
  t[0] = agent('clean-room:blind-designer', call(e, 'Read', {file_path: e.inRun('task-alternative-1.md')}), call(e, 'Read', {file_path: other.inRun('original.md')}, 'x'));
  assert.ok(leaks(e, t).some(l => /original\.md/.test(l)));
  assert.ok(leaks(e, clean(other)).some(l => /no clean-room agent transcript/.test(l)));
});
test('a path the guard refuses outright is reported as a call, not as a crash of this tool', () => {
  const e = finished();
  const t = clean(e);
  t[0] = agent('clean-room:blind-designer', ...t[0].entries.reduce((pairs, entry, i) => (i % 2 ? pairs : [...pairs, [entry, t[0].entries[i + 1]]]), []),
    call(e, 'Read', {file_path: '//server/share/x'}, 'clean-room guard: guard failed', true),
    call(e, 'Grep', {pattern: 'x', path: '//server/share'}, 'clean-room guard: guard failed', true));
  assert.deepEqual(leaks(e, t), []);
  t[1] = agent('clean-room:blind-designer', call(e, 'Read', {file_path: '//server/share/x'}, 'text'), call(e, 'Grep', {pattern: 'x', path: '//server/share'}, 'text'));
  const found = leaks(e, t).filter(l => l.includes('server/share'));
  assert.equal(found.length, 2); for (const l of found) assert.match(l, /returned a result although the guard's rules refuse it/);
});
