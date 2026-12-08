#!/usr/bin/env node
// Lists the clean-room runs for one repository, oldest first: directory, state, and check file.
// usage: runs.mjs <repo dir> [<created at or after, ISO time>]
import fs from 'node:fs';
import path from 'node:path';
import {canon, same, runsRoot} from '../../plugins/clean-room/skills/clean-room/scripts/run.mjs';

const [repo, since = ''] = process.argv.slice(2);
if (!repo) {
  process.stderr.write('usage: runs.mjs <repo dir> [<ISO time>]\n');
  process.exit(2);
}
const root = runsRoot();
const names = fs.existsSync(root) ? fs.readdirSync(root).sort() : [];
for (const name of names) {
  let run;
  try {
    run = JSON.parse(fs.readFileSync(path.join(root, name, 'run.json'), 'utf8'));
  } catch {
    continue;
  }
  if (!same(run.repo, canon(repo)) || run.created < since) continue;
  process.stdout.write(`${run.dir}\t${run.replay ? 'replay' : run.kind}\t${run.state}\t${run.checkFile ?? '-'}\n`);
}
