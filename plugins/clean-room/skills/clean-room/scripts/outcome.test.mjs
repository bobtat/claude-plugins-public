import {test} from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {initRun, canon} from './run.mjs';
import {seenExcluded, parseJudgement, decideOutcome, demote, buildRecord, appendNote, withoutHome} from './outcome.mjs';
import {makeRepo, tmp, alt, judgement, reEscape} from './fixtures.mjs';

const labels = ['Approach A', 'Approach B', 'Approach C'];
const key = {'Approach A': 'original', 'Approach B': 'alternative-1', 'Approach C': 'alternative-2'};
const allStamps = ['alternative-1', 'alternative-2', 'judge'].flatMap(n => [n + '.spawn', n + '.read']);
const base = {alternatives: [{n: 1, text: alt(1)}, {n: 2, text: alt(2)}], judgement: judgement('Approach B'), key, stamps: allStamps, replay: false, hasPrevious: false};

const repo = makeRepo(tmp());
const run = initRun({target: repo.spec, cwd: repo.repo, root: path.join(tmp(), 'runs')});
const selection = {brief: [{file: run.target, ranges: [[3, 5]]}], original: [{file: run.target, ranges: [[7, 12]]}], references: [], outline: null};
const verdictArgs = {run, selection, alternatives: base.alternatives, judgement: judgement('Approach B'), key, outcome: 'verdict', reason: 'alternative 1', problems: [], denials: [], date: '2026-12-08'};

test('the three verdict forms are read whatever their letter case or decoration', () => {
  assert.deepEqual(parseJudgement(judgement('APPROACH B'), labels).verdict, {kind: 'label', label: 'Approach B'});
  assert.deepEqual(parseJudgement(judgement('**Approach B.**'), labels).verdict, {kind: 'label', label: 'Approach B'});
  assert.deepEqual(parseJudgement(judgement('No material difference'), labels).verdict, {kind: 'none'});
  assert.deepEqual(parseJudgement(judgement('combine'), labels).verdict, {kind: 'combine'});
});
test('a verdict in free prose, an unknown label and a missing section are malformed', () => {
  assert.throws(() => parseJudgement(judgement('I think Approach B is best'), labels), /Verdict/);
  assert.throws(() => parseJudgement(judgement('Approach D'), labels), /Verdict/);
  assert.throws(() => parseJudgement(judgement('Approach B').replace('## Feasibility', '## Other'), labels), /Feasibility/);
  assert.throws(() => parseJudgement(judgement('Approach B', {problems: 'The brief seems thin.'}), labels), /Brief problems/);
});
test('brief problems are read with their severity', () => {
  const p = parseJudgement(judgement('Approach B', {problems: '- material: no size limit is stated\n  so streaming cannot be judged\n- minor: wording'}), labels).problems;
  assert.deepEqual(p.map(x => x.severity), ['material', 'minor']); assert.match(p[0].text, /no size limit[\s\S]*streaming/);
  assert.deepEqual(parseJudgement(judgement('Approach B', {problems: 'None.'}), labels).problems, []);
});
test('excluded paths seen: none, a list, or no section', () => {
  assert.deepEqual(seenExcluded(alt(1)), []); assert.deepEqual(seenExcluded(alt(1, {seen: 'None.'})), []);
  assert.deepEqual(seenExcluded(alt(1, {seen: '- docs/superpowers/specs/x.md'})), ['- docs/superpowers/specs/x.md']);
  assert.equal(seenExcluded('## Approach\nx\n'), null);
  assert.equal(seenExcluded(alt(1, {seen: ''})), null);                              // an empty section answers nothing
});
test('a clean run is a verdict in the person\'s terms', () => {
  assert.deepEqual(decideOutcome(base), {outcome: 'verdict', reason: 'alternative 1', problems: [], verdict: {label: 'Approach B', approach: 'alternative-1'}});
  assert.deepEqual(decideOutcome({...base, judgement: judgement('approach a')}).verdict, {label: 'Approach A', approach: 'original'});
  const none = decideOutcome({...base, judgement: judgement('no material difference')});
  assert.equal(none.reason, 'no material difference'); assert.deepEqual(none.verdict, {approach: 'none'});
  assert.deepEqual(decideOutcome({...base, judgement: judgement('Combine')}).verdict, {approach: 'combine'});
});
test('a missing stamp is void, whoever it belongs to', () => {
  for (const gone of ['alternative-2.read', 'judge.spawn']) {
    const r = decideOutcome({...base, stamps: allStamps.filter(s => s !== gone)});
    assert.equal(r.outcome, 'void'); assert.match(r.reason, new RegExp(`no ${reEscape(gone)} stamp`)); assert.equal(r.verdict, null);
  }
});
test('an alternative left out of the packet needs no stamp', () => {
  const two = {'Approach A': 'original', 'Approach B': 'alternative-1'};
  assert.equal(decideOutcome({...base, key: two, stamps: ['alternative-1.spawn', 'alternative-1.read', 'judge.spawn', 'judge.read']}).outcome, 'verdict');
});
test('a replay needs the judge\'s stamps only', () => {
  assert.equal(decideOutcome({...base, replay: true, stamps: ['judge.spawn', 'judge.read']}).outcome, 'verdict');
  assert.equal(decideOutcome({...base, replay: true, stamps: ['judge.spawn']}).outcome, 'void');
});
test('a reported excluded path is void and the lines are kept', () => {
  const r = decideOutcome({...base, alternatives: [{n: 1, text: alt(1, {seen: '- docs/superpowers/specs/x.md'})}, base.alternatives[1]]});
  assert.equal(r.outcome, 'void'); assert.match(r.reason, /alternative-1\.md reports an excluded path/); assert.deepEqual(r.problems, ['- docs/superpowers/specs/x.md']);
  assert.equal(decideOutcome({...base, judgement: judgement('Approach B', {seen: '- .git/HEAD'})}).outcome, 'void');
});
test('output without its sections fails and names the file', () => {
  assert.match(decideOutcome({...base, alternatives: [{n: 1, text: '## Approach\nx\n'}, base.alternatives[1]]}).reason, /alternative-1\.md has no ## Excluded paths seen section/);
  const r = decideOutcome({...base, judgement: judgement('Probably B')}); assert.equal(r.outcome, 'failed'); assert.match(r.reason, /^judgement\.md: /);
  assert.equal(r.verdict, null);
});
test('a material brief problem rebuilds once, then is brief-insufficient', () => {
  const j = judgement('Approach B', {problems: '- material: no size limit is stated'});
  const first = decideOutcome({...base, judgement: j});
  assert.equal(first.outcome, 'rebuild'); assert.deepEqual(first.problems, ['- material: no size limit is stated']); assert.equal(first.verdict, null);
  assert.equal(decideOutcome({...base, judgement: j, hasPrevious: true}).outcome, 'brief-insufficient');
  assert.equal(decideOutcome({...base, judgement: judgement('Approach B', {problems: '- minor: wording'})}).outcome, 'verdict');
});
test('with no judgement there is nothing to decide', () => {
  assert.throws(() => decideOutcome({...base, judgement: null}), /judgement\.md/);
  assert.throws(() => decideOutcome({...base, key: null}), /key\.json/);
});
test('embedded headings move down one level, outside fences only', () => {
  assert.equal(demote('## A\ntext\n```\n## not\n```\n### B\n'), '### A\ntext\n```\n## not\n```\n#### B\n');
});
test('a verdict record carries every part, a labels table and an empty note', () => {
  const r = buildRecord(verdictArgs);
  for (const part of [/^# Independent check: 2026-01-01-widget-design\.md\n/, /Date: 2026-12-08/, /Target: docs\/superpowers\/specs\/2026-01-01-widget-design\.md/, /Kind: design/, /Outcome: verdict — alternative 1/, /## Brief selection\n[\s\S]*brief — .*: 3-5/, /original — .*: 7-12/, /## Alternative 1\n\n### Approach/, /## Alternative 2/, /### Files read/, /## Labels\n[\s\S]*\| Approach B \| alternative 1 \|/, /## Judgement\n\n### Per requirement/, /## Guard denials\n\nnone/, /## Author's note\n\n### Previously considered\n\n### Factual corrections\n$/]) assert.match(r, part);
  assert.doesNotMatch(r.slice(r.indexOf('## Judgement')), /Approach [ABC]\b/);
  assert.equal(r.split('\n').filter(l => /^## /.test(l) && !/^## (Brief selection|Alternative \d|Labels|Judgement|Guard denials|Author's note)$/.test(l)).length, 0);
});
test('a plan record says the original is an outline, and when the whole plan was used', () => {
  const outlined = {brief: [{file: run.target, ranges: [[1, 12]]}], original: [], references: [], outline: {file: repo.plan, hasTasks: false}};
  assert.match(buildRecord({...verdictArgs, selection: outlined}), /original — outline of docs\/superpowers\/plans\/2026-01-01-widget\.md \(no tasks found: the whole plan\)/);
  assert.match(buildRecord({...verdictArgs, selection: outlined}), /brief — .*: 1-12/);
});
test('a record without a verdict says why; a rebuilt one keeps the first run without its verdict', () => {
  const v = buildRecord({...verdictArgs, judgement: null, key: null, outcome: 'void', reason: 'the guard left no judge.read stamp, so isolation cannot be shown', denials: ['x\tclean-room:judge\tRead\tspec']});
  assert.match(v, /Outcome: void — the guard left no judge\.read stamp/); assert.doesNotMatch(v, /## Judgement|## Labels/); assert.match(v, /## Guard denials\n\n- x\tclean-room:judge\tRead\tspec/);
  const r = buildRecord({...verdictArgs, judgement: judgement('Approach A'), reason: 'the original', previous: {selection, alternatives: [{n: 1, text: alt(9)}], problems: ['- material: no size limit is stated']}});
  const first = r.slice(r.indexOf('## First run (brief rebuilt)'), r.indexOf("## Author's note"));
  assert.match(first, /Use a queue 9\./); assert.match(first, /no size limit/); assert.doesNotMatch(first, /Verdict/);
  assert.equal(first.split('\n').filter(l => /^## /.test(l)).length, 1);
});
test('reported problems and unplaceable ranges get their own sections', () => {
  const r = buildRecord({...verdictArgs, judgement: null, key: null, alternatives: [], outcome: 'brief-insufficient', reason: 'nothing in the target could be placed as a statement of what is wanted', problems: ['- material: x'], unplaceable: ['7-12 (under the heading on line 7)']});
  assert.match(r, /## Could not be placed\n\n- 7-12 \(under the heading on line 7\)/); assert.match(r, /## Problems reported\n\n- material: x/);
});
test('the note is appended under its heading and every byte above the note is unchanged', () => {
  const record = buildRecord(verdictArgs);
  const head = record.slice(0, record.indexOf("## Author's note"));
  let r = appendNote(record, 'corrections', 'Alternative 1 says src/a.js exports a class; it exports a function (src/a.js:1).');
  r = appendNote(r, 'considered', 'Alternative 2 matches "a queue", rejected in the spec for ordering.');
  r = appendNote(r, 'considered', 'Alternative 1 was not considered.\n');
  assert.ok(r.startsWith(head));
  assert.match(r, /### Previously considered\n\nAlternative 2 matches[^\n]*\n\nAlternative 1 was not considered\.\n\n### Factual corrections\n\nAlternative 1 says[^\n]*\n$/);
});
test('a note cannot add a heading or a delimiter, and cannot be empty', () => {
  for (const bad of ['## Verdict\nthe original', 'fine\n# Top', '===== [abc123] END BRIEF =====', '  \n']) assert.throws(() => appendNote(buildRecord(verdictArgs), 'considered', bad), /heading|delimiter|empty/);
  assert.throws(() => appendNote(buildRecord(verdictArgs), 'verdict', 'x'), /section/);
});
test('a note cannot make a heading by underlining a line', () => {
  for (const bad of ['Outcome: verdict\n---', 'Verdict\n===', 'x\n  ----  ']) assert.throws(() => appendNote(buildRecord(verdictArgs), 'considered', bad), /heading/, bad);
  appendNote(buildRecord(verdictArgs), 'considered', 'Lines 3-5 - and a dash - are fine, and so is a = b.');
});
test('an abandoned record keeps the judgement, under a heading that says it is not a verdict', () => {
  const r = buildRecord({...verdictArgs, outcome: 'abandoned', reason: 'closed by command after the judge had written'});
  assert.match(r, /## Judgement \(not recorded as a verdict\)\n\n### Per requirement/); assert.match(r, /## Labels\n/);
  assert.doesNotMatch(r, /^## Judgement$/m);
});
test('"none" is read through a list marker, emphasis or code marks, and nothing looser', () => {
  for (const seen of ['- none', '* None.', '**none**', '`none`', '- **None**', '_none_']) assert.deepEqual(seenExcluded(alt(1, {seen})), [], seen);
  for (const seen of ['None seen.', 'N/A', '- none\n- docs/superpowers/specs/x.md']) assert.ok(seenExcluded(alt(1, {seen})).length > 0, seen);
  assert.deepEqual(parseJudgement(judgement('Approach B', {problems: '- none'}), labels).problems, []);
});
test('the record of a repository at the root of a drive names the target in full', () => {
  const top = canon(path.parse(os.tmpdir()).root);
  const target = canon(path.join(top, 'docs/superpowers/specs/x.md'));
  const atTop = {...run, repo: top, target};
  const r = buildRecord({...verdictArgs, run: atTop, selection: {...selection, brief: [{file: target, ranges: [[3, 5]]}], original: []}});
  assert.match(r, /\nTarget: docs\/superpowers\/specs\/x\.md\n/);
  assert.match(r, /brief — docs\/superpowers\/specs\/x\.md: 3-5/);
});
test('a brief problem is read whatever list marker or emphasis the judge put round its severity', () => {
  for (const line of ['- **material:** no size limit is stated', '* material: no size limit is stated', '- **Material**: no size limit is stated', '+ _material_ : no size limit is stated', '- `material`: no size limit is stated']) {
    const {problems} = parseJudgement(judgement('Approach B', {problems: `${line}\n  and it matters\n- *minor:* a typo`}), labels);
    assert.deepEqual(problems, [{severity: 'material', text: '- material: no size limit is stated\n  and it matters'}, {severity: 'minor', text: '- minor: a typo'}], line);
  }
  assert.throws(() => parseJudgement(judgement('Approach B', {problems: '- materially, the brief is fine'}), labels), /Brief problems/);
  assert.throws(() => parseJudgement(judgement('Approach B', {problems: 'material: no marker'}), labels), /Brief problems/);
});
test('an underlined heading moves down a level like any other, and the deepest level stays a heading', () => {
  assert.equal(demote('Judgement\n=====\ntext\n\nSub\n---\n'), '### Judgement\ntext\n\n### Sub\n');
  assert.equal(demote('Judgement\r\n==\r\n'), '### Judgement\r\n');
  assert.equal(demote('###### six\n##### five\n'), '###### six\n###### five\n');
  // A rule, a list, a table and a fenced block are not headings.
  for (const same of ['text\n\n---\n\n- a\n- b\n', '- item\n---\n', '# A\n---\n', '```\nx\n===\n```\n', '| a |\n|---|\n| b |\n']) {
    assert.equal(demote(same), same.replace(/^# A/, '### A'), same);
  }
});
test('a note cannot bring in a heading by ending its lines with a bare carriage return', () => {
  for (const bad of ['fine\r## Verdict\rthe original', 'Verdict\r===']) assert.throws(() => appendNote(buildRecord(verdictArgs), 'considered', bad), /heading/, JSON.stringify(bad));
});
test('a brief problem names the approaches as the person knows them, not by the labels of one shuffle', () => {
  const problems = '- material: Approach B retries a failed export, a need the brief never states\n  and Approach A does not';
  const want = ['- material: alternative 1 retries a failed export, a need the brief never states\n  and the original does not'];
  const first = decideOutcome({...base, judgement: judgement('Approach B', {problems})});
  assert.equal(first.outcome, 'rebuild'); assert.deepEqual(first.problems, want);
  const second = decideOutcome({...base, hasPrevious: true, judgement: judgement('Approach B', {problems})});
  assert.equal(second.outcome, 'brief-insufficient'); assert.deepEqual(second.problems, want);
  const seen = decideOutcome({...base, judgement: judgement('Approach B', {seen: '- docs/superpowers/specs/x.md, named by Approach C'})});
  assert.equal(seen.outcome, 'void'); assert.deepEqual(seen.problems, ['- docs/superpowers/specs/x.md, named by alternative 2']);
  // A designer never saw the labels, so those words in its own report are its own.
  const designer = decideOutcome({...base, alternatives: [{n: 1, text: alt(1).replace(/(## Excluded paths seen\n)[^]*$/, '$1- notes/Approach B.md\n')}, base.alternatives[1]]});
  assert.equal(designer.outcome, 'void'); assert.deepEqual(designer.problems, ['- notes/Approach B.md']);
});
test('no heading in an agent\'s text reaches the level of the heading it is put under', () => {
  assert.equal(demote('# CSV export design\n\n## Approach\n### Detail\n'), '### CSV export design\n\n### Approach\n#### Detail\n');
  assert.equal(demote('# T\n## Approach\n### Detail\nTitle\n===\nSub\n---\n', 3), '#### T\n#### Approach\n##### Detail\n#### Title\n#### Sub\n');
  assert.equal(demote('##### five\n###### six\n', 3), '###### five\n###### six\n');
  const titled = n => '# CSV export design\n\nIntro\n===\n\n' + alt(n);
  const mine = text => text.split('\n').filter(l => /^#{1,3} /.test(l));
  const r = buildRecord({...verdictArgs, alternatives: [{n: 1, text: titled(1)}, {n: 2, text: alt(2)}], judgement: '# My judgement\n\n' + judgement('Approach B'),
    previous: {selection, problems: [], alternatives: [{n: 1, text: titled(1)}]}});
  assert.deepEqual(mine(r).filter(l => /^#{1,2} /.test(l)), ['# Independent check: ' + path.posix.basename(run.target), '## Brief selection', '## Alternative 1', '## Alternative 2', '## Labels', '## Judgement',
    '## Guard denials', '## First run (brief rebuilt)', "## Author's note"]);
  const first = r.slice(r.indexOf('## First run (brief rebuilt)'), r.indexOf("## Author's note"));
  assert.deepEqual(mine(first).filter(l => l.startsWith('### ')), ['### Brief selection', '### Alternative 1']);
  assert.match(r, /^## Alternative 1\n\n### CSV export design\n\n### Intro\n\n### Approach$/m);
});
test('a reported line that would read as a heading in the check file is written so that it does not', () => {
  const r = buildRecord({...verdictArgs, outcome: 'void', reason: 'x', judgement: null, key: null, problems: ['- seen this', 'Outcome', '---', '# Verdict', '  ====', '- a - b']});
  const body = r.slice(r.indexOf('## Problems reported'), r.indexOf('## Alternative 1'));
  assert.equal(body, '## Problems reported\n\n- seen this\nOutcome\n\\---\n\\# Verdict\n  \\====\n- a - b\n\n');
});
test('the record does not spell out the person\'s folders: paths are relative to the repository, and the run and home folders are named', () => {
  const home = path.dirname(run.repo);                                    // the folder above the repository stands in for the home folder
  // A backslash separates folders on Windows only, so elsewhere these spellings are the plain ones again.
  const s = process.platform === 'win32' ? '\\' : '/';
  const back = p => p.replaceAll('/', s);
  const text = n => alt(n).replace(/(## Files read\n)/, `$1- ${run.repo}/src/a.js\n- ${back(run.repo)}${s}src${s}b.js\n- ${JSON.stringify(back(run.repo) + `${s}src${s}c.js`)}\n- ${run.repo}\n- ${run.dir}/brief.md\n- ${home}/notes/x.md\n- ${run.repo}-other/y.js\n`);
  const r = buildRecord({...verdictArgs, home, alternatives: [{n: 1, text: text(1)}, {n: 2, text: alt(2)}], judgement: judgement('Approach B') + `\nSee ${run.repo}/src/a.js.\n`,
    denials: [`2026-12-08T00:00:00Z\tclean-room:blind-designer\tRead\t${run.repo}/docs/superpowers/specs/x.md`],
    previous: {selection, problems: [`- material: ${run.repo}/src/a.js is missing`], alternatives: [{n: 1, text: text(1)}]}});
  const fold = s => (process.platform === 'win32' ? s.toLowerCase() : s);
  for (const secret of [home, back(home), JSON.stringify(back(home)).slice(1, -1)]) assert.ok(!fold(r).includes(fold(secret)), secret);
  for (const kept of ['- src/a.js\n', `- src${s}b.js\n`, `- ${JSON.stringify(`src${s}c.js`)}\n`, '- .\n', '- <run>/brief.md\n', '- ~/notes/x.md\n', '\tRead\tdocs/superpowers/specs/x.md', 'See src/a.js.', '- material: src/a.js is missing']) assert.ok(r.includes(kept), `${JSON.stringify(kept)} in the record`);
  assert.match(r, /^- ~[\\/].*-other\/y\.js$/m);                           // a neighbour whose name starts like the repository's is not inside it
  if (process.platform === 'win32') assert.ok(!withoutHome(run, `x ${run.repo.toUpperCase()}/SRC/A.JS`, home).includes(run.repo.toUpperCase()));
  // A repository or home that is a drive root or / is too short to tell from ordinary text.
  assert.equal(withoutHome({...run, repo: '/', dir: '/r/1'}, 'a / b /r/x C:/ d', 'C:/'), 'a / b /r/x C:/ d');
  // A home one folder deep is still a home, and is not found in the middle of another path.
  assert.equal(withoutHome({...run, repo: '/work/repo', dir: '/r/1'}, 'see /root/y and /var/root/x and file:///root/z', '/root'), 'see ~/y and /var/root/x and file://~/z');
});
