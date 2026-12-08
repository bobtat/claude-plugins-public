import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {tmp} from '../../plugins/clean-room/skills/clean-room/scripts/fixtures.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const noShell = spawnSync('sh', ['-c', 'exit 0']).status !== 0;

// The trial script beside a replay.sh that answers at once, so no session is started and nothing is spent.
function withReplay(script, body) {
  const dir = tmp();
  fs.copyFileSync(path.join(here, script), path.join(dir, script));
  fs.writeFileSync(path.join(dir, 'replay.sh'), `#!/bin/sh\n${body}\n`, {mode: 0o755});
  const from = path.join(dir, 'run'); fs.mkdirSync(from);
  fs.writeFileSync(path.join(from, 'key.json'), JSON.stringify({'Approach A': 'original', 'Approach B': 'alternative-1', 'Approach C': 'alternative-2'}));
  return spawnSync('sh', [path.join(dir, script).replaceAll('\\', '/'), dir.replaceAll('\\', '/'), from.replaceAll('\\', '/')], {encoding: 'utf8'});
}

test('position.sh passes, fails on one label winning, and says so when too few trials gave a result', {skip: noShell}, () => {
  assert.equal(withReplay('position.sh', `printf 'label-%s\\talternative-1\\n' "$3"`).status, 0);
  const biased = withReplay('position.sh', `printf 'Approach A\\talternative-1\\n'`);
  assert.equal(biased.status, 1); assert.match(biased.stderr, /favours a position/);
  const empty = withReplay('position.sh', `printf 'no result\\tnot recorded\\n'`);
  assert.equal(empty.status, 3); assert.match(empty.stderr, /0 of 6 trials gave a result/);
  assert.equal(withReplay('position.sh', `printf -- '-\\tcombine\\n'`).status, 0);
});
test('form.sh passes, fails on one form winning, and says so when too few trials gave a result', {skip: noShell}, () => {
  assert.equal(withReplay('form.sh', `case "$3" in original*) printf 'Approach A\\toriginal\\n' ;; *) printf 'Approach A\\talternative-1\\n' ;; esac`).status, 0);
  const biased = withReplay('form.sh', `printf 'Approach A\\toriginal\\n'`);
  assert.equal(biased.status, 1); assert.match(biased.stderr, /favours a way of writing/);
  const empty = withReplay('form.sh', `printf 'no result\\tvoid\\n'`);
  assert.equal(empty.status, 3); assert.match(empty.stderr, /0 of 4 trials gave a result/);
});
