import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {checkClick, IRREVERSIBLE_WORDS, lastPage, parseTree, pendingProblems, readLocator, readPlan, requestsIn, writesSomething} from './click-check.mjs';
import {decide, isFormRefusal, nextStep} from './target-guard.mjs';

const posix = p => p.split(path.sep).join('/');
const join = (...parts) => posix(path.join(...parts));
const CLICK = 'mcp__plugin_agentic-qa_playwright__browser_click';
const settings = {allowed_hosts: ['staging.example.com'], allowed_commands: []};

const PLAN = ({grant = 'yes — granted at User Gate', s3 = {}} = {}) => `# Step Plan: items

**Behavior spec:** behavior-spec.md   **Intake:** intake.md
**Pre-authorized (contained/irreversible):** ${grant}

## Step detail
### S1 — add an item
- **Behaviors:** B1
- **Surface:** browser
- **Action:** add an item named for this run
- **Reversibility:** reversible
- **Status:** ready

### S2 — narrow the list
- **Behaviors:** B2
- **Surface:** browser
- **Action:** remove the filter chip "Paid" with its button "Remove filter"
- **Reversibility:** reversible
- **Status:** ready

### S3 — delete the item
- **Behaviors:** ${s3.behaviors ?? 'B3'}
- **Surface:** browser
- **Action:** open the row menu of the item S1 created and choose menuitem "Delete"
- **Reversibility:** ${s3.reversibility ?? 'irreversible'}
- **Containment:** ${s3.containment ?? 'contained'}
- **Acts on:** ${s3.actsOn ?? 'the item S1 created (S1\'s Outputs: item_name)'}
- **Depends on:** S1
- **Status:** ready
`;

// The page of the reported run: a list whose rows each have a menu, one of them open.
const PAGE = `- generic [ref=e1]:
  - navigation "Main" [ref=e2]:
    - list [ref=e3]:
      - listitem [ref=e4]:
        - link "Items" [ref=e5]
  - main [ref=e6]:
    - button "Remove filter" [ref=e7]
    - table "Items" [ref=e10]:
      - rowgroup [ref=e15]:
        - row "Seeded item B Actions" [ref=e20]:
          - cell "Seeded item B" [ref=e21]
          - cell [ref=e22]:
            - button "Actions" [expanded] [ref=e23]
        - row "QA item 1734 Actions" [ref=e38]:
          - cell "QA item 1734" [ref=e39]
          - cell [ref=e40]:
            - button "Actions" [ref=e41]
  - menu "Item actions" [ref=e29]:
    - menuitem "Rename" [ref=e30]
    - menuitem "Delete" [ref=e31]
`;
const ROW = `- row "QA item 1734 Actions" [ref=e38]:
  - cell "QA item 1734" [ref=e39]
  - cell [ref=e40]:
    - button "Actions" [ref=e41]
`;

function layout(plan = PLAN()) {
  const root = posix(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'click-'))));
  const run = join(root, 'walkthrough-ABC-1');
  const home = join(root, 'home');
  const out = join(home, '.cache', 'agentic-qa', 'playwright-output');
  const project = join(root, 'project');
  for (const dir of [join(run, 'evidence'), join(out, 'session-1'), project]) fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(join(run, 'intake.md'), '');
  fs.writeFileSync(join(run, 'step-plan.md'), plan);
  const env = {CLAUDE_PLUGIN_DATA: join(home, '.claude', 'plugins', 'data', 'agentic-qa')};
  const call = (tool_name, tool_input) => decide({agent_type: 'agentic-qa:step-executor', tool_name, tool_input, cwd: project, session_id: 'sess-1'}, settings, env);
  const page = text => fs.writeFileSync(join(out, 'session-1', 'session.md'), [
    '### Tool call: browser_take_screenshot', '- Args', '```json', `{\n  "filename": "${out}/walkthrough-ABC-1-s1-list.png"\n}`, '```',
    '### Tool call: browser_click', '- Args', '```json', '{\n  "target": "e23"\n}', '```', '- Result', '```json',
    `{\n  "code": "await page.click();",\n  "snapshot": ${JSON.stringify(text)}\n}`, '```', ''].join('\n'));
  return {
    root, run, out, project, page,
    click: (target, element) => call(CLICK, element === undefined ? {target} : {target, element}),
    // The guard only answers: an entry it lets through is then written, as the shell would.
    add: entry => {
      const reason = call('Bash', {command: `cat >> ${run}/step-results.md <<'ENTRY'\n${entry}\nENTRY`});
      if (reason === null) fs.appendFileSync(join(run, 'step-results.md'), `${entry}\n`);
      return reason;
    },
    // An entry as an earlier, checked step left it.
    past: entry => fs.appendFileSync(join(run, 'step-results.md'), `${entry}\n`),
    before: (text, step = 3) => fs.writeFileSync(join(out, `walkthrough-ABC-1-s${step}-before.yml`), text),
    done: () => fs.rmSync(root, {recursive: true, force: true}),
  };
}

const S1_DONE = '## S1 — add an item\n- **Verdict:** not verified\n- **Reason:** not observed — the list\n- **Action sent:** added the item\n- **Outputs:** item_name: QA item 1734';
const PENDING = (extra = '- **Acts on:** QA item 1734\n- **Authorization:** pre-authorized (contained)') => `## S3 — delete the item\n- **Verdict:** pending\n- **Action sent:** menuitem "Delete" in the row menu of QA item 1734\n${extra}`;

test('the reported run: a Delete found while looking through another row\'s menu is not clicked', () => {
  const {click, add, past, page, before, done} = layout();
  page(PAGE);
  // Before anything is recorded the guard knows no run. Looking is not held; the delete is.
  assert.equal(click('e23', 'button "Actions" in the row of Seeded item B'), null);
  assert.match(click('e31', 'menuitem "Delete"'), /reads as a control that deletes, sends or pays \("delete"\).*nothing has been added to step-results\.md yet/);
  assert.equal(add('# Step Results: items'), null);
  past(S1_DONE);
  // A menu is open on a row the run did not create, and no step is open.
  const reason = click('e31', 'menuitem "Delete"');
  assert.match(reason, /no irreversible step is open: the last entry in step-results\.md is not a pending entry/);
  assert.ok(isFormRefusal(reason));
  assert.match(nextStep(reason), /it is not yours to activate and no grant covers it: do not send it again and do not escalate for it/);
  assert.match(nextStep(reason), /If the plan marks the step reversible, the plan did not expect a control of this name: end your turn with an ESCALATION/);
  // What the executor calls the control does not decide it: the page's own name does.
  assert.match(click('e31', 'the second option'), /menuitem "Delete" was not sent/);
  assert.match(click('getByRole("menuitem", {name: "Delete"})'), /no irreversible step is open/);
  // The refusal is answered by opening the step. The menu that was already open is still another row's.
  assert.equal(add(PENDING()), null);
  assert.match(click('e31', 'menuitem "Delete"'), /S3 is open and acts on "QA item 1734", and that record has not been saved/);
  before(ROW);
  const stale = click('e31', 'menuitem "Delete"');
  assert.match(stale, /nothing was opened from that record since the step's pending entry/);
  assert.match(nextStep(stale), /browser_press_key Escape/);
  // Opening the other row's menu again is refused as that row's.
  assert.match(click('e23', 'button "Actions"'), /this control is in another record, row "Seeded item B Actions"/);
  assert.match(click('getByRole("row", {name: "Seeded item B"}).getByRole("button", {name: "Actions"})'), /in another record, Seeded item B/);
  assert.match(click('getByRole("menuitem", {name: "Delete"}).first()'), /by its position, which names no record/);
  // A control picked by position names no record. Nothing in its name stops the click,
  // and what it opened is not the record's: the delete that follows is refused.
  assert.equal(click('e41', 'button "Actions"'), null);
  assert.equal(click('getByRole("button", {name: "Actions"}).first()', 'the first Actions button'), null);
  assert.match(click('getByRole("menuitem", {name: "Delete"})'), /nothing was opened from that record/);
  // From the record the step acts on, the same two clicks go through.
  assert.equal(click('e41', 'button "Actions"'), null);
  assert.equal(click('getByRole("menuitem", {name: "Delete"})'), null);
  // The step's result closes it: what was open is nothing to the next step.
  assert.equal(add('## S3 — delete the item\n- **Verdict:** not verified\n- **Reason:** not observed — the list after the delete\n- **Action sent:** clicked menuitem "Delete"\n- **Authorization:** pre-authorized (contained)'), null);
  assert.match(click('e31', 'menuitem "Delete"'), /no irreversible step is open/);
  done();
});

test('a pending entry is held to the plan as it is added', () => {
  const refusedAs = (plan, entry, pattern) => {
    const {add, past, done} = layout(plan);
    past(S1_DONE);
    const reason = add(entry);
    assert.match(reason ?? 'allowed', pattern);
    assert.match(nextStep(reason), /Do not send the step's action until its pending entry has been added/);
    done();
  };
  refusedAs(PLAN({grant: 'no'}), PENDING(), /header grants nothing, so S3 is not pre-authorized/);
  refusedAs(PLAN({s3: {containment: 'escapes'}}), PENDING(), /does not mark S3 as contained/);
  refusedAs(PLAN({s3: {reversibility: ''}}).replace('- **Containment:** contained\n', ''), PENDING(), /does not mark S3 as contained/);
  refusedAs(PLAN({grant: 'yes — granted in brief', s3: {behaviors: 'B3, A2'}}), PENDING(), /never covers a step traced to an Added row/);
  refusedAs(PLAN({s3: {containment: 'escapes'}}), PENDING('- **Acts on:** QA item 1734\n- **Authorization:** decided by caller — agent'), /only a person's decision clears a step that does/);
  // The record is the one the plan names: here, what S1's entry gives as its output.
  refusedAs(PLAN(), PENDING('- **Acts on:** Seeded item B\n- **Authorization:** pre-authorized (contained)'), /`Acts on` is "Seeded item B", which is in the `Outputs` of no finished entry of S1/);
  refusedAs(PLAN(), PENDING('- **Authorization:** pre-authorized (contained)'), /the entry has no `Acts on` line/);
  refusedAs(PLAN({s3: {actsOn: 'the seeded order "Order 7", named in the ticket'}}), PENDING('- **Acts on:** Order 9\n- **Authorization:** confirmed live'), /`Acts on` is "Order 9", and the plan says this step acts on/);

  const {add, past, done} = layout(PLAN({s3: {containment: 'escapes'}}));
  past(S1_DONE);
  // A step waiting for a decision is recorded as pending with nothing cleared.
  assert.equal(add('## S3 — delete the item\n- **Verdict:** pending\n- **Reason:** escapes — waiting for a person'), null);
  assert.equal(add(PENDING('- **Acts on:** QA item 1734\n- **Authorization:** confirmed live')), null);
  assert.equal(add(PENDING('- **Acts on:** `QA item 1734`\n- **Authorization:** decided by caller — person (QA lead)')), null);
  done();
});

test('a step waiting for a decision opens nothing', () => {
  const {click, add, past, page, before, done} = layout(PLAN({grant: 'no'}));
  page(PAGE);
  before(ROW);
  past(S1_DONE);
  assert.equal(add('## S3 — delete the item\n- **Verdict:** pending\n- **Reason:** not covered by any grant'), null);
  assert.match(click('e31', 'menuitem "Delete"'), /the last entry in step-results\.md is S3's pending entry, and its Authorization line is "missing", which clears nothing/);
  done();
});

test('a control inside the record, on a list or on the record\'s own page', () => {
  const inline = `- table "Items" [ref=e10]:
  - row "Seeded item B Delete" [ref=e20]:
    - button "Delete" [ref=e23]
  - row "QA item 1734 Delete" [ref=e38]:
    - button "Delete" [ref=e41]
`;
  let {click, add, past, page, before, done} = layout();
  page(`- main [ref=e6]:\n${inline.replace(/^/gm, '  ')}`);
  past(S1_DONE);
  assert.equal(add(PENDING()), null);
  // A file that holds the whole list shows a control without saying whose it is.
  before(inline);
  assert.match(click('e23', 'button "Delete"'), /in another record, row "Seeded item B Delete"/);
  assert.equal(click('e41', 'button "Delete"'), null);
  before('- row "QA item 1734 Delete" [ref=e38]:\n  - button "Delete" [ref=e41]\n');
  assert.match(click('e23', 'button "Delete"'), /in another record, row "Seeded item B Delete"/);
  assert.match(click('getByRole("row", {name: "Seeded item B"}).getByRole("button", {name: "Delete"})'), /in another record/);
  assert.match(click('getByRole("row").filter({hasText: "Seeded"}).getByRole("button", {name: "Delete"})'), /in another record/);
  assert.match(click('getByRole("row").nth(1).getByRole("button", {name: "Delete"})'), /by its position/);
  // A word of the record's name with a pick by position is the first row that holds the word.
  assert.match(click('getByRole("row", {name: "item"}).first().getByRole("button", {name: "Delete"})'), /by its position/);
  assert.match(click('getByRole("row").filter({hasText: /item/}).nth(0).getByRole("button", {name: "Delete"})'), /by its position/);
  assert.equal(click('getByRole("row", {name: "QA item 1734 Delete"}).first().getByRole("button", {name: "Delete"})'), null);
  assert.equal(click('getByRole("row", {name: "QA item 1734"}).getByRole("button", {name: "Delete"})'), null);
  assert.equal(click('getByRole("row").filter({hasText: /qa item 1734/i}).getByRole("button", {name: "Delete"})'), null);
  assert.equal(click('getByRole("button", {name: "Delete"})'), null);
  // The saved record must be the one the entry names.
  before('- row "Seeded item B Delete" [ref=e20]:\n  - button "Delete" [ref=e23]\n');
  assert.match(click('e23', 'button "Delete"'), /does not show that name/);
  done();

  ({click, add, past, page, before, done} = layout());
  const own = '- main [ref=e4]:\n  - heading "QA item 1734" [level=1] [ref=e5]\n  - button "Delete item" [ref=e8]\n';
  page(own);
  past(S1_DONE);
  assert.equal(add(PENDING()), null);
  before(own);
  assert.equal(click('e8', 'button "Delete item"'), null);
  assert.equal(click('getByRole("button", {name: "Delete item"})'), null);
  // The dialog that follows was opened from the record, whatever its buttons are called.
  assert.equal(click('e90', 'button "Delete" in the dialog'), null);
  assert.equal(click('e91', 'button "OK"'), null);
  done();
});

test('a menu inside a menu stays the record\'s, and another control\'s menu does not', () => {
  const {click, add, past, page, before, done} = layout();
  page(PAGE);
  past(S1_DONE);
  assert.equal(add(PENDING()), null);
  before(ROW);
  assert.equal(click('e41', 'button "Actions"'), null);
  assert.equal(click('getByRole("menuitem", {name: "More"})'), null);
  assert.equal(click('getByRole("menuitem", {name: "Delete"})'), null);
  // A click on something that is not the record's and not a menu's item may have opened anything.
  assert.equal(click('e41', 'button "Actions"'), null);
  assert.equal(click('e7x', 'button "Filters"'), null);
  assert.match(click('getByRole("menuitem", {name: "Delete"})'), /nothing was opened from that record/);
  // The page's own list is not the record's list: its links are not "another record".
  assert.equal(click('e5', 'link "Items"'), null);
  done();
});

test('a reversible step the plan words that way is run, and only while it is still to run', () => {
  const {click, add, page, done} = layout();
  page(PAGE);
  assert.equal(add('# Step Results: items'), null);
  assert.equal(click('e7', 'button "Remove filter"'), null);
  assert.equal(click('getByRole("button", {name: "Remove filter"})'), null);
  // No step of the plan resets anything.
  assert.match(click('e99', 'button "Reset data"'), /no irreversible step is open/);
  assert.equal(add('## S2 — narrow the list\n- **Verdict:** skipped\n- **Reason:** the filter was not on'), null);
  assert.match(click('e7', 'button "Remove filter"'), /no irreversible step is open/);
  done();
});

test('Enter or a space on the control that has the focus is a click on it', () => {
  const {add, past, page, project, done} = layout();
  const env = {CLAUDE_PLUGIN_DATA: join(path.dirname(project), 'home', '.claude', 'plugins', 'data', 'agentic-qa')};
  const key = value => decide({agent_type: 'agentic-qa:step-executor', tool_name: 'mcp__plugin_agentic-qa_playwright__browser_press_key', tool_input: {key: value}, cwd: project, session_id: 'sess-1'}, settings, env);
  assert.equal(key('Enter'), null);
  assert.equal(add('# Step Results: items'), null);
  past(S1_DONE);
  page(PAGE.replace('menuitem "Delete" [ref=e31]', 'menuitem "Delete" [active] [ref=e31]'));
  assert.match(key('Enter'), /browser_press_key Enter on menuitem "Delete" was not sent.*no irreversible step is open/);
  assert.match(key(' '), /browser_press_key Space on menuitem "Delete" was not sent/);
  assert.equal(key('Escape'), null);
  assert.equal(key('ArrowDown'), null);
  // In a field Enter sends what was typed, which the guard cannot name.
  page('- main [ref=e1]:\n  - searchbox "Delete by name" [active] [ref=e2]\n');
  assert.equal(key('Enter'), null);
  page(PAGE.replace('menuitem "Rename" [ref=e30]', 'menuitem "Rename" [active] [ref=e30]'));
  assert.equal(key('Enter'), null);
  done();
});

test('a row with no name of its own is named by what it holds', () => {
  const {click, add, past, page, before, run, out, done} = layout();
  page('- table [ref=e1]:\n  - row [ref=e2]:\n    - cell "Seeded item B" [ref=e3]\n    - button "Actions" [ref=e4]\n  - row [ref=e5]:\n    - cell "QA item 1734" [ref=e6]\n    - button "Actions" [ref=e7]\n');
  past(S1_DONE);
  assert.equal(add(PENDING()), null);
  before('- row [ref=e5]:\n  - cell "QA item 1734" [ref=e6]\n  - button "Actions" [ref=e7]\n');
  assert.match(click('e4', 'button "Actions"'), /in another record, the row of "Seeded item B"/);
  // The saved record is read from the run's evidence once it has been copied there.
  fs.renameSync(join(out, 'walkthrough-ABC-1-s3-before.yml'), join(run, 'evidence', 's3-before.yml'));
  assert.match(click('e4', 'button "Actions"'), /in another record, the row of "Seeded item B"/);
  assert.equal(click('e7', 'button "Actions"'), null);
  done();
});

test('a step that acts on no single record needs only to be open', () => {
  const {click, add, past, page, done} = layout(PLAN({s3: {actsOn: 'none — resets every seeded record'}}));
  page(PAGE);
  past(S1_DONE);
  assert.match(click('e99', 'button "Reset data"'), /no run to hold it to/);
  assert.equal(add(PENDING('- **Authorization:** pre-authorized (contained)')), null);
  assert.equal(click('e99', 'button "Reset data"'), null);
  done();
});

test('what is not held: other clicks, other agents, and a click that names nothing', () => {
  const {click, add, page, project, done} = layout();
  assert.equal(click('e5', 'link "Items"'), null);
  assert.equal(click('getByRole("link", {name: "Deleted items"})'), null);
  assert.equal(click('getByRole("button", {name: "Cancel"})'), null);
  // A selector the guard cannot read is held by what it holds, and has to say what it clicks.
  assert.match(click('#delete-item-2'), /does not say what it clicks: a selector the guard cannot read/);
  assert.match(click('#delete-item-2', 'the second button'), /reads as a control that deletes, sends or pays \("delete"\)/);
  assert.equal(click('#save', 'button "Save"'), null);
  const bare = click('e5');
  assert.match(bare, /does not say what it clicks/);
  assert.match(nextStep(bare), /element set to the control's role and accessible name/);
  assert.equal(add('# Step Results: items'), null);
  page(PAGE);
  // Once the page is known, the reference is enough.
  assert.equal(click('e5'), null);
  assert.match(click('e31'), /menuitem "Delete" was not sent/);
  for (const agent of ['agentic-qa:qa-runner', 'agentic-qa:step-verifier', 'general-purpose', undefined]) {
    assert.equal(decide({agent_type: agent, tool_name: CLICK, tool_input: {target: 'e31', element: 'menuitem "Delete"'}, cwd: project, session_id: 'sess-1'}, settings, {}), null);
  }
  done();
});

test('the page is read from this run\'s own browser log, not another session\'s', () => {
  const {out, done} = layout();
  const log = (session, run, snapshot, at) => {
    fs.mkdirSync(join(out, session), {recursive: true});
    fs.writeFileSync(join(out, session, 'session.md'), `"filename": "${out}/${run}-s1-a.png"\n{\n  "snapshot": ${JSON.stringify(snapshot)},\n  "x": 1\n}\n`);
    fs.utimesSync(join(out, session, 'session.md'), at, at);
  };
  log('session-1', 'walkthrough-ABC-1', '- button "Save" [ref=e2]', 1000);
  log('session-2', 'walkthrough-XYZ-9', '- button "Delete" [ref=e2]', 2000);
  assert.deepEqual(lastPage([out], 'walkthrough-ABC-1').map(node => node.body), ['button "Save" [ref=e2]']);
  assert.equal(lastPage([out], 'walkthrough-NONE-1'), null);
  // A snapshot of one element is logged as the page was, and is not the page.
  fs.writeFileSync(join(out, 'session-1', 'session.md'), [
    '### Tool call: browser_click', '- Args', '```json', `{\n  "target": "e2"\n}`, '```', '- Result', '```json', '{\n  "code": "x",\n  "snapshot": "- main [ref=e1]:\\n  - button \\"Save\\" [ref=e2]"\n}', '```',
    '### Tool call: browser_snapshot', '- Args', '```json', `{\n  "target": "e2",\n  "filename": "${out}/walkthrough-ABC-1-s1-page.yml"\n}`, '```', '- Result', '```json', '{\n  "snapshot": "- button \\"Save\\" [ref=e2]"\n}', '```',
    '### Tool call: browser_press_key', '- Args', '```json', '{\n  "key": "Escape"\n}', '```', ''].join('\n'));
  assert.deepEqual(lastPage([out], 'walkthrough-ABC-1').map(node => node.role), ['main', 'button']);
  done();
});

test('a snapshot and a locator are read as the server writes them', () => {
  const tree = parseTree('- generic [ref=e1]:\n  - \'row "A: \\"b\\"" [ref=e2]\':\n    - button "Delete" [ref=e3]\n    - /url: /x\n  - status [ref=e4]: "Saved"\n');
  assert.deepEqual(tree.map(({role, name, ref, parent}) => [role, name, ref, parent]), [['generic', '', 'e1', -1], ['row', 'A: \\"b\\"', 'e2', 0], ['button', 'Delete', 'e3', 1], ['', '', null, 1], ['status', '', 'e4', 0]]);
  const scoped = readLocator('getByRole(\'row\', { name: \'Seeded item B\' }).getByRole(\'button\', { name: /delete/i })');
  assert.equal(scoped.scoped, true);
  assert.equal(scoped.control.role, 'button');
  assert.equal(scoped.scope[0].text, 'Seeded item B');
  assert.equal(readLocator('getByRole("button", {name: "Delete"})').scoped, false);
  assert.equal(readLocator('getByText("Delete").nth(2)').positional, true);
  assert.equal(readLocator('getByRole("listitem").filter({ hasText: "QA" }).getByRole("button")').scope[0].text, 'QA');
  assert.ok(IRREVERSIBLE_WORDS.includes('delete'));
  assert.equal(readPlan(PLAN()).steps.get('S3').reversible, false);
  assert.equal(readPlan(PLAN()).steps.get('S1').reversible, true);
  assert.deepEqual(pendingProblems('/nowhere', PENDING()), []);
  assert.deepEqual(checkClick({target: 'e5', element: 'link "Items"'}, {state: null, outputs: [], output: '/x/playwright-output'}), {});
});

const API_PLAN = `# Step Plan: items api

**Behavior spec:** behavior-spec.md   **Intake:** intake.md
**Pre-authorized (contained/irreversible):** yes — granted at User Gate

## Step detail
### S1 — add an item
- **Behaviors:** B1
- **Surface:** api
- **Action:** POST /api/items with {"name": "<a name for this run>"}
- **Reversibility:** reversible
- **Status:** ready

### S2 — read it
- **Behaviors:** B2
- **Surface:** api
- **Action:** \`GET /api/items/<item_id>/send-status\`.
- **Reversibility:** reversible
- **Status:** ready

### S3 — delete the item
- **Behaviors:** B3
- **Surface:** api
- **Action:** DELETE https://staging.example.com/api/items/<id of the item S1 created>
- **Reversibility:** irreversible
- **Containment:** contained
- **Acts on:** the item S1 created (S1's Outputs: item_id)
- **Depends on:** S1
- **Status:** ready

### S4 — reset the seed
- **Behaviors:** B4
- **Surface:** api
- **Action:** POST /api/seed/reset
- **Reversibility:** irreversible
- **Containment:** contained
- **Acts on:** none — resets every seeded record
- **Status:** ready

### S5 — a draft
- **Behaviors:** B5
- **Surface:** api
- **Action:** create a draft through the API
- **Reversibility:** reversible
- **Status:** ready
`;

test('a request that changes something is the plan\'s own, and an irreversible one waits for its step', () => {
  const {add, past, project, done} = layout(API_PLAN);
  const env = {CLAUDE_PLUGIN_DATA: join(path.dirname(project), 'home', '.claude', 'plugins', 'data', 'agentic-qa')};
  const send = rest => decide({agent_type: 'agentic-qa:step-executor', tool_name: 'Bash', tool_input: {command: `curl -q -sS -o /dev/null ${rest}`}, cwd: project, session_id: 'sess-1'}, settings, env);
  const host = 'https://staging.example.com';
  // A read is not held, with or without a run.
  assert.equal(send(`${host}/api/items`), null);
  assert.equal(send(`-G -d q=1 ${host}/api/items`), null);
  assert.match(send(`-X DELETE ${host}/api/items/2`), /a request that changes something, and the guard has no run to hold it to/);
  assert.equal(add('# Step Results: items api'), null);

  // The reported run by its other route: a DELETE to a record the run did not create.
  const early = send(`-X DELETE ${host}/api/items/2`);
  assert.match(early, /which is S3's request, and the plan marks that step irreversible, and it is not open/);
  assert.ok(isFormRefusal(early));
  const stray = send(`-X DELETE ${host}/api/users/2`);
  assert.match(stray, /no step still to run names it in its Action/);
  assert.match(nextStep(stray), /it is not yours to send and no grant covers it: do not send it again and do not escalate for it/);
  // What curl sends when it is told no method, and an address that says what a GET does.
  assert.match(send(`-d '{"a":1}' ${host}/api/users`), /"POST https:\/\/staging\.example\.com\/api\/users", a request that changes something/);
  assert.match(send(`--json '{"a":1}' ${host}/api/users`), /"POST /);
  assert.match(send(`-T ${project}/x.bin ${host}/api/files`), /"PUT /);
  assert.match(send(`${host}/api/items/2/delete`), /"GET https:\/\/staging\.example\.com\/api\/items\/2\/delete", a request that changes something/);
  assert.match(send(`-X "$M" ${host}/api/items`), /cannot tell whether the request changes anything|hides|expansion/);
  // A reversible step's own request goes, while the step is still to run.
  assert.equal(send(`-X POST -d '{"name":"QA item 1734"}' ${host}/api/items`), null);
  assert.equal(send(`${host}/api/items/4/send-status`), null);
  past('## S1 — add an item\n- **Verdict:** not verified\n- **Reason:** not observed — the body\n- **Action sent:** POST /api/items\n- **Outputs:** item_name: QA item 1734 | item_id: 4');
  assert.match(send(`-X POST -d '{"name":"again"}' ${host}/api/items`), /no step still to run names it/);

  // The step is opened, and the request reaches the record the plan names and no other.
  assert.match(add('## S3 — delete the item\n- **Verdict:** pending\n- **Action sent:** DELETE /api/items/2\n- **Acts on:** item_id: 2\n- **Authorization:** pre-authorized (contained)') ?? 'allowed', /in the `Outputs` of no finished entry of S1/);
  assert.equal(add('## S3 — delete the item\n- **Verdict:** pending\n- **Action sent:** DELETE /api/items/4\n- **Acts on:** item_id: 4\n- **Authorization:** pre-authorized (contained)'), null);
  const other = send(`-X DELETE ${host}/api/items/2`);
  assert.match(other, /"2" in its address is not the record the plan names: S3 acts on .* in the `Outputs` of no finished entry of S1/);
  assert.match(nextStep(other), /An id read from a list is some record's, not this one's/);
  assert.match(send(`-X DELETE ${host}/api/items/17`), /"17" in its address is not the record/);
  assert.match(send(`-X DELETE ${host}/api/items`), /which is not the request S3's Action names: DELETE \/api\/items\//);
  assert.match(send(`-X POST ${host}/api/seed/reset`), /which is not the request S3's Action names/);
  assert.match(send(`-X DELETE "${host}/api/items/$ITEM"`), /part of its address given by an expansion/);
  assert.equal(send(`-X DELETE ${host}/api/items/4`), null);
  assert.equal(send(`--request DELETE ${host}/api/items/4?force=true`), null);
  assert.equal(add('## S3 — delete the item\n- **Verdict:** not verified\n- **Reason:** not observed — the answer\n- **Action sent:** DELETE /api/items/4\n- **Authorization:** pre-authorized (contained)'), null);
  assert.match(send(`-X DELETE ${host}/api/items/4`), /no step still to run names it/);

  // A step that acts on no single record needs only to be open.
  assert.match(send(`-X POST ${host}/api/seed/reset`), /which is S4's request.*it is not open/);
  assert.equal(add('## S4 — reset the seed\n- **Verdict:** pending\n- **Action sent:** POST /api/seed/reset\n- **Authorization:** pre-authorized (contained)'), null);
  assert.equal(send(`-X POST ${host}/api/seed/reset`), null);
  assert.equal(add('## S4 — reset the seed\n- **Verdict:** skipped\n- **Reason:** x'), null);

  // A plan that gives no method and path: the request goes on a decision, not on a grant.
  assert.match(send(`-X POST ${host}/api/drafts`), /no step still to run names it/);
  assert.equal(add('## S5 — a draft\n- **Verdict:** pending\n- **Action sent:** POST /api/drafts\n- **Authorization:** pre-authorized (contained)'), null);
  assert.match(send(`-X POST ${host}/api/drafts`), /not the request S5's Action names, because the Action gives no method and path/);
  assert.equal(add('## S5 — a draft\n- **Verdict:** pending\n- **Action sent:** POST /api/drafts\n- **Authorization:** decided by caller — agent'), null);
  assert.equal(send(`-X POST ${host}/api/drafts`), null);
  done();
});

test('qa-runner reads the target and sends nothing that changes it', () => {
  const {root, project, done} = layout();
  const run = join(root, 'walkthrough-NEW-1');
  const ask = command => decide({agent_type: 'agentic-qa:qa-runner', tool_name: 'Bash', tool_input: {command}, cwd: project, session_id: 'sess-1'}, settings, {});
  assert.equal(ask(`mkdir -p ${run} && curl -q -sS -o /dev/null https://staging.example.com/health`), null);
  assert.equal(ask('curl -q -sS -I https://staging.example.com/'), null);
  assert.match(ask('curl -q -sS -o /dev/null -X POST https://staging.example.com/api/items'), /qa-runner only reads the target/);
  assert.match(ask('curl -q -sS -o /dev/null https://staging.example.com/api/items/2/delete'), /qa-runner only reads the target/);
  done();
});

test('a request in a plan\'s Action is read by its method and path', () => {
  assert.deepEqual(requestsIn('DELETE /api/items/<id of the item S1 created>, then GET `/api/items`.'), [{method: 'DELETE', parts: ['api', 'items', '<id of the item S1 created>']}, {method: 'GET', parts: ['api', 'items']}]);
  assert.deepEqual(requestsIn('PATCH https://staging.example.com/api/orders/{order/id}/state?x=1 with "state": "archived"'), [{method: 'PATCH', parts: ['api', 'orders', '{order/id}', 'state']}]);
  assert.deepEqual(requestsIn('delete the item through the API, and post nothing'), []);
  assert.equal(writesSomething('GET', 'https://h/api/payments'), false);
  assert.equal(writesSomething('GET', 'https://h/api/orders/7/send_receipt'), true);
  assert.equal(writesSomething('PATCH', 'https://h/api/orders/7'), true);
});
