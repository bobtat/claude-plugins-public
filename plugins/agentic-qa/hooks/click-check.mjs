// What the target guard asks of a click.
//
// A run was reported in which the executor, looking through a row's menu, clicked
// Delete on a record that was there before the run. The grant covered deleting what
// the run created. The delete was immediate, and the guard was not called for a click
// at all. Nothing in the plan called for that click, so no grant covered it.
//
// A hook cannot know what a control does. It can know what the control is called,
// what the plan says the run may do, and what the executor has recorded. So:
//
// - A control whose name reads as one that deletes, sends or pays is clicked only
//   while an irreversible step is open: the last entry in step-results.md is that
//   step's `pending` entry, with an authorization the plan bears out.
// - When that step acts on one record, the record was saved first, by the browser's
//   own tool, and the click is held to it: a control inside the saved record, or one
//   in a menu or dialog opened from it.
//
// The list of words is a backstop for the common names and nothing more. A control
// named in another language, or by an icon alone, is not seen by it.

import fs from 'node:fs';
import path from 'node:path';
import {sections, verdictOf} from '../skills/qa-reporting/scripts/check-evidence.mjs';

// Words a control's own name carries when it removes something or sends something
// out. `cancel`, `clear`, `archive` and `close` are left out: each is more often the
// way out of a dialog or a filter than an act.
export const IRREVERSIBLE_WORDS = [
  'delete', 'remove', 'destroy', 'erase', 'purge', 'discard', 'wipe', 'reset', 'revoke', 'deactivate', 'terminate', 'unsubscribe', 'uninstall',
  'send', 'pay', 'purchase', 'buy', 'refund', 'charge', 'publish', 'transfer', 'withdraw', 'deploy', 'place order', 'check out', 'checkout',
];
const WORD = new RegExp(`(?<![\\p{L}\\p{N}_])(${IRREVERSIBLE_WORDS.map(word => word.replace(/ /g, '\\s+')).join('|')})(?![\\p{L}\\p{N}_])`, 'iu');
// How the plan may spell the same act: "deletes", "removing", "paid", "sent".
const OTHER_FORMS = {pay: 'pa(?:y|id)', send: 'sen[dt]', buy: 'b(?:uy|ought)'};
const inPlanWords = word => new RegExp(`(?<![\\p{L}\\p{N}_])${OTHER_FORMS[word] ?? word.replace(/e$/, '').replace(/ /g, '\\s+')}`, 'iu');

// One record among others like it, as the accessibility tree names its container.
const RECORD_ROLES = new Set(['row', 'listitem', 'article', 'treeitem']);
// What a menu or a list of choices is made of. A click on one opens or picks, and
// leaves what was opened from the record open.
const MENU_ROLES = new Set(['menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'menu', 'menubar', 'listbox']);
const READ_LIMIT = 20_000_000;

const read = file => {
  try {
    return fs.statSync(file).size > READ_LIMIT ? null : fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};
const flat = text => String(text ?? '').replace(/\\(["'\\])/g, '$1').replace(/\s+/g, ' ').trim().toLowerCase();
const holds = (text, name) => flat(text).includes(flat(name));
const short = text => (text.length > 80 ? `${text.slice(0, 77)}…` : text);

// A snapshot as the server saves one: a line to an element, indented under what it is in.
export function parseTree(text) {
  const nodes = [];
  const open = [];
  for (const raw of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const line = /^(\s*)- (.*)$/.exec(raw);
    if (!line) continue;
    const indent = line[1].length;
    // YAML quotes a key that holds a colon or starts with a quote.
    const body = line[2].startsWith('\'') ? line[2].slice(1).replace(/''/g, '\'') : line[2];
    while (open.length && nodes[open.at(-1)].indent >= indent) open.pop();
    nodes.push({
      indent,
      body,
      role: (/^([a-z]+)\b/i.exec(body)?.[1] ?? '').toLowerCase(),
      name: /^[a-z]+ "((?:[^"\\]|\\.)*)"/i.exec(body)?.[1] ?? '',
      ref: /\[ref=((?:f\d+)?e\d+)\]/.exec(body)?.[1] ?? null,
      parent: open.at(-1) ?? -1,
    });
    open.push(nodes.length - 1);
  }
  return nodes;
}

const under = (nodes, at) => {
  let end = at + 1;
  while (end < nodes.length && nodes[end].indent > nodes[at].indent) end++;
  return nodes.slice(at, end).map(node => node.body).join('\n');
};
// The nearest record an element is in, itself included.
const recordOf = (nodes, at) => {
  for (let n = at; n >= 0; n = nodes[n].parent) if (RECORD_ROLES.has(nodes[n].role)) return n;
  return -1;
};
const inMenu = (nodes, at) => {
  for (let n = at; n >= 0; n = nodes[n].parent) if (MENU_ROLES.has(nodes[n].role)) return true;
  return false;
};
const describe = node => (node.name ? `${node.role} "${node.name}"` : node.role || 'an element with no role');
// A row often has no name of its own: it is known by the first thing in it that has one.
const describeRecord = (nodes, at) => {
  if (nodes[at].name) return describe(nodes[at]);
  for (let n = at + 1; n < nodes.length && nodes[n].indent > nodes[at].indent; n++) if (nodes[n].name) return `the ${nodes[at].role} of "${nodes[n].name}"`;
  return `a ${nodes[at].role} with no name`;
};

const isRef = target => /^(f\d+)?e\d+$/.test(target);
const LITERAL = '(?:\'((?:\\\\.|[^\'\\\\])*)\'|"((?:\\\\.|[^"\\\\])*)"|`((?:\\\\.|[^`\\\\])*)`|/((?:\\\\.|[^/\\\\\\n])+)/([a-z]*))';
const literal = found => {
  const text = found[1] ?? found[2] ?? found[3];
  if (text !== undefined) return {text: text.replace(/\\(.)/g, '$1')};
  try {
    return {pattern: new RegExp(found[4], found[5])};
  } catch {
    return {text: found[4]};
  }
};

// A target written as a locator: what it names last is the control, and a record's
// role or a filter before that says which record the control is in. The server
// resolves the locator itself, so a role in one is the element's role or the call fails.
export function readLocator(target) {
  const text = String(target);
  const parts = [];
  const call = new RegExp(`getBy(Role|Text|Label|Title|TestId|AltText|Placeholder)\\(\\s*${LITERAL}\\s*(?:,\\s*\\{([^}]*)\\})?\\s*\\)|\\.filter\\(\\s*\\{([^}]*)\\}\\s*\\)`, 'gi');
  for (let found; (found = call.exec(text));) {
    if (found[1] === undefined) {
      const has = new RegExp(`hasText:\\s*${LITERAL}`, 'i').exec(found[8] ?? '');
      parts.push({filter: true, names: has ? [literal(has.slice(0))] : []});
      continue;
    }
    const first = literal(found.slice(1));
    if (found[1].toLowerCase() !== 'role') { parts.push({role: '', names: [first]}); continue; }
    const named = new RegExp(`name:\\s*${LITERAL}`, 'i').exec(found[7] ?? '');
    parts.push({role: (first.text ?? '').toLowerCase(), names: named ? [literal(named.slice(0))] : []});
  }
  const control = parts.filter(part => !part.filter).at(-1) ?? null;
  // What says which record: every filter, and every record's role, the control's own included.
  const scope = parts.filter(part => part.filter || RECORD_ROLES.has(part.role));
  return {
    control,
    scoped: scope.length > 0,
    scope: scope.flatMap(part => part.names),
    positional: /\.(?:first|last)\(\s*\)|\.nth\(/.test(text),
  };
}

const matches = (given, name) => given.pattern ? given.pattern.test(name) : given.text.trim() !== '' && (holds(given.text, name) || holds(name, given.text));

// The page as this run's own browser last returned it. Sessions on one machine share
// the output directory, so the log is known by a file it saved under this run's name.
export function lastPage(outputs, run) {
  const logs = [];
  for (const output of outputs) {
    let names;
    try {
      names = fs.readdirSync(output);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!/^session-\d+$/.test(name)) continue;
      const file = path.join(output, name, 'session.md');
      try {
        logs.push({file, at: fs.statSync(file).mtimeMs});
      } catch { /* a session with no log yet */ }
    }
  }
  for (const {file} of logs.sort((a, b) => b.at - a.at).slice(0, 8)) {
    const text = read(file);
    if (!text || !text.includes(`${run}-s`)) continue;
    // The log holds a page after each call that acts, and after a browser_snapshot of
    // one element only that element. The page is the last one that is not a part.
    const calls = text.split(/\n(?=### Tool call: )/);
    for (let n = calls.length - 1; n >= 0; n--) {
      if (/^### Tool call: browser_snapshot\b/.test(calls[n]) && /^\s*"target":/m.test(calls[n])) continue;
      const found = /\n  "snapshot": (".*")/.exec(calls[n]);
      if (!found) continue;
      try {
        return parseTree(JSON.parse(found[1]));
      } catch {
        return null;
      }
    }
    return null;
  }
  return null;
}

const field = (entry, name) => entry?.fields.get(name)?.at(-1) ?? '';

// What the plan says of each step that bears on a click, and the grant in its header.
export function readPlan(text) {
  const header = /^\W*Pre-authorized[^:\n]*:\W*(.*)$/im.exec(text)?.[1] ?? '';
  const steps = new Map();
  for (const entry of sections(text, '###')) {
    const reversibility = field(entry, 'reversibility');
    steps.set(entry.step, {
      step: entry.step,
      action: field(entry, 'action'),
      status: (/^\W*(ready|observe|blocked)/i.exec(field(entry, 'status'))?.[1] ?? '').toLowerCase(),
      // A step with no tag has not been classified, which the policy reads as irreversible.
      reversible: /^\W*reversible\b/i.test(reversibility),
      contained: /^\W*contained\b/i.test(field(entry, 'containment')),
      escapes: /^\W*escapes\b/i.test(field(entry, 'containment')),
      added: /\bA\d+\b/.test(field(entry, 'behaviors')),
      actsOn: field(entry, 'acts on'),
    });
  }
  return {granted: /^yes\b/i.test(header), inBrief: /\bbrief\b/i.test(header), steps};
}

const namesNoRecord = value => value.trim() === '' || /^\W*(none|n\/a)\b/i.test(value);
const unquoted = value => value.trim().replace(/^`(.*)`$/, '$1').trim();

// Whether the entry's own word for how the step was cleared is one the plan bears out.
function cleared(entry, planned, plan) {
  const said = field(entry, 'authorization');
  if (/^\W*pre-authorized\b/i.test(said)) {
    if (!planned) return `${entry.step} is not a step of step-plan.md`;
    if (planned.reversible) return null;
    if (!plan.granted) return `step-plan.md's header grants nothing, so ${entry.step} is not pre-authorized`;
    if (!planned.contained) return `the plan does not mark ${entry.step} as contained, and a grant covers only contained steps`;
    if (plan.inBrief && planned.added) return `the grant came in the brief, which never covers a step traced to an Added row, as ${entry.step} is`;
    return null;
  }
  if (/^\W*confirmed live\b/i.test(said)) return null;
  if (/^\W*decided by caller\b/i.test(said)) {
    return planned?.escapes && !/\bperson\b/i.test(said) ? `${entry.step} escapes, and only a person's decision clears a step that does` : null;
  }
  return `its Authorization line is "${short(said) || 'missing'}", which clears nothing`;
}

// The run as its two files give it: the plan, each step's last entry, and the step
// that is open, if the last entry of all is a `pending` one.
export function readRun(run, added = '') {
  const planText = read(path.join(run, 'step-plan.md'));
  const plan = readPlan(planText ?? '');
  const entries = sections(`${read(path.join(run, 'step-results.md')) ?? ''}\n${added}`, '##');
  const last = new Map(entries.map(entry => [entry.step, entry]));
  const finished = step => { const entry = last.get(step); return Boolean(entry) && verdictOf(field(entry, 'verdict')) !== 'pending'; };
  const end = entries.at(-1);
  const open = end && verdictOf(field(end, 'verdict')) === 'pending' ? end : null;
  return {plan, readable: planText !== null, entries, last, finished, open};
}

// Why an entry that opens a step cannot stand, if it cannot. Read as the entry is
// added, so the executor hears of it before it has clicked anything.
export function pendingProblems(run, added) {
  const problems = [];
  const state = readRun(run, added);
  if (!state.readable) return problems;
  for (const entry of sections(added, '##')) {
    if (verdictOf(field(entry, 'verdict')) !== 'pending') continue;
    const said = field(entry, 'authorization');
    // A pending entry with no word on authorization records a step waiting for a decision.
    if (!said || /^\W*(n\/a|none|declined|awaiting|pending)\b/i.test(said)) continue;
    const planned = state.plan.steps.get(entry.step);
    const why = cleared(entry, planned, state.plan);
    if (why) { problems.push(`${entry.step}: ${why}`); continue; }
    const object = unquoted(field(entry, 'acts on'));
    if (!planned || namesNoRecord(planned.actsOn)) continue;
    if (namesNoRecord(object)) { problems.push(`${entry.step}: the plan says this step acts on "${short(planned.actsOn)}", and the entry has no \`Acts on\` line naming that record as the page shows it, or as the \`Outputs\` of the step that made it give it`); continue; }
    if (object.length < 3) { problems.push(`${entry.step}: \`Acts on\` is "${object}", too short to tell one record from another: give the record as the page names it, or as the earlier step's \`Outputs\` do, name and value, such as \`order_id: 7\``); continue; }
    // The record is the one the plan names: by its name, or as an earlier step's output.
    const from = [...new Set(planned.actsOn.match(/\bS\d+\b/gi)?.map(step => step.toUpperCase()) ?? [])].filter(step => step !== entry.step);
    if (holds(planned.actsOn, object)) continue;
    if (!from.length) { problems.push(`${entry.step}: \`Acts on\` is "${short(object)}", and the plan says this step acts on "${short(planned.actsOn)}"`); continue; }
    const made = from.some(step => state.finished(step) && holds([...(state.last.get(step).fields.get('outputs') ?? [])].join('\n'), object));
    if (!made) problems.push(`${entry.step}: \`Acts on\` is "${short(object)}", which is in the \`Outputs\` of no finished entry of ${from.join(' or ')}, the step the plan says made the record`);
  }
  return problems;
}

const SAVE_RECORD = (output, run, step) => `browser_snapshot with target set to the record's own element, such as getByRole("row", {name: "<its name>"}), or to the page's main region when the page is that one record's, and filename set to ${output}/${run}-s${step.slice(1)}-before.yml`;

// What a click may do. `state` is what the guard keeps between calls: the run the
// executor last recorded in, and whether what is open on the page was opened from the
// record the open step acts on. Returns {refuse: {reason, hint, last}} or {state}.
export function checkClick(args, {state, outputs, output, call = 'browser_click'}) {
  const target = typeof args.target === 'string' ? args.target.trim() : '';
  const said = typeof args.element === 'string' ? args.element.trim() : '';
  const locator = target && !isRef(target) ? readLocator(target) : null;
  const run = state?.run ?? null;
  const name = run ? path.basename(run) : null;
  const page = name ? lastPage(outputs, name) : null;
  const find = nodes => {
    if (!nodes) return -1;
    if (!locator) return nodes.findIndex(node => node.ref === target);
    if (!locator.control?.role || locator.scoped || locator.positional) return -1;
    const found = nodes.map((node, n) => n).filter(n => nodes[n].role === locator.control.role && locator.control.names.every(given => matches(given, nodes[n].name)));
    return found.length === 1 ? found[0] : -1;
  };
  const onPage = find(page);
  // A selector that is no getBy… call says what it clicks only to the browser.
  const unread = locator && !locator.control;
  if ((!locator || unread) && !said && onPage < 0) {
    return {refuse: {
      reason: `${call} on "${short(target)}" does not say what it clicks: ${unread ? 'a selector the guard cannot read names nothing' : 'a reference alone names nothing, and this one is not in the page as the browser last returned it'}`,
      hint: 'Send it once more with element set to the control\'s role and accessible name as the page gives them, such as: button "Save"',
    }};
  }
  // What the control is called, by everything that says so: the page, the locator, the executor.
  const called = [onPage >= 0 ? describe(page[onPage]) : '', locator?.control ? locator.control.names.map(given => given.text ?? String(given.pattern)).join(' ') : '', unread ? target : '', said];
  const word = called.map(text => WORD.exec(text)?.[1]).find(Boolean)?.toLowerCase().replace(/\s+/g, ' ') ?? null;
  const what = onPage >= 0 ? describe(page[onPage]) : said || target;

  const known = run ? readRun(run) : null;
  const open = known?.open ?? null;
  const planned = open ? known.plan.steps.get(open.step) : null;
  const unclear = open ? cleared(open, planned, known.plan) : null;

  if (!open || unclear) {
    if (!word) return {};
    if (!run) {
      return {refuse: {
        reason: `${call} on ${what} was not sent: its name reads as a control that deletes, sends or pays ("${word}"), and the guard has no run to hold it to, because nothing has been added to step-results.md yet`,
        hint: 'Create the file first, with: cat >> <working directory>/step-results.md <<\'ENTRY\', the line `# Step Results: <title>`, and ENTRY on a line of its own. Then send the call once more',
      }};
    }
    if (!known.readable) return {refuse: {reason: `${call} on ${what} was not sent: its name reads as a control that deletes, sends or pays ("${word}"), and step-plan.md could not be read in "${run}", so nothing says the plan calls for it`}};
    // A step still to run that the plan marks reversible, and whose Action is this act.
    const reversible = [...known.plan.steps.values()].find(step => step.reversible && (step.status === 'ready' || step.status === 'observe') && !known.finished(step.step) && inPlanWords(word).test(step.action));
    if (reversible) return {};
    return {refuse: {
      reason: `${call} on ${what} was not sent: its name reads as a control that deletes, sends or pays ("${word}"), and no irreversible step is open${open ? ` — the last entry in step-results.md is ${open.step}'s pending entry, and ${unclear}` : ': the last entry in step-results.md is not a pending entry'}`,
      hint: 'If the plan\'s Action for the step you are on does not call for this control, it is not yours to activate and no grant covers it: do not send it again and do not escalate for it. Read the page with browser_find or browser_snapshot, and carry on with the plan\'s own action',
      last: 'If the plan\'s Action does call for it and the plan marks the step irreversible, do what the Irreversible steps section of agentic-qa:step-execution says, in its order: check the step\'s authorization, and escalate if nothing covers it; save the record it acts on; add its pending entry; then send the call once more. If the plan marks the step reversible, the plan did not expect a control of this name: end your turn with an ESCALATION saying what the control is called, and send the call again only on an answer to proceed, after adding the step\'s pending entry with that answer as its Authorization',
    }};
  }

  const object = unquoted(field(open, 'acts on'));
  const step = open.step;
  if (planned && !namesNoRecord(planned.actsOn) && namesNoRecord(object)) {
    return {refuse: {
      reason: `${call} on ${what} was not sent: ${step} is open, the plan says it acts on "${short(planned.actsOn)}", and its pending entry does not say which record that is`,
      hint: `Add ${step}'s pending entry once more with a line \`- **Acts on:** <the record's name as the page shows it>\`, then send the call once more`,
    }};
  }
  // A step that acts on no single record: a reset, a message. The open step is all a click needs.
  if (namesNoRecord(object)) return {};

  // Where the server saved it, or where the executor's copy of that file is kept.
  const file = [...outputs.map(dir => path.join(dir, `${name}-s${step.slice(1)}-before.yml`)), path.join(run, 'evidence', `s${step.slice(1)}-before.yml`)].find(candidate => fs.existsSync(candidate));
  const saved = file ? read(file) : null;
  if (saved === null) {
    return {refuse: {
      reason: `${call} on ${what} was not sent: ${step} is open and acts on "${short(object)}", and that record has not been saved, so nothing shows which record a click is in`,
      hint: `Save it with ${SAVE_RECORD(output, name, step)}. Then send the call once more`,
    }};
  }
  if (!holds(saved, object)) {
    return {refuse: {
      reason: `${call} on ${what} was not sent: ${step} acts on "${short(object)}", and the record saved as "${path.basename(file)}" does not show that name`,
      hint: `Save the record that does, with ${SAVE_RECORD(output, name, step)}. If the page shows no record of that name, the step's action cannot be done as planned: record that, and click nothing in its place`,
    }};
  }
  const other = shown => ({refuse: {
    reason: `${call} on ${what} was not sent: ${step} acts on "${short(object)}", and this control is in another record${shown ? `, ${short(shown)}` : ''}`,
    hint: `Click only inside the record of "${short(object)}": take the control's reference from the file you saved for it, or give target as a locator inside it, such as getByRole("row", {name: "${short(object)}"}).getByRole("button", {name: "<the control>"})`,
    last: 'If the control the plan names is not in that record, that is what the step observed: record it, and click nothing in its place',
  }});
  const before = parseTree(saved);
  let inside = false;
  let role = locator?.control?.role ?? (onPage >= 0 ? page[onPage].role : '');
  if (locator?.scoped) {
    // A record's role with no name, or a filter with no text, names no record.
    if (locator.scope.length && !locator.scope.some(given => matches(given, object))) return other(locator.scope.map(given => given.text ?? String(given.pattern)).join(', '));
    // With a pick by position, only a scope that gives the record's whole name still names it:
    // the first row that holds a word of the name is any row.
    inside = locator.scope.length > 0 && (!locator.positional || locator.scope.some(given => given.text !== undefined && holds(given.text, object)));
  }
  if (!inside && locator?.positional && (word || locator.scoped)) {
    return {refuse: {
      reason: `${call} on ${what} was not sent: ${step} acts on "${short(object)}", and "${short(target)}" picks an element by its position, which names no record`,
      hint: `Send it once more with target naming the record, such as getByRole("row", {name: "${short(object)}"}).getByRole("button", {name: "<the control>"})`,
    }};
  }
  if (!inside && !locator?.scoped) {
    const at = find(before);
    if (at >= 0) {
      // A file that holds more than the one record shows a control without saying whose it is.
      const record = recordOf(before, at);
      if (record >= 0 && !holds(under(before, record), object)) return other(describeRecord(before, record));
      inside = true;
    } else if (onPage >= 0) {
      const record = recordOf(page, onPage);
      if (record >= 0 && holds(under(page, record), object)) inside = true;
      else if (record >= 0) {
        // Another row of the list the record is in. A list that does not hold the record is the page's own.
        const beside = page.some((node, n) => n !== record && node.parent === page[record].parent && node.role === page[record].role && holds(under(page, n), object));
        if (beside) return other(describeRecord(page, record));
      }
      if (inMenu(page, onPage)) role = 'menuitem';
    }
  }
  if (inside) return {state: {...state, armed: true}};
  if (word && !state.armed) {
    return {refuse: {
      reason: `${call} on ${what} was not sent: ${step} acts on "${short(object)}", this control is not in the record saved for it, and nothing was opened from that record since the step's pending entry — a menu or a dialog that was open before belongs to whatever opened it`,
      hint: `Close what is open with browser_press_key Escape, open it again from inside the record of "${short(object)}", and send the call once more. Give the item of a menu as a locator by role and name, such as getByRole("menuitem", {name: "<the control>"})`,
      last: 'If the control the plan names cannot be reached from that record, that is what the step observed: record it, and click nothing in its place',
    }};
  }
  // A click on anything but a menu's own item may have opened something else's menu.
  return {state: {...state, armed: Boolean(word) || MENU_ROLES.has(role) ? state.armed : false}};
}

// Where typing a key writes text, and Enter or a space does not activate a control.
const TEXT_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider']);

// Enter or a space activates whatever has the focus, which is a click by another
// name: the element the page marks as active is held as a click on it would be.
export function checkKey(args, context) {
  if (!/^(enter|numpadenter|space| )$/i.test(String(args.key ?? ''))) return {};
  const run = context.state?.run ?? null;
  const page = run ? lastPage(context.outputs, path.basename(run)) : null;
  const active = page?.findLast(node => node.ref && /\[active\]/.test(node.body));
  if (!active || TEXT_ROLES.has(active.role)) return {};
  return checkClick({target: active.ref, element: describe(active)}, {...context, call: `browser_press_key ${args.key === ' ' ? 'Space' : args.key}`});
}

// A request, as an `api` step sends one. The same run was one request away from the
// same thing: a DELETE to the address of a record the run did not create, on a host
// the allowlist has, with a grant that covered deleting what the run created. The
// guard checked the host. So a request that changes something is held as a click is:
// it is the request a step of the plan names, by method and path; an irreversible
// step's is sent only while that step is open; and what fills the path's placeholders
// is what the plan's record gives, an earlier step's output or a name in the plan.

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
const pathOf = text => {
  const rest = String(text).replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '');
  // A slash inside a placeholder is the plan's wording, not the path's.
  const parts = [];
  let part = '';
  let depth = 0;
  for (const char of rest) {
    if (depth === 0 && (char === '?' || char === '#')) break;
    if (char === '<' || char === '{') depth++;
    else if ((char === '>' || char === '}') && depth) depth--;
    if (char === '/' && depth === 0) { if (part) parts.push(part); part = ''; } else part += char;
  }
  if (part) parts.push(part);
  return parts;
};
// A GET is a read unless its address says otherwise: /orders/7/delete is not one.
const pathWord = text => pathOf(text).map(part => WORD.exec(part.replace(/[-_.]+/g, ' '))?.[1]).find(Boolean)?.toLowerCase() ?? null;
export const writesSomething = (method, url) => !READS.has(method) || pathWord(url) !== null;

// A part of a path the plan leaves to be filled: <id>, {id}, :id, $ID, or a part that holds one.
const PLACEHOLDER = /<[^>]*>|\{[^}]*\}|^:[A-Za-z_][\w-]*$|^\$[A-Za-z_]\w*$|^\[[^\]]*\]$/;
// The requests a step's Action names: a method in capitals and the path after it.
export function requestsIn(action) {
  const out = [];
  // A placeholder may hold spaces, `<id of the order S2 created>`, and the path goes on after it.
  const call = /(?<![A-Za-z])(GET|HEAD|POST|PUT|PATCH|DELETE)\s+[`"']?((?:https?:\/\/[^\s`"'/]+)?\/(?:<[^>\n]*>|\{[^}\n]*\}|[^\s`"'<{])*)/g;
  for (let found; (found = call.exec(String(action)));) {
    // A sentence's own punctuation after the path is not part of it.
    out.push({method: found[1], parts: pathOf(found[2].replace(/[.,;:)]+$/, ''))});
  }
  return out;
}

const decoded = part => { try { return decodeURIComponent(part); } catch { return part; } };
// What fills the placeholders when a request is the one an Action names, or null when it is not.
function fills(named, method, parts) {
  if (named.method !== method || named.parts.length !== parts.length) return null;
  const values = [];
  for (let n = 0; n < parts.length; n++) {
    if (PLACEHOLDER.test(named.parts[n])) values.push(decoded(parts[n]));
    else if (decoded(named.parts[n]) !== decoded(parts[n])) return null;
  }
  return values;
}
const matched = (planned, method, parts) => requestsIn(planned.action).map(named => fills(named, method, parts)).find(Boolean) ?? null;
// A value is the record's when it stands whole in what names the record: 4 is not in 1734.
const whole = (text, value) => {
  const hay = String(text);
  const inWord = char => char !== undefined && /[\p{L}\p{N}_-]/u.test(char);
  for (let at = hay.indexOf(value); value && at >= 0; at = hay.indexOf(value, at + 1)) {
    if (!inWord(hay[at - 1]) && !inWord(hay[at + value.length])) return true;
  }
  return false;
};

// What the requests of one command may do. Returns {reason, hint, last} to refuse, or null.
export function checkRequests(sent, {state}) {
  for (const {method, urls} of sent) {
    for (const url of urls) {
      if (!writesSomething(method, url.text)) continue;
      const request = `${method} ${short(url.text)}`;
      const run = state?.run ?? null;
      if (!run) {
        return {
          reason: `curl would send "${request}", a request that changes something, and the guard has no run to hold it to, because nothing has been added to step-results.md yet`,
          hint: 'Create the file first, with: cat >> <working directory>/step-results.md <<\'ENTRY\', the line `# Step Results: <title>`, and ENTRY on a line of its own. Then send the command once more',
        };
      }
      const known = readRun(run);
      if (!known.readable) return {reason: `curl would send "${request}", a request that changes something, and step-plan.md could not be read in "${run}", so nothing says the plan calls for it`};
      if (method === '?') {
        return {
          reason: 'curl -X is given by an expansion, so the guard cannot tell whether the request changes anything',
          hint: 'Send it once more with the method written out',
        };
      }
      const parts = pathOf(url.text);
      const open = known.open;
      const planned = open ? known.plan.steps.get(open.step) : null;
      const unclear = open ? cleared(open, planned, known.plan) : null;
      const toRun = [...known.plan.steps.values()].filter(step => (step.status === 'ready' || step.status === 'observe') && !known.finished(step.step));

      if (open && !unclear) {
        const values = planned ? matched(planned, method, parts) : null;
        if (!values) {
          // A plan that gives no method and path has nothing to hold the request to. Then a
          // decision made on an escalation that named the request is what covers it.
          const named = planned ? requestsIn(planned.action) : [];
          if (!named.length && !/^\W*pre-authorized\b/i.test(field(open, 'authorization'))) continue;
          return {
            reason: `curl would send "${request}", which is not the request ${open.step}'s Action names${named.length ? `: ${named.map(one => `${one.method} /${one.parts.join('/')}`).join(', ')}` : ', because the Action gives no method and path'}`,
            hint: named.length
              ? `${open.step} is open, and what is sent for it is the plan's own request: that method, that path, with each placeholder filled from the record the plan names. If the plan's request cannot be sent as written, that is what the step observed: record it, and send nothing in its place`
              : `End your turn with an ESCALATION saying which request ${open.step} needs, and send it only on an answer to proceed, after adding the step's pending entry again with that answer as its Authorization`,
          };
        }
        if (!planned.reversible && !namesNoRecord(planned.actsOn) && values.length) {
          if (url.dynamic) {
            return {
              reason: `curl would send "${request}" for ${open.step}, which acts on "${short(planned.actsOn)}", with part of its address given by an expansion, so nothing shows which record it reaches`,
              hint: 'Send it once more with the address written out in full, the record\'s id included: an id is not a secret',
            };
          }
          const from = [...new Set(planned.actsOn.match(/\bS\d+\b/gi)?.map(step => step.toUpperCase()) ?? [])].filter(step => step !== open.step);
          const names = [planned.actsOn, ...from.filter(known.finished).flatMap(step => known.last.get(step).fields.get('outputs') ?? [])].join('\n');
          const stray = values.find(value => !whole(names, value));
          if (stray !== undefined) {
            return {
              reason: `curl would send "${request}" for ${open.step}, and "${short(stray)}" in its address is not the record the plan names: ${open.step} acts on "${short(planned.actsOn)}", and that value is ${from.length ? `in the \`Outputs\` of no finished entry of ${from.join(' or ')}` : 'not in the plan\'s `Acts on`'}`,
              hint: `Send the request only to the record the plan names${from.length ? `, with the id ${from.join(' or ')}'s entry gives in its \`Outputs\`` : ''}. An id read from a list is some record's, not this one's`,
              last: 'If the record the plan names cannot be reached, that is what the step observed: record it, and send nothing in its place',
            };
          }
        }
        continue;
      }

      const reversible = toRun.find(step => step.reversible && matched(step, method, parts));
      if (reversible) continue;
      const irreversible = toRun.find(step => !step.reversible && matched(step, method, parts));
      if (irreversible) {
        return {
          reason: `curl would send "${request}", which is ${irreversible.step}'s request, and the plan ${irreversible.contained || irreversible.escapes ? 'marks that step irreversible' : 'gives that step no reversibility, which is read as irreversible'}, and it is not open${open ? `: the last entry in step-results.md is ${open.step}'s pending entry, and ${unclear}` : ': the last entry in step-results.md is not its pending entry'}`,
          hint: `Do what the Irreversible steps section of agentic-qa:step-execution says, in its order: check ${irreversible.step}'s authorization, and escalate if nothing covers it; add its pending entry, with \`Acts on\` when the plan's step has one; then send the command once more`,
        };
      }
      return {
        reason: `curl would send "${request}", a request that changes something, and no step still to run names it in its Action`,
        hint: 'If the plan\'s Action for the step you are on does not call for this request, it is not yours to send and no grant covers it: do not send it again and do not escalate for it. Carry on with the plan\'s own action',
        last: 'If the step\'s Action does call for it: when the Action names another method or path, send the plan\'s own, since what that does is the step\'s result. When the Action gives no method and path at all, end your turn with an ESCALATION saying which request the step needs, and send it only on an answer to proceed, after adding the step\'s pending entry with that answer as its Authorization',
      };
    }
  }
  return null;
}

// The guard's own note of where the executor is recording, a file to a session, in a
// folder the executor's commands cannot write.
export const stateFile = (output, session) => path.join(path.dirname(output), 'guard', `${String(session || 'session').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)}.json`);

export function readState(file) {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof state?.run === 'string' ? {run: state.run, armed: state.armed === true} : null;
  } catch {
    return null;
  }
}

export function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, JSON.stringify({run: state.run, armed: state.armed === true}));
}
