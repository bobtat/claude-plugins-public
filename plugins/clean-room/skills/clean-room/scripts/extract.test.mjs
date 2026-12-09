import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseDoc} from './markdown.mjs';
import {parseRanges, extract, assertDisjoint, outline} from './extract.mjs';
import {PLAN, OWNER_DECISIONS} from './fixtures.mjs';

const doc = parseDoc(['# T', '', '## Goals', 'g1', '', '## Decisions', '| D | Why |', '|---|---|',
  '| mine | user chose |', '| theirs | author chose |', '| also mine | user chose |', '',
  '## Triage pane', '```js', 'code', '```', 'tail', ''].join('\n'));   // 17 lines

test('ranges parse and reject', () => {
  assert.deepEqual(parseRanges('3-4,9', 18), [[3, 4], [9, 9]]);
  assert.deepEqual(parseRanges('all', 18), [[1, 18]]);
  for (const bad of ['', 'x', '0-2', '4-3', '5-9,3', '3-6,6-8', '17-19']) assert.throws(() => parseRanges(bad, 18), bad);
});
test('selected lines are copied byte for byte', () => {
  assert.equal(extract(doc, [[3, 4]]), '## Goals\ng1\n');
});
test('no heading is added: a heading can name a chosen component', () => {
  assert.equal(extract(doc, [[4, 4]]), 'g1\n');
  assert.equal(extract(doc, [[17, 17]]), 'tail\n');
});
test('rows picked from inside a table get its header, once, and stay one table', () => {
  assert.equal(extract(doc, [[9, 9], [11, 11]]), '| D | Why |\n|---|---|\n| mine | user chose |\n| also mine | user chose |\n');
});
test('a range that splits a table header still yields a whole header', () => {
  assert.equal(extract(doc, [[8, 9]]), '| D | Why |\n|---|---|\n| mine | user chose |\n');
  assert.equal(extract(doc, [[7, 7]]), '| D | Why |\n|---|---|\n');
});
test('separate ranges are parted by exactly one blank line', () => {
  assert.equal(extract(doc, [[3, 4], [17, 17]]), '## Goals\ng1\n\ntail\n');
  assert.equal(extract(doc, [[3, 5], [17, 17]]), '## Goals\ng1\n\ntail\n');
  assert.equal(extract(doc, [[3, 3], [4, 4]]), '## Goals\ng1\n');
});
test('a range that splits a fence is refused, a whole fence is not', () => {
  assert.throws(() => extract(doc, [[13, 15]]), /fence.*14/);
  assert.equal(extract(doc, [[14, 16]]), '```js\ncode\n```\n');
});
test('CRLF source: copied lines and the added blank both use CRLF, mark dropped', () => {
  const d = parseDoc('﻿## A\r\none\r\ntwo\r\nthree\r\n');
  assert.equal(extract(d, [[2, 2], [4, 4]]), 'one\r\n\r\nthree\r\n');
});
test('the same line cannot go to both sides', () => {
  assert.throws(() => assertDisjoint([{file: 'a.md', ranges: [[1, 5]]}], [{file: 'a.md', ranges: [[5, 9]]}]), /a\.md.*5/);
  assertDisjoint([{file: 'a.md', ranges: [[1, 5]]}], [{file: 'b.md', ranges: [[1, 5]]}]);
});

const plan = parseDoc(PLAN);

test('outline keeps the pre-task text and each task\'s heading, Files and Interfaces', () => {
  const {text, hasTasks} = outline(plan, []);
  assert.equal(hasTasks, true);
  assert.match(text, /## File Structure/); assert.match(text, /### Task 1: Parser/);
  assert.match(text, /\*\*Files:\*\*\n- Create: `a\.mjs`/); assert.match(text, /- Produces: `parse\(\)`/);
  assert.match(text, /### Task 2: Writer\n\n\*\*Files:\*\*\n- Modify: `b\.mjs`/);
  assert.doesNotMatch(text, /Step 1|- \[ \]/);
});
test('skipped ranges are left out of the outline', () => {
  assert.doesNotMatch(outline(plan, [OWNER_DECISIONS]).text, /Owner decisions|CSV only/);
  assert.match(outline(plan, []).text, /Owner decisions/);
});
test('a Files block that starts after a blank line is still taken whole', () => {
  const p = parseDoc('### Task 1: A\n\n**Files:**\n\n- Create: `a.mjs`\n- Test: `a.test.mjs`\n\n- [ ] **Step 1: x**\n');
  const {text} = outline(p, []);
  assert.match(text, /- Create: `a\.mjs`\n- Test: `a\.test\.mjs`/); assert.doesNotMatch(text, /Step 1/);
});
test('a plan with no tasks is returned whole and says so', () => {
  assert.deepEqual(outline(parseDoc('# P\n\nprose\n'), []), {text: '# P\n\nprose\n', hasTasks: false});
});
test('a Files line with its content beside it does not bring the task\'s steps into the outline', () => {
  const p = parseDoc('# P\n\n### Task 1: a\n\n**Files:** a.mjs, a.test.mjs\n\n- [ ] Step 1: write tests that check the header row\n\n**Interfaces:**\n\n- `a()` returns rows\n\n- [ ] Step 2: more\n');
  const {text} = outline(p, []);
  assert.match(text, /\*\*Files:\*\* a\.mjs, a\.test\.mjs/); assert.match(text, /`a\(\)` returns rows/);
  assert.doesNotMatch(text, /Step 1|Step 2/);
});
test('a task\'s steps written straight under its file list, with no blank line, stay out of the outline', () => {
  const steps = '- [ ] **Step 1: write the failing test for the streaming writer**\n\n```js\ntest()\n```\n- [x] **Step 2: run it**\n';
  for (const files of ['**Files:**\n- Create: a.mjs\n- Test: a.test.mjs\n', '**Files:**\n\n- Create: a.mjs\n- Test: a.test.mjs\n', '**Files:** a.mjs\n', '**Files:**\n* Create: a.mjs\n- Test: a.test.mjs\n']) {
    for (const box of [steps, steps.replaceAll('- [', '* ['), steps.replaceAll('- [', '  - [')]) {
      const {text} = outline(parseDoc(`# P\n\n### Task 1: Writer\n\n${files}${box}\n**Interfaces:**\n- write(rows)\n- [ ] **Step 3: commit**\n\n### Task 2: Route\n\n**Files:**\n- Modify: b.mjs\n`), []);
      assert.doesNotMatch(text, /Step \d|failing test|test\(\)/, JSON.stringify(files + box));
      for (const kept of ['a.mjs', 'write(rows)', 'Modify: b.mjs', '### Task 2: Route']) assert.ok(text.includes(kept), `${kept} in ${JSON.stringify(text)}`);
    }
  }
  // A file entry that only looks like a box, or a box in ordinary prose, is not a step.
  assert.match(outline(parseDoc('### Task 1: T\n\n**Files:**\n- Create: [x].mjs\n- Modify: lib/[ ]a.mjs\n'), []).text, /\[x\]\.mjs\n- Modify: lib\/\[ \]a\.mjs/);
});
