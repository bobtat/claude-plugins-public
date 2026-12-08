import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseDoc, slice} from './markdown.mjs';
import {SPEC, PLAN} from './fixtures.mjs';

test('lines keep their terminators and the mark is dropped', () => {
  const d = parseDoc('﻿# T\r\n\r\nbody\r\n');
  assert.equal(d.bom, true); assert.equal(d.eol, '\r\n');
  assert.deepEqual(d.raw, ['# T\r\n', '\r\n', 'body\r\n']);
  assert.equal(slice(d, 1, 3), '# T\r\n\r\nbody\r\n');
});
test('a heading inside a fence is not a heading', () => {
  const d = parseDoc('## A\n```\n## not\n```\n~~~~\n```\n## nor\n~~~~\n## B\n');
  assert.deepEqual(d.headings.map(h => [h.line, h.level, h.text]), [[1, 2, 'A'], [9, 2, 'B']]);
  assert.deepEqual(d.fences, [{start: 2, end: 4}, {start: 5, end: 8}]);
});
test('an unclosed fence runs to the last line', () => {
  assert.deepEqual(parseDoc('a\n```\nb\n').fences, [{start: 2, end: 3}]);
});
test('tables are found with their delimiter row', () => {
  const d = parseDoc('x\n| A | B |\n|---|:-:|\n| 1 | 2 |\n| 3 | 4 |\n\ny\n');
  assert.deepEqual(d.tables, [{start: 2, headerEnd: 3, end: 5}]);
});
test('heading text keeps non-ASCII and drops closing hashes', () => {
  assert.equal(parseDoc('## Décisions — 決定 ##\n').headings[0].text, 'Décisions — 決定');
});
test('two headings with the same text are both kept, each with its line', () => {
  assert.deepEqual(parseDoc('## Notes\na\n## Notes\nb\n').headings.map(h => h.line), [1, 3]);
});
test('a last line with no terminator is kept as it is', () => {
  assert.deepEqual(parseDoc('a\nb').raw, ['a\n', 'b']);
});
test('the fixture texts have the line counts the other tests rely on', () => {
  assert.equal(parseDoc(SPEC).raw.length, 12); assert.equal(parseDoc(PLAN).raw.length, 28);
});
