import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {CHECK_FILE, checkEntries, checkEvidence, checkFile, parseSeen, planSteps, quoted, readVerification, stepResults, unreadableEntries, verdictOf} from './check-evidence.mjs';
import {renderCheck, renderPage, UNBACKED, UNCONFIRMED, UNREAD} from './render-report.mjs';

const script = fileURLToPath(new URL('./render-report.mjs', import.meta.url));
// A 1x1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

function run(files = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'check-')));
  const dir = path.join(root, 'walkthrough-ABC-1');
  fs.mkdirSync(path.join(dir, 'evidence'), {recursive: true});
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), {recursive: true});
    fs.writeFileSync(path.join(dir, name), content);
  }
  return {root, dir, done: () => fs.rmSync(root, {recursive: true, force: true})};
}

const plan = (...steps) => `# Step Plan: t\n\n## Step detail\n${steps.map(([step, surface, status]) => `### ${step} — x\n- **Surface:** ${surface}\n- **Status:** ${status}\n`).join('\n')}`;
const entry = (step, fields) => `## ${step} — x\n${Object.entries(fields).flatMap(([name, value]) => [value].flat().map(v => `- **${name}:** ${v}`)).join('\n')}\n`;
// What the page of a small order app looks like to the accessibility tree, and the
// body its Archive button really sent: the page says archived whatever it sent.
const PAGE = '- region "Order status" [ref=e6]:\n  - status [ref=e7]: "Status: archived"\n  - button "Archive order" [active] [ref=e8]\n';
const BODY = '{\n  "state": "archived",\n  "note": "from ui",\n  "session_token": "<masked>"\n}\n';

test('a quote is found whatever the spacing and quoting, and not when it is not there', () => {
  assert.ok(quoted('"state": "archived"', BODY));
  assert.ok(quoted('{"state":"archived","note":"from ui"}', BODY));
  assert.ok(quoted('state: archived', BODY));
  assert.ok(quoted('state archived', BODY), 'the words, together and in order');
  assert.ok(quoted('"state": "archived" … "session_token": "<masked>"', BODY), 'an ellipsis stands for anything');
  assert.ok(quoted('status [ref=e7]: "Status: archived"', PAGE));
  assert.ok(quoted('Status: archived', PAGE));
  assert.ok(!quoted('"status": "archived"', BODY), 'the field the ticket asked for was never sent');
  assert.ok(!quoted('"State": "archived"', BODY), 'letters keep their case');
  assert.ok(!quoted('"note": "from ui" … "state": "archived"', BODY), 'parts are found in order');
  assert.ok(!quoted('archived state', BODY));
  assert.ok(!quoted('', BODY));
  assert.ok(!quoted('…', BODY));
  assert.ok(!quoted('"', BODY), 'a quote of nothing but marks matches nothing');
});

test('PR 16 review: a quote is of whole words and numbers, not of the start of one', () => {
  // Each of these was found: the quote is how the real value begins.
  assert.ok(!quoted('"count": 1', '{"count": 12}'));
  assert.ok(!quoted('"total": 50', '{"total": -50}'), 'a sign is part of the number');
  assert.ok(!quoted('"role": "admin"', '{"role": "administrator"}'));
  assert.ok(!quoted('"price": 1', '{"price": 1.5}'), 'and so are its decimals');
  assert.ok(!quoted('Status: arch', PAGE));
  assert.ok(!quoted('tatus: archived', PAGE), 'nor of the end of one');
  assert.ok(!quoted('count 1', 'count: 12'), 'the words alone are held to the same');
  assert.ok(!quoted('total 50', 'total: -50'));
  // The values themselves are still found, however the file spaces and quotes them.
  assert.ok(quoted('"count": 12', '{\n  "count": 12\n}'));
  assert.ok(quoted('"count":12', '{ "count" : 12 }'));
  assert.ok(quoted('"total": -50', '{"total": -50}'));
  assert.ok(quoted('"price": 1.5', '{"price": 1.5, "n": 2}'));
  assert.ok(quoted('"count": 1', '{"count": 1, "n": 2}'), 'a comma ends a number');
  assert.ok(quoted('"count": 1', '{"count": 1}'));
  assert.ok(quoted('Showing 1 result for ORD-8842', 'text: Showing 1 result for ORD-8842.'), 'a full stop ends a sentence');
  assert.ok(quoted('2026-12-17', 'created: 2026-12-17T10:15:00Z'.replace('T', ' ')), 'a hyphen between numbers is not a sign');
  assert.ok(quoted('\\"state\\": \\"archived\\"', BODY), 'escaped quoting marks are quoting marks');
});

test('PR 16 second review: a quote after an escaped line break is found, and a number with separators is one number', () => {
  // The token rule joined the n of \n to the next word, and a correct quote was refused.
  assert.ok(quoted('Error: not found', '{"m": "x\\nError: not found"}'));
  assert.ok(quoted('"m": "x\\nError: not found"', '{"m": "x\\nError: not found"}'), 'and copied with its escape');
  assert.ok(quoted('second line', '{"m": "first\\r\\n\\tsecond line"}'));
  assert.ok(quoted('C:\\\\new\\\\temp', '{"path": "C:\\\\new\\\\temp"}'), 'a Windows path, escaped as JSON escapes it');
  assert.ok(quoted('new', '{"path": "C:\\\\new\\\\temp"}'), 'whose n is a letter of its word');
  assert.ok(quoted('C:\\new\\temp', 'path: C:\\new\\temp'), 'and as a command prints it');
  assert.ok(!quoted('Error: found', '{"m": "x\\nError: not found"}'));
  // A thousands separator ended the number, and a minus before a currency sign was dropped.
  assert.ok(!quoted('Total 1', 'Total 1,200'));
  assert.ok(!quoted('Total: 200', 'Total: 1,200'));
  assert.ok(!quoted('200', 'Total: 1,200'), 'nor its last group');
  assert.ok(!quoted('1,200', 'Total: 1,200,000'));
  assert.ok(!quoted('Total $5', 'Total -$5'));
  assert.ok(!quoted('$5', 'Total -$5'));
  assert.ok(!quoted('Total 5', 'Total -$5'), 'the words alone are held to the same');
  assert.ok(quoted('Total 1,200', 'Total 1,200'));
  assert.ok(quoted('Total 1,200', 'Total 1,200.50'.replace('.50', ' due')));
  assert.ok(quoted('Total -$5', 'Total -$5'));
  assert.ok(quoted('Total $5', 'Total $5'));
  assert.ok(quoted('-$5.25', 'Refund: -$5.25'));
  assert.ok(quoted('"count": 1', '{"count": 1, "n": 200}'), 'a comma and a space end a number');
  assert.ok(quoted('"ids": [100,200]', '{"ids": [100,200]}'), 'a list quoted whole is still found');
  assert.ok(quoted('price - $5', 'price - $5'), 'a hyphen that is not against the sign is a hyphen');
  // PR 16 third review: a formatted amount may use the minus sign U+2212, which is the same sign.
  assert.ok(!quoted('Total 50', 'Total \u221250'));
  assert.ok(!quoted('Total $5', 'Total \u2212$5'));
  assert.ok(!quoted('"total": 50', '{"total": \u221250}'));
  assert.ok(quoted('Total \u221250', 'Total \u221250'), 'quoted with it, the amount is found');
  assert.ok(quoted('Total -50', 'Total \u221250'), 'and with the hyphen a keyboard has');
  assert.ok(quoted('10\u221250', 'range 10\u221250'), 'between two numbers it is not a sign');
});

test('a Seen line gives a file and a quote, however it is punctuated', () => {
  assert.deepEqual(parseSeen('evidence/s3-page.yml — `status [ref=e7]: "Status: archived"`'), {file: 'evidence/s3-page.yml', quote: 'status [ref=e7]: "Status: archived"'});
  assert.deepEqual(parseSeen('`evidence/s3-body.json` - `"a": 1`'), {file: 'evidence/s3-body.json', quote: '"a": 1'});
  assert.deepEqual(parseSeen('evidence/s3-body.json: "a": 1'), {file: 'evidence/s3-body.json', quote: 'a": 1'});
  assert.deepEqual(parseSeen('evidence/s3-body.json — a code span with `a ` in it`'), {file: 'evidence/s3-body.json', quote: 'a ` in it'});
  assert.deepEqual(parseSeen('the page said it was saved'), {file: null, quote: ''});
  assert.equal(parseSeen('evidence/s3-shot.png — the Save button is grey').file, 'evidence/s3-shot.png');
});

test('verdicts and plans are read as the templates write them', () => {
  assert.equal(verdictOf('pass'), 'pass');
  assert.equal(verdictOf('✅ Passed'), 'pass');
  assert.equal(verdictOf('not verified — recorded as pass'), 'not verified');
  assert.equal(verdictOf('fail — expected a pass'), 'fail');
  assert.equal(verdictOf('observed'), 'observed');
  assert.equal(verdictOf(''), '');
  const results = stepResults(`# Step Results: t\n\n${entry('S2', {Verdict: 'pending', 'Action sent': 'DELETE /orders/1'})}\n${entry('S2', {Verdict: 'pass', Evidence: 'evidence/s2-response.json, evidence/s2-status.txt', Seen: ['evidence/s2-response.json — `"ok": true`', 'evidence/s2-status.txt — `HTTP 200`']})}`);
  assert.equal(results.get('S2').verdict, 'pass', 'the last entry for a step is its result');
  assert.deepEqual(results.get('S2').evidence, ['evidence/s2-response.json', 'evidence/s2-status.txt']);
  assert.equal(results.get('S2').seen.length, 2);
  const plain = stepResults('## S1 — x\n- Verdict: fail\n- Evidence: evidence/s1-a.txt\n- Seen: evidence/s1-a.txt — `x`\n- Observed: it said: no\n');
  assert.deepEqual([plain.get('S1').verdict, plain.get('S1').seen.length], ['fail', 1], 'bold is optional');
  const steps = planSteps(`## Traceability\n| Step | Behaviors | Action | Surface | Reversibility | Status |\n|---|---|---|---|---|---|\n| S1 | B1 | … | api | reversible | ready |\n| S4 | B6 | — | — | — | blocked — Unspecified Q2 |\n| S6 | A2 | … | api | reversible | observe — Unspecified Q3 |\n\n## Step detail\n### S1 — x\n- **Surface:** browser\n- **Status:** ready\n`);
  assert.deepEqual(steps.get('S1'), {surface: 'browser', status: 'ready'}, 'the detail section is read before the table');
  assert.deepEqual(steps.get('S4'), {surface: '', status: 'blocked'});
  assert.deepEqual(steps.get('S6'), {surface: 'api', status: 'observe'});
});

// The two failures a user reported, rebuilt from the description of them: the run's own files were not available.
test('as reported: what a request carried was recorded without the request being read', () => {
  // The page said the order was archived, and the entry said the request carried
  // `status`. Only a screenshot and the page were saved, and neither holds a request.
  const {dir, done} = run({
    'step-plan.md': plan(['S3', 'browser', 'ready']),
    'step-results.md': entry('S3', {
      Verdict: 'pass', Evidence: 'evidence/s3-archive.png, evidence/s3-page.yml',
      Observed: 'The PATCH request body contained status: "archived" and the page shows Status: archived',
      Seen: ['evidence/s3-page.yml — `status [ref=e7]: "Status: archived"`', 'evidence/s3-page.yml — `"status": "archived"`'],
    }),
    'evidence/s3-archive.png': PNG,
    'evidence/s3-page.yml': PAGE,
  });
  const check = checkEvidence(dir);
  assert.equal(check.counts.unbacked, 1);
  assert.match(check.summary, /^⚠️ 1 of 1 steps recorded as run is not backed by evidence — S3$/);
  assert.deepEqual(check.lines, ['S3 (recorded as pass): `Seen` quotes `"status": "archived"`, which is not in evidence/s3-page.yml']);
  done();
});

test('the same step with the request read is backed, and shows what was really sent', () => {
  const files = {
    'step-plan.md': plan(['S3', 'browser', 'ready']),
    'evidence/s3-archive.png': PNG,
    'evidence/s3-page.yml': PAGE,
    'evidence/s3-request-body.json': BODY,
  };
  const fields = {Verdict: 'fail', Evidence: 'evidence/s3-archive.png, evidence/s3-page.yml, evidence/s3-request-body.json'};
  const read = run({...files, 'step-results.md': entry('S3', {...fields, Seen: ['evidence/s3-page.yml — `status [ref=e7]: "Status: archived"`', 'evidence/s3-request-body.json — `"state": "archived"`']})});
  const check = checkEvidence(read.dir);
  assert.equal(check.counts.unbacked, 0);
  assert.equal(check.summary, '✅ the 1 step recorded as run quotes its own evidence');
  assert.deepEqual(check.lines, []);
  read.done();
  // Quoting the field that should have been sent does not get past the file that holds what was.
  const guessed = run({...files, 'step-results.md': entry('S3', {...fields, Verdict: 'pass', Seen: 'evidence/s3-request-body.json — `"status": "archived"`'})});
  assert.equal(checkEvidence(guessed.dir).counts.unbacked, 1);
  guessed.done();
});

test('as reported: a step that never ran cannot be recorded as observed', () => {
  const {dir, done} = run({
    'step-plan.md': plan(['S1', 'api', 'ready'], ['S2', 'api', 'observe — Unspecified Q1'], ['S3', 'api', 'observe — Unspecified Q2'], ['S4', 'browser', 'blocked — no browser driver'], ['S5', 'api', 'ready'], ['S6', 'api', 'ready']),
    'step-results.md': [
      entry('S1', {Verdict: 'pass', Evidence: 'evidence/s1-response.json', Seen: 'evidence/s1-response.json — `"http_status": 200`'}),
      // Nothing was sent: no file, and so nothing to quote.
      entry('S2', {Verdict: 'observed', Evidence: 'none — not captured', Observed: 'The API most likely answers 200'}),
      // A file that was never written.
      entry('S3', {Verdict: 'observed', Evidence: 'evidence/s3-response.json', Seen: 'evidence/s3-response.json — `"http_status": 200`'}),
      // A blocked step, given a result.
      entry('S4', {Verdict: 'observed', Evidence: 'evidence/s1-response.json', Seen: 'evidence/s1-response.json — `"http_status": 200`'}),
      // An earlier step's reading, offered as this one's.
      entry('S5', {Verdict: 'pass', Evidence: 'evidence/s1-response.json', Seen: 'evidence/s1-response.json — `"http_status": 200`'}),
      // A step with an expected result, left unjudged.
      entry('S6', {Verdict: 'observed', Evidence: 'evidence/s6-response.json', Seen: 'evidence/s6-response.json — `"http_status": 404`'}),
    ].join('\n'),
    'evidence/s1-response.json': '{\n  "ok": true\n}\n{\n  "http_status": 200\n}\n',
    'evidence/s6-response.json': '{\n  "http_status": 404\n}\n',
  });
  const check = checkEvidence(dir);
  assert.deepEqual([...check.unbacked.keys()], ['S2', 'S3', 'S4', 'S5', 'S6']);
  const problems = step => check.unbacked.get(step).problems.join(' | ');
  assert.match(problems('S2'), /names no evidence file/);
  assert.match(problems('S2'), /has no `Seen` line/);
  assert.match(problems('S3'), /evidence\/s3-response\.json is not in the run's evidence folder/);
  assert.match(problems('S4'), /marks it blocked, and a blocked step is not run/);
  assert.match(problems('S5'), /has no evidence of its own: evidence\/s1-response\.json is S1's/);
  assert.match(problems('S5'), /`Seen` cites evidence\/s1-response\.json, which is S1's evidence/);
  assert.match(problems('S6'), /gives it an expected result, so it is judged pass or fail/);
  assert.match(check.summary, /5 of 6 steps recorded as run are not backed by evidence — S2, S3, S4, S5, S6/);
  done();
});

test('a step that was not run needs no evidence, and a plan step with no entry is named', () => {
  const {dir, done} = run({
    'step-plan.md': plan(['S1', 'api', 'ready'], ['S2', 'api', 'ready'], ['S3', 'browser', 'blocked — Unspecified Q2'], ['S4', 'api', 'ready'], ['S5', 'api', 'ready']),
    'step-results.md': [
      entry('S1', {Verdict: 'not verified', Reason: 'not observed — the request list was empty after the page reloaded', Evidence: 'none'}),
      entry('S2', {Verdict: 'skipped', Reason: 'depends on S1', Evidence: 'none — not executed'}),
      entry('S3', {Verdict: 'blocked', Reason: 'Unspecified Q2 unresolved', Evidence: 'none — not executed'}),
      entry('S4', {Verdict: 'pending', 'Action sent': 'DELETE /orders/1'}),
    ].join('\n'),
  });
  const check = checkEvidence(dir);
  assert.equal(check.counts.judged, 0);
  assert.equal(check.summary, 'no step is recorded as run, so there was nothing to check; 1 step has no entry this check can read — S5');
  assert.deepEqual(check.lines, ['S5: step-results.md has no entry for it under a heading `## S<n>`']);
  assert.deepEqual([...check.unread.keys()], ['S5']);
  done();
  const none = run({});
  assert.equal(checkEvidence(none.dir).summary, 'there is no step-results.md, so nothing was checked');
  none.done();
});

test('a verdict the plan cannot give is not backed, whatever the evidence', () => {
  const {dir, done} = run({
    'step-plan.md': plan(['S1', 'api', 'observe — Unspecified Q1'], ['S2', 'api', 'ready']),
    'step-results.md': [
      entry('S1', {Verdict: 'pass', Evidence: 'evidence/s1-response.json', Seen: 'evidence/s1-response.json — `"ok": true`'}),
      entry('S2', {Verdict: 'pass', Evidence: 'evidence/s2-response.json', Seen: 'evidence/s2-response.json — `"ok": true`'}),
      entry('S9', {Verdict: 'pass', Evidence: 'evidence/s9-response.json', Seen: 'evidence/s9-response.json — `"ok": true`'}),
    ].join('\n'),
    'evidence/s1-response.json': '{"ok": true}', 'evidence/s2-response.json': '{"ok": true, "n": 2}', 'evidence/s9-response.json': '{"ok": true, "n": 9}',
  });
  const check = checkEvidence(dir);
  assert.deepEqual([...check.unbacked.keys()], ['S1', 'S9']);
  assert.match(check.unbacked.get('S1').problems[0], /states no expected result for it, so it cannot pass/);
  assert.match(check.unbacked.get('S9').problems[0], /step-plan\.md has no such step/);
  done();
});

test('evidence has to be there, be the step\'s own, and for a browser step include a screenshot', () => {
  const {root, dir, done} = run({
    'step-plan.md': plan(['S1', 'browser', 'ready'], ['S2', 'browser', 'ready'], ['S3', 'api', 'ready'], ['S4', 'api', 'ready'], ['S5', 'api', 'ready'], ['S6', 'browser', 'ready']),
    'step-results.md': [
      entry('S1', {Verdict: 'pass', Evidence: 'evidence/s1-page.yml', Seen: 'evidence/s1-page.yml — `Status: archived`'}),
      entry('S2', {Verdict: 'pass', Evidence: 'evidence/s2-shot.png', Seen: 'evidence/s2-shot.png — the Archive button is grey'}),
      entry('S3', {Verdict: 'pass', Evidence: 'evidence/s3-response.json', Seen: 'evidence/s3-response.json — `HTTP 404`'}),
      entry('S4', {Verdict: 'pass', Evidence: 'evidence/../../outside.txt', Seen: 'evidence/../../outside.txt — `secret`'}),
      entry('S5', {Verdict: 'pass', Evidence: 'evidence/s5-response.json, evidence/s5-status.txt', Seen: 'evidence/s5-status.txt — `HTTP 404`'}),
      entry('S6', {Verdict: 'pass', Evidence: 'evidence/s6-shot.png, evidence/s6-page.yml', Seen: ['evidence/s6-page.yml — `Status: archived`', 'evidence/s6-shot.png — the badge is green']}),
    ].join('\n'),
    'evidence/s1-page.yml': PAGE, 'evidence/s2-shot.png': PNG, 'evidence/s3-response.json': '', 'evidence/s5-response.json': '', 'evidence/s5-status.txt': 'HTTP 404 text/html\n',
    'evidence/s6-shot.png': PNG, 'evidence/s6-page.yml': PAGE,
  });
  fs.writeFileSync(path.join(root, 'outside.txt'), 'secret');
  const check = checkEvidence(dir);
  assert.deepEqual([...check.unbacked.keys()], ['S1', 'S3', 'S4']);
  assert.deepEqual(check.unbacked.get('S1').problems, ['it is a browser step with no screenshot of its own']);
  assert.match(check.unbacked.get('S3').problems.join(' | '), /no evidence of its own: evidence\/s3-response\.json is empty/);
  assert.ok(check.unbacked.get('S4').problems.every(problem => /not in the run's evidence folder/.test(problem)), 'a path that climbs out names nothing');
  // An empty body beside a status that was saved is a note, not a gap.
  assert.ok(check.lines.includes('S5, a note: evidence/s5-response.json is empty'));
  // Judged from the picture alone: said, and not counted as unbacked.
  assert.match(check.summary, /3 of 6 steps recorded as run are not backed by evidence — S1, S3, S4; 1 judged from a screenshot alone — S2$/);
  // The same screenshot twice is said too: nothing changed, or nothing was run.
  assert.ok(check.lines.some(line => /^S6, a note: evidence\/s6-shot\.png is byte for byte the same as evidence\/s2-shot\.png, S2's evidence$/.test(line)));
  done();
});

test('PR 17 review: what was saved before a step\'s action is not what the step saw', () => {
  const ROW = '- row "QA item 1734 Actions" [ref=e38]:\n  - cell "QA item 1734" [ref=e39]\n';
  const {dir, done} = run({
    'step-plan.md': plan(['S3', 'browser', 'ready'], ['S4', 'browser', 'ready']),
    'step-results.md': [
      // The record as it was, quoted as if it were the result: the list after the delete was never read.
      entry('S3', {Verdict: 'pass', Evidence: 'evidence/s3-before.yml, evidence/s3-shot.png', Seen: 'evidence/s3-before.yml — `row "QA item 1734 Actions"`'}),
      // The same file beside a page read after the action does not stand in for it either.
      entry('S4', {Verdict: 'pass', Evidence: 'evidence/s4-before.yml, evidence/s4-page.yml, evidence/s4-shot.png', Seen: 'evidence/s4-page.yml — `Status: archived`'}),
    ].join('\n'),
    'evidence/s3-before.yml': ROW, 'evidence/s3-shot.png': PNG,
    'evidence/s4-before.yml': ROW, 'evidence/s4-page.yml': PAGE, 'evidence/s4-shot.png': Buffer.concat([PNG, Buffer.from('4')]),
  });
  const check = checkEvidence(dir);
  assert.deepEqual([...check.unbacked.keys()], ['S3']);
  assert.deepEqual(check.unbacked.get('S3').problems, ['`Seen` cites evidence/s3-before.yml, which was saved before the step\'s action and shows nothing of its result']);
  // And it is refused as the entry is added, when the executor can still read the page.
  assert.match(checkEntries(dir, entry('S3', {Verdict: 'pass', Evidence: 'evidence/s3-before.yml, evidence/s3-shot.png', Seen: 'evidence/s3-before.yml — `QA item 1734`'})).flatMap(step => step.problems).join(' | '), /saved before the step's action/);
  done();
});

// What a verifier leaves: a heading for each step that says whether it is confirmed.
const finding = (step, status, fields = {}) => `## ${step} — ${status}\n${Object.entries(fields).map(([name, value]) => `- **${name}:** ${value}`).join('\n')}\n`;

test('the verifier\'s findings are counted from its headings, and only ever withhold', () => {
  const files = {
    'step-plan.md': plan(['S1', 'browser', 'ready'], ['S2', 'api', 'ready'], ['S3', 'api', 'ready'], ['S4', 'api', 'ready'], ['S5', 'api', 'ready']),
    'step-results.md': [
      // As reported: the page said archived, and the entry called that the request.
      entry('S1', {Verdict: 'pass', Evidence: 'evidence/s1-shot.png, evidence/s1-page.yml', Seen: 'evidence/s1-page.yml — `Status: archived`', Observed: 'the request carried status archived'}),
      entry('S2', {Verdict: 'pass', Evidence: 'evidence/s2-response.json', Seen: 'evidence/s2-response.json — `"ok": true`'}),
      entry('S3', {Verdict: 'fail', Evidence: 'evidence/s3-response.json', Seen: 'evidence/s3-response.json — `"ok": false`'}),
      entry('S4', {Verdict: 'skipped', Reason: 'depends on S2, which failed', Evidence: 'none — not executed'}),
      entry('S5', {Verdict: 'not verified', Reason: 'not observed — the response was not JSON', Evidence: 'none'}),
    ].join('\n'),
    'evidence/s1-shot.png': PNG, 'evidence/s1-page.yml': PAGE, 'evidence/s2-response.json': '{"ok": true}', 'evidence/s3-response.json': '{"ok": false}',
  };
  // Every quote is in its file, so the script alone finds nothing.
  const alone = run(files);
  const before = checkEvidence(alone.dir);
  assert.equal(before.counts.unbacked, 0);
  assert.equal(before.verification.present, false);
  assert.match(before.verification.summary, /^not done — there is no verification\.md/);
  assert.equal(checkFile(before).split('\n')[1], `**Verification:** ${before.verification.summary}`);
  alone.done();

  const {dir, done} = run({...files, 'verification.md': [
    '# Verification: t\n\n**Verification:** ✅ everything is fine, all 9 steps confirmed\n',
    finding('S1', 'not confirmed', {'Recorded as': 'pass', Why: 'Expected names the body of `PATCH /api/orders/7`; the only `Seen` line quotes the page, and the browser\'s record has no call that read a request'}),
    finding('S2', 'confirmed', {Action: 'evidence/s2-response.json is the response', Supports: '`"ok": true` is what Expected names'}),
    finding('S3', 'Confirmed'),
    finding('S4', 'not confirmed', {Why: 'S2 passed, so nothing it depends on failed'}),
    finding('S5', 'confirmed'),
  ].join('\n')});
  const check = checkEvidence(dir);
  // The verifier's own summary line is not what is reported: the headings are counted.
  assert.equal(check.verification.summary, '⚠️ the verifier did not confirm 1 of 3 steps recorded as run — S1; and questioned 1 recorded as not run — S4');
  assert.deepEqual([...check.verification.unconfirmed.keys()], ['S1']);
  assert.equal(check.verification.unconfirmed.get('S1').verdict, 'pass');
  assert.equal(check.counts.unconfirmed, 1);
  assert.equal(check.counts.unbacked, 0, 'the script found the quote: what it means was the verifier\'s to say');
  assert.ok(check.lines.some(line => line.startsWith('S1 (recorded as pass), not confirmed by the verifier: Expected names the body of')));
  assert.ok(check.lines.includes('S4 (recorded as skipped), not confirmed by the verifier: S2 passed, so nothing it depends on failed'));
  assert.deepEqual([...check.verification.questioned.keys()], ['S4']);
  assert.equal(check.counts.questioned, 1);
  assert.deepEqual(checkFile(check).split('\n').slice(0, 2), [`**Evidence check:** ${check.summary}`, `**Verification:** ${check.verification.summary}`]);

  // The page marks the step, whatever the report says of it.
  const markdown = '# Walkthrough Report: t\n\n**Status:** ✅ Passed\n\n## Traceability\n| Step | Behavior | Verdict |\n|---|---|---|\n| S1 | B1 | ✅ Pass |\n| S2 | B2 | ✅ Pass |\n\n## S1 — one\n- Verdict: ✅ Pass\n\n## S2 — two\n- Verdict: ✅ Pass\n';
  const {page} = renderPage(markdown, dir, '', check);
  assert.match(page, /<div class="check bad"><p><strong>Evidence check:<\/strong> ✅ all 3 steps recorded as run quote their own evidence[^<]*<\/p><p><strong>Verification:<\/strong> ⚠️ the verifier did not confirm 1 of 3/);
  assert.match(page, new RegExp(`<td class="open">✅ Pass — ${UNCONFIRMED}</td>`));
  assert.match(page, /<td class="pass">✅ Pass<\/td>/);
  assert.match(page, /<h2 id="s1">S1 — one<\/h2>\n<p class="unbacked">Verification: recorded as pass, not confirmed — Expected names the body of/);
  assert.ok(!/<h2 id="s2">S2 — two<\/h2>\n<p class="unbacked">/.test(page));
  const told = renderPage(markdown.replace('| S1 | B1 | ✅ Pass |', '| S1 | B1 | ❔ not verified — recorded as pass, not confirmed: the request was not read |'), dir, '', check).page;
  assert.equal(told.split(UNCONFIRMED).length, 1, 'a report that already says so is not marked twice');
  done();
});

test('a verifier that confirms everything, some of it, or nothing it was asked about', () => {
  const files = {
    'step-results.md': ['S1', 'S2'].map(step => entry(step, {Verdict: 'pass', Evidence: `evidence/${step.toLowerCase()}-response.json`, Seen: `evidence/${step.toLowerCase()}-response.json — \`"ok": true\``})).join('\n'),
    'evidence/s1-response.json': '{"ok": true, "n": 1}', 'evidence/s2-response.json': '{"ok": true, "n": 2}',
  };
  const summary = text => {
    const {dir, done} = run({...files, 'verification.md': text});
    const {verification, counts} = checkEvidence(dir);
    done();
    return [verification.summary, counts.unconfirmed, verification.unread];
  };
  assert.deepEqual(summary(finding('S1', 'confirmed') + finding('S2', 'confirmed')), ['✅ the verifier confirmed all 2 steps recorded as run', 0, []]);
  assert.deepEqual(summary(finding('S1', 'confirmed')), ['✅ the verifier confirmed 1 of 2 steps recorded as run; it gave no finding for 1 — S2', 0, ['S2']]);
  assert.deepEqual(summary('# Verification\n\nAll good.\n'), ['⚠️ verification.md gives no finding for any step recorded as run', 0, ['S1', 'S2']]);
  assert.deepEqual(summary(finding('S1', 'looks fine') + finding('S2', 'pass')), ['⚠️ verification.md gives no finding for any step recorded as run', 0, ['S1', 'S2']]);
  // PR 16 review: a heading that is neither of the two is no finding. Each of these
  // read as confirmed, because the word is in it.
  for (const heading of ['could not be confirmed', 'not-confirmed', 'not yet confirmed', 'unconfirmed', 'confirmed?', 'confirmed, mostly', 'cannot be confirmed from the record']) {
    assert.deepEqual(summary(finding('S1', heading) + finding('S2', heading)), ['⚠️ verification.md gives no finding for any step recorded as run', 0, ['S1', 'S2']], heading);
  }
  assert.deepEqual(summary('## S1 - confirmed\n## S2: Not confirmed  \n- **Why:** x\n'), ['⚠️ the verifier did not confirm 1 of 2 steps recorded as run — S2', 1, []]);
  // A reason is asked for, and its absence is said. Text from the run stays text.
  const {dir, done} = run({...files, 'verification.md': finding('S1', 'not confirmed') + finding('S2', 'not confirmed', {Why: '<script>alert(1)</script>'})});
  const check = checkEvidence(dir);
  assert.equal(check.verification.summary, '⚠️ the verifier did not confirm 2 of 2 steps recorded as run — S1, S2');
  assert.equal(check.verification.unconfirmed.get('S1').why, 'the verifier gave no reason');
  assert.ok(!/<script/i.test(renderPage('# R\n\n## S2 — two\n- Verdict: ✅ Pass\n', dir, '', check).page));
  done();
  // Nothing recorded as run leaves nothing to verify, whatever the file says.
  const none = run({'step-results.md': entry('S1', {Verdict: 'blocked', Reason: 'Q2'}), 'verification.md': finding('S1', 'confirmed')});
  assert.equal(checkEvidence(none.dir).verification.summary, 'no step is recorded as run, so there was nothing to verify');
  none.done();
});

test('an entry is checked as it would stand once added, and only the steps it names', () => {
  const {dir, done} = run({
    'step-plan.md': plan(['S1', 'browser', 'ready'], ['S2', 'browser', 'ready'], ['S3', 'api', 'ready']),
    // S1 was recorded without evidence before anything checked it. That is S1's problem.
    'step-results.md': `# Step Results: t\n\n${entry('S1', {Verdict: 'pass', Observed: 'it worked'})}`,
    'evidence/s2-page.yml': PAGE, 'evidence/s2-archive.png': PNG, 'evidence/s3-response.json': BODY,
  });
  const problems = added => checkEntries(dir, added).map(step => `${step.step} ${step.verdict}: ${step.problems.join(' | ')}`);
  const good = entry('S2', {Verdict: 'pass', Evidence: 'evidence/s2-archive.png, evidence/s2-page.yml', Seen: 'evidence/s2-page.yml — `Status: archived`'});
  assert.deepEqual(problems(good), []);
  // What a request carried, recorded from the page: the quote is in no file of the step's.
  const guess = entry('S2', {Verdict: 'pass', Evidence: 'evidence/s2-archive.png, evidence/s2-page.yml', Seen: 'evidence/s2-request-body.json — `"status": "archived"`'});
  assert.match(problems(guess).join('\n'), /^S2 pass: `Seen` cites evidence\/s2-request-body.json, which is not in the run's evidence folder$/);
  assert.match(problems(good.replace('Status: archived', 'Status: shipped')).join('\n'), /`Seen` quotes `Status: shipped`, which is not in evidence\/s2-page.yml/);
  // Another step's reading, and no reading at all.
  assert.match(problems(entry('S3', {Verdict: 'pass', Evidence: 'evidence/s2-page.yml', Seen: 'evidence/s2-page.yml — `Status: archived`'})).join('\n'), /S3 pass: .*S2's/);
  assert.match(problems(entry('S3', {Verdict: 'fail', Observed: 'the API answered 500'})).join('\n'), /it names no evidence file \| it has no `Seen` line/);
  // A step that was not run records nothing as seen, so there is nothing to check.
  for (const verdict of ['skipped', 'blocked', 'pending', 'not verified']) assert.deepEqual(problems(entry('S3', {Verdict: verdict, Reason: 'not observed — the body'})), []);
  assert.deepEqual(problems(entry('S2', {Verdict: 'not verified', Reason: 'not observed — the request', Evidence: 'evidence/s2-page.yml', Seen: 'evidence/s2-request-body.json — `x`'})), []);
  // Several entries in one addition are each checked, and the last for a step is its result.
  assert.deepEqual(problems(`${guess}\n${good}`), []);
  assert.equal(problems(`${good}\n${entry('S3', {Verdict: 'pass', Evidence: 'evidence/s3-response.json', Seen: 'evidence/s3-response.json — `"state": "shipped"`'})}`).length, 1);
  assert.deepEqual(problems(`# Step Results: t\n\n${entry('S3', {Verdict: 'pass', Evidence: 'evidence/s3-response.json', Seen: 'evidence/s3-response.json — `"state": "archived"`'})}`), []);
  // Nothing is written, and a run with no results file yet is checked the same.
  assert.equal(fs.readFileSync(path.join(dir, 'step-results.md'), 'utf8').includes('S2'), false);
  fs.rmSync(path.join(dir, 'step-results.md'));
  assert.deepEqual(problems(good), []);
  assert.equal(problems(guess).length, 1);
  done();
});

test('PR 16 review: the box is not green when the verifier questions a step recorded as not run', () => {
  const {dir, done} = run({
    'step-plan.md': plan(['S1', 'api', 'ready'], ['S2', 'api', 'ready']),
    'step-results.md': [
      entry('S1', {Verdict: 'pass', Evidence: 'evidence/s1-response.json', Seen: 'evidence/s1-response.json — `"ok": true`'}),
      entry('S2', {Verdict: 'skipped', Reason: 'depends on S1, which failed', Evidence: 'none — not executed'}),
    ].join('\n'),
    'evidence/s1-response.json': '{"ok": true}',
    'verification.md': finding('S1', 'confirmed') + finding('S2', 'not confirmed', {Why: 'S1 passed, so nothing it depends on failed'}),
  });
  const check = checkEvidence(dir);
  assert.equal(check.counts.unbacked + check.counts.unconfirmed, 0);
  assert.match(renderCheck(check), /^<div class="check bad">/);
  const markdown = '# R\n\n| Step | Verdict |\n|---|---|\n| S1 | ✅ Pass |\n| S2 | ⏭ skipped — depends on S1 |\n\n## S2 — two\n- Verdict: skipped\n';
  const {page} = renderPage(markdown, dir, '', check);
  assert.match(page, new RegExp(`<td class="open">⏭ skipped — depends on S1 — ${UNCONFIRMED}</td>`));
  assert.match(page, /<h2 id="s2">S2 — two<\/h2>\n<p class="unbacked">Verification: recorded as skipped, not confirmed — S1 passed, so nothing it depends on failed/);
  assert.match(page, /<td class="pass">✅ Pass<\/td>/);
  done();
});

test('PR 16 review: an entry no check can read is refused when it is added, and counted when it is there', () => {
  const body = fields => Object.entries(fields).map(([name, value]) => `- **${name}:** ${value}`).join('\n');
  const unbacked = {Verdict: 'pass', Observed: 'fine'};
  // Each of these was added unchecked: nothing read it as S2's entry.
  for (const heading of ['### S2 — x', '## Step S2', '## **S2** — x', '##S2', '#### S2', '## 2 — x', '## s2: x'.replace('s2', 'Step 2')]) {
    const problems = unreadableEntries(`${heading}\n${body(unbacked)}\n`);
    assert.match(problems.join('\n'), /is not an entry's: an entry is headed `## S<n> — <title>`/, heading);
    assert.equal(checkEntries('/nowhere', `${heading}\n${body(unbacked)}\n`)[0].unreadable, true, heading);
  }
  assert.match(unreadableEntries(`## S2 — x\n${body({Verdict: '✅'})}\n`).join('\n'), /S2 has a `Verdict` that is none of pass, fail, observed, not verified, blocked, skipped, pending: `✅`/);
  assert.match(unreadableEntries(`## S2 — x\n${body({Observed: 'fine'})}\n`).join('\n'), /S2 has no `Verdict` line/);
  assert.match(unreadableEntries(`${body(unbacked)}\n`).join('\n'), /is under no `## S<n>` heading, so it is no step's/);
  assert.match(unreadableEntries(`# S2 — x\n${body(unbacked)}\n`).join('\n'), /is under no `## S<n>` heading/, 'a title is a title, and holds no entry');
  // What the skill's format gives is read.
  assert.deepEqual(unreadableEntries(`# Step Results: t\n\n${entry('S1', {Verdict: '✅ pass', Evidence: 'none'})}\n${entry('S2', {Verdict: 'not verified — not observed'})}`), []);
  assert.deepEqual(unreadableEntries('## S3 — x\n- **Verdict:** skipped\n  a second line of the reason\n\n## S4 — y\n* Verdict: Blocked\n'), []);
  assert.match(unreadableEntries('## s4 — y\n- **Verdict:** blocked\n').join('\n'), /is not an entry's/, 'the step is written S4, as every reader of the file expects');
  assert.deepEqual(unreadableEntries(''), []);

  // Entries of that kind already in the file: the steps have no result, and the page
  // says so of any row the report gives a result.
  const {dir, done} = run({
    'step-plan.md': plan(['S1', 'api', 'ready'], ['S2', 'api', 'ready'], ['S3', 'api', 'ready'], ['S4', 'api', 'ready']),
    'step-results.md': [
      entry('S1', {Verdict: 'pass', Evidence: 'evidence/s1-response.json', Seen: 'evidence/s1-response.json — `"ok": true`'}),
      `### S2 — x\n${body(unbacked)}\n`,
      entry('S3', {Verdict: '✅', Observed: 'fine'}),
    ].join('\n'),
    'evidence/s1-response.json': '{"ok": true}',
  });
  const check = checkEvidence(dir);
  assert.equal(check.summary, '⚠️ the 1 step recorded as run quotes its own evidence; 3 steps have no entry this check can read — S2, S3, S4');
  assert.deepEqual([...check.unread.keys()], ['S2', 'S3', 'S4']);
  assert.equal(check.counts.unread, 3);
  assert.ok(check.lines.includes('S3: its entry in step-results.md has no `Verdict` that is one of pass, fail, observed, not verified, blocked, skipped, pending'));
  const markdown = '# R\n\n| Step | Verdict |\n|---|---|\n| S1 | ✅ Pass |\n| S2 | ✅ Pass |\n| S3 | ❌ Fail |\n| S4 | ❔ not verified — not run |\n\n## S2 — two\n- Verdict: ✅ Pass\n';
  const {page} = renderPage(markdown, dir, '', check);
  assert.match(page, /<div class="check bad">/);
  assert.match(page, new RegExp(`<td class="open">✅ Pass — ${UNREAD}</td>`));
  assert.match(page, new RegExp(`<td class="open">❌ Fail — ${UNREAD}</td>`));
  assert.match(page, /<td class="open">❔ not verified — not run<\/td>/, 'a row that claims no result is left as it is');
  assert.match(page, /<td class="pass">✅ Pass<\/td>/);
  assert.match(page, /<h2 id="s2">S2 — two<\/h2>\n<p class="unbacked">Evidence check: step-results.md has no entry for it under a heading `## S&lt;n&gt;`, so nothing recorded stands behind what is said of it here/);
  done();
});

test('without a plan the evidence is still checked', () => {
  const {dir, done} = run({
    'step-results.md': entry('S1', {Verdict: 'observed', Evidence: 'evidence/s1-output.txt', Seen: 'evidence/s1-output.txt — `2 invites`'}),
    'evidence/s1-output.txt': 'alice@example.com\nbob@example.com\n2 invites\n',
  });
  assert.equal(checkEvidence(dir).counts.unbacked, 0);
  done();
});

test('the page shows the check itself, whatever the report says of the step', () => {
  const payload = '<script>alert(1)</script>';
  const {dir, done} = run({
    'step-plan.md': plan(['S1', 'api', 'ready'], ['S2', 'api', 'ready']),
    'step-results.md': [
      entry('S1', {Verdict: 'pass', Evidence: 'evidence/s1-response.json', Seen: 'evidence/s1-response.json — `"ok": true`'}),
      entry('S2', {Verdict: 'pass', Evidence: 'evidence/s2-response.json', Seen: `evidence/s2-response.json — \`${payload}\``}),
    ].join('\n'),
    'evidence/s1-response.json': '{"ok": true}', 'evidence/s2-response.json': '{"ok": false}',
  });
  // A report that calls both steps passed.
  const markdown = '# Walkthrough Report: t\n\n**Status:** ✅ Passed — every step passed\n\n## Traceability\n| Step | Behavior | Verdict |\n|---|---|---|\n| S1 | B1 | ✅ Pass |\n| S2 | B2 | ✅ Pass |\n\n## S1 — one\n- Verdict: ✅ Pass\n- Evidence: evidence/s1-response.json\n\n## S2 — two\n- Verdict: ✅ Pass\n- Evidence: evidence/s2-response.json\n';
  const {page} = renderPage(markdown, dir, '', checkEvidence(dir));
  assert.ok(!/<script/i.test(page), 'a quote is text from the system under test');
  assert.match(page, /<\/h1>\n<div class="check bad"><p><strong>Evidence check:<\/strong> ⚠️ 1 of 2 steps recorded as run is not backed by evidence — S2<\/p>/);
  assert.match(page, new RegExp(`<td class="open">✅ Pass — ${UNBACKED}</td>`), 'the row the report called a pass');
  assert.match(page, /<td class="pass">✅ Pass<\/td>/, 'the backed step is left as the report has it');
  assert.match(page, /<h2 id="s2">S2 — two<\/h2>\n<p class="unbacked">Evidence check: recorded as pass, not backed by evidence — /);
  assert.ok(!/<h2 id="s1">S1 — one<\/h2>\n<p class="unbacked">/.test(page));
  // A report that already says so is not marked twice.
  const told = renderPage(markdown.replace('| S2 | B2 | ✅ Pass |', '| S2 | B2 | ❔ not verified — recorded as pass, not backed by evidence |'), dir, '', checkEvidence(dir)).page;
  assert.equal(told.split(UNBACKED).length, 1);
  assert.match(told, /<td class="open">❔ not verified — recorded as pass, not backed by evidence<\/td>/);
  // Without a check the page is what it was.
  assert.ok(!renderPage(markdown, dir).page.includes('Evidence check'));
  done();
});

test('the script prints the check and leaves it in a file whose first line is the result', () => {
  const {dir, done} = run({
    'walkthrough-report.md': '# Walkthrough Report: t\n\n## S1 — one\n- Evidence: evidence/s1-response.json\n',
    'step-plan.md': plan(['S1', 'api', 'ready']),
    'step-results.md': entry('S1', {Verdict: 'pass', Evidence: 'evidence/s1-response.json', Observed: 'the body carried status'}),
    'evidence/s1-response.json': '{"ok": true}',
  });
  const result = spawnSync(process.execPath, [script, dir], {encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
  const printed = result.stdout.trim().split('\n');
  assert.match(printed[0], /walkthrough-report\.html: 0 screenshots and 1 text files embedded, 0 withheld, 0 not embedded$/);
  assert.equal(printed[1], 'evidence check: ⚠️ 1 of 1 steps recorded as run is not backed by evidence — S1');
  assert.match(printed[2], /^verification: not done — there is no verification\.md/);
  assert.equal(printed[3], '- S1 (recorded as pass): it has no `Seen` line, so nothing ties what it says it observed to its evidence');
  const file = fs.readFileSync(path.join(dir, CHECK_FILE), 'utf8');
  assert.equal(file.split('\n')[0], '**Evidence check:** ⚠️ 1 of 1 steps recorded as run is not backed by evidence — S1');
  assert.match(file.split('\n')[1], /^\*\*Verification:\*\* not done — /);
  assert.equal(file, checkFile(checkEvidence(dir)));
  assert.match(fs.readFileSync(path.join(dir, 'walkthrough-report.html'), 'utf8'), /<div class="check bad">/);
  done();
});
