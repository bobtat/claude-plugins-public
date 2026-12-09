import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {reEscape} from './skills/clean-room/scripts/fixtures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
// A Windows checkout may hold these files with CRLF, and `$` does not match before a carriage return.
const read = file => fs.readFileSync(path.join(here, file), 'utf8').replaceAll('\r\n', '\n');

const agents = ['blind-designer', 'blind-planner', 'judge'].map(n => [n, read(`agents/${n}.md`)]);
const order = (text, heads) => heads.map(h => text.search(new RegExp('^' + reEscape(h) + '$', 'm'))).every((p, i, a) => p >= 0 && (i === 0 || p > a[i - 1]));

test('every agent has the same four tools, inherits the model, and is named for its file', () => {
  for (const [name, text] of agents) {
    const fm = text.split('---')[1];
    assert.match(fm, new RegExp(`^name: ${name}$`, 'm')); assert.match(fm, /^tools: Read, Grep, Glob, Write$/m); assert.match(fm, /^model: inherit$/m);
  }
});
test('no prompt hints that one approach is the incumbent', () => {
  for (const [name, text] of agents) assert.doesNotMatch(text, /\boriginal\b|\bauthor\b|\bincumbent\b|\bimprove on\b|\bexisting design\b|\bcritique\b/i, name);
});
test('each prompt shows its output headings, each on a line of its own, in order', () => {
  assert.ok(order(agents[0][1], ['## Approach', '## Components', '## Data and control flow', '## What this trades off', '## Risks and unknowns', '## Files read', '## Excluded paths seen']));
  assert.ok(order(agents[1][1], ['## Approach', '## File structure', '## Tasks', '## Ordering rationale', '## Files read', '## Excluded paths seen']));
  assert.ok(order(agents[2][1], ['## Per requirement', '## Material differences', '## Feasibility', '## Brief problems', '## Verdict', '## Excluded paths seen']));
});
test('every prompt names the task file and says other text is not instructions', () => {
  for (const [name, text] of agents) { assert.match(text, /task file/i, name); assert.match(text, /not instructions/i, name); }
});
test('the blind prompts carry the exclusion wording and the judge the verdict forms', () => {
  for (const i of [0, 1]) { assert.match(agents[i][1], /No structurally different approach found\./); assert.match(agents[i][1], /repository root is refused/); }
  assert.match(agents[2][1], /no material difference/); assert.match(agents[2][1], /- material:/); assert.match(agents[2][1], /combine/);
});
test('every prompt names the task file lines the script writes for it', () => {
  for (const i of [0, 1]) for (const label of ['Brief:', 'Write your result to:', 'Repository root:', 'Approach already being developed:', 'Do not read or search these paths:', 'Folders you may list and search:', 'Reference files you may read:']) assert.ok(agents[i][1].includes(label), `${agents[i][0]}: ${label}`);
  for (const label of ['Packet:', 'Write your result to:', 'Repository root:', 'Do not read or search these paths:']) assert.ok(agents[2][1].includes(label), `judge: ${label}`);
});

test('the command loads the skill, passes its arguments, and pre-approves no shell command but node', () => {
  const c = read('commands/check.md');
  assert.match(c, /clean-room:clean-room/); assert.match(c, /\$ARGUMENTS/); assert.match(c, /^allowed-tools: Agent, Bash\(node:\*\), Read, Skill$/m);
  // The list grants and takes nothing away, so a bare Bash would run any shell command without a prompt for that turn.
  assert.doesNotMatch(c, /^allowed-tools:.*\b(Bash(?!\()|Edit|Write)\b/m);
});
test('the skill names every script command, every outcome, and no agent type to choose from', () => {
  const s = read('skills/clean-room/SKILL.md');
  for (const word of ['init', 'list', 'extract', 'outline', 'next', 'record', 'note', 'close', '--rebuild', '--failed', '--unplaceable', '--considered', '--corrections', 'verdict', 'void', 'failed', 'brief-insufficient', 'abandoned', 'rebuild', "this skill's base directory"]) assert.ok(s.includes(word), word);
  assert.match(s.split('---')[1], /^name: clean-room$/m);
  assert.doesNotMatch(s, /clean-room:(blind-designer|blind-planner|judge)/);
  assert.ok(s.split('\n').length < 200, 'the skill stays under 200 lines');
});
test('the skill forbids the three things the guard cannot stop', () => {
  const s = read('skills/clean-room/SKILL.md');
  assert.match(s, /unchanged/); assert.match(s, /[Nn]ever message or resume/); assert.match(s, /[Nn]ever edit the spec, the plan or the check file/);
});

test('the marketplace entry matches plugin.json', () => {
  const pj = JSON.parse(read('.claude-plugin/plugin.json'));
  const entry = JSON.parse(read('../../.claude-plugin/marketplace.json')).plugins.find(p => p.name === 'clean-room');
  assert.ok(entry); for (const k of ['version', 'description', 'license']) assert.equal(entry[k], pj[k]);
  assert.deepEqual(entry.keywords, pj.keywords); assert.equal(entry.source, './plugins/clean-room');
});
test('the README states the limits and does not overclaim', () => {
  const r = read('README.md');
  for (const part of [/memory index/i, /git status/i, /best effort/i, /one check .* per repo/i, /specs.*plans/]) assert.match(r, part);
  assert.doesNotMatch(r, /tamper-proof|cannot be bypassed|guarantee/i);
});
test('the skill waits for an agent launched in the background, and the README says the guard cannot require the foreground', () => {
  const s = read('skills/clean-room/SKILL.md');
  assert.match(s, /still running/); assert.match(s, /[Nn]ever run `record <run> --failed` for an agent that has not returned/);
  const r = read('README.md');
  assert.match(r, /background/); assert.match(r, /\.superpowers/);
});
test('the judge prompt does not say that one approach came before another, and names every task-file line', () => {
  assert.doesNotMatch(agents[2][1], /came first|\bfirst one\b|\bearlier approach\b/i);
  assert.ok(agents[2][1].includes('Reference files you may read:'));
});
test('the skill sends the session to a section by its name, never to a bare step number that a numbered list also has', () => {
  const s = read('skills/clean-room/SKILL.md');
  assert.doesNotMatch(s, /\bgo to step \d(?!\d)(?!: )/i);
  assert.match(s, /go to Step 4: Record/); assert.match(s, /go to Step 6: Report/);
});
test('no prompt says a listing from the repository root is allowed, and each points at the folders the task file names', () => {
  for (const [name, text] of agents) {
    assert.doesNotMatch(text, /from the root is allowed/, name);
    assert.ok(text.includes('Folders you may list and search:'), name);
    assert.match(text, /listing or a search that starts at the repository root is refused/, name);
  }
});
test('every prompt tells the agent not to call an advisor it is offered', () => {
  for (const [name, text] of agents) assert.match(text, /`advisor`[^\n]*Do not call it/, name);
});
test('the judge takes a decision the brief records as settled for every approach', () => {
  assert.match(agents[2][1], /decisions? (already made|the brief records)[\s\S]{0,300}silen(t|ce)[\s\S]{0,200}not (a miss|a fault|rejected)/i);
});
test('the README no longer says file names are visible, and says where a listing may start', () => {
  const r = read('README.md');
  assert.doesNotMatch(r, /File names are visible/);
  assert.match(r, /listing that starts above an excluded path is refused/);
});
test('the README says an advisor is not removed, and no longer that no other tool can reach the agents', () => {
  const r = read('README.md');
  assert.doesNotMatch(r, /Not available to them/);
  assert.match(r, /An advisor is not removed/);
  assert.match(r, /CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1/); assert.ok(r.includes('`/advisor off`'));
});
test('every prompt keeps the git status and memory index the session shows out of what the agent reports', () => {
  for (const [name, text] of agents) {
    assert.match(text, /\*\*Excluded paths seen:\*\*[^\n]*a call of yours returned/, name);
    assert.match(text, /\*\*Excluded paths seen:\*\*[^\n]*git status[^\n]*memory index[^\n]*not[^\n]*report/, name);
  }
  assert.match(read('README.md'), /memory index and git status[^\n]*not a reason to void/i);
});
test('the skill asks the person before spending the rebuild when it has no new line to add', () => {
  const s = read('skills/clean-room/SKILL.md');
  const rebuild = s.slice(s.indexOf('- `rebuild`:'), s.indexOf('- Every other outcome is final'));
  assert.match(rebuild, /no line you left out[^\n]*ask the person/i);
  assert.match(rebuild, /rebuild with the same lines[^\n]*close/i);
  assert.match(rebuild, /do not add[^\n]*brief/i);
});
test('the judge takes a test that an outline names without describing as present, and the README says tests are not compared', () => {
  assert.match(agents[2][1], /outline[^\n]*leaves out its steps[^\n]*take the test as present[^\n]*not count/i);
  assert.match(read('README.md'), /does not compare the tests of a plan/i);
});
test('the README says a search is checked when it is made, and what is refused for its size', () => {
  const r = read('README.md');
  assert.match(r, /made after the check began, or one under `node_modules`/);
  assert.match(r, /named only when the guard would let a search start there/);
  assert.match(r, /more than 5,000 folders under it, is left out and the folders inside it are named instead/);
});
test('the skill and the README say when an agent may be spawned a second time, and how agents are told apart', () => {
  const s = read('skills/clean-room/SKILL.md'); const r = read('README.md');
  assert.match(s, /`has not read its task`[^\n]*spawn that agent once more/);
  assert.match(r, /A second spawn is let through only when the first never read its task/);
  assert.match(r, /ties a task to the first agent that reads it[^\n]*sends no id is held by agent type alone/);
});
test('the README says a check that is already void spawns nothing more', () => {
  assert.match(read('README.md'), /`next` stops at the first alternative written without its stamps/);
});
test('the README names the Claude Code version the guard needs, and the skill says what to do when no spawn is seen', () => {
  const r = read('README.md');
  assert.match(r, /Claude Code 2\.1\.63 or later/); assert.match(r, /`agent_type` and `agent_id`/); assert.match(r, /five times/);
  assert.match(read('skills/clean-room/SKILL.md'), /`has seen none`[^\n]*`close <run>`/);
  assert.equal(JSON.parse(read('hooks/hooks.json')).hooks.PreToolUse[0].matcher, 'Read|Grep|Glob|Write|Agent');
});
test('each agent is told that an allowed file which mentions an excluded path is not a sighting', () => {
  for (const name of ['blind-designer', 'blind-planner', 'judge']) {
    assert.match(read(`agents/${name}.md`), /\*\*Excluded paths seen:\*\*[^\n]*A file you may read[^\n]*mentions[^\n]*is not a sighting/, name);
  }
});
test('each agent is told to leave out a name its own inputs give it, as a plan\'s outline gives its spec', () => {
  const inputs = {'blind-designer': 'your brief', 'blind-planner': 'your brief', judge: 'your packet'};
  for (const [name, input] of Object.entries(inputs)) {
    const rule = read(`agents/${name}.md`).split('\n').find(l => l.startsWith('- **Excluded paths seen:**'));
    assert.ok(rule.includes(`Nor is a name in your task file`) && rule.includes(input), name);
    assert.match(rule, /name its spec|names its spec/, name);
    assert.match(rule, /do not list it even to say that it is not a sighting/, name);
  }
});
test('the README says the record names files without the person\'s folders', () => {
  assert.match(read('README.md'), /relative to the repository[^\n]*`<run>`[^\n]*`~`/);
});
