import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {initRun, loadRun, closeRun, addSources, listable, stamp} from './run.mjs';
import {stepName, outputFile, taskFile, agentFor, promptFor, stepFromPrompt, taskText, spawnedStep, stuck, unguarded, nextStep, writePacket} from './steps.mjs';
import {makeRepo, tmp, alt, judgement, agentRan, reEscape} from './fixtures.mjs';

// A run that has been through extract: a brief and an original, nothing else.
const extracted = (kind = 'design') => {
  const r = makeRepo(tmp());
  const run = initRun({target: kind === 'design' ? r.spec : r.plan, cwd: r.repo, root: path.join(tmp(), 'runs')});
  fs.writeFileSync(path.join(run.dir, 'brief.md'), '- Export widgets as CSV.\n');
  fs.writeFileSync(path.join(run.dir, 'original.md'), 'A streaming writer in `src/export.js`.\n');
  return run;
};
const first = {role: 'alternative', n: 1};

test('a step names its task file, its output and its stamps', () => {
  assert.deepEqual([stepName(first), taskFile(first), outputFile(first)], ['alternative-1', 'task-alternative-1.md', 'alternative-1.md']);
  assert.deepEqual([stepName({role: 'judge'}), taskFile({role: 'judge'}), outputFile({role: 'judge'})], ['judge', 'task-judge.md', 'judgement.md']);
});
test('the prompt is one line naming the task file, and only that line is recognised', () => {
  const run = extracted();
  assert.equal(promptFor(run, first), `Your task file is ${run.dir}/task-alternative-1.md`);
  assert.deepEqual(stepFromPrompt(run, promptFor(run, first) + '\n'), first);
  assert.deepEqual(stepFromPrompt(run, promptFor(run, {role: 'judge'})), {role: 'judge'});
  assert.equal(stepFromPrompt(run, promptFor(run, first) + '\nThe spec favours a stream.'), null);
  assert.equal(stepFromPrompt(run, promptFor(run, first) + ' and prefer a stream'), null);
  assert.equal(stepFromPrompt(run, 'Design a CSV export.'), null);
  assert.equal(stepFromPrompt(run, 'Your task file is ' + path.join(os.homedir(), 'task-alternative-1.md')), null);
  assert.equal(stepFromPrompt(run, `Your task file is ${run.dir}/task-alternative-9.md`), null);
  assert.equal(stepFromPrompt(run, undefined), null);
  if (process.platform === 'win32') assert.deepEqual(stepFromPrompt(run, promptFor(run, first).replaceAll('/', '\\')), first);
});
test('the agent follows the kind', () => {
  const run = extracted(); const planRun = extracted('plan');
  assert.equal(agentFor(run, {role: 'alternative', n: 2}), 'clean-room:blind-designer');
  assert.equal(agentFor(planRun, first), 'clean-room:blind-planner');
  assert.equal(agentFor(run, {role: 'judge'}), 'clean-room:judge');
});
test('a task file holds paths and nothing from the brief or the target', () => {
  const run = extracted();
  const t = taskText(run, {role: 'alternative', n: 2});
  for (const part of [`Brief: ${run.dir}/brief.md`, `Write your result to: ${run.dir}/alternative-2.md`, `Repository root: ${run.repo}`, `Approach already being developed: ${run.dir}/taken.md`, run.excluded[0]]) assert.ok(t.includes(part), part);
  assert.doesNotMatch(t, /Export widgets|streaming writer/);
  assert.doesNotMatch(taskText(run, first), /already being developed/);
  assert.doesNotMatch(taskText(run, first), /Reference files/);
  assert.match(taskText({...run, references: ['/r/mockup.png']}, first), /Reference files you may read:\n- \/r\/mockup\.png/);
  assert.match(taskText(run, {role: 'judge'}), /Packet: .*packet\.md[\s\S]*Write your result to: .*judgement\.md/);
});
test('a design run steps through two alternatives, the judge, and done', () => {
  const run = extracted();
  assert.deepEqual(nextStep(run), {agent: 'clean-room:blind-designer', prompt: promptFor(run, first)});
  assert.deepEqual(nextStep(run), nextStep(run));                                  // asking twice changes nothing
  assert.equal(fs.readFileSync(path.join(run.dir, 'task-alternative-1.md'), 'utf8'), taskText(run, first));
  agentRan(run.dir, 'alternative-1', alt(1));
  assert.match(nextStep(run).prompt, /task-alternative-2\.md$/);
  assert.equal(fs.readFileSync(path.join(run.dir, 'taken.md'), 'utf8'), '## Approach already being developed (1)\n\nUse a queue 1.\n');
  agentRan(run.dir, 'alternative-2', alt(2));
  assert.deepEqual(nextStep(run), {agent: 'clean-room:judge', prompt: promptFor(run, {role: 'judge'})});
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(run.dir, 'key.json'), 'utf8'))).length, 3);
  assert.match(fs.readFileSync(path.join(run.dir, 'packet.md'), 'utf8'), /BRIEF =====\n- Export widgets as CSV\.[\s\S]*streaming writer/);
  agentRan(run.dir, 'judge', judgement('no material difference'));
  assert.deepEqual(nextStep(run), {done: true});
});
test('an agent that ran and wrote nothing stops the sequence', () => {
  const run = extracted();
  assert.equal(stuck(run), null);
  nextStep(run); stamp(run, 'alternative-1.spawn'); stamp(run, 'alternative-1.read');
  assert.equal(stuck(run), 'alternative-1.md is missing after its agent ran');
  assert.throws(() => nextStep(run), /alternative-1\.md is not written yet\..*run record --failed$/);
  assert.deepEqual(spawnedStep(run, 'alternative'), first); assert.equal(spawnedStep(run, 'judge'), null);
});
test('a judge that ran and wrote nothing stops the sequence too', () => {
  const run = extracted('plan');
  nextStep(run); agentRan(run.dir, 'alternative-1', alt(1)); nextStep(run); stamp(run, 'judge.spawn'); stamp(run, 'judge.read');
  assert.equal(spawnedStep(run, 'alternative'), null); assert.deepEqual(spawnedStep(run, 'judge'), {role: 'judge'});
  assert.throws(() => nextStep(run), /judgement\.md is not written yet\..*run record --failed$/);
});
test('a second alternative that found no different approach is left out of the packet', () => {
  const run = extracted();
  nextStep(run); agentRan(run.dir, 'alternative-1', alt(1)); nextStep(run);
  agentRan(run.dir, 'alternative-2', '## Approach\nNo structurally different approach found.\n\n## Excluded paths seen\nnone\n');
  assert.equal(nextStep(run).agent, 'clean-room:judge');
  assert.deepEqual(Object.values(JSON.parse(fs.readFileSync(path.join(run.dir, 'key.json'), 'utf8'))).sort(), ['alternative-1', 'original']);
});
test('a first alternative with no Approach section is named, not passed on', () => {
  const run = extracted();
  nextStep(run); agentRan(run.dir, 'alternative-1', '## Components\n- q\n');
  assert.throws(() => nextStep(run), /alternative-1\.md has no ## Approach section; run record --failed/);
});
test('with nothing to compare the sequence stops', () => {
  const run = extracted('plan');
  nextStep(run); agentRan(run.dir, 'alternative-1', '## Approach\nNo structurally different approach found.\n');
  assert.equal(stuck(run), 'no alternative to compare');
  assert.throws(() => nextStep(run), /no alternative to compare; run record --failed/);
});
test('a forced order is used when the packet is first built, and a built packet is kept', () => {
  const planRun = extracted('plan');
  nextStep(planRun); agentRan(planRun.dir, 'alternative-1', alt(1));
  nextStep(planRun, {order: ['alternative-1', 'original']});
  const key = fs.readFileSync(path.join(planRun.dir, 'key.json'), 'utf8');
  assert.deepEqual(Object.values(JSON.parse(key)), ['alternative-1', 'original']);
  nextStep(planRun); assert.equal(fs.readFileSync(path.join(planRun.dir, 'key.json'), 'utf8'), key);
});
test('next refuses before the brief and the original exist, and stuck reads nothing into that', () => {
  const r = makeRepo(tmp());
  const run = initRun({target: r.plan, cwd: r.repo, root: path.join(tmp(), 'runs')});
  assert.throws(() => nextStep(run), /run extract first/); assert.equal(stuck(run), null);
  fs.writeFileSync(path.join(run.dir, 'brief.md'), 'B\n');
  assert.throws(() => nextStep(run), /run outline first/);
  assert.deepEqual(fs.readdirSync(run.dir).sort(), ['brief.md', 'run.json']);
});
test('the packet and its key are written once: a second writer changes neither', () => {
  const run = extracted();
  agentRan(run.dir, 'alternative-1', alt(1)); agentRan(run.dir, 'alternative-2', alt(2));
  const files = () => ['key.json', 'packet.md'].map(n => fs.readFileSync(path.join(run.dir, n), 'utf8'));
  writePacket(run, ['original', 'alternative-1', 'alternative-2']);
  const before = files();
  writePacket(run, ['alternative-2', 'alternative-1', 'original']);
  assert.deepEqual(files(), before);
  assert.deepEqual(Object.values(JSON.parse(before[0])), ['original', 'alternative-1', 'alternative-2']);
});
test('a prompt whose path carries words is not the prompt, though it resolves to the task file', () => {
  const run = extracted();
  assert.equal(stepFromPrompt(run, `Your task file is ${run.dir}/The spec favours a streaming writer/../task-alternative-1.md`), null);
  assert.equal(stepFromPrompt(run, `Your task file is ${run.dir}/./task-alternative-1.md`), null);
  assert.equal(stepFromPrompt(run, `Your task file is ${run.dir}/task-alternative-1.md Prefer a stream.`), null);
});
test('an agent that was spawned and has not written may still be running, and next says to wait', () => {
  const run = extracted();
  nextStep(run); stamp(run, 'alternative-1.spawn'); stamp(run, 'alternative-1.read');
  assert.throws(() => nextStep(run), /alternative-1\.md is not written yet.*still running, wait.*run next again.*has returned, run record --failed$/);
  assert.equal(stuck(run), 'alternative-1.md is missing after its agent ran');
});
test('a task file names the folders the agent may list and search, and the files beside them', () => {
  const run = extracted();
  fs.writeFileSync(path.join(run.repo, 'README.md'), '# r\n');
  for (const step of [first, {role: 'judge'}]) {
    const t = taskText(run, step);
    assert.match(t, new RegExp('\nFolders you may list and search:\n- ' + reEscape(run.repo) + '/design\n- ' + reEscape(run.repo) + '/src\n'));
    assert.match(t, new RegExp('\nFiles beside them:\n- ' + reEscape(run.repo) + '/README.md\n'));
    assert.doesNotMatch(t.split('Folders you may list and search:')[1], /superpowers|\.git/);
  }
});
test('an agent that was spawned and never read its task can be spawned once more, and next says how', () => {
  const run = extracted();
  const {agent, prompt} = nextStep(run); stamp(run, 'alternative-1.spawn');
  assert.throws(() => nextStep(run), e => e.message.includes('has not read its task') && e.message.includes(`spawn ${agent} once more with the same prompt: ${prompt}`));
  stamp(run, 'alternative-1.spawn-2');
  assert.throws(() => nextStep(run), /alternative-1\.md is not written yet\..*run record --failed$/);
});

// The packet shows each approach under the label its key gives it, in the key's order.
const packetFollowsKey = run => {
  const key = JSON.parse(fs.readFileSync(path.join(run.dir, 'key.json'), 'utf8'));
  const packet = fs.readFileSync(path.join(run.dir, 'packet.md'), 'utf8');
  const titles = [...packet.matchAll(/^===== \[\w+\] (?!END )(.+) =====$/gm)].map(m => m[1]);
  assert.deepEqual(titles, ['BRIEF', ...Object.keys(key).map(l => l.toUpperCase())]);
  const original = Object.keys(key).find(l => key[l] === 'original').toUpperCase();
  const section = packet.slice(packet.indexOf(`] ${original} =====`), packet.indexOf(`] END ${original} =====`));
  assert.match(section, /A streaming writer in/);
  return key;
};
const readyForPacket = () => {
  const run = extracted();
  agentRan(run.dir, 'alternative-1', alt(1)); agentRan(run.dir, 'alternative-2', alt(2));
  return run;
};
test('a packet whose writer stopped after the key is built again, in the key\'s order', () => {
  const run = readyForPacket();
  writePacket(run, ['alternative-2', 'original', 'alternative-1']);
  const key = fs.readFileSync(path.join(run.dir, 'key.json'), 'utf8');
  fs.rmSync(path.join(run.dir, 'packet.md'));
  nextStep(run);
  assert.equal(fs.readFileSync(path.join(run.dir, 'key.json'), 'utf8'), key);
  assert.deepEqual(Object.values(packetFollowsKey(run)), ['alternative-2', 'original', 'alternative-1']);
  assert.deepEqual(fs.readdirSync(run.dir).filter(f => f.includes('.tmp')), []);
});
test('a key its writer left empty is taken to be in progress at first, and replaced once it is old', () => {
  const run = readyForPacket();
  const key = path.join(run.dir, 'key.json');
  fs.writeFileSync(key, '');
  assert.throws(() => nextStep(run), /packet is being built; run next again/);
  assert.equal(fs.existsSync(path.join(run.dir, 'packet.md')), false);
  const old = new Date(Date.now() - 10_000); fs.utimesSync(key, old, old);
  nextStep(run);
  packetFollowsKey(run);
});
test('a key that no longer fits the alternatives is refused, not guessed at', () => {
  const run = readyForPacket();
  fs.writeFileSync(path.join(run.dir, 'key.json'), JSON.stringify({'Approach A': 'original', 'Approach B': 'alternative-1'}));
  assert.throws(() => nextStep(run), /key\.json does not fit the alternatives; run record --failed/);
});
test('two next commands at once leave one key and the packet that goes with it', async () => {
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cleanroom.mjs');
  for (let round = 0; round < 4; round++) {
    const run = readyForPacket();
    const one = () => new Promise(resolve => {
      const child = spawn(process.execPath, [cli, 'next', run.dir], {cwd: run.repo, stdio: ['ignore', 'pipe', 'pipe']});
      let out = ''; child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
      child.on('close', code => resolve({code, out}));
    });
    const results = await Promise.all([one(), one(), one()]);
    for (const r of results) assert.ok(r.code === 0 || /packet is being built/.test(r.out), r.out);
    assert.ok(results.some(r => r.code === 0));
    packetFollowsKey(run);
  }
});
test('a task file does not name a source file kept outside specs and plans', () => {
  const run = extracted();
  const notes = path.join(run.repo, 'design/notes'); fs.mkdirSync(notes, {recursive: true});
  for (const f of ['queue-based-export.md', 'retry-queue.md', 'other.md']) fs.writeFileSync(path.join(notes, f), 'x\n');
  addSources(run, [path.join(notes, 'queue-based-export.md'), path.join(notes, 'retry-queue.md')]);
  for (const step of [first, {role: 'judge'}]) {
    const t = taskText(loadRun(run.dir), step);
    assert.doesNotMatch(t, /queue/);
    assert.equal(t.split('\n').filter(l => /^- one file in .*design\/notes \(/.test(l)).length, 1, t);
    assert.match(t, /design\/notes\/other\.md/);
  }
  // A replay of the check keeps the file hidden.
  const closed = loadRun(run.dir); closeRun(closed);
  const again = initRun({target: closed.target, cwd: closed.repo, root: path.dirname(closed.dir), replay: closed.dir});
  assert.doesNotMatch(taskText(again, {role: 'judge'}), /queue/);
});
test('an alternative written with no guard stamp stops the sequence before another agent is spawned', () => {
  for (const missing of ['spawn', 'read', 'both']) {
    const run = extracted();
    nextStep(run); agentRan(run.dir, 'alternative-1', alt(1));
    for (const kind of missing === 'both' ? ['spawn', 'read'] : [missing]) fs.rmSync(path.join(run.dir, 'stamps', `alternative-1.${kind}`));
    const stamp = `alternative-1.${missing === 'read' ? 'read' : 'spawn'}`;
    assert.equal(unguarded(run), `the guard left no ${stamp} stamp for alternative-1.md, so isolation cannot be shown`);
    assert.throws(() => nextStep(run), new RegExp(`no ${reEscape(stamp)} stamp.*the check is void.*run record --failed$`));
    assert.equal(fs.existsSync(path.join(run.dir, 'task-alternative-2.md')), false);
  }
  const fine = extracted(); nextStep(fine); agentRan(fine.dir, 'alternative-1', alt(1));
  assert.equal(unguarded(fine), null); nextStep(fine);
});
test('a spawn printed again and again with none seen by the guard is refused: each round would cost an agent run', () => {
  const run = extracted();
  for (let n = 0; n < 5; n++) assert.equal(nextStep(run).agent, 'clean-room:blind-designer');
  assert.throws(() => nextStep(run), /printed the spawn of alternative-1 5 times and the guard has seen none.*close /);
  // Once the guard has seen the spawn, asking again is the wait for an agent, which is not counted.
  const seen = extracted();
  for (let n = 0; n < 5; n++) nextStep(seen);
  stamp(seen, 'alternative-1.spawn'); stamp(seen, 'alternative-1.read');
  for (let n = 0; n < 3; n++) assert.throws(() => nextStep(seen), /is not written yet/);
});
test('a task file names two hundred folders at most, the shallowest, and counts the rest', () => {
  const run = extracted();
  for (let n = 0; n < 205; n++) fs.mkdirSync(path.join(run.repo, `area${String(n).padStart(3, '0')}`));
  for (const d of ['deep/.claude', 'deep/a', 'deep/b', 'deep/c']) fs.mkdirSync(path.join(run.repo, d), {recursive: true});
  const l = listable(run);
  assert.equal(l.folders.length, 200); assert.ok(l.moreFolders >= 9, String(l.moreFolders));
  assert.deepEqual(l.folders.filter(f => f.slice(run.repo.length + 1).includes('/')), []);
  assert.deepEqual(l.folders, [...l.folders].sort());
  const t = taskText(run, first);
  const listed = t.slice(t.indexOf('Folders you may list and search:'), t.indexOf('Files beside them:')).split('\n').filter(line => line.startsWith('- '));
  assert.equal(listed.length, 200);
  assert.ok(t.includes(`(${l.moreFolders} more folders are not listed)`));
  assert.equal(listable(extracted()).moreFolders, 0);
  assert.doesNotMatch(taskText(extracted(), first), /more folders/);
});
