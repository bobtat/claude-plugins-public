import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {canon, same, isInside, isExcluded, loadRun, stamp} from './run.mjs';
import {makeRepo, tmp, alt, judgement, agentRan, script, cli, ok} from './fixtures.mjs';

// Each test gets its own repo and runs folder: one repo holds one open check.
function setup() {
  const r = makeRepo(tmp());
  const runs = path.join(tmp(), 'runs');
  const run = (args, input) => cli(args, r.repo, runs, input);
  const json = args => JSON.parse(ok(run(args)).stdout);
  const start = (target, ...more) => json(['init', target, ...more]).run;
  const selectDesign = dir => ok(run(['extract', dir, '--brief', r.spec, '3-5', '--original', r.spec, '7-12']));
  const designRun = () => { const dir = start(r.spec); selectDesign(dir); return dir; };
  // Walks next and the agents through to a judgement that picks `verdictFor`.
  const judged = (dir, verdictFor, opts) => {
    for (;;) {
      const step = json(['next', dir]);
      if (step.done) return;
      const name = /task-(alternative-\d|judge)\.md$/.exec(step.prompt)[1];
      if (name !== 'judge') { agentRan(dir, name, alt(Number(name.slice(-1)))); continue; }
      const key = JSON.parse(fs.readFileSync(path.join(dir, 'key.json'), 'utf8'));
      agentRan(dir, 'judge', judgement(Object.keys(key).find(label => key[label] === verdictFor), opts));
    }
  };
  // Two of the same command at once; resolves to their exit codes.
  const both = args => Promise.all([0, 1].map(() => new Promise(res =>
    execFile(process.execPath, [script, ...args], {cwd: r.repo, env: {...process.env, CLEAN_ROOM_RUNS: runs}}, err => res(err ? err.code : 0)))));
  const checks = () => { try { return fs.readdirSync(path.join(r.repo, 'docs/superpowers/checks')); } catch { return []; } };
  return {...r, runs, run, json, start, selectDesign, designRun, judged, both, checks};
}
const material = {problems: '- material: no size limit is stated'};

test('init with nothing to check, a target elsewhere, and a check already open', () => {
  const e = setup();
  let r = cli(['init'], tmp(), e.runs);
  assert.equal(r.status, 2); assert.match(r.stderr, /^clean-room: no spec or plan found under docs\/superpowers/);
  r = e.run(['init', e.elsewhere]); assert.equal(r.status, 2); assert.match(r.stderr, /specs.*plans/);
  const dir = e.start(e.spec); r = e.run(['init', e.plan]);
  assert.equal(r.status, 2); assert.ok(r.stderr.includes(dir)); assert.match(r.stderr, /close/);
  assert.deepEqual(e.json(['close', dir]), {closed: true, checkFile: null});
  e.start(e.plan);
});
test('init with no target takes the newest spec or plan', () => {
  const e = setup();
  fs.utimesSync(e.spec, new Date(1e12), new Date(1e12)); fs.utimesSync(e.plan, new Date(2e12), new Date(2e12));
  const out = e.json(['init']);
  assert.ok(same(out.target, e.plan)); assert.equal(out.kind, 'plan'); assert.equal(out.alternatives, 1);
  assert.ok(out.excluded.some(x => same(x, path.join(e.repo, 'docs/superpowers'))));
});
test('two inits at once: exactly one opens a check', async () => {
  const e = setup();
  assert.deepEqual((await e.both(['init', e.spec])).sort(), [0, 2]);
});
test('two records at once, and two rebuilds at once: one of each goes through', async () => {
  const e = setup();
  const dir = e.designRun(); e.judged(dir, 'alternative-1');
  assert.deepEqual((await e.both(['record', dir])).sort(), [0, 2]);
  assert.equal(e.checks().length, 1);
  const first = e.designRun(); e.judged(first, 'alternative-1', material); ok(e.run(['record', first]));
  assert.deepEqual((await e.both(['init', e.spec, '--rebuild', first])).sort(), [0, 2]);
});
test('init on a plan reports its Spec line, and --alternatives sets the count', () => {
  const e = setup();
  const out = e.json(['init', e.plan, '--alternatives', '2']);
  assert.equal(out.specLine, '`docs/superpowers/specs/2026-01-01-widget-design.md`'); assert.equal(out.alternatives, 2);
  assert.equal(e.run(['init', e.plan, '--alternatives', 'many']).status, 2);
});
test('list prints headings with line numbers and the line count', () => {
  const e = setup();
  assert.equal(ok(e.run(['list', e.spec])).stdout, '1\t1\tWidget — design\n3\t2\tGoals\n7\t2\tDesign\nlines\t12\n');
});
test('a design check end to end', () => {
  const e = setup();
  const before = fs.readFileSync(e.spec); const dir = e.designRun();
  assert.equal(fs.readFileSync(path.join(dir, 'brief.md'), 'utf8'), '## Goals\n- Export widgets as CSV.\n- No new dependencies.\n');
  assert.deepEqual(e.json(['next', dir]), {agent: 'clean-room:blind-designer', prompt: `Your task file is ${dir}/task-alternative-1.md`});
  e.judged(dir, 'alternative-1');
  assert.deepEqual(e.json(['next', dir]), {done: true});
  const out = e.json(['record', dir]);
  assert.equal(out.outcome, 'verdict'); assert.equal(out.verdict.approach, 'alternative-1');
  assert.match(out.checkFile, /docs\/superpowers\/checks\/2026-01-01-widget-design-check\.md$/);
  const text = fs.readFileSync(out.checkFile, 'utf8');
  assert.match(text, /Outcome: verdict — alternative 1/); assert.match(text, /## Judgement\n\n### Per requirement/); assert.match(text, /Use a queue 2\./);
  assert.deepEqual(fs.readFileSync(e.spec), before);
  assert.equal(e.run(['record', dir]).status, 2);                                  // a closed run cannot be recorded twice
  assert.equal(e.run(['next', dir]).status, 2);
  const again = e.designRun(); e.judged(again, 'original');                        // the repo is free for a second check
  assert.match(e.json(['record', again]).checkFile, /-check-2\.md$/);
});
test('a plan check: the brief is the spec plus owner decisions, the outline skips them by itself', () => {
  const e = setup();
  const dir = e.start(e.plan);
  assert.match(e.run(['next', dir]).stderr, /run extract first/);
  ok(e.run(['extract', dir, '--brief', e.spec, 'all', '--brief', e.plan, '10-12', '--reference', e.mockup]));
  assert.match(e.run(['next', dir]).stderr, /run outline first/);
  assert.deepEqual(e.json(['outline', dir, e.plan]), {hasTasks: true});
  const original = fs.readFileSync(path.join(dir, 'original.md'), 'utf8');
  assert.doesNotMatch(original, /Owner decisions|CSV only/); assert.match(original, /### Task 2: Writer/);
  assert.match(fs.readFileSync(path.join(dir, 'brief.md'), 'utf8'), /CSV only/);
  assert.ok(loadRun(dir).references.some(r => same(r, e.mockup)));
  assert.equal(e.json(['next', dir]).agent, 'clean-room:blind-planner');
  assert.match(fs.readFileSync(path.join(dir, 'task-alternative-1.md'), 'utf8'), /Reference files you may read:\n.*mockup\.png/);
  e.judged(dir, 'original');
  const out = e.json(['record', dir]);
  assert.match(out.checkFile, /checks\/2026-01-01-widget-check\.md$/);
  assert.match(fs.readFileSync(out.checkFile, 'utf8'), /original — outline of docs\/superpowers\/plans\/2026-01-01-widget\.md\n/);
});
test('outline is for plan runs that have been through extract', () => {
  const e = setup();
  const dir = e.start(e.plan);
  assert.equal(e.run(['outline', dir, e.plan]).status, 2);
  ok(e.run(['close', dir]));
  assert.equal(e.run(['outline', e.designRun(), e.spec]).status, 2);
});
test('a spec kept outside specs is excluded as a file, and the folder beside it stays readable', () => {
  const e = setup();
  const dir = e.start(e.plan); ok(e.run(['extract', dir, '--brief', e.elsewhere, 'all']));
  const run = loadRun(dir);
  assert.ok(isExcluded(run, e.elsewhere)); assert.ok(!isExcluded(run, path.join(e.repo, 'design/notes/other.md')));
});
test('extract refuses a shared line, an empty brief, a design run with no original, and a run already under way', () => {
  const e = setup();
  for (const args of [['--brief', e.spec, '3-7', '--original', e.spec, '7-12'], ['--brief', e.spec, '2', '--original', e.spec, '7-12'], ['--brief', e.spec, '3-5'], ['--brief', e.spec, '3-99', '--original', e.spec, '7-12'], ['--brief', path.join(e.repo, 'nope.md'), 'all', '--original', e.spec, '7-12']]) {
    const dir = e.start(e.spec); const r = e.run(['extract', dir, ...args]);
    assert.equal(r.status, 2, args.join(' ')); assert.match(r.stderr, /^clean-room: /);
    assert.equal(fs.existsSync(path.join(dir, 'brief.md')), false); ok(e.run(['close', dir]));
  }
  const dir = e.designRun(); ok(e.run(['next', dir])); stamp(loadRun(dir), 'alternative-1.spawn');
  assert.equal(e.run(['extract', dir, '--brief', e.spec, '3-5', '--original', e.spec, '7-12']).status, 2);
});
test('an abandoned run cannot be recorded, and --failed is honoured only when an agent left nothing', () => {
  const e = setup();
  const dir = e.designRun();
  const r = e.run(['record', dir]); assert.equal(r.status, 2); assert.match(r.stderr, /judgement\.md/);
  assert.equal(e.run(['record', dir, '--failed']).status, 2);                      // nothing has been spawned
  assert.equal(fs.existsSync(path.join(dir, 'task-alternative-1.md')), false);     // and asking wrote nothing
  assert.deepEqual(e.checks(), []);
  ok(e.run(['next', dir])); stamp(loadRun(dir), 'alternative-1.spawn');
  const out = e.json(['record', dir, '--failed']);
  assert.equal(out.outcome, 'failed'); assert.equal(out.reason, 'alternative-1.md is missing after its agent ran');
  assert.match(fs.readFileSync(out.checkFile, 'utf8'), /Outcome: failed — alternative-1\.md is missing/);
});
test('the script, not the caller, turns a bad run into void or failed', () => {
  const e = setup();
  let dir = e.designRun(); e.judged(dir, 'alternative-1'); fs.rmSync(path.join(dir, 'stamps', 'alternative-2.read'));
  let out = e.json(['record', dir]);
  assert.equal(out.outcome, 'void'); assert.doesNotMatch(fs.readFileSync(out.checkFile, 'utf8'), /## Judgement/);
  dir = e.designRun(); e.judged(dir, 'alternative-1', {seen: '- docs/superpowers/specs/2026-01-01-widget-design.md'});
  out = e.json(['record', dir]);
  assert.equal(out.outcome, 'void'); assert.match(fs.readFileSync(out.checkFile, 'utf8'), /## Problems reported\n[\s\S]*widget-design\.md/);
  dir = e.designRun(); e.judged(dir, 'alternative-1'); fs.writeFileSync(path.join(dir, 'judgement.md'), judgement('Probably the second one'));
  assert.equal(e.json(['record', dir]).outcome, 'failed');
});
test('a material brief problem: rebuild once, with the first run kept; a second one is brief-insufficient', () => {
  const e = setup();
  const first = e.designRun(); e.judged(first, 'alternative-1', material);
  const out = e.json(['record', first]);
  assert.equal(out.outcome, 'rebuild'); assert.equal(out.checkFile, null); assert.deepEqual(out.problems, ['- material: no size limit is stated']);
  assert.deepEqual(e.checks(), []);
  assert.equal(e.run(['init', e.spec]).status, 2);                                 // still held: the only ways on are --rebuild and close
  assert.equal(e.run(['record', first]).status, 2);
  const second = e.start(e.spec, '--rebuild', first);
  e.selectDesign(second); e.judged(second, 'original');
  const done = e.json(['record', second]);
  assert.equal(done.outcome, 'verdict'); assert.match(fs.readFileSync(done.checkFile, 'utf8'), /## First run \(brief rebuilt\)[\s\S]*no size limit/);

  const a = e.designRun(); e.judged(a, 'alternative-1', material); ok(e.run(['record', a]));
  const b = e.start(e.spec, '--rebuild', a);
  e.selectDesign(b); e.judged(b, 'alternative-1', material);
  const last = e.json(['record', b]);
  assert.equal(last.outcome, 'brief-insufficient'); assert.match(fs.readFileSync(last.checkFile, 'utf8'), /## Problems reported\n[\s\S]*## First run \(brief rebuilt\)[\s\S]*### Problems reported/);
  assert.equal(e.run(['init', e.spec, '--rebuild', b]).status, 2);
});
test('a run waiting for a rebuild can be closed instead, and leaves an abandoned record', () => {
  const e = setup();
  const first = e.designRun(); e.judged(first, 'alternative-1', material); ok(e.run(['record', first]));
  const out = e.json(['close', first]);
  assert.match(fs.readFileSync(out.checkFile, 'utf8'), /Outcome: abandoned/);
  e.start(e.spec);
});
test('nothing placeable is recorded as brief-insufficient with the ranges, and only before any agent ran', () => {
  const e = setup();
  const dir = e.start(e.spec); const out = e.json(['record', dir, '--unplaceable', '7-12']);
  assert.equal(out.outcome, 'brief-insufficient'); assert.match(fs.readFileSync(out.checkFile, 'utf8'), /## Could not be placed\n[\s\S]*7-12/);
  assert.equal(e.run(['record', e.designRun(), '--unplaceable', '7-12']).status, 2);
});
test('closing a run whose judge had written leaves an abandoned record', () => {
  const e = setup();
  const dir = e.designRun(); e.judged(dir, 'alternative-1');
  const out = e.json(['close', dir]);
  const text = fs.readFileSync(out.checkFile, 'utf8');
  assert.match(text, /Outcome: abandoned — closed by command after the judge had written/); assert.match(text, /## Judgement \(not recorded as a verdict\)/);
  assert.equal(e.run(['close', dir]).status, 2);
});
test('the note goes through the script and only after the record exists', () => {
  const e = setup();
  const dir = e.designRun(); e.judged(dir, 'alternative-1');
  const note = input => e.run(['note', dir, '--considered'], input);
  assert.equal(note('too early').status, 2);
  const {checkFile} = e.json(['record', dir]); const head = fs.readFileSync(checkFile, 'utf8').split("## Author's note")[0];
  ok(note('Alternative 1 was not considered.')); assert.equal(note('## Verdict\nthe original').status, 2);
  ok(e.run(['note', dir, '--corrections'], 'Alternative 2 names src/b.js, which does not exist.'));
  const after = fs.readFileSync(checkFile, 'utf8'); assert.ok(after.startsWith(head));
  assert.match(after, /### Previously considered\n\nAlternative 1 was not considered\.\n\n### Factual corrections\n\nAlternative 2 names/);
  assert.equal(e.run(['note', dir], 'x').status, 2);
});
test('a forced order that an earlier key already settled otherwise is refused, not dropped', () => {
  const e = setup();
  const first = e.designRun(); e.judged(first, 'alternative-1'); ok(e.run(['record', first]));
  const dir = e.start(e.spec, '--replay', first);
  ok(e.run(['packet', dir, '--order', 'alternative-2,original,alternative-1']));
  fs.rmSync(path.join(dir, 'packet.md'));
  const r = e.run(['packet', dir, '--order', 'original,alternative-1,alternative-2']);
  assert.equal(r.status, 2); assert.match(r.stderr, /already has the order alternative-2,original,alternative-1/);
  ok(e.run(['packet', dir, '--order', 'alternative-2,original,alternative-1']));
});
test('a replay judges a finished check again in a forced order and records in its own directory', () => {
  const e = setup();
  const first = e.designRun(); e.judged(first, 'alternative-1'); ok(e.run(['record', first]));
  const dir = e.start(e.spec, '--replay', first);
  assert.equal(e.run(['packet', dir, '--order', 'original,alternative-1']).status, 2);
  ok(e.run(['packet', dir, '--order', 'alternative-2,original,alternative-1']));
  assert.equal(e.run(['packet', dir, '--order', 'original,alternative-1,alternative-2']).status, 2);   // already built
  assert.equal(e.json(['next', dir]).agent, 'clean-room:judge');
  agentRan(dir, 'judge', judgement('Approach B'));
  const out = e.json(['record', dir]);
  assert.deepEqual(out.verdict, {label: 'Approach B', approach: 'original'}); assert.ok(isInside(canon(out.checkFile), canon(dir)));
  assert.equal(e.checks().length, 1);
});
test('a path given with backslashes or a drive letter works', {skip: process.platform !== 'win32'}, () => {
  const e = setup();
  assert.match(ok(e.run(['list', e.spec.replaceAll('/', '\\')])).stdout, /lines\t12/);
});
test('an unknown command or missing argument prints usage and exits 2', () => {
  const e = setup();
  for (const args of [[], ['frobnicate'], ['list'], ['extract'], ['next'], ['record'], ['note'], ['packet'], ['close'], ['outline']]) {
    const r = e.run(args); assert.equal(r.status, 2, args.join(' ')); assert.match(r.stderr, /^clean-room: .*\n?usage: /s);
  }
  assert.match(e.run(['next', path.join(e.repo, 'nowhere')]).stderr, /^clean-room: no run found/);
});
test('the order of a packet can be forced only in a replay, so a real check keeps its random order', () => {
  const e = setup();
  const dir = e.designRun();
  for (const n of [1, 2]) { e.json(['next', dir]); agentRan(dir, `alternative-${n}`, alt(n)); }
  const r = e.run(['packet', dir, '--order', 'original,alternative-1,alternative-2']);
  assert.equal(r.status, 2); assert.match(r.stderr, /only for a replay/);
  assert.equal(fs.existsSync(path.join(dir, 'packet.md')), false);
});
test('a record that fails partway can be run again', () => {
  const e = setup();
  const dir = e.designRun(); e.judged(dir, 'alternative-1');
  const checks = path.join(e.repo, 'docs/superpowers/checks'); fs.writeFileSync(checks, 'in the way');   // so the folder cannot be made
  assert.equal(e.run(['record', dir]).status, 2);
  fs.rmSync(checks);
  assert.equal(e.json(['record', dir]).outcome, 'verdict');
});
test('a run whose record crashed can be closed, once the claim is plainly stale', () => {
  const e = setup();
  const dir = e.designRun(); e.judged(dir, 'alternative-1');
  const claimFile = path.join(dir, 'claimed-record'); fs.writeFileSync(claimFile, '');
  const r = e.run(['close', dir]); assert.equal(r.status, 2); assert.match(r.stderr, /try again in a minute/);
  const old = new Date(Date.now() - 5 * 60 * 1000); fs.utimesSync(claimFile, old, old);
  assert.match(fs.readFileSync(e.json(['close', dir]).checkFile, 'utf8'), /Outcome: abandoned/);
  e.start(e.spec);                                                                 // and the repo is free again
});
test('selecting again in a replay after its packet was built leaves no stale key', () => {
  const e = setup();
  const first = e.designRun(); e.judged(first, 'alternative-1'); ok(e.run(['record', first]));
  const dir = e.start(e.spec, '--replay', first);
  ok(e.run(['packet', dir, '--order', 'original,alternative-1,alternative-2']));
  e.selectDesign(dir);
  ok(e.run(['packet', dir, '--order', 'alternative-2,alternative-1,original']));
  assert.deepEqual(Object.values(JSON.parse(fs.readFileSync(path.join(dir, 'key.json'), 'utf8'))), ['alternative-2', 'alternative-1', 'original']);
});
test('a reference cannot be Markdown or a file the check already uses', () => {
  const e = setup();
  const dir = e.start(e.plan);
  for (const ref of [e.spec, e.review, e.plan]) {
    const r = e.run(['extract', dir, '--brief', e.spec, 'all', '--reference', ref]);
    assert.equal(r.status, 2, ref); assert.match(r.stderr, /reference/);
  }
  assert.equal(fs.existsSync(path.join(dir, 'brief.md')), false);
  assert.deepEqual(loadRun(dir).references, []);
});
test('a file the original is taken from is excluded like a brief source', () => {
  const e = setup();
  const dir = e.start(e.spec);
  ok(e.run(['extract', dir, '--brief', e.spec, '3-5', '--original', e.elsewhere, '7-12']));
  assert.ok(isExcluded(loadRun(dir), e.elsewhere));
});
test('selecting again replaces the references, so one that was dropped is no longer readable', () => {
  const e = setup();
  const dir = e.start(e.plan);
  ok(e.run(['extract', dir, '--brief', e.spec, 'all', '--reference', e.mockup]));
  ok(e.run(['extract', dir, '--brief', e.spec, 'all']));
  assert.deepEqual(loadRun(dir).references, []);
});
test('closing the second run of a rebuilt check leaves a record: the first run\'s judgement is not dropped', () => {
  const e = setup();
  const first = e.designRun(); e.judged(first, 'alternative-1', material); ok(e.run(['record', first]));
  const second = e.start(e.spec, '--rebuild', first);
  const out = e.json(['close', second]);
  const text = fs.readFileSync(out.checkFile, 'utf8');
  assert.match(text, /Outcome: abandoned — closed by command after the first run's judge had written/);
  assert.match(text, /## First run \(brief rebuilt\)[\s\S]*no size limit/);
});
const stale = file => { const old = new Date(Date.now() - 5 * 60 * 1000); fs.writeFileSync(file, ''); fs.utimesSync(file, old, old); };
test('a record that died holding its claim can be recorded again once the claim is plainly stale', () => {
  const e = setup();
  const dir = e.designRun(); e.judged(dir, 'alternative-1');
  fs.writeFileSync(path.join(dir, 'claimed-record'), '');
  const r = e.run(['record', dir]); assert.equal(r.status, 2); assert.match(r.stderr, /already being recorded.*try again in a minute/);
  stale(path.join(dir, 'claimed-record'));
  assert.equal(e.json(['record', dir]).outcome, 'verdict');
});
test('two commands at one stale claim: one record is written, whichever commands they are', async () => {
  for (const command of ['record', 'close']) {
    const e = setup();
    const dir = e.designRun(); e.judged(dir, 'alternative-1');
    stale(path.join(dir, 'claimed-record'));
    assert.deepEqual((await e.both([command, dir])).sort(), [0, 2], command);
    assert.equal(e.checks().length, 1, command);
  }
});
test('a close that fails gives its claim back, so the run can still be recorded or rebuilt', () => {
  const e = setup();
  const checks = path.join(e.repo, 'docs/superpowers/checks');
  const dir = e.designRun(); e.judged(dir, 'alternative-1');
  fs.writeFileSync(checks, 'in the way');
  assert.notEqual(e.run(['close', dir]).status, 0);
  fs.rmSync(checks);
  assert.equal(e.json(['record', dir]).outcome, 'verdict');
});
test('a close that fails on a run waiting for a rebuild leaves it free to be rebuilt', () => {
  const e = setup();
  const checks = path.join(e.repo, 'docs/superpowers/checks');
  const first = e.designRun(); e.judged(first, 'alternative-1', material); ok(e.run(['record', first]));
  fs.writeFileSync(checks, 'in the way');
  assert.notEqual(e.run(['close', first]).status, 0);
  fs.rmSync(checks);
  e.start(e.spec, '--rebuild', first);
});
test('the second run of a rebuilt check can still be ended when the first run\'s folder is gone', () => {
  for (const command of ['record', 'close']) {
    const e = setup();
    const first = e.designRun(); e.judged(first, 'alternative-1', material); ok(e.run(['record', first]));
    const second = e.start(e.spec, '--rebuild', first);
    e.selectDesign(second); e.judged(second, 'alternative-1');
    fs.rmSync(first, {recursive: true});
    const text = fs.readFileSync(e.json([command, second]).checkFile, 'utf8');
    assert.match(text, /## First run \(brief rebuilt\)\n\nThe first run's folder could not be read, so its brief, problems and alternatives are not shown\./, command);
    e.start(e.spec);
  }
});
test('a document that is not UTF-8 is refused before any of it reaches a brief', () => {
  const e = setup();
  const text = fs.readFileSync(e.spec, 'utf8');
  const forms = [
    [Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]), /UTF-16/],
    [Buffer.from(text, 'utf16le'), /NUL/],
    [Buffer.concat([Buffer.from(text, 'utf8'), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])]), /not UTF-8/],
  ];
  for (const [bytes, why] of forms) {
    // Saved in another encoding after the check began: nothing is extracted from it.
    fs.writeFileSync(e.spec, text);
    const dir = e.start(e.spec);
    fs.writeFileSync(e.spec, bytes);
    for (const args of [['list', e.spec], ['extract', dir, '--brief', e.spec, '3-5', '--original', e.spec, '7-12']]) {
      const r = e.run(args); assert.equal(r.status, 2, args[0]); assert.match(r.stderr, why);
    }
    assert.equal(fs.existsSync(path.join(dir, 'brief.md')), false);
    ok(e.run(['close', dir]));
    // In that encoding from the start: no check is opened, so the repository is not left locked.
    for (const target of [e.spec, e.plan]) {
      const kept = fs.readFileSync(target);
      fs.writeFileSync(target, bytes);
      const r = e.run(['init', target]); assert.equal(r.status, 2, target); assert.match(r.stderr, why);
      fs.writeFileSync(target, kept);
    }
  }
  fs.writeFileSync(e.spec, '\ufeff' + text.replace('widgets', 'widgets – café'));
  const dir = e.start(e.spec); e.selectDesign(dir);
});
test('a rebuild refused for its document\'s encoding leaves the first run free to be rebuilt', () => {
  const e = setup();
  const first = e.designRun(); e.judged(first, 'alternative-1', material); ok(e.run(['record', first]));
  const text = fs.readFileSync(e.spec);
  fs.writeFileSync(e.spec, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text.toString('utf8'), 'utf16le')]));
  assert.equal(e.run(['init', e.spec, '--rebuild', first]).status, 2);
  fs.writeFileSync(e.spec, text);
  e.start(e.spec, '--rebuild', first);
});
test('a run ended under another CLEAN_ROOM_RUNS than it was opened with gives up its lock', () => {
  const e = setup(); const other = path.join(tmp(), 'other runs');
  const closed = e.designRun();
  ok(cli(['close', closed], e.repo, other));
  const recorded = e.designRun(); e.judged(recorded, 'alternative-1');
  ok(cli(['record', recorded], e.repo, other));
  ok(e.run(['init', e.spec]));
});
test('two notes at once are both kept', async () => {
  const e = setup(); const dir = e.designRun(); e.judged(dir, 'alternative-1');
  const {checkFile} = e.json(['record', dir]);
  const note = (section, text) => new Promise(res => {
    const child = execFile(process.execPath, [script, 'note', dir, section], {cwd: e.repo, env: {...process.env, CLEAN_ROOM_RUNS: e.runs}}, (err, _out, stderr) => res(err ? `${err.code} ${stderr}` : 0));
    child.stdin.end(text);
  });
  for (let round = 0; round < 4; round++) {
    assert.deepEqual(await Promise.all([note('--considered', `Considered ${round}.`), note('--corrections', `Correction ${round}.`), note('--considered', `Also considered ${round}.`)]), [0, 0, 0]);
    const text = fs.readFileSync(checkFile, 'utf8');
    for (const want of [`Considered ${round}.`, `Correction ${round}.`, `Also considered ${round}.`]) assert.ok(text.includes(want), `${want} after round ${round}`);
  }
  assert.deepEqual(fs.readdirSync(path.dirname(checkFile)).filter(f => f.endsWith('.tmp')), []);
  assert.equal(fs.existsSync(path.join(dir, 'claimed-note')), false);
});
test('a note waits out another note, is refused while one holds on, and takes over from one that died', () => {
  const e = setup(); const dir = e.designRun(); e.judged(dir, 'alternative-1'); ok(e.run(['record', dir]));
  const claimFile = path.join(dir, 'claimed-note');
  fs.writeFileSync(claimFile, 'held');
  const r = e.run(['note', dir, '--considered'], 'Kept out.');
  assert.equal(r.status, 2); assert.match(r.stderr, /another note is being written/);
  const old = new Date(Date.now() - 120_000); fs.utimesSync(claimFile, old, old);
  ok(e.run(['note', dir, '--considered'], 'Let in.'));
  assert.equal(fs.existsSync(claimFile), false);
});
test('an alternative that no guard stamp covers ends the check as void at once, through next and record --failed', () => {
  const e = setup(); const dir = e.designRun();
  e.json(['next', dir]);
  fs.writeFileSync(path.join(dir, 'alternative-1.md'), alt(1));               // as an agent writes it when the hook does not run
  const refused = e.run(['next', dir]);
  assert.equal(refused.status, 2); assert.match(refused.stderr, /no alternative-1\.spawn stamp.*run record --failed\s*$/);
  const out = e.json(['record', dir, '--failed']);
  assert.equal(out.outcome, 'void'); assert.match(out.reason, /no alternative-1\.spawn stamp/);
  assert.match(fs.readFileSync(out.checkFile, 'utf8'), /^Outcome: void — the guard left no alternative-1\.spawn stamp/m);
  ok(e.run(['init', e.spec]));
});
test('a replay, whose alternatives are copied and never spawned, is not stopped for their stamps', () => {
  const e = setup();
  const first = e.designRun(); e.judged(first, 'alternative-1'); ok(e.run(['record', first]));
  const dir = e.start(e.spec, '--replay', first);
  assert.equal(e.json(['next', dir]).agent, 'clean-room:judge');
});
test('a note that names a file by its full path is kept with the path relative to the repository', () => {
  const e = setup(); const dir = e.designRun(); e.judged(dir, 'alternative-1');
  const {checkFile} = e.json(['record', dir]);
  const repo = loadRun(dir).repo;
  ok(e.run(['note', dir, '--corrections'], `Alternative 2 names ${repo}/src/b.js, which does not exist.`));
  const text = fs.readFileSync(checkFile, 'utf8');
  assert.match(text, /Alternative 2 names src\/b\.js, which does not exist\./); assert.ok(!text.includes(repo));
});
