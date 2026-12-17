import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {checkClick, IRREVERSIBLE_WORDS, parseTree, pendingProblems, readLocator, readPage, readPlan, requestsIn, whole, writesSomething} from './click-check.mjs';
import {decide, isFormRefusal, nextStep} from './target-guard.mjs';

const posix = p => p.split(path.sep).join('/');
const join = (...parts) => posix(path.join(...parts));
const PLAYWRIGHT = 'mcp__plugin_agentic-qa_playwright__';
const settings = {allowed_hosts: ['staging.example.com', 'other.example.com'], allowed_commands: []};
const RUN = 'walkthrough-ABC-1';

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
- **Action:** ${s3.action ?? 'open the row menu of the item S1 created and choose menuitem "Delete"'}
- **Reversibility:** ${s3.reversibility ?? 'irreversible'}
- **Containment:** ${s3.containment ?? 'contained'}
- **Acts on:** ${s3.actsOn ?? 'the item S1 created (S1\'s Outputs: item_name)'}
- **Depends on:** S1
- **Status:** ready

### S4 — read the list again
- **Behaviors:** B4
- **Surface:** browser
- **Action:** reload the list after the delete and read the table
- **Reversibility:** reversible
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
    - button "Reset data" [ref=e8]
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
// The same page once the run's own row has opened its menu, the other still showing.
const OWN_MENU = `${PAGE}  - menu "Item actions" [ref=e50]:
    - menuitem "Rename" [ref=e51]
    - menuitem "More" [ref=e53]
    - menuitem "Delete" [ref=e52]
`;
const ROW = `- row "QA item 1734 Actions" [ref=e38]:
  - cell "QA item 1734" [ref=e39]
  - cell [ref=e40]:
    - button "Actions" [ref=e41]
`;

// A run, a browser that logs as the pinned server does, and the guard in front of both.
function layout(plan = PLAN(), session = 'sess-1') {
  const root = posix(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'click-'))));
  const run = join(root, RUN);
  const home = join(root, 'home');
  const out = join(home, '.cache', 'agentic-qa', 'playwright-output');
  const project = join(root, 'project');
  for (const dir of [join(run, 'evidence'), project]) fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(join(run, 'intake.md'), '');
  fs.writeFileSync(join(run, 'step-plan.md'), plan);
  const env = {CLAUDE_PLUGIN_DATA: join(home, '.claude', 'plugins', 'data', 'agentic-qa')};
  const call = (tool_name, tool_input, agent = 'agentic-qa:step-executor') => decide({agent_type: agent, tool_name, tool_input, cwd: project, session_id: session}, settings, env);
  const browser = {log: join(out, 'session-1', 'session.md'), yaml: '', url: 'https://staging.example.com/items'};
  // What the server writes for a call it ran: its arguments, and a page when the call returns one.
  const logged = (tool, args, result) => {
    fs.mkdirSync(path.dirname(browser.log), {recursive: true});
    fs.appendFileSync(browser.log, ['', `### Tool call: ${tool}`, '- Args', '```json', JSON.stringify(args, null, 2), '```', '- Result', '```json', JSON.stringify(result, null, 2), '```', ''].join('\n'));
  };
  const paged = () => ({code: 'await page…', page: `- Page URL: ${browser.url}\n- Page Title: Items`, snapshot: browser.yaml});
  // A call goes to the guard first. One it lets through is run, and the server logs it.
  const send = (name, args, {after, url, pageless = false, fails = false} = {}) => {
    const reason = call(`${PLAYWRIGHT}${name}`, args);
    if (reason !== null || fails) return reason;
    if (after !== undefined) browser.yaml = after;
    if (url !== undefined) browser.url = url;
    logged(name, args, pageless ? {code: 'await page…'} : paged());
    return null;
  };
  return {
    root, run, out, project, env, call, browser, logged, send,
    // The page as the browser shows it now, saved under this run's name as the executor saves one.
    show: (yaml, url) => send('browser_snapshot', {filename: `${out}/${RUN}-s1-page.yml`}, {after: yaml, url}),
    click: (target, options) => send('browser_click', {target}, options),
    key: (value, options) => send('browser_press_key', {key: value}, {pageless: !/enter| /i.test(value), ...options}),
    // The guard only answers: an entry it lets through is then written, as the shell would.
    add: entry => {
      const reason = call('Bash', {command: `cat >> ${run}/step-results.md <<'ENTRY'\n${entry}\nENTRY`});
      if (reason === null) fs.appendFileSync(join(run, 'step-results.md'), `${entry}\n`);
      return reason;
    },
    // An entry as an earlier, checked step left it.
    past: entry => fs.appendFileSync(join(run, 'step-results.md'), `${entry}\n`),
    before: (text, step = 3) => fs.writeFileSync(join(out, `${RUN}-s${step}-before.yml`), text),
    curl: rest => call('Bash', {command: `curl -q -sS -o /dev/null ${rest}`}),
    done: () => fs.rmSync(root, {recursive: true, force: true}),
  };
}

const TITLE = '# Step Results: items';
const S1_DONE = '## S1 — add an item\n- **Verdict:** not verified\n- **Reason:** not observed — the list\n- **Action sent:** added the item\n- **Outputs:** item_name: QA item 1734';
const PENDING = (extra = '- **Acts on:** QA item 1734\n- **Authorization:** pre-authorized (contained)') => `## S3 — delete the item\n- **Verdict:** pending\n- **Action sent:** menuitem "Delete" in the row menu of QA item 1734\n${extra}`;
// A run with S1 done and S3 open on the record the run created.
function opened(plan, pending = PENDING()) {
  const made = layout(plan);
  made.past(TITLE);
  made.past(S1_DONE);
  assert.equal(made.add(pending), null);
  return made;
}

test('the reported run: a Delete found while looking through another row\'s menu is not clicked', () => {
  const {click, send, add, past, show, before, done} = layout();
  assert.equal(show(PAGE), null);
  // Before anything is recorded the guard knows no run, and a click is read from a run's page.
  assert.match(click('e23'), /it has no run yet, because nothing has been added to step-results\.md/);
  assert.equal(add(TITLE), null);
  past(S1_DONE);
  // Looking is not held. A menu is open on a row the run did not create, and no step is open.
  assert.equal(click('e23'), null);
  const reason = click('e31');
  assert.match(reason, /browser_click on menuitem "Delete" \(as the page names it\) was not sent: its name reads as a control that deletes, sends or pays \("delete"\), and no step is open for it: the last entry in step-results\.md is not a pending entry/);
  assert.ok(isFormRefusal(reason));
  assert.match(nextStep(reason), /it is not yours to activate and no grant covers it: do not send it again and do not escalate for it/);
  assert.match(nextStep(reason), /open the step first by adding its pending entry/);
  // What the executor calls the control decides nothing: the page's own name does.
  assert.match(send('browser_click', {target: 'e31', element: 'the second option'}), /menuitem "Delete" \(as the page names it\) was not sent/);
  assert.match(click('getByRole("menuitem", {name: "Delete"})'), /no step is open for it/);
  // The refusal is answered by opening the step. The menu that was already open is still another row's.
  assert.equal(add(PENDING()), null);
  assert.match(click('e31'), /S3 is open and acts on "QA item 1734", and that record has not been saved/);
  before(ROW);
  const stale = click('e31');
  assert.match(stale, /this control is not in that record, and it did not appear after a click inside that record since the step's pending entry/);
  assert.match(nextStep(stale), /browser_press_key Escape/);
  // Opening the other row's menu again is refused as that row's.
  assert.match(click('e23'), /this control is in another record, row "Seeded item B Actions"/);
  assert.match(click('getByRole("row", {name: "Seeded item B"}).getByRole("button", {name: "Actions"})'), /in another record, row "Seeded item B Actions"/);
  // From the record the step acts on, the menu that opens is the record's. The other is still not.
  assert.equal(click('e41', {after: OWN_MENU}), null);
  assert.match(click('e31'), /did not appear after a click inside that record/);
  assert.match(click('getByRole("menuitem", {name: "Delete"})'), /it matches 2 elements of the page/);
  assert.equal(click('e52'), null);
  // The step's result closes it: what was open is nothing to the next step.
  assert.equal(add('## S3 — delete the item\n- **Verdict:** not verified\n- **Reason:** not observed — the list after the delete\n- **Action sent:** clicked menuitem "Delete"\n- **Authorization:** pre-authorized (contained)'), null);
  assert.match(click('e52'), /no step is open for it/);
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
  const acts = said => PENDING(`- **Acts on:** QA item 1734\n- **Authorization:** ${said}`);
  refusedAs(PLAN({grant: 'no'}), PENDING(), /header grants nothing, so S3 is not pre-authorized/);
  refusedAs(PLAN({s3: {containment: 'escapes'}}), PENDING(), /does not mark S3 as contained/);
  refusedAs(PLAN({s3: {reversibility: ''}}).replace('- **Containment:** contained\n', ''), PENDING(), /does not mark S3 as contained/);
  refusedAs(PLAN({grant: 'yes — granted in brief', s3: {behaviors: 'B3, A2'}}), PENDING(), /never covers a step traced to an Added row/);
  // Who decided is the first word after the dash. An agent's answer that mentions a person is an agent's.
  refusedAs(PLAN({s3: {containment: 'escapes'}}), acts('decided by caller — agent'), /only a person's decision clears such a step/);
  refusedAs(PLAN({s3: {containment: 'escapes'}}), acts('decided by caller — agent, no person was available'), /only a person's decision clears such a step/);
  // A plan that leaves containment out has not said the step is contained.
  refusedAs(PLAN().replace('- **Containment:** contained\n', ''), acts('decided by caller — agent'), /the plan does not mark S3 as contained/);
  // A grant is for an irreversible step, and a step the plan does not have is cleared by nothing.
  refusedAs(PLAN({grant: 'no'}), '## S1 — add an item\n- **Verdict:** pending\n- **Action sent:** x\n- **Authorization:** pre-authorized (contained)', /the plan marks S1 reversible, and a grant is for an irreversible step/);
  refusedAs(PLAN(), '## S99 — another\n- **Verdict:** pending\n- **Action sent:** x\n- **Authorization:** confirmed live', /S99 is not a step of step-plan\.md/);
  // The record is the one the plan names: here, the output of S1 it names, and not a word of the plan's own.
  refusedAs(PLAN(), PENDING('- **Acts on:** Seeded item B\n- **Authorization:** pre-authorized (contained)'), /`Acts on` is "Seeded item B", which is not the output the plan names, item_name of S1/);
  refusedAs(PLAN(), PENDING('- **Acts on:** item\n- **Authorization:** pre-authorized (contained)'), /`Acts on` is "item", which is not the output the plan names/);
  refusedAs(PLAN({s3: {actsOn: 'the item S1 created'}}), PENDING('- **Acts on:** item\n- **Authorization:** pre-authorized (contained)'), /in the `Outputs` of no finished entry of S1/);
  refusedAs(PLAN(), PENDING('- **Authorization:** pre-authorized (contained)'), /the entry has no `Acts on` line/);
  refusedAs(PLAN({s3: {actsOn: 'the seeded order "Order 7", named in the ticket'}}), PENDING('- **Acts on:** Order 9\n- **Authorization:** confirmed live'), /`Acts on` is "Order 9", and the plan says this step acts on/);
  refusedAs(PLAN({s3: {actsOn: 'the seeded order "Order 7", named in the ticket'}}), PENDING('- **Acts on:** order\n- **Authorization:** confirmed live'), /`Acts on` is "order", and the plan says/);

  const {add, past, done} = layout(PLAN({s3: {containment: 'escapes'}}));
  past(S1_DONE);
  // A step waiting for a decision is recorded as pending with nothing cleared.
  assert.equal(add('## S3 — delete the item\n- **Verdict:** pending\n- **Reason:** escapes — waiting for a person'), null);
  assert.equal(add(acts('confirmed live')), null);
  assert.equal(add(PENDING('- **Acts on:** `QA item 1734`\n- **Authorization:** decided by caller — person (QA lead)')), null);
  // The record as the earlier step's Outputs give it, name and value, or in quotes.
  assert.equal(add(PENDING('- **Acts on:** item_name: QA item 1734\n- **Authorization:** confirmed live')), null);
  assert.equal(add(PENDING('- **Acts on:** "QA item 1734"\n- **Authorization:** confirmed live')), null);
  done();
});

test('what opens a step: an authorization the plan bears out, for a step the plan has', () => {
  // A step waiting for a decision opens nothing.
  let made = layout(PLAN({grant: 'no'}));
  made.show(PAGE);
  made.before(ROW);
  assert.equal(made.add(TITLE), null);
  made.past(S1_DONE);
  assert.equal(made.add('## S3 — delete the item\n- **Verdict:** pending\n- **Reason:** not covered by any grant'), null);
  assert.match(made.click('e31'), /the last entry in step-results\.md is S3's pending entry, and its Authorization line is "missing", which clears nothing/);
  // An entry that got into the file some other way is read the same when the click comes.
  made.past('## S1 — add an item\n- **Verdict:** pending\n- **Action sent:** x\n- **Authorization:** pre-authorized (contained)');
  assert.match(made.click('e31'), /S1's pending entry, and the plan marks S1 reversible, and a grant is for an irreversible step/);
  made.past('## S99 — another\n- **Verdict:** pending\n- **Action sent:** menuitem "Delete"\n- **Authorization:** confirmed live');
  assert.match(made.click('e31'), /S99's pending entry, and S99 is not a step of step-plan\.md/);
  assert.match(made.curl('-X DELETE https://staging.example.com/api/users/1'), /no step still to run names it/);
  made.done();

  // A step that escapes is cleared by a person, said first, and by nothing an agent writes.
  made = layout(PLAN({s3: {containment: 'escapes'}}));
  made.show(OWN_MENU);
  made.before(ROW);
  assert.equal(made.add(TITLE), null);
  made.past(S1_DONE);
  made.past(PENDING('- **Acts on:** QA item 1734\n- **Authorization:** decided by caller — agent, no person was available'));
  assert.equal(made.click('e41'), null);
  assert.match(made.click('e52'), /S3's pending entry, and the plan does not mark S3 as contained, and only a person's decision clears such a step/);
  made.done();
});

test('a control that deletes is the open step\'s own, by what that step\'s Action says', () => {
  // A reversible step that mentions the word opens nothing by being in the plan.
  let made = layout();
  made.show(PAGE);
  assert.equal(made.add(TITLE), null);
  made.past(S1_DONE);
  assert.match(made.click('e31'), /no step is open for it/);
  assert.match(made.click('e7'), /button "Remove filter" \(as the page names it\) was not sent: .*no step is open for it/);
  // The step being run is the one whose pending entry is last, and its Action says what it clicks.
  assert.equal(made.add('## S2 — narrow the list\n- **Verdict:** pending\n- **Action sent:** button "Remove filter"\n- **Authorization:** n/a (reversible)'), null);
  assert.equal(made.click('e7'), null);
  assert.equal(made.click('getByRole("button", {name: "Remove filter"})'), null);
  const notIts = made.click('e31');
  assert.match(notIts, /S2 is the step that is open, and S2's Action in the plan does not call for a control of that name/);
  assert.match(nextStep(notIts), /do not send it again and do not escalate for it/);
  assert.match(made.click('e8'), /button "Reset data" .*S2's Action in the plan does not call for a control of that name/);
  // S4 mentions "the delete", and is open for nothing its Action clicks by that name on another record.
  assert.equal(made.add('## S2 — narrow the list\n- **Verdict:** skipped\n- **Reason:** the filter was not on'), null);
  assert.match(made.click('e7'), /no step is open for it/);
  made.done();

  // An open irreversible step is open for its own act, and for no other.
  made = opened(PLAN({s3: {action: 'press button "Send" on the notice', actsOn: 'none — a notice to the test inbox'}}), PENDING('- **Authorization:** pre-authorized (contained)'));
  made.show(`${PAGE}  - button "Send" [ref=e60]\n`);
  assert.match(made.click('e31'), /S3 is the step that is open, and S3's Action in the plan does not call for a control of that name/);
  assert.equal(made.click('e60'), null);
  made.done();

  // A control the plan did not expect is clicked on a decision that names it, and not on a grant.
  made = layout();
  made.show(`${PAGE}  - button "Send to list" [ref=e61]\n`);
  assert.equal(made.add(TITLE), null);
  assert.equal(made.add('## S1 — add an item\n- **Verdict:** pending\n- **Action sent:** button "Send to list", which is how this page adds an item\n- **Authorization:** n/a (reversible)'), null);
  const unexpected = made.click('e61');
  assert.match(unexpected, /S1's Action in the plan does not call for a control of that name/);
  assert.match(nextStep(unexpected), /end your turn with an ESCALATION saying what the control is called/);
  assert.equal(made.add('## S1 — add an item\n- **Verdict:** pending\n- **Action sent:** button "Send to list", which is how this page adds an item\n- **Authorization:** decided by caller — agent'), null);
  assert.equal(made.click('e61'), null);
  made.done();
});

test('a control inside the record, on a list or on the record\'s own page', () => {
  const inline = `- main [ref=e6]:
  - status [ref=e9]: Added QA item 1734
  - table "Items" [ref=e10]:
    - row "Seeded item B Delete" [ref=e20]:
      - cell "Seeded item B" [ref=e21]
      - button "Delete" [ref=e23]
    - row "QA item 1734 Delete" [ref=e38]:
      - cell "QA item 1734" [ref=e39]
      - button "Delete" [ref=e41]
`;
  let made = opened();
  made.show(inline);
  // The record is saved as itself: a whole page says nothing of whose a control is.
  assert.match(made.send('browser_snapshot', {filename: `${made.out}/${RUN}-s3-before.yml`}), /the record a step acts on, with no target, which saves the whole page/);
  made.before('- row "QA item 1734 Delete" [ref=e38]:\n  - cell "QA item 1734" [ref=e39]\n  - button "Delete" [ref=e41]\n');
  assert.match(made.click('e23'), /in another record, row "Seeded item B Delete"/);
  assert.match(made.click('getByRole("row", {name: "Seeded item B"}).getByRole("button", {name: "Delete"})'), /in another record/);
  assert.equal(made.click('getByRole("row", {name: "QA item 1734"}).getByRole("button", {name: "Delete"})'), null);
  // The saved record must be the one the entry names.
  made.before('- row "Seeded item B Delete" [ref=e20]:\n  - button "Delete" [ref=e23]\n');
  assert.match(made.click('e41'), /does not show that name/);
  made.done();

  // A file that holds the list's whole region does not make a menu on another row the record's.
  made = opened();
  made.show(PAGE);
  made.before(PAGE.split('\n').slice(5).join('\n'));
  assert.match(made.click('e31'), /this control is not in that record, and it did not appear after a click inside that record/);
  made.done();

  // A record with a page of its own is the region that was saved, while the page still shows its name.
  made = opened();
  const own = name => `- generic [ref=e1]:\n  - main [ref=e4]:\n    - heading "${name}" [level=1] [ref=e5]\n    - list "Notes" [ref=e6]:\n      - listitem [ref=e7]: first note\n    - button [ref=e9]\n    - button "Delete item" [ref=e8]\n`;
  made.show(own('QA item 1734'), 'https://staging.example.com/items/4');
  made.before('- main [ref=e4]:\n  - heading "QA item 1734" [level=1] [ref=e5]\n  - button "Delete item" [ref=e8]\n');
  // A button with no name beside it does not make the plan's own button two.
  // The dialog that follows came after a click inside the record, whatever its buttons are called.
  const dialog = `${own('QA item 1734')}  - dialog "Delete item?" [ref=e90]:\n    - checkbox "I understand" [ref=e91]\n    - button "Delete" [ref=e92]\n    - button "OK" [ref=e93]\n`;
  assert.equal(made.click('getByRole("button", {name: "Delete item"})', {after: dialog}), null);
  // A dialog that asks for another click first is still the record's.
  assert.equal(made.click('e91'), null);
  assert.equal(made.click('e92'), null);
  made.done();

  // References start again on each page. The same one on another record's page is another control.
  made = opened();
  made.show(own('Seeded item B'), 'https://staging.example.com/items/2');
  made.before('- main [ref=e4]:\n  - heading "QA item 1734" [level=1] [ref=e5]\n  - button "Delete item" [ref=e8]\n');
  assert.match(made.click('e8'), /this control is not in that record, and it did not appear after a click inside that record/);
  made.done();
});

test('what was opened from the record stays the record\'s only while nothing else could have opened it', () => {
  // A click that fails leaves the page as it was: the menu that was open is still another row's.
  let made = opened();
  made.show(PAGE);
  made.before(ROW);
  assert.equal(made.click('e41', {fails: true}), null);
  assert.match(made.click('e31'), /did not appear after a click inside that record/);
  made.done();

  // A menu inside a menu stays the record's. A click on what was there before ends that.
  made = opened();
  made.show(PAGE);
  made.before(ROW);
  assert.equal(made.click('e41', {after: OWN_MENU}), null);
  assert.equal(made.click('e53', {after: `${OWN_MENU}  - menu "More" [ref=e70]:\n    - menuitem "Delete" [ref=e71]\n`}), null);
  assert.equal(made.click('e71', {fails: true}), null);
  // The page's own list is not the record's list: its links are not "another record". But a click
  // on what was there before the record was touched may have opened anything.
  assert.equal(made.click('e5'), null);
  assert.match(made.click('e71'), /did not appear after a click inside that record/);
  made.done();

  // After the delete the list is drawn again. A Delete on a row that is not the record is refused
  // whatever was clicked before, and so is the next page's.
  made = opened(PLAN({s3: {action: 'click button "Delete" in the row of the item S1 created'}}));
  const rows = (refs, mine = true) => `- main [ref=e6]:\n  - table "Items" [ref=e10]:\n    - row "Seeded item B Delete" [ref=${refs[0]}]:\n      - cell "Seeded item B" [ref=${refs[1]}]\n      - button "Delete" [ref=${refs[2]}]\n${mine ? '    - row "QA item 1734 Delete" [ref=e38]:\n      - cell "QA item 1734" [ref=e39]\n      - button "Delete" [ref=e41]\n' : ''}`;
  made.show(rows(['e20', 'e21', 'e23']));
  made.before('- row "QA item 1734 Delete" [ref=e38]:\n  - cell "QA item 1734" [ref=e39]\n  - button "Delete" [ref=e41]\n');
  assert.equal(made.click('e41', {after: rows(['e80', 'e81', 'e83'], false)}), null);
  assert.match(made.click('e83'), /in another record, row "Seeded item B Delete"/);
  const page2 = '- main [ref=e4]:\n  - heading "Seeded item B" [level=1] [ref=e5]\n  - link "Open" [ref=e7]\n  - button "Delete item" [ref=e99]\n';
  assert.equal(made.send('browser_navigate', {url: 'https://staging.example.com/items/2'}, {after: page2, url: 'https://staging.example.com/items/2'}), null);
  assert.match(made.click('e99'), /did not appear after a click inside that record/);
  made.done();

  // One pending entry opens the act and what confirms it, and no third.
  made = opened(PLAN({s3: {action: 'click button "Delete" in the row of the item S1 created'}}));
  made.show(rows(['e20', 'e21', 'e23']));
  made.before('- row "QA item 1734 Delete" [ref=e38]:\n  - cell "QA item 1734" [ref=e39]\n  - button "Delete" [ref=e41]\n');
  const confirm = `${rows(['e20', 'e21', 'e23'])}  - dialog "Sure?" [ref=e90]:\n    - button "Delete" [ref=e92]\n`;
  assert.equal(made.click('e41', {after: confirm}), null);
  assert.equal(made.click('e92', {after: `${confirm}  - dialog "Really?" [ref=e93]:\n    - button "Delete" [ref=e94]\n`}), null);
  const third = made.click('e94', {after: `${rows(['e20', 'e21', 'e23'], false)}  - button "Delete all" [ref=e95]\n`});
  assert.match(third, /has already let through 2 controls that delete, send or pay/);
  assert.match(nextStep(third), /An irreversible action is never sent a second time/);
  made.done();

  // Once the page no longer shows the record, nothing new on it is the record's.
  made = opened(PLAN({s3: {action: 'click button "Delete" in the row of the item S1 created'}}));
  made.show(rows(['e20', 'e21', 'e23']));
  made.before('- row "QA item 1734 Delete" [ref=e38]:\n  - cell "QA item 1734" [ref=e39]\n  - button "Delete" [ref=e41]\n');
  assert.equal(made.click('e41', {after: `${rows(['e20', 'e21', 'e23'], false)}  - status [ref=e96]: Deleted QA item 1734\n  - button "Delete all" [ref=e95]\n`}), null);
  assert.match(made.click('e95'), /no longer shows that record, so this control acts on something else/);
  made.done();
});

test('the list drawn again after the delete: another row\'s menu is that row\'s, however it was opened', () => {
  // As the pinned server returned it in a replay: rows with no name of their own, and
  // new references for every row once the list is drawn again.
  const list = (refs, mine = true, extra = '') => `- generic [ref=e1]:\n  - main [ref=e4]:\n    - status [ref=e28]: ${mine ? 'Added' : 'Deleted'} QA item 1734\n    - table "Items" [ref=e10]:\n      - rowgroup [ref=e15]:\n        - row [ref=${refs[0]}]:\n          - cell "Seeded item A" [ref=${refs[1]}]\n          - cell [ref=${refs[2]}]:\n            - button "Actions" [ref=${refs[3]}]\n${mine ? '        - row [ref=e41]:\n          - cell "QA item 1734" [ref=e42]\n          - cell [ref=e43]:\n            - button "Actions" [ref=e44]\n' : ''}${extra}`;
  const menu = ref => `  - menu "Item actions" [ref=e${ref}]:\n    - menuitem "Rename" [ref=e${ref + 1}]\n    - menuitem "Delete" [ref=e${ref + 2}]\n`;
  const saved = '- row [ref=e41]:\n  - cell "QA item 1734" [ref=e42]\n  - cell [ref=e43]:\n    - button "Actions" [ref=e44]\n';
  const start = () => {
    const made = opened();
    made.show(list(['e29', 'e30', 'e31', 'e32']));
    made.before(saved);
    return made;
  };
  const again = list(['e50', 'e51', 'e52', 'e53'], false);

  // The reported click's later form: the record's own delete is done, the step's entry
  // is still the last, and a menu is opened on a row that was not there by reference before.
  let made = start();
  // A row is found by the name its cells give it, as the server finds it.
  assert.equal(made.click('getByRole("row", {name: "QA item 1734"}).getByRole("button", {name: "Actions"})', {after: list(['e29', 'e30', 'e31', 'e32'], true, menu(46))}), null);
  assert.equal(made.click('getByRole("menuitem", {name: "Delete"})', {after: again}), null);
  made.show(again);
  assert.equal(made.click('e53', {after: `${again}${menu(60)}`}), null);
  assert.match(made.click('e62'), /did not appear after a click inside that record/);
  made.done();

  // The same with the other row's menu opened by a hover, by a key, or after Tab.
  for (const open of [
    made => made.send('browser_hover', {target: 'e32'}, {after: list(['e29', 'e30', 'e31', 'e32'], true, `${menu(46)}${menu(60)}`)}),
    made => made.key('Tab', {after: list(['e29', 'e30', 'e31', 'e32'], true, `${menu(46)}${menu(60)}`)}),
    made => made.send('browser_drag', {startTarget: 'e32', endTarget: 'e44'}, {after: list(['e29', 'e30', 'e31', 'e32'], true, `${menu(46)}${menu(60)}`)}),
  ]) {
    made = start();
    assert.equal(made.click('e44', {after: list(['e29', 'e30', 'e31', 'e32'], true, menu(46))}), null);
    assert.equal(open(made), null);
    made.show(list(['e29', 'e30', 'e31', 'e32'], true, `${menu(46)}${menu(60)}`));
    assert.match(made.click('e62'), /did not appear after a click inside that record/);
    made.done();
  }

  // What reads the page, and what touches the record's own menu, leaves it the record's.
  made = start();
  assert.equal(made.click('e44', {after: list(['e29', 'e30', 'e31', 'e32'], true, menu(46))}), null);
  assert.equal(made.send('browser_find', {text: 'Delete'}, {pageless: true}), null);
  assert.equal(made.send('browser_take_screenshot', {filename: `${made.out}/${RUN}-s3-menu.png`}, {pageless: true}), null);
  assert.equal(made.send('browser_hover', {target: 'e48'}), null);
  assert.equal(made.click('e48', {after: again}), null);
  made.done();

  // Arrow keys move within the menu that has the focus. A control that deletes is then
  // clicked on a page read after them.
  made = start();
  assert.equal(made.click('e44', {after: list(['e29', 'e30', 'e31', 'e32'], true, menu(46)).replace('[ref=e47]', '[active] [ref=e47]')}), null);
  assert.equal(made.key('ArrowDown'), null);
  assert.match(made.click('e48'), /is from before browser_press_key was called, so it may not be the page this click lands on/);
  made.show(list(['e29', 'e30', 'e31', 'e32'], true, menu(46)).replace('[ref=e48]', '[active] [ref=e48]'));
  assert.equal(made.key('Enter', {after: again}), null);
  made.done();
});

test('an option chosen from a list, and Enter in a form, are held as the click they stand for', () => {
  const page = '- main [ref=e1]:\n  - combobox "Bulk action" [ref=e2]:\n    - option "Archive" [ref=e3]\n    - option "Delete selected" [ref=e4]\n  - generic [ref=e5]:\n    - textbox "Message" [ref=e6]\n    - button "Send" [ref=e7]\n  - generic [ref=e8]:\n    - searchbox "Search" [ref=e9]\n    - button "Search" [ref=e10]\n';
  const {send, key, add, past, show, done} = layout();
  assert.equal(add(TITLE), null);
  past(S1_DONE);
  show(page);
  assert.equal(send('browser_select_option', {target: 'e2', values: ['Archive']}, {pageless: true}), null);
  assert.match(send('browser_select_option', {target: 'e2', values: ['Delete selected']}), /browser_select_option "Delete selected" on combobox "Bulk action" \(as the page names it\) was not sent.*no step is open for it/);
  // Enter in a field sends the field's own form.
  assert.equal(send('browser_type', {target: 'e9', text: 'abc'}, {pageless: true}), null);
  assert.equal(key('Enter'), null);
  show(page);
  assert.equal(send('browser_type', {target: 'e6', text: 'hello'}, {pageless: true}), null);
  assert.match(key('Enter'), /browser_press_key Enter in a text field, which sends its form as a click on button "Send" \(as the page names it\) was not sent.*no step is open for it/);
  show(page.replace('[ref=e6]', '[active] [ref=e6]'));
  assert.match(key('Enter'), /sends its form as a click on button "Send"/);
  done();
});

test('PR 17 second review: a form filled, and text typed with submit, are held as the same acts', () => {
  const page = '- main [ref=e1]:\n  - combobox "Bulk action" [ref=e2]:\n    - option "Archive" [ref=e3]\n    - option "Delete selected" [ref=e4]\n  - generic [ref=e5]:\n    - textbox "Message" [ref=e6]\n    - button "Send" [ref=e7]\n  - generic [ref=e8]:\n    - searchbox "Search" [ref=e9]\n    - button "Search" [ref=e10]\n  - checkbox "Delete my data too" [ref=e11]\n  - checkbox "Remember me" [ref=e12]\n';
  const field = (type, target, value, name = 'a field') => ({name, type, target, value});
  let made = layout();
  assert.equal(made.add(TITLE), null);
  made.past(S1_DONE);
  // Nothing says what form a field is in until a page of this run's is logged.
  const early = made.send('browser_type', {target: 'e6', text: 'hello', submit: true});
  assert.match(early, /browser_type with `submit` on "e6" was not sent: it presses Enter in the field.*cannot tell which page that is on/);
  assert.match(nextStep(early), /Send it once more without `submit`/);
  made.show(page);

  // An option chosen with browser_fill_form is the option browser_select_option chooses.
  assert.equal(made.send('browser_fill_form', {fields: [field('combobox', 'e2', 'Archive'), field('textbox', 'e9', 'abc')]}, {pageless: true}), null);
  made.show(page);
  assert.match(made.send('browser_fill_form', {fields: [field('combobox', 'e2', 'Delete selected', 'Action')]}), /browser_fill_form "Delete selected" on combobox "Bulk action" \(as the page names it\) was not sent.*no step is open for it/);
  // Whatever the executor calls the field, and wherever in the form it comes.
  assert.match(made.send('browser_fill_form', {fields: [field('textbox', 'e9', 'abc'), field('combobox', 'e2', 'Delete selected', 'Sort order')]}), /browser_fill_form "Delete selected" on combobox "Bulk action"/);
  // A box ticked is a click on it, under the name the page gives it.
  assert.equal(made.send('browser_fill_form', {fields: [field('checkbox', 'e12', 'true')]}, {pageless: true}), null);
  made.show(page);
  assert.match(made.send('browser_fill_form', {fields: [field('checkbox', 'e11', 'true', 'Remember me')]}), /browser_fill_form on checkbox "Delete my data too" \(as the page names it\) was not sent.*no step is open for it/);
  assert.match(made.send('browser_fill_form', {fields: [field('checkbox', 'getByLabel("Remember me")', 'true')]}), /the guard could not find what it clicks/);

  // Text typed with submit is Enter in that field: the form's own button says what it sends.
  assert.equal(made.send('browser_type', {target: 'e9', text: 'abc', submit: true}), null);
  assert.match(made.send('browser_type', {target: 'e6', text: 'hello', submit: true}), /browser_type with `submit` in a text field, which sends its form as a click on button "Send" \(as the page names it\) was not sent.*no step is open for it/);
  assert.match(made.send('browser_type', {target: 'e6', text: 'hello', submit: 'true'}), /sends its form as a click on button "Send"/);
  // A field the guard cannot find is typed into, and not submitted.
  assert.match(made.send('browser_type', {target: 'getByLabel("Message")', text: 'hello', submit: true}), /could not find the field, because it is not a reference/);
  assert.equal(made.send('browser_type', {target: 'getByLabel("Message")', text: 'hello'}, {pageless: true}), null);
  assert.equal(made.send('browser_type', {target: 'e6', text: 'hello', submit: false}, {pageless: true}), null);
  made.done();

  // The step whose Action is to send it sends it either way.
  made = layout(PLAN({s3: {action: 'type the message and send it with button "Send"', actsOn: 'none — a message is sent'}}));
  assert.equal(made.add(TITLE), null);
  made.past(S1_DONE);
  made.show(page);
  assert.equal(made.add(PENDING('- **Authorization:** pre-authorized (contained)')), null);
  assert.equal(made.send('browser_type', {target: 'e6', text: 'hello', submit: true}), null);
  assert.match(made.send('browser_fill_form', {fields: [field('combobox', 'e2', 'Delete selected')]}), /S3's Action in the plan does not call for a control of that name/);
  made.done();
});

test('PR 17 third review: a line break typed slowly, or pressed as a key, is Enter', () => {
  const page = active => `- main [ref=e1]:\n  - generic [ref=e5]:\n    - textbox "Confirm name"${active === 'e6' ? ' [active]' : ''} [ref=e6]\n    - button "Delete account" [ref=e7]\n  - generic [ref=e8]:\n    - searchbox "Search"${active === 'e9' ? ' [active]' : ''} [ref=e9]\n    - button "Search" [ref=e10]\n`;
  let made = layout();
  assert.equal(made.add(TITLE), null);
  made.past(S1_DONE);
  // Before a page of this run's is logged, nothing says what form the field is in.
  const early = made.send('browser_type', {target: 'e6', text: 'x\n', slowly: true});
  assert.match(early, /browser_type with a line break typed `slowly` on "e6" was not sent: it presses Enter in the field.*cannot tell which page that is on/);
  assert.match(nextStep(early), /Send it once more without `slowly`, which fills the text in and presses no key, or without the line break/);
  made.show(page());

  // Typed key by key, a line break is the Enter key, wherever in the text it comes.
  for (const text of ['x\n', 'x\r', 'a\nb', '\r\n']) {
    assert.match(made.send('browser_type', {target: 'e6', text, slowly: true}), /browser_type with a line break typed `slowly` in a text field, which sends its form as a click on button "Delete account" \(as the page names it\) was not sent.*no step is open for it/, JSON.stringify(text));
  }
  assert.match(made.send('browser_type', {target: 'e6', text: 'x\n', slowly: 'true'}), /sends its form as a click on button "Delete account"/);
  assert.match(made.send('browser_type', {target: 'getByLabel("Confirm name")', text: 'x\n', slowly: true}), /could not find the field, because it is not a reference/);
  // Filled in at once, the same text presses no key. Typed slowly without a line break, nor does it.
  assert.equal(made.send('browser_type', {target: 'e6', text: 'x\n'}, {pageless: true}), null);
  assert.equal(made.send('browser_type', {target: 'e6', text: 'x\n', slowly: false}, {pageless: true}), null);
  assert.equal(made.send('browser_type', {target: 'e6', text: 'x y\tz', slowly: true}), null);
  // A form whose button sends nothing away is searched this way as with Enter.
  assert.equal(made.send('browser_type', {target: 'e9', text: 'abc\n', slowly: true}), null);

  // The browser presses Enter for a key named by a line break, alone or in a chord.
  made.show(page('e6'));
  for (const key of ['\n', '\r', 'Shift+\n']) {
    assert.match(made.key(key), /browser_press_key .*Enter \(given as a line break\) in a text field, which sends its form as a click on button "Delete account" \(as the page names it\) was not sent.*no step is open for it/, JSON.stringify(key));
  }
  made.show(page('e9'));
  assert.equal(made.key('\n'), null);
  made.done();

  // The step whose Action is to send the form sends it either way.
  made = layout(PLAN({s3: {action: 'type the name and send it with button "Delete account"', actsOn: 'none — the account of the test login'}}));
  assert.equal(made.add(TITLE), null);
  made.past(S1_DONE);
  made.show(page('e6'));
  assert.equal(made.add(PENDING('- **Authorization:** pre-authorized (contained)')), null);
  assert.equal(made.send('browser_type', {target: 'e6', text: 'x\n', slowly: true}), null);
  made.done();
});

test('a record is known by its whole name', () => {
  assert.equal(whole('row "Order 77 Delete"', 'Order 7'), false);
  assert.equal(whole('row "Order 7 Delete"', 'order 7'), true);
  assert.equal(whole('item_id: 4 | total: 1734', '4'), true);
  assert.equal(whole('item_name: QA item 1734', '4'), false);
  const made = opened(PLAN({s3: {action: 'click button "Delete" in the row of the order', actsOn: 'the seeded order "Order 7", which the ticket names'}}), PENDING('- **Acts on:** Order 7\n- **Authorization:** confirmed live'));
  made.show('- table [ref=e1]:\n  - row "Order 77 Delete" [ref=e2]:\n    - cell "Order 77" [ref=e3]\n    - button "Delete" [ref=e4]\n  - row "Order 7 Delete" [ref=e5]:\n    - cell "Order 7" [ref=e6]\n    - button "Delete" [ref=e7]\n');
  made.before('- row "Order 7 Delete" [ref=e5]:\n  - cell "Order 7" [ref=e6]\n  - button "Delete" [ref=e7]\n');
  assert.match(made.click('e4'), /in another record, row "Order 77 Delete"/);
  assert.match(made.click('getByRole("row", {name: "Order 77"}).getByRole("button", {name: "Delete"})'), /in another record/);
  // A locator that names the record by part of another's name matches both, and is not sent.
  assert.match(made.click('getByRole("row", {name: "Order 7"}).getByRole("button", {name: "Delete"})'), /it matches 2 elements/);
  assert.equal(made.click('getByRole("row", {name: "Order 7 Delete", exact: true}).getByRole("button", {name: "Delete"})'), null);
  made.done();

  // Two records of the name: the name does not say which.
  const twins = opened(PLAN({s3: {action: 'click button "Delete" in the row of the item S1 created'}}));
  twins.show('- table [ref=e1]:\n  - row "QA item 1734 Delete" [ref=e2]:\n    - cell "QA item 1734" [ref=e3]\n    - button "Delete" [ref=e4]\n  - row "QA item 1734 Delete" [ref=e5]:\n    - cell "QA item 1734" [ref=e6]\n    - button "Delete" [ref=e7]\n');
  twins.before('- row "QA item 1734 Delete" [ref=e5]:\n  - cell "QA item 1734" [ref=e6]\n  - button "Delete" [ref=e7]\n');
  assert.match(twins.click('e7'), /2 records on the page show that name/);
  twins.done();
});

test('the page decides what a control is called, and a click the guard cannot find is not sent', () => {
  const {click, send, add, show, done} = layout();
  assert.equal(add(TITLE), null);
  // No page of this run's has been logged yet.
  const blind = send('browser_click', {target: 'e5', element: 'link "Items"'});
  assert.match(blind, /the guard cannot tell which page it would click/);
  assert.ok(isFormRefusal(blind));
  assert.match(nextStep(blind), /browser_snapshot with no target and filename set to .*walkthrough-ABC-1-s<n>-page\.yml/);
  show(`${PAGE}  - generic [ref=e60] [cursor=pointer]: Delete\n  - button [ref=e61]:\n    - img "Remove" [ref=e62]\n  - menuitem "Rename" [ref=e63]\n  - button "${'Delete '.repeat(60)}" [ref=e64]\n  - link "Deleted items" [ref=e65]\n  - button "Cancel" [ref=e66]\n`);
  assert.equal(click('e5'), null);
  assert.equal(click('e65'), null);
  assert.equal(click('e66'), null);
  // A reference the page does not have, and a target the guard does not read, name nothing.
  const gone = click('e999');
  assert.match(gone, /could not find what it clicks, because the reference e999 is not in the page as the browser last returned it/);
  assert.match(nextStep(gone), /send the call once more with target set to the reference that page gives the control/);
  for (const target of ['#delete_item_2', 'getByRole("menuitem").nth(1)', 'getByRole("row", {name: "Seeded item B"}).locator("button.delete")', 'getByRole("row", {name: "QA item 1734"}).locator("..").getByRole("button", {name: "Delete all"})', 'getByText("Delete")', 'getByRole("row").filter({hasText: "Seeded"}).getByRole("button")', 'getByRole("menuitem", {name: "Delete"}).first()']) {
    assert.match(send('browser_click', {target, element: 'the second button'}), /not a locator of the one form the guard reads/, target);
  }
  assert.match(click('getByRole("button", {name: "No such"})'), /it matches nothing in the page/);
  // A menu built from plain elements is called by its text, and an icon by its picture's name.
  assert.match(send('browser_click', {target: 'e60', element: 'the second option'}), /generic "Delete" \(as the page names it\) was not sent/);
  assert.match(click('e61'), /button "Remove" \(as the page names it\) was not sent/);
  // What the executor adds to a harmless control's name is not the control's name.
  assert.equal(send('browser_click', {target: 'e63', element: 'menuitem "Rename" in the row of "Refund test 3"'}), null);
  // A long name comes back cut short, and marked as the page's.
  const long = click('e64');
  assert.ok(!long.includes('Delete '.repeat(20)), long);
  assert.match(long, /… \(as the page names it\)|…" \(as the page names it\)/);
  // A row is named by what is in it. Opening one that holds a Delete button is not a delete.
  show('- table [ref=e1]:\n  - row "Seeded item B Edit Delete" [ref=e2]:\n    - cell "Seeded item B" [ref=e3]\n    - button "Edit" [ref=e4]\n    - button "Delete" [ref=e5]\n  - row [ref=e6]:\n    - cell "Refunds" [ref=e7]\n    - button "Delete" [ref=e8]\n');
  assert.equal(click('e2'), null);
  assert.match(click('e5'), /no step is open for it/);
  done();
});

test('which log is this run\'s, and which page in it is the page', () => {
  const made = layout();
  const {out, logged, call, show, click, send, add, browser} = made;
  assert.equal(add(TITLE), null);
  // A page logged by a snapshot that names no file, as the server logs one.
  assert.equal(call(`${PLAYWRIGHT}browser_take_screenshot`, {filename: `${out}/${RUN}-s1-list.png`}), null);
  logged('browser_take_screenshot', {filename: `${out}/${RUN}-s1-list.png`, scale: 'css'}, {result: 'saved'});
  assert.equal(call(`${PLAYWRIGHT}browser_snapshot`, {}), null);
  logged('browser_snapshot', {}, {page: '- Page URL: https://staging.example.com/items', inlineSnapshot: PAGE});
  assert.match(click('e31'), /menuitem "Delete" \(as the page names it\) was not sent/);
  // A snapshot of one element is logged as that element, and is not the page.
  assert.equal(call(`${PLAYWRIGHT}browser_snapshot`, {target: 'e7', filename: `${out}/${RUN}-s1-page.yml`}), null);
  logged('browser_snapshot', {target: 'e7', filename: `${out}/${RUN}-s1-page.yml`}, {page: '- Page URL: x', snapshot: '- button "Remove filter" [ref=e7]'});
  assert.match(click('e31'), /menuitem "Delete" \(as the page names it\) was not sent/);
  // A page with U+2028 in a label is read as any other.
  show(`${PAGE}  - button "Save\u2028all" [ref=e77]\n`);
  assert.match(click('e31'), /menuitem "Delete" \(as the page names it\) was not sent/);
  assert.equal(click('e77'), null);
  // A log past what is read whole is read from its end.
  fs.appendFileSync(browser.log, `\n### Tool call: browser_evaluate\n- Args\n\`\`\`json\n{}\n\`\`\`\n- Result\n\`\`\`json\n{\n  "result": "${'x'.repeat(8_200_000)}"\n}\n\`\`\`\n`);
  show(PAGE);
  assert.match(click('e31'), /menuitem "Delete" \(as the page names it\) was not sent/);

  // Another session's log, newer, with this session's last call in it, is not this run's.
  fs.mkdirSync(join(out, 'session-2'), {recursive: true});
  fs.writeFileSync(join(out, 'session-2', 'session.md'), `\n### Tool call: browser_snapshot\n- Args\n\`\`\`json\n${JSON.stringify({filename: `${out}/walkthrough-XYZ-9-s1-page.yml`})}\n\`\`\`\n- Result\n\`\`\`json\n${JSON.stringify({snapshot: '- button "Save" [ref=e31]'})}\n\`\`\`\n`);
  fs.utimesSync(join(out, 'session-2', 'session.md'), new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
  assert.match(click('e31'), /menuitem "Delete" \(as the page names it\) was not sent/);
  // The browser is closed and opened again: a new log. The old one is not read for the new page.
  assert.equal(send('browser_close', {}, {pageless: true}), null);
  browser.log = join(out, 'session-3', 'session.md');
  assert.equal(send('browser_navigate', {url: 'https://staging.example.com/items/2'}, {after: '- main [ref=e1]:\n  - button "Delete item" [ref=e5]\n'}), null);
  fs.utimesSync(browser.log, new Date(Date.now() + 120_000), new Date(Date.now() + 120_000));
  assert.match(send('browser_click', {target: 'e5', element: 'link "Items"'}), /the guard cannot tell which page it would click/);
  show('- main [ref=e1]:\n  - button "Delete item" [ref=e5]\n');
  assert.match(send('browser_click', {target: 'e5', element: 'link "Items"'}), /button "Delete item" \(as the page names it\) was not sent/);

  const state = {run: made.run, calls: [{tool: 'browser_click', args: {target: 'e2'}}]};
  assert.equal(readPage([out], 'walkthrough-NONE-1', state.calls), null);
  assert.equal(readPage([out], RUN, []), null);
  made.done();
});

test('Enter or a space on the control that has the focus is a click on it', () => {
  const {key, send, add, past, show, done} = layout();
  const focused = (yaml, ref) => yaml.replace(`[ref=${ref}]`, `[active] [ref=${ref}]`);
  assert.equal(add(TITLE), null);
  past(S1_DONE);
  // Nothing says what has the focus until a page of this run's is logged.
  assert.match(key('Enter'), /it activates whatever has the focus, and the guard cannot tell what that is/);
  show(focused(PAGE, 'e31'));
  assert.match(key('Enter'), /browser_press_key Enter on menuitem "Delete" \(as the page names it\) was not sent.*no step is open for it/);
  assert.match(key(' '), /browser_press_key Space on menuitem "Delete"/);
  // A chord's last key is the one pressed.
  assert.match(key('Shift+Enter'), /browser_press_key Shift\+Enter on menuitem "Delete"/);
  assert.match(key('Control+ '), /on menuitem "Delete"/);
  assert.equal(key('Escape'), null);
  // In a field Enter sends what was typed, which the guard cannot name.
  show('- main [ref=e1]:\n  - searchbox "Delete by name" [active] [ref=e2]\n');
  assert.equal(key('Enter'), null);
  show(focused(PAGE, 'e30'));
  assert.equal(key('Enter'), null);
  // A key that moves the focus returns no page. Enter after it is on something the guard has not seen.
  show(focused(PAGE, 'e30'));
  assert.equal(key('ArrowDown'), null);
  const moved = key('Enter');
  assert.match(moved, /because browser_press_key was called after the last page the browser returned, and it can move the focus/);
  assert.match(nextStep(moved), /Save the page as it is now with browser_snapshot/);
  show(focused(PAGE, 'e31'));
  assert.match(key('Enter'), /on menuitem "Delete" \(as the page names it\) was not sent/);
  // Text typed into a field leaves the focus there.
  show(focused(PAGE, 'e30'));
  assert.equal(send('browser_type', {target: 'e7', text: 'abc'}, {pageless: true}), null);
  assert.equal(key('Enter'), null);
  done();
});

test('a row with no name of its own, and a record copied into the run\'s evidence', () => {
  const {click, show, before, run, out, done} = opened();
  show('- table [ref=e1]:\n  - row [ref=e2]:\n    - cell "Seeded item B" [ref=e3]\n    - button "Actions" [ref=e4]\n  - row [ref=e5]:\n    - cell "QA item 1734" [ref=e6]\n    - button "Actions" [ref=e7]\n');
  before('- row [ref=e5]:\n  - cell "QA item 1734" [ref=e6]\n  - button "Actions" [ref=e7]\n');
  assert.match(click('e4'), /in another record, the row of "Seeded item B"/);
  // The saved record is read from the run's evidence once it has been copied there.
  fs.renameSync(join(out, `${RUN}-s3-before.yml`), join(run, 'evidence', 's3-before.yml'));
  assert.match(click('e4'), /in another record, the row of "Seeded item B"/);
  assert.equal(click('e7'), null);
  done();
});

test('a step that acts on no single record needs only to be open, for its own act', () => {
  const {click, add, past, show, done} = layout(PLAN({s3: {action: 'press button "Reset data"', actsOn: 'none — resets every seeded record'}}));
  show(PAGE);
  assert.equal(add(TITLE), null);
  past(S1_DONE);
  assert.match(click('e8'), /no step is open for it/);
  assert.equal(add(PENDING('- **Authorization:** pre-authorized (contained)')), null);
  assert.equal(click('e8'), null);
  done();
});

test('other agents are not held, and other browser tools pass', () => {
  const {call, send, project, env, done} = layout();
  for (const agent of ['agentic-qa:qa-runner', 'agentic-qa:step-verifier', 'general-purpose', undefined]) {
    assert.equal(decide({agent_type: agent, tool_name: `${PLAYWRIGHT}browser_click`, tool_input: {target: 'e31', element: 'menuitem "Delete"'}, cwd: project, session_id: 'sess-1'}, settings, env), null);
  }
  for (const [name, args] of [['browser_hover', {target: 'e5'}], ['browser_type', {target: 'e5', text: 'x'}], ['browser_find', {text: 'Actions'}], ['browser_wait_for', {time: 1}], ['browser_navigate_back', {}], ['browser_close', {}]]) {
    assert.equal(send(name, args, {pageless: true}), null, name);
  }
  assert.ok(call(`${PLAYWRIGHT}browser_navigate`, {url: 'https://evil.example.org/'}));
  const matcher = JSON.parse(fs.readFileSync(new URL('./hooks.json', import.meta.url), 'utf8')).hooks.PreToolUse[0].matcher.split('|');
  const held = /^tools: (.*)$/m.exec(fs.readFileSync(new URL('../agents/step-executor.md', import.meta.url), 'utf8'))[1].split(', ').filter(tool => tool.startsWith(PLAYWRIGHT));
  // The guard knows the page by the calls it let through, so it is called for every one.
  for (const tool of held) assert.ok(matcher.includes(tool), `the hook has to be called for ${tool}`);
  done();
});

test('a snapshot, a locator and a plan are read as they are written', () => {
  const tree = parseTree('- generic [ref=e1]:\n  - \'row "A: \\"b\\"" [ref=e2]\':\n    - button "Delete" [active] [ref=e3]\n    - /url: /x\n  - status [ref=e4]: "Saved"\n  - generic [ref=e5] [cursor=pointer]: Delete\n');
  assert.deepEqual(tree.map(({role, name, text, ref, parent, active}) => [role, name, text, ref, parent, active]), [
    ['generic', '', '', 'e1', -1, false], ['row', 'A: \\"b\\"', '', 'e2', 0, false], ['button', 'Delete', '', 'e3', 1, true], ['', '', '', null, 1, false], ['status', '', 'Saved', 'e4', 0, false], ['generic', '', 'Delete', 'e5', 0, false]]);
  const scoped = readLocator('getByRole(\'row\', { name: \'Seeded item B\' }).getByRole(\'button\', { name: /delete/i, exact: true })');
  assert.deepEqual(scoped.map(step => step.role), ['row', 'button']);
  assert.equal(scoped[0].name.text, 'Seeded item B');
  assert.ok(scoped[1].name.pattern.test('Delete'));
  assert.equal(scoped[1].exact, true);
  assert.equal(readLocator('page.getByRole("button")')[0].name, null);
  for (const target of ['getByText("Delete").nth(2)', 'getByRole("listitem").filter({ hasText: "QA" }).getByRole("button")', 'getByRole("button", {name: "x", level: 2})', 'getByRole("button").', '#save', 'getByRole("button") >> text=Delete']) assert.equal(readLocator(target), null, target);
  assert.ok(IRREVERSIBLE_WORDS.includes('delete'));
  assert.equal(readPlan(PLAN()).steps.get('S3').reversible, false);
  assert.equal(readPlan(PLAN()).steps.get('S1').reversible, true);
  // What the detail section leaves out is read from the Traceability table.
  const tabled = readPlan('| Step | Behaviors | Action | Surface | Reversibility | Status |\n|---|---|---|---|---|---|\n| S1 | B1 | … | api | reversible | ready |\n| S2 | A3 | … | browser | irreversible, contained — the docs | ready |\n| S3 | B5 | … | api | irreversible, escapes — mail | ready |\n\n## Step detail\n### S1 — add\n- **Action:** POST /api/items\n');
  assert.deepEqual([...tabled.steps.values()].map(step => [step.step, step.surface, step.reversible, step.contained, step.escapes, step.status, step.added]), [['S1', 'api', true, false, false, 'ready', false], ['S2', 'browser', false, true, false, 'ready', true], ['S3', 'api', false, false, true, 'ready', false]]);
  assert.equal(tabled.steps.get('S1').action, 'POST /api/items');
  assert.deepEqual(pendingProblems('/nowhere', PENDING()), []);
  assert.match(checkClick({target: 'e5'}, {state: {run: null, calls: []}, outputs: [], output: '/x/playwright-output'}).refuse.reason, /it has no run yet/);
});

const API_PLAN = `# Step Plan: items api

**Behavior spec:** behavior-spec.md   **Intake:** intake.md
**Pre-authorized (contained/irreversible):** yes — granted at User Gate

## Step detail
### S1 — add an item
- **Behaviors:** B1
- **Surface:** api
- **Target:** staging.example.com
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

### S6 — a viewer may not delete
- **Behaviors:** B6
- **Surface:** api
- **Target:** staging.example.com
- **Action:** \`DELETE\` \`/api/items/<item_id>\` as a viewer, expect 403
- **Reversibility:** reversible
- **Depends on:** S1
- **Status:** ready
`;
const HOST = 'https://staging.example.com';
const S1_API = '## S1 — add an item\n- **Verdict:** not verified\n- **Reason:** not observed — the body\n- **Action sent:** POST /api/items\n- **Outputs:** item_name: QA item 1734 | item_id: 4 | total_items: 2';
const S3_OPEN = '## S3 — delete the item\n- **Verdict:** pending\n- **Action sent:** DELETE /api/items/4\n- **Acts on:** item_id: 4\n- **Authorization:** pre-authorized (contained)';

test('a request that changes something is the plan\'s own, and an irreversible one waits for its step', () => {
  const {add, past, project, curl: send, done} = layout(API_PLAN);
  // A read is not held, with or without a run.
  assert.equal(send(`${HOST}/api/items`), null);
  assert.equal(send(`-G -d q=1 ${HOST}/api/items`), null);
  assert.match(send(`-X DELETE ${HOST}/api/items/2`), /a request that changes something, and the guard has no run to hold it to/);
  assert.equal(add('# Step Results: items api'), null);

  // The reported run by its other route: a DELETE to a record the run did not create.
  const early = send(`-X DELETE ${HOST}/api/items/2`);
  assert.match(early, /which is S3's request, and the plan marks that step irreversible, and it is not open/);
  assert.ok(isFormRefusal(early));
  const stray = send(`-X DELETE ${HOST}/api/users/2`);
  assert.match(stray, /no step still to run names it in its Action/);
  assert.match(nextStep(stray), /it is not yours to send and no grant covers it: do not send it again and do not escalate for it/);
  // What curl sends when it is told no method, and an address that says what a GET does.
  assert.match(send(`-d '{"a":1}' ${HOST}/api/users`), /"POST https:\/\/staging\.example\.com\/api\/users", a request that changes something/);
  assert.match(send(`--json '{"a":1}' ${HOST}/api/users`), /"POST /);
  assert.match(send(`-T ${project}/x.bin ${HOST}/api/files`), /"PUT /);
  assert.match(send(`${HOST}/api/items/2/delete`), /"GET https:\/\/staging\.example\.com\/api\/items\/2\/delete", a request that changes something/);
  assert.match(send(`${HOST}/api/items/2/deleteItem`), /a request that changes something/);
  assert.match(send(`-X "$M" ${HOST}/api/items`), /cannot tell whether the request changes anything|hides|expansion/);
  // An address whose path comes from a variable says nothing of what it reaches, for a GET too.
  assert.match(send(`"${HOST}/$P"`), /part of its address given by an expansion/);
  assert.equal(send(`-H "Authorization: Bearer $QA_API_TOKEN" ${HOST}/api/items`), null);
  // A reversible step's own request goes, while the step is still to run.
  assert.equal(send(`-X POST -d '{"name":"QA item 1734"}' ${HOST}/api/items`), null);
  assert.equal(send(`-X POST -d '{"name":"QA item 1734"}' staging.example.com/api/items`), null, 'an address with no scheme');
  assert.equal(send(`${HOST}/api/items/4/send-status`), null);
  // To another host it is another system's request.
  assert.match(send(`-X POST -d '{}' https://other.example.com/api/items`), /S1's request sent to another host: the plan's step is for staging\.example\.com/);
  past(S1_API);
  assert.match(send(`-X POST -d '{"name":"again"}' ${HOST}/api/items`), /no step still to run names it/);
  // A reversible step that names a DELETE is held to the id its placeholder names.
  assert.match(send(`-X DELETE ${HOST}/api/items/2`), /which is S3's request, and the plan marks that step irreversible, and it is not open/);
  assert.equal(send(`-X DELETE ${HOST}/api/items/4`), null, 'S6, as a viewer');

  // The step is opened, and the request reaches the record the plan names and no other.
  assert.match(add(S3_OPEN.replace(/4/g, '2')) ?? 'allowed', /which is not the output the plan names, item_id of S1/);
  assert.equal(add(S3_OPEN), null);
  const other = send(`-X DELETE ${HOST}/api/items/2`);
  assert.match(other, /"2" in its address is not what the plan's record gives: S3 acts on item_id: 4, as its pending entry says/);
  assert.match(nextStep(other), /An id read from a list is some record's, not this one's/);
  assert.match(send(`-X DELETE ${HOST}/api/items/1734`), /"1734" in its address is not what the plan's record gives/);
  assert.match(send(`-X DELETE ${HOST}/api/items`), /which is not the request S3's Action names: DELETE staging\.example\.com\/api\/items\//);
  assert.match(send(`-X POST ${HOST}/api/seed/reset`), /which is not the request S3's Action names/);
  assert.match(send(`-X DELETE "${HOST}/api/items/$ITEM"`), /part of its address given by an expansion/);
  assert.match(send(`-X DELETE https://other.example.com/api/items/4`), /S3's request sent to another host: the plan's step is for staging\.example\.com/);
  assert.equal(send(`-X DELETE ${HOST}/api/items/4`), null);
  // What an irreversible step sends, it sends once.
  const twice = send(`-X DELETE ${HOST}/api/items/4`);
  assert.match(twice, /a second time under one pending entry/);
  assert.match(nextStep(twice), /never sent again to see whether it worked/);
  assert.equal(add('## S3 — delete the item\n- **Verdict:** not verified\n- **Reason:** not observed — the answer\n- **Action sent:** DELETE /api/items/4\n- **Authorization:** pre-authorized (contained)'), null);

  // A step that acts on no single record needs only to be open.
  assert.match(send(`-X POST ${HOST}/api/seed/reset`), /which is S4's request.*it is not open/);
  assert.equal(add('## S4 — reset the seed\n- **Verdict:** pending\n- **Action sent:** POST /api/seed/reset\n- **Authorization:** pre-authorized (contained)'), null);
  assert.equal(send(`-X POST ${HOST}/api/seed/reset`), null);
  assert.equal(add('## S4 — reset the seed\n- **Verdict:** skipped\n- **Reason:** x'), null);

  // A plan that gives no method and path: the request goes on a decision that names it, not on a grant.
  assert.match(send(`-X POST ${HOST}/api/drafts`), /no step still to run names it/);
  assert.equal(add('## S5 — a draft\n- **Verdict:** pending\n- **Action sent:** POST /api/drafts\n- **Authorization:** n/a (reversible)'), null);
  const unnamed = send(`-X POST ${HOST}/api/drafts`);
  assert.match(unnamed, /while S5 is open, and S5's Action in the plan names no request/);
  assert.match(nextStep(unnamed), /End your turn with an ESCALATION saying which request S5 needs/);
  assert.equal(add('## S5 — a draft\n- **Verdict:** pending\n- **Action sent:** POST /api/drafts\n- **Authorization:** decided by caller — agent'), null);
  assert.match(send(`-X DELETE ${HOST}/api/users/1`), /S5's Action in the plan names no request/);
  assert.equal(send(`-X POST ${HOST}/api/drafts`), null);
  done();
});

test('an open browser step sends no request, and a nested record is held by each of its ids', () => {
  // A browser delete opened on a person's word is not an opening for curl.
  const browserStep = opened(PLAN(), PENDING('- **Acts on:** QA item 1734\n- **Authorization:** confirmed live'));
  const refused = browserStep.curl(`-X DELETE ${HOST}/api/users/1`);
  assert.match(refused, /while S3 is open, and S3's Action in the plan names no request: it is a browser step, and what it does is not done with curl/);
  assert.match(nextStep(refused), /do not send it again and do not escalate for it/);
  browserStep.done();

  const nested = layout(`# Step Plan: nested\n\n**Pre-authorized (contained/irreversible):** yes — granted at User Gate\n\n## Step detail
### S1 — an order\n- **Surface:** api\n- **Action:** POST /api/orders\n- **Reversibility:** reversible\n- **Status:** ready\n
### S2 — an item in it\n- **Surface:** api\n- **Action:** POST /api/orders/<order_id>/items\n- **Reversibility:** reversible\n- **Depends on:** S1\n- **Status:** ready\n
### S3 — remove the item\n- **Surface:** api\n- **Action:** DELETE /api/orders/<order_id>/items/<item_id>.json, then \`DELETE /api/Items(<item_id>)\` and POST /api/items/<item_id>:purge\n- **Reversibility:** irreversible\n- **Containment:** contained\n- **Acts on:** the item S2 created (S2's Outputs: item_id)\n- **Depends on:** S1, S2\n- **Status:** ready\n`);
  nested.past(TITLE);
  nested.past('## S1 — an order\n- **Verdict:** not verified\n- **Reason:** not observed — x\n- **Outputs:** order_id: 71');
  nested.past('## S2 — an item\n- **Verdict:** not verified\n- **Reason:** not observed — x\n- **Outputs:** item_id: 4');
  assert.equal(nested.add('## S3 — remove the item\n- **Verdict:** pending\n- **Action sent:** DELETE /api/orders/71/items/4.json\n- **Acts on:** item_id: 4\n- **Authorization:** pre-authorized (contained)'), null);
  assert.match(nested.curl(`-X DELETE ${HOST}/api/orders/72/items/4.json`), /"72" in its address is not what the plan's record gives: the plan's placeholder is <order_id>, and the `Outputs` of the steps before give 71 for it/);
  assert.match(nested.curl(`-X DELETE ${HOST}/api/orders/71/items/5.json`), /"5" in its address is not what the plan's record gives/);
  assert.equal(nested.curl(`-X DELETE ${HOST}/api/orders/71/items/4.json`), null);
  // A placeholder that shares a part of the path with other text is still the placeholder.
  assert.equal(nested.curl(`-X DELETE '${HOST}/api/Items(4)'`), null);
  assert.match(nested.curl(`-X DELETE '${HOST}/api/Items(5)'`), /"5" in its address is not what the plan's record gives/);
  assert.equal(nested.curl(`-X POST ${HOST}/api/items/4:purge`), null);
  nested.done();
});

test('qa-runner reads the target and sends nothing that changes it', () => {
  const {root, project, done} = layout();
  const run = join(root, 'walkthrough-NEW-1');
  const ask = command => decide({agent_type: 'agentic-qa:qa-runner', tool_name: 'Bash', tool_input: {command}, cwd: project, session_id: 'sess-1'}, settings, {});
  assert.equal(ask(`mkdir -p ${run} && curl -q -sS -o /dev/null https://staging.example.com/health`), null);
  assert.equal(ask('curl -q -sS -I https://staging.example.com/'), null);
  // A page whose address holds one of the words is a page.
  assert.equal(ask('curl -q -sS -o /dev/null https://staging.example.com/checkout'), null);
  assert.equal(ask('curl -q -sS -o /dev/null https://staging.example.com/cart/checkout'), null);
  assert.match(ask('curl -q -sS -o /dev/null -X POST https://staging.example.com/api/items'), /qa-runner only reads the target/);
  assert.match(ask('curl -q -sS -o /dev/null https://staging.example.com/api/items/2/delete'), /qa-runner only reads the target/);
  assert.match(ask('curl -q -sS -o /dev/null "https://staging.example.com/$P"'), /part of its address given by an expansion/);
  done();
});

test('a request in a plan\'s Action is read by its method, its host and its path', () => {
  assert.deepEqual(requestsIn('DELETE /api/items/<id of the item S1 created>, then GET `/api/items`.'), [{method: 'DELETE', host: '', parts: ['api', 'items', '<id of the item S1 created>']}, {method: 'GET', host: '', parts: ['api', 'items']}]);
  assert.deepEqual(requestsIn('PATCH https://staging.example.com/api/orders/{order/id}/state?x=1 with "state": "archived"'), [{method: 'PATCH', host: 'staging.example.com', parts: ['api', 'orders', '{order/id}', 'state']}]);
  // As a writer marks it up: two code spans, bold, a word between.
  assert.deepEqual(requestsIn('`DELETE` `/api/items/<item_id>`'), [{method: 'DELETE', host: '', parts: ['api', 'items', '<item_id>']}]);
  assert.deepEqual(requestsIn('send **POST** to `localhost:3000/api/orders`'), [{method: 'POST', host: 'localhost:3000', parts: ['api', 'orders']}]);
  assert.deepEqual(requestsIn('delete the item through the API, and post nothing'), []);
  assert.deepEqual(requestsIn('GET the page and read it'), []);
  assert.equal(writesSomething('GET', 'https://h/api/payments'), false);
  assert.equal(writesSomething('GET', 'https://h/api/orders/7/send_receipt'), true);
  assert.equal(writesSomething('GET', 'https://h/api/orders/7/sendReceipt'), true);
  assert.equal(writesSomething('GET', 'https://h/checkout'), false);
  assert.equal(writesSomething('GET', 'checkout.example.com/api/items'), false);
  assert.equal(writesSomething('GET', 'https://h/api/v2/reset'), false);
  assert.equal(writesSomething('PATCH', 'https://h/api/orders/7'), true);
  assert.equal(writesSomething('POST', 'localhost:3000/api/orders'), true);
});
