// What the target guard asks of a click and of a request.
//
// A run was reported in which the executor, looking through a row's menu, clicked
// Delete on a record that was there before the run. The grant covered deleting what
// the run created. The delete was immediate, and the guard was not called for a click
// at all. Nothing in the plan called for that click, so no grant covered it.
//
// A hook cannot know what a control does. It can know what the page calls the control,
// what the plan says the run may do, and what the executor has recorded. So:
//
// - A click is read from the page the browser itself last logged for this run. What
//   the executor calls the control decides nothing. A click the guard cannot find on
//   that page is not sent.
// - A control whose name reads as one that deletes, sends or pays is clicked only
//   while a step is open, the last entry in step-results.md being that step's
//   `pending` entry with an authorization the plan bears out, and only when that
//   step's own Action calls for it.
// - When that step acts on one record, the record was saved first, by the browser's
//   own tool, and the click is held to it: a control inside that record on the page,
//   or one that appeared after a click inside it.
// - A request that changes something is held the same way: it is the request an open
//   or coming step names, on that step's host, with each id the plan's record gives.
//
// The list of words is a backstop for the common names and nothing more. A control
// named in another language, or by an icon alone, is not seen by it.

import fs from 'node:fs';
import path from 'node:path';
import {sections, tableRows, verdictOf} from '../skills/qa-reporting/scripts/check-evidence.mjs';

// Words a control's own name carries when it removes something or sends something
// out. `cancel`, `clear`, `archive` and `close` are left out: each is more often the
// way out of a dialog or a filter than an act.
export const IRREVERSIBLE_WORDS = [
  'delete', 'remove', 'destroy', 'erase', 'purge', 'discard', 'wipe', 'reset', 'revoke', 'deactivate', 'terminate', 'unsubscribe', 'uninstall',
  'send', 'pay', 'purchase', 'buy', 'refund', 'charge', 'publish', 'transfer', 'withdraw', 'deploy', 'place order', 'check out', 'checkout',
];
const WORD = new RegExp(`(?<![\\p{L}\\p{N}])(${IRREVERSIBLE_WORDS.map(word => word.replace(/ /g, '\\s+')).join('|')})(?![\\p{L}\\p{N}])`, 'iu');
// How the plan may spell the same act: "deletes", "removing", "paid", "sent".
const OTHER_FORMS = {pay: 'pa(?:y|id)', send: 'sen[dt]', buy: 'b(?:uy|ought)'};
const inPlanWords = word => new RegExp(`(?<![\\p{L}\\p{N}])${OTHER_FORMS[word] ?? word.replace(/e$/, '').replace(/ /g, '\\s+')}`, 'iu');
// `deleteItem`, `delete_item` and `delete-item` hold the word a spaced name does.
const spread = text => String(text ?? '').replace(/([\p{Ll}\p{N}])(?=\p{Lu})/gu, '$1 ').replace(/[_\-.]+/g, ' ');
const wordIn = text => WORD.exec(spread(text))?.[1].toLowerCase().replace(/\s+/g, ' ') ?? null;
const callsFor = (word, text) => inPlanWords(word).test(spread(text));

// One record among others like it, as the accessibility tree names its container.
const RECORD_ROLES = new Set(['row', 'listitem', 'article', 'treeitem']);
// What holds other things and is named by them. A control inside one has its own name.
const HOLDS_OTHERS = new Set([...RECORD_ROLES, 'cell', 'gridcell', 'rowheader', 'columnheader']);
const CONTROL_ROLES = new Set(['button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'checkbox', 'switch', 'radio', 'tab', 'option', 'combobox', 'textbox', 'searchbox']);
// As much of a log's end as is read. The log holds a page for every call that acts.
const TAIL = 8_000_000;
const READ_LIMIT = 20_000_000;

const read = file => {
  try {
    return fs.statSync(file).size > READ_LIMIT ? null : fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};
const flat = text => String(text ?? '').replace(/\\(["'\\])/g, '$1').replace(/\s+/g, ' ').trim().toLowerCase();
// Text from a page or a file, cut short and on one line before it goes into a message.
const short = text => {
  const line = String(text ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ');
  return line.length > 80 ? `${line.slice(0, 77)}…` : line;
};
const IN_WORD = /[\p{L}\p{N}_-]/u;
// A name stands whole or it is another name: "Order 7" is not in "Order 77", nor 4 in 1734.
export function whole(text, value) {
  const hay = flat(text);
  const needle = flat(value);
  if (!needle) return false;
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    const before = hay[at - 1];
    const after = hay[at + needle.length];
    if (!(before !== undefined && IN_WORD.test(before)) && !(after !== undefined && IN_WORD.test(after))) return true;
  }
  return false;
}

// A snapshot as the server saves one: a line to an element, indented under what it is in.
export function parseTree(text) {
  const nodes = [];
  const open = [];
  for (const raw of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    // A name can hold U+2028, which a dot does not match: the line is read to its end all the same.
    const line = /^(\s*)- (.*)$/s.exec(raw);
    if (!line) continue;
    const indent = line[1].length;
    // YAML quotes a key that holds a colon or starts with a quote.
    const quoted = /^'((?:[^']|'')*)'(.*)$/s.exec(line[2]);
    const body = quoted ? quoted[1].replace(/''/g, '\'') + quoted[2] : line[2];
    const read = /^([a-z][a-z0-9]*)(?:\s+"((?:[^"\\]|\\.)*)")?((?:\s*\[[^\]]*\])*)\s*(?::\s*(.*))?$/is.exec(body);
    while (open.length && nodes[open.at(-1)].indent >= indent) open.pop();
    nodes.push({
      indent,
      body,
      role: (read?.[1] ?? '').toLowerCase(),
      name: read?.[2] ?? '',
      // What the element shows when it holds text alone: `- status [ref=e4]: Saved`.
      text: (read?.[4] ?? '').trim().replace(/^"(.*)"$/, '$1'),
      ref: /\[ref=((?:f\d+)?e\d+)\]/.exec(read?.[3] ?? '')?.[1] ?? null,
      active: /\[active\]/.test(read?.[3] ?? ''),
      parent: open.at(-1) ?? -1,
    });
    open.push(nodes.length - 1);
  }
  return nodes;
}

const endOf = (nodes, at) => {
  let end = at + 1;
  while (end < nodes.length && nodes[end].indent > nodes[at].indent) end++;
  return end;
};
const under = (nodes, at) => nodes.slice(at, endOf(nodes, at)).map(node => node.body).join('\n');
const isUnder = (nodes, at, root) => {
  for (let n = nodes[at].parent; n >= 0; n = nodes[n].parent) if (n === root) return true;
  return false;
};
const shown = node => node.name || node.text;

// What the page calls an element. A row or a cell is named by what is in it, so a
// control inside it gives its name to the row: that part is the control's, not the row's.
function calledBy(nodes, at) {
  const node = nodes[at];
  const inner = nodes.slice(at + 1, endOf(nodes, at));
  if (HOLDS_OTHERS.has(node.role)) {
    if (!node.name) return inner.filter(one => !CONTROL_ROLES.has(one.role)).map(shown).filter(Boolean).join(' ');
    let name = ` ${flat(node.name)} `;
    for (const one of inner.filter(each => CONTROL_ROLES.has(each.role) && each.name).map(each => flat(each.name)).sort((a, b) => b.length - a.length)) name = name.split(one).join(' ');
    return name.trim();
  }
  if (node.name) return node.name;
  if (node.text) return node.text;
  // A control built from plain elements is called by the little it holds.
  return inner.length <= 6 ? inner.map(shown).filter(Boolean).join(' ') : '';
}
// For a message: the page's own words, cut short, and said to be the page's.
const describe = (nodes, at) => {
  const name = calledBy(nodes, at);
  const role = nodes[at].role || 'an element with no role';
  return name ? `${role} "${short(name)}" (as the page names it)` : `${role} with no name`;
};
// A row often has no name of its own: it is known by the first thing in it that has one.
const describeRecord = (nodes, at) => {
  if (nodes[at].name) return `${nodes[at].role} "${short(nodes[at].name)}"`;
  for (let n = at + 1; n < endOf(nodes, at); n++) if (shown(nodes[n])) return `the ${nodes[at].role} of "${short(shown(nodes[n]))}"`;
  return `a ${nodes[at].role} with no name`;
};
// The nearest record an element is in, itself included. A list item that holds the
// control and nothing else is a menu's entry, not a record.
function recordOf(nodes, at) {
  const mine = new Set(Array.from({length: endOf(nodes, at) - at}, (_, n) => at + n));
  for (let n = at; n >= 0; n = nodes[n].parent) {
    if (!RECORD_ROLES.has(nodes[n].role)) continue;
    if (n === at) return n;
    for (let other = n + 1; other < endOf(nodes, n); other++) if (!mine.has(other) && !isUnder(nodes, at, other) && shown(nodes[other])) return n;
  }
  return -1;
}

// What an element with no name of its own is called by: what it holds, in order, a
// named thing by its name. The server leaves a row's name out of a snapshot when the
// row is named by its cells, and still finds the row by that name.
function heldBy(nodes, at) {
  const out = [];
  for (let n = at + 1; n < endOf(nodes, at); n = nodes[n].name ? endOf(nodes, n) : n + 1) if (shown(nodes[n])) out.push(shown(nodes[n]));
  return out.join(' ');
}
const NAMED_BY_CONTENT = new Set([...HOLDS_OTHERS, 'button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'tab', 'heading', 'checkbox', 'radio', 'switch']);

const isRef = target => /^(f\d+)?e\d+$/.test(target);
const LITERAL = '(?:\'((?:\\\\.|[^\'\\\\])*)\'|"((?:\\\\.|[^"\\\\])*)"|`((?:\\\\.|[^`\\\\])*)`|/((?:\\\\.|[^/\\\\\\n])+)/([a-z]*))';
const literal = found => {
  const text = found[1] ?? found[2] ?? found[3];
  if (text !== undefined) return {text: text.replace(/\\(.)/g, '$1')};
  try {
    return {pattern: new RegExp(found[4], found[5])};
  } catch {
    return null;
  }
};

// A target written as a locator. The guard reads one form and no other, because the
// server resolves a locator against the live page and the guard against the logged
// one, and only a form both read the same way tells the guard what will be clicked:
// getByRole(<role>, {name: <text or /pattern/>, exact: <bool>}), one inside another.
// A pick by position, a filter, a CSS selector and every other getBy… are not read,
// and the click is asked for by reference. Returns the steps, or null.
export function readLocator(target) {
  let rest = String(target).trim().replace(/^page\s*\.\s*/, '');
  const steps = [];
  const role = new RegExp(`^getByRole\\(\\s*${LITERAL}\\s*(?:,\\s*\\{([^{}]*)\\}\\s*)?\\)`, 'i');
  const name = new RegExp(`^name:\\s*${LITERAL}\\s*(?:,\\s*|$)`, 'i');
  while (rest) {
    const found = role.exec(rest);
    const first = found && literal(found);
    if (!first || first.text === undefined) return null;
    const step = {role: first.text.toLowerCase(), name: null, exact: false};
    for (let options = (found[6] ?? '').trim(); options;) {
      const named = name.exec(options);
      const exact = named ? null : /^exact:\s*(true|false)\s*(?:,\s*|$)/i.exec(options);
      if (named) step.name = literal(named);
      else if (exact) step.exact = exact[1].toLowerCase() === 'true';
      if ((!named && !exact) || (named && !step.name)) return null;
      options = options.slice((named ?? exact)[0].length);
    }
    steps.push(step);
    rest = rest.slice(found[0].length).trim();
    if (!rest) break;
    if (!rest.startsWith('.')) return null;
    rest = rest.slice(1).trim();
    if (!rest) return null;
  }
  return steps.length ? steps : null;
}

// Where a target is on a page: {at}, or {problem} when the page does not say.
function resolve(nodes, target) {
  if (isRef(target)) {
    const at = nodes.findIndex(node => node.ref === target);
    return at >= 0 ? {at} : {problem: `the reference ${target} is not in the page as the browser last returned it`};
  }
  const steps = readLocator(target);
  if (!steps) return {problem: 'it is not a reference, and not a locator of the one form the guard reads, getByRole(…) alone or one inside another'};
  let set = null;
  for (const step of steps) {
    const within = set;
    set = [];
    nodes.forEach((node, n) => {
      if (node.role !== step.role) return;
      if (within && !within.some(root => isUnder(nodes, n, root))) return;
      const name = (node.name || node.text || (NAMED_BY_CONTENT.has(node.role) ? heldBy(nodes, n) : '')).replace(/\\(["\\])/g, '$1');
      if (step.name?.pattern && !step.name.pattern.test(name)) return;
      if (step.name?.text !== undefined && !(step.exact ? flat(name) === flat(step.name.text) : flat(step.name.text) !== '' && flat(name).includes(flat(step.name.text)))) return;
      set.push(n);
    });
  }
  if (set.length === 1) return {at: set[0]};
  return {problem: set.length ? `it matches ${set.length} elements of the page as the browser last returned it` : 'it matches nothing in the page as the browser last returned it'};
}

// The log as the server writes it: a heading for each call, then its arguments and its
// result as JSON. It is cut at the line feed and the heading's own text and at nothing
// else, as collect-record.mjs cuts it: a string in JSON holds no line feed, and it can
// hold U+2028, which a regular expression takes for the end of a line.
const CALL = '\n### Tool call: ';
function callsOf(text) {
  return `\n${String(text).replace(/\r\n?/g, '\n')}`.split(CALL).slice(1).map(part => {
    const end = part.indexOf('\n');
    return {tool: (end < 0 ? part : part.slice(0, end)).trim(), rest: end < 0 ? '' : part.slice(end)};
  });
}
function block(rest, label) {
  const open = `\n- ${label}\n\`\`\`json\n`;
  const from = rest.indexOf(open);
  const to = from < 0 ? -1 : rest.indexOf('\n```', from + open.length - 1);
  try {
    const value = to < 0 ? null : JSON.parse(rest.slice(from + open.length, to));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}
// The end of a log, from the first call that is whole in it.
function tail(file) {
  try {
    const size = fs.statSync(file).size;
    if (size <= TAIL) return fs.readFileSync(file, 'utf8');
    const buffer = Buffer.alloc(TAIL);
    const handle = fs.openSync(file, 'r');
    try {
      fs.readSync(handle, buffer, 0, TAIL, size - TAIL);
    } finally {
      fs.closeSync(handle);
    }
    const text = buffer.toString('utf8');
    const first = text.indexOf(CALL);
    return first < 0 ? null : text.slice(first);
  } catch {
    return null;
  }
}

// A call as the guard let it through, kept small: what it was and what named its target.
const noted = (tool, args) => ({
  tool,
  args: Object.fromEntries(Object.entries(args ?? {}).filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value) && String(value).length <= 600)),
});
// The server logs a call with the defaults it filled in, so what the guard saw is part of it.
const sameCall = (mine, logged) => mine.tool === logged.tool && Object.entries(mine.args).every(([name, value]) => !(name in logged.args) || logged.args[name] === value);

// Whether a log ends with the last call the guard let through. A call that names an
// element can fail before the server logs it, so one of those may have come after.
// Any other call is logged, and a log that does not end with it is not the one in use.
function inUse(calls, last) {
  for (let n = calls.length - 1; n >= 0; n--) {
    if (sameCall(calls[n], last)) return true;
    if (calls[n].args.target === undefined) return false;
  }
  return false;
}

// The page as this run's own browser last returned it, or null when the guard cannot
// tell. Sessions on one machine share the output directory, and a browser that is
// closed and opened again starts a new log. So a log is this run's when it holds a
// file saved under this run's name, and it is the one in use when its last call is
// one the guard itself let through a moment ago.
export function readPage(outputs, run, calls = []) {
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
  for (const {file} of logs.sort((a, b) => b.at - a.at).slice(0, 12)) {
    const text = tail(file);
    if (!text || !text.includes(`${run}-s`)) continue;
    const parts = callsOf(text);
    if (!parts.length) continue;
    const last = {tool: parts.at(-1).tool, args: block(parts.at(-1).rest, 'Args')};
    if (!inUse(calls, last)) continue;
    // The log holds a page after each call that acts, and after a browser_snapshot of
    // one element only that element. The page is the last one that is not a part.
    for (let n = parts.length - 1; n >= 0; n--) {
      const {tool, rest} = parts[n];
      if (!rest.includes('"snapshot": "') && !rest.includes('"inlineSnapshot": "')) continue;
      const args = block(rest, 'Args');
      if (tool === 'browser_snapshot' && args.target !== undefined && args.target !== null && args.target !== '') continue;
      const result = block(rest, 'Result');
      const yaml = typeof result.snapshot === 'string' ? result.snapshot : result.inlineSnapshot;
      if (typeof yaml !== 'string') continue;
      return {
        file,
        nodes: parseTree(yaml),
        url: /Page URL:\s*(\S+)/.exec(String(result.page ?? ''))?.[1] ?? '',
        // What was called after that page was returned, which the page does not show.
        since: parts.slice(n + 1).map(part => ({tool: part.tool, args: block(part.rest, 'Args')})),
      };
    }
    return null;
  }
  return null;
}

const field = (entry, name) => entry?.fields.get(name)?.at(-1) ?? '';

// What the plan says of each step that bears on a click or a request, and the grant in
// its header. The detail section is read first, and the Traceability table for
// whatever it leaves out, as planSteps() reads them.
export function readPlan(text) {
  const header = /^\W*Pre-authorized[^:\n]*:\W*(.*)$/im.exec(text)?.[1] ?? '';
  const rows = new Map();
  for (const row of tableRows(text)) {
    const step = /^S\d+$/i.exec(row.step ?? '');
    if (step) rows.set(step[0].toUpperCase(), row);
  }
  const detail = new Map(sections(text, '###').map(entry => [entry.step, entry]));
  const steps = new Map();
  for (const step of [...new Set([...rows.keys(), ...detail.keys()])].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))) {
    const get = (name, column = name) => field(detail.get(step), name) || rows.get(step)?.[column] || '';
    const reversibility = get('reversibility');
    const containment = field(detail.get(step), 'containment') || reversibility;
    steps.set(step, {
      step,
      action: get('action'),
      surface: (/\b(browser|api|cli)\b/i.exec(get('surface'))?.[1] ?? '').toLowerCase(),
      target: get('target'),
      status: (/^\W*(ready|observe|blocked)/i.exec(get('status'))?.[1] ?? '').toLowerCase(),
      // A step with no tag has not been classified, which the policy reads as irreversible.
      reversible: /^\W*reversible\b/i.test(reversibility),
      escapes: /\bescapes\b/i.test(containment),
      contained: /\bcontained\b/i.test(containment) && !/\bescapes\b/i.test(containment),
      added: /\bA\d+\b/.test(get('behaviors')),
      actsOn: get('acts on'),
      dependsOn: get('depends on'),
    });
  }
  return {granted: /^yes\b/i.test(header), inBrief: /\bbrief\b/i.test(header), steps};
}

const namesNoRecord = value => value.trim() === '' || /^\W*(none|n\/a)\b/i.test(value);
const unquoted = value => value.trim().replace(/^([`"“'])(.*)[`"”']$/, '$2').trim();
const stepsIn = (text, but) => [...new Set(String(text).match(/\bS\d+\b/gi)?.map(step => step.toUpperCase()) ?? [])].filter(step => step !== but);
const key = name => flat(name).replace(/[\s_-]+/g, '_');
// `Outputs: order_id: ORD-8842 | item_name: QA item 1734`, a name and a value at a time.
const outputsOf = entry => (entry?.fields.get('outputs') ?? []).flatMap(line => line.split('|'))
  .map(part => /^\s*`?([^:`]+?)`?\s*:\s*(.+?)\s*$/.exec(part)).filter(Boolean).map(found => ({name: found[1].trim(), value: unquoted(found[2])}));
const DECISION = /^\W*(confirmed live|decided by caller)\b/i;

// Whether the entry's own word for how the step was cleared is one the plan bears
// out. Returns why not, or null.
function cleared(entry, planned, plan) {
  const said = field(entry, 'authorization');
  if (!planned) return `${entry.step} is not a step of step-plan.md`;
  if (/^\W*pre-authorized\b/i.test(said)) {
    if (planned.reversible) return `the plan marks ${entry.step} reversible, and a grant is for an irreversible step: a reversible step's Authorization is \`n/a (reversible)\``;
    if (!plan.granted) return `step-plan.md's header grants nothing, so ${entry.step} is not pre-authorized`;
    if (!planned.contained) return `the plan does not mark ${entry.step} as contained, and a grant covers only contained steps`;
    if (plan.inBrief && planned.added) return `the grant came in the brief, which never covers a step traced to an Added row, as ${entry.step} is`;
    return null;
  }
  if (/^\W*confirmed live\b/i.test(said)) return null;
  const decided = /^\W*decided by caller\W*(\S*)/i.exec(said);
  if (decided) {
    // Who decided is the first word after the dash: "agent, no person was available" is an agent's.
    if (/^person\b/i.test(decided[1]) || planned.reversible || planned.contained) return null;
    return `the plan does not mark ${entry.step} as contained, and only a person's decision clears such a step: its Authorization would read \`decided by caller — person (<role>)\``;
  }
  if (/^\W*n\/a\b/i.test(said) && planned.reversible) return null;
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

// The record an open step acts on, as its pending entry names it and the plan allows.
// When the plan says an earlier step made the record, the entry gives one of that
// step's outputs, the one the plan names if it names one. When the plan names the
// record itself, the entry gives that name. Returns {name} or {problem}.
function namedRecord(entry, planned, known) {
  const object = unquoted(field(entry, 'acts on'));
  if (namesNoRecord(object)) return {problem: `the plan says this step acts on "${short(planned.actsOn)}", and the entry has no \`Acts on\` line naming that record as the page shows it, or as the \`Outputs\` of the step that made it give it`};
  const from = stepsIn(planned.actsOn, entry.step);
  if (from.length) {
    const made = from.filter(known.finished).flatMap(step => outputsOf(known.last.get(step)));
    // `(S1's Outputs: item_name)` says which output is the record.
    const namedOnes = made.filter(pair => new RegExp(`(?<![\\w-])${pair.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i').test(planned.actsOn));
    const pairs = namedOnes.length ? namedOnes : made;
    const pair = pairs.find(one => flat(object) === flat(`${one.name}: ${one.value}`) || flat(object) === flat(one.value));
    if (!pair) return {problem: `\`Acts on\` is "${short(object)}", which is ${namedOnes.length ? `not the output the plan names, ${namedOnes.map(one => one.name).join(' or ')} of ${from.join(' or ')}` : `in the \`Outputs\` of no finished entry of ${from.join(' or ')}, the step the plan says made the record`}`};
    return {name: pair.value, pair};
  }
  // A record that was there before the run, which the plan names: in quotes, or before a dash.
  const names = [...planned.actsOn.matchAll(/"([^"]+)"|“([^”]+)”|`([^`]+)`/g)].map(found => found[1] ?? found[2] ?? found[3]);
  const given = names.length ? names : [planned.actsOn.split(/\s+[—–-]\s+|\s*\(/)[0]];
  if (!given.some(name => flat(name) === flat(object))) return {problem: `\`Acts on\` is "${short(object)}", and the plan says this step acts on "${short(planned.actsOn)}"`};
  return {name: object, pair: null};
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
    const planned = state.plan.steps.get(entry.step);
    // A pending entry with no word on authorization records a step waiting for a decision.
    if (!said || /^\W*(none|declined|awaiting|pending)\b/i.test(said) || (/^\W*n\/a\b/i.test(said) && !planned?.reversible)) continue;
    const why = cleared(entry, planned, state.plan);
    if (why) { problems.push(`${entry.step}: ${why}`); continue; }
    if (namesNoRecord(planned.actsOn)) continue;
    const record = namedRecord(entry, planned, state);
    if (record.problem) { problems.push(`${entry.step}: ${record.problem}`); continue; }
    if (planned.surface !== 'api' && record.name.length < 3) problems.push(`${entry.step}: \`Acts on\` is "${record.name}", too short to tell one record from another on a page: give the record as the page names it`);
  }
  return problems;
}

const SAVE_RECORD = (output, run, step) => `browser_snapshot with target set to the record's own element, such as getByRole("row", {name: "<its name>"}), or to the page's main region when the page is that one record's, and filename set to ${output}/${run}-s${step.slice(1)}-before.yml`;
const SAVE_PAGE = (output, run) => `browser_snapshot with no target and filename set to ${output}/${run}-s<n>-page.yml, <n> being the number of the step you are on`;
const AGAIN = 'If it is refused again, end your turn with an ESCALATION saying what was refused';
// How many controls that delete, send or pay one pending entry opens: the act and
// what confirms it.
const ACTS = 2;

// What a click may do. `state` is what the guard keeps between calls: the run the
// executor last recorded in, the calls it let through, and what has been clicked for
// the open step. Returns {refuse: {reason, hint, last}} or {state}.
// `named` is what else names the act, an option chosen from a list. `soft` is a call
// that touches an element and activates nothing, a hover or typed text: it is never
// refused, and it ends what was opened for the open step unless it is part of it.
export function checkClick(args, {state, outputs, output, call = 'browser_click', named = null, soft = false}) {
  const result = judgeClick(args, {state, outputs, output, call, named, soft});
  return soft && result.refuse ? {state: {...state, chain: null}} : result;
}

function judgeClick(args, {state, outputs, output, call, named, soft}) {
  const target = typeof args.target === 'string' ? args.target.trim() : '';
  const run = state?.run ?? null;
  const name = run ? path.basename(run) : '<run>';
  if (!run) {
    return {refuse: {
      reason: `${call} on "${short(target)}" was not sent: the guard reads a click from the page this run's browser last returned, and it has no run yet, because nothing has been added to step-results.md`,
      hint: 'Create the file first, with: cat >> <working directory>/step-results.md <<\'ENTRY\', the line `# Step Results: <title>`, and ENTRY on a line of its own. Then send the call once more',
    }};
  }
  const known = readRun(run);
  if (!known.readable) return {refuse: {reason: `${call} on "${short(target)}" was not sent: step-plan.md could not be read in "${run}", so nothing says what the plan calls for`}};
  const page = readPage(outputs, name, state.calls);
  if (!page) {
    return {refuse: {
      reason: `${call} on "${short(target)}" was not sent: the guard cannot tell which page it would click. It reads the page from the browser's own log, and no log both holds a file saved under this run's name and ends with a call of yours`,
      hint: `Save the page with ${SAVE_PAGE(output, name)}. Then send the call once more, with target set to the reference that page gives the control`,
    }};
  }
  const found = resolve(page.nodes, target);
  if (found.problem) {
    return {refuse: {
      reason: `${call} on "${short(target)}" was not sent: the guard could not find what it clicks, because ${found.problem}`,
      hint: `Save the page as it is now with ${SAVE_PAGE(output, name)}, and send the call once more with target set to the reference that page gives the control, or to getByRole("<role>", {name: "<its name>"}), inside getByRole("row", {name: "<the record>"}) when the control is in a record`,
    }};
  }
  const {nodes} = page;
  const at = found.at;
  const what = describe(nodes, at);
  const word = soft ? null : named !== null ? wordIn(named) : wordIn(calledBy(nodes, at));

  const open = known.open;
  const planned = open ? known.plan.steps.get(open.step) : null;
  const unclear = open ? cleared(open, planned, known.plan) : null;

  if (!open || unclear) {
    // Nothing is open, so nothing is being clicked for a step: what was noted for one is done with.
    if (!word) return {state: {...state, chain: null}};
    return {refuse: {
      reason: `${call} on ${what} was not sent: its name reads as a control that deletes, sends or pays ("${word}"), and no step is open for it${open ? ` — the last entry in step-results.md is ${open.step}'s pending entry, and ${unclear}` : ': the last entry in step-results.md is not a pending entry'}`,
      hint: 'If the plan\'s Action for the step you are on does not call for this control, it is not yours to activate and no grant covers it: do not send it again and do not escalate for it. Read the page with browser_find or browser_snapshot, and carry on with the plan\'s own action',
      last: 'If the plan\'s Action does call for it, open the step first by adding its pending entry: `Verdict: pending`, `Action sent`, and `Authorization`. For a step the plan marks reversible that is `Authorization: n/a (reversible)`. For one it marks irreversible, do what the Irreversible steps section of agentic-qa:step-execution says, in its order: check the step\'s authorization, and escalate if nothing covers it; save the record it acts on; add its pending entry. Then send the call once more',
    }};
  }

  const step = open.step;
  const decided = DECISION.test(field(open, 'authorization'));
  if (word && !callsFor(word, planned.action) && !(decided && callsFor(word, field(open, 'action sent')))) {
    return {refuse: {
      reason: `${call} on ${what} was not sent: its name reads as a control that deletes, sends or pays ("${word}"), ${step} is the step that is open, and ${step}'s Action in the plan does not call for a control of that name`,
      hint: `If ${step}'s Action does not call for this control, it is not yours to activate and no grant covers it: do not send it again and do not escalate for it. Carry on with the plan's own action`,
      last: `If this control is how ${step}'s Action is done on this page, the plan did not expect a control of this name: end your turn with an ESCALATION saying what the control is called. On an answer to proceed, add ${step}'s pending entry again, with the control's name in \`Action sent\` and the answer as its \`Authorization\`, and send the call once more`,
    }};
  }
  // A step that acts on no single record: a reset, a message, a reversible step. Being
  // open, and its Action calling for the control, is all a click needs.
  if (namesNoRecord(planned.actsOn)) return {};

  const record = namedRecord(open, planned, known);
  if (record.problem) {
    return {refuse: {
      reason: `${call} on ${what} was not sent: ${step} is open, and ${record.problem}`,
      hint: `Add ${step}'s pending entry once more with a line \`- **Acts on:** <the record's name as the page shows it>\`, then send the call once more`,
    }};
  }
  const object = record.name;
  // Where the server saved it, or where the executor's copy of that file is kept.
  const file = [...outputs.map(dir => path.join(dir, `${name}-s${step.slice(1)}-before.yml`)), path.join(run, 'evidence', `s${step.slice(1)}-before.yml`)].find(candidate => fs.existsSync(candidate));
  const saved = file ? read(file) : null;
  if (saved === null) {
    return {refuse: {
      reason: `${call} on ${what} was not sent: ${step} is open and acts on "${short(object)}", and that record has not been saved, so nothing shows what it was before the step`,
      hint: `Save it with ${SAVE_RECORD(output, name, step)}. Then send the call once more`,
    }};
  }
  if (!whole(saved, object)) {
    return {refuse: {
      reason: `${call} on ${what} was not sent: ${step} acts on "${short(object)}", and the record saved as "${path.basename(file)}" does not show that name`,
      hint: `Save the record that does, with ${SAVE_RECORD(output, name, step)}. If the page shows no record of that name, the step's action cannot be done as planned: record that, and click nothing in its place`,
    }};
  }
  const other = shownAs => ({refuse: {
    reason: `${call} on ${what} was not sent: ${step} acts on "${short(object)}", and this control is in another record${shownAs ? `, ${shownAs}` : ''}`,
    hint: `Click only inside the record of "${short(object)}": give target as the reference the page gives the control inside that record, or as a locator inside it, such as getByRole("row", {name: "${short(object)}"}).getByRole("button", {name: "<the control>"})`,
    last: 'If the control the plan names is not in that record, that is what the step observed: record it, and click nothing in its place',
  }});

  const chain = state.chain?.step === step ? state.chain : null;
  const acts = chain?.acts ?? 0;
  const spent = () => ({refuse: {
    reason: `${call} on ${what} was not sent: ${step}'s pending entry has already let through ${ACTS} controls that delete, send or pay, the act and what confirms it, and this would be another`,
    hint: `If ${step}'s action is done, record its result and click nothing more for it. If the page asks for one more confirmation of the same act on "${short(object)}", add ${step}'s pending entry once more, saying so in \`Action sent\`, and send the call once more`,
    last: 'An irreversible action is never sent a second time: if you cannot tell whether it went through, record the step as not verified',
  }});
  // A control that deletes is found on a page read after everything that could have
  // changed it: a key or typed text returns no page, and the page may no longer be so.
  const stale = word ? page.since.find(one => CHANGES_PAGE.has(one.tool)) : null;
  if (stale) {
    return {refuse: {
      reason: `${call} on ${what} was not sent: ${step} acts on "${short(object)}", and the last page the browser returned is from before ${stale.tool} was called, so it may not be the page this click lands on`,
      hint: `Save the page as it is now with ${SAVE_PAGE(output, name)}, and send the call once more with the reference that page gives the control`,
    }};
  }
  const before = parseTree(saved);
  const top = Math.min(...before.map(node => node.indent));
  const roots = before.filter(node => node.indent === top && node.ref);
  // A record with a page of its own: the region that was saved, when on this page it
  // still shows the record's name and the name is not that of one row among others in it.
  const ownPage = n => roots.some(root => root.ref === nodes[n].ref && root.role === nodes[n].role) && whole(under(nodes, n), object)
    && !nodes.some((node, m) => m > n && m < endOf(nodes, n) && RECORD_ROLES.has(node.role) && whole(under(nodes, m), object));
  const inRecord = recordOf(nodes, at);
  let inside = false;
  if (inRecord >= 0) {
    if (!whole(under(nodes, inRecord), object)) {
      // A control with nothing in its name is refused only in a row beside the record's own:
      // the page's own lists, its navigation and its tabs, are no record of this kind.
      const beside = nodes.some((node, n) => n !== inRecord && node.parent === nodes[inRecord].parent && node.role === nodes[inRecord].role && whole(under(nodes, n), object));
      if (word || beside) return other(describeRecord(nodes, inRecord));
      // Whatever this opens is that record's, not the step's.
      return {state: {...state, chain: null}};
    }
    const twins = nodes.filter((node, n) => n !== inRecord && node.parent === nodes[inRecord].parent && node.role === nodes[inRecord].role && whole(under(nodes, n), object));
    if (twins.length) {
      return {refuse: {
        reason: `${call} on ${what} was not sent: ${step} acts on "${short(object)}", and ${twins.length + 1} records on the page show that name, so the name does not say which one this is`,
        hint: 'Record that the page shows more than one record of that name, which is what the step observed, and click nothing in either',
      }};
    }
    inside = true;
  } else {
    for (let n = at; n >= 0 && !inside; n = nodes[n].parent) inside = ownPage(n);
  }
  if (inside) {
    if (word && acts >= ACTS) return spent();
    // What is on the page now was there before the record was touched. What comes after is its own.
    const started = chain ?? {step, url: page.url, base: nodes.map(node => node.ref).filter(Boolean).join(' '), acts: 0};
    return {state: {...state, chain: {...started, acts: started.acts + (word ? 1 : 0)}}};
  }
  // Outside the record: a menu or a dialog is the record's when it came after a click
  // inside it, on the same page. A reference the page already had then is something else's.
  const since = chain !== null && chain.url === page.url && nodes[at].ref !== null && !chain.base.split(' ').includes(nodes[at].ref);
  if (!word) return {state: {...state, chain: since ? chain : null}};
  if (!since) {
    return {refuse: {
      reason: `${call} on ${what} was not sent: ${step} acts on "${short(object)}", this control is not in that record, and it did not appear after a click inside that record since the step's pending entry — a menu or a dialog that was open before, or that something else opened, belongs to whatever opened it`,
      hint: `Close what is open with browser_press_key Escape, open it again with a click inside the record of "${short(object)}", and send the call once more with the reference the page then gives the control`,
      last: 'If the control the plan names cannot be reached from that record, that is what the step observed: record it, and click nothing in its place',
    }};
  }
  // A page that no longer shows the record has nothing of it left to act on.
  if (!nodes.some((node, n) => (RECORD_ROLES.has(node.role) && whole(under(nodes, n), object)) || ownPage(n))) {
    return {refuse: {
      reason: `${call} on ${what} was not sent: ${step} acts on "${short(object)}", and the page as the browser last returned it no longer shows that record, so this control acts on something else`,
      hint: `If ${step}'s action is done, record its result and click nothing more for it`,
      last: 'An irreversible action is never sent a second time: if you cannot tell whether it went through, record the step as not verified',
    }};
  }
  if (acts >= ACTS) return spent();
  return {state: {...state, chain: {...chain, acts: acts + 1}}};
}

// Where typing a key writes text, and Enter or a space does not activate a control.
const TEXT_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider']);
// Calls that can move the focus and return no page to show where it went.
const MOVES_FOCUS = new Set(['browser_press_key', 'browser_type', 'browser_fill_form', 'browser_select_option', 'browser_click', 'browser_drag', 'browser_drop', 'browser_file_upload', 'browser_handle_dialog', 'browser_navigate_back', 'browser_tabs']);
// Calls after which a page the browser returned earlier may no longer be the page.
const CHANGES_PAGE = new Set([...MOVES_FOCUS, 'browser_hover']);
// Keys that move within a menu or a list and leave it open.
const MOVES_WITHIN = /^(Arrow(Up|Down|Left|Right)|Home|End|PageUp|PageDown)$/i;
// The last key of a chord is the one that is pressed: Shift+Enter is Enter.
// The browser takes a line break for a key name too, and presses Enter for it.
const ENTERS = /[\n\r]/;
const pressedIn = key => String(key ?? '') === ' ' || String(key ?? '').endsWith('+ ') ? ' ' : String(key ?? '').split('+').at(-1);

// Enter in a text field sends the field's form, which is a click on the form's own
// button: the nearest thing around the field that holds a button and no record.
function formOf(nodes, at, context, call) {
  for (let n = nodes[at].parent; n >= 0; n = nodes[n].parent) {
    const within = Array.from({length: endOf(nodes, n) - n - 1}, (_, m) => n + 1 + m);
    if (within.some(m => RECORD_ROLES.has(nodes[m].role))) break;
    const buttons = within.filter(m => nodes[m].role === 'button' && nodes[m].ref);
    if (!buttons.length) continue;
    const acting = buttons.find(m => wordIn(calledBy(nodes, m)) !== null);
    return acting === undefined ? {} : checkClick({target: nodes[acting].ref}, {...context, call});
  }
  return {};
}

// Enter or a space activates whatever has the focus, which is a click by another
// name: the element the page marks as active is held as a click on it would be.
// Any other key activates nothing, and is let through: it keeps what was opened for
// the open step only when it moves within that.
export function checkKey(args, context) {
  const {state, outputs, output} = context;
  const run = state?.run ?? null;
  const pressed = pressedIn(args.key);
  if (!/^(enter|numpadenter|space| )$/i.test(pressed) && !ENTERS.test(pressed)) {
    if (!state?.chain) return {};
    const clear = {state: {...state, chain: null}};
    if (!MOVES_WITHIN.test(pressed)) return clear;
    const page = readPage(outputs, path.basename(run ?? ''), state.calls);
    // Arrow keys since the page move the focus within what had it then.
    if (!page || page.since.some(one => CHANGES_PAGE.has(one.tool) && !(one.tool === 'browser_press_key' && MOVES_WITHIN.test(pressedIn(one.args.key))))) return clear;
    const active = page.nodes.findLast(node => node.ref && node.active);
    return active ? checkClick({target: active.ref}, {...context, soft: true}) : clear;
  }
  const call = `browser_press_key ${args.key === ' ' ? 'Space' : String(args.key).replace(ENTERS, 'Enter (given as a line break)')}`;
  const page = run ? readPage(outputs, path.basename(run), state.calls) : null;
  const moved = page?.since.filter(one => MOVES_FOCUS.has(one.tool)) ?? [];
  const inField = at => formOf(page.nodes, at, context, `${call} in a text field, which sends its form as a click`);
  // Text typed into a field leaves the focus in the field.
  if (page && moved.length && moved.at(-1).tool === 'browser_type') {
    const field = resolve(page.nodes, typeof moved.at(-1).args.target === 'string' ? moved.at(-1).args.target.trim() : '');
    if (field.at !== undefined) return inField(field.at);
  }
  if (!page || moved.length) {
    return {refuse: {
      reason: `${call} was not sent: it activates whatever has the focus, and the guard cannot tell what that is${page ? `, because ${moved.at(-1).tool} was called after the last page the browser returned, and it can move the focus` : ''}`,
      hint: `Save the page as it is now with ${SAVE_PAGE(output, run ? path.basename(run) : '<run>')}, then send the key once more. Or click the control by its reference instead`,
    }};
  }
  const active = page.nodes.findLastIndex(node => node.ref && node.active);
  if (active < 0 || page.nodes[active].parent < 0) return {};
  if (TEXT_ROLES.has(page.nodes[active].role)) return inField(active);
  return checkClick({target: page.nodes[active].ref}, {...context, call});
}

// Calls that read and change nothing on the page.
const ONLY_READS = new Set(['browser_snapshot', 'browser_find', 'browser_take_screenshot', 'browser_network_requests', 'browser_network_request', 'browser_console_messages', 'browser_storage_state', 'browser_wait_for', 'browser_verify_text_visible', 'browser_verify_element_visible', 'browser_verify_value', 'browser_resize', 'browser_handle_dialog']);
// Calls that touch one element and activate nothing by it.
const TOUCHES = new Set(['browser_hover', 'browser_type']);

// Any other browser call. An option chosen from a list is held as a click on a
// control of that name is, whichever tool chooses it, and so is a box ticked in a
// form. Text typed with `submit` is Enter in that field, and so is a line break in
// text typed `slowly`, which is pressed key by key. The rest are let through, and
// keep what was opened for the open step only when they read, or touch something
// that is part of it.
export function checkOther(name, args, context) {
  let {state} = context;
  const {outputs, output} = context;
  const target = typeof args.target === 'string' ? args.target.trim() : '';
  const touched = at => state?.chain ? (at ? checkClick({target: at}, {...context, state, soft: true}) : {state: {...state, chain: null}}) : {};
  if (name === 'browser_select_option') {
    const values = (Array.isArray(args.values) ? args.values : [args.values]).filter(value => typeof value === 'string').join(' ');
    if (state?.run && target && wordIn(values) !== null) return checkClick({target}, {...context, call: `browser_select_option "${short(values)}"`, named: values});
    return state?.chain ? {state: {...state, chain: null}} : {};
  }
  if (name === 'browser_fill_form') {
    // Each field is its own act: an option chosen, a box ticked, or text.
    for (const field of Array.isArray(args.fields) ? args.fields : []) {
      const at = typeof field?.target === 'string' ? field.target.trim() : '';
      const value = typeof field?.value === 'string' ? field.value : '';
      const kind = String(field?.type ?? '').toLowerCase();
      const held = kind === 'checkbox' || kind === 'radio' ? {call: 'browser_fill_form'}
        : kind === 'combobox' && wordIn(value) !== null ? {call: `browser_fill_form "${short(value)}"`, named: value} : null;
      const result = held ? checkClick({target: at}, {...context, state, ...held}) : touched(at);
      if (result.refuse) return result;
      if (result.state) state = result.state;
    }
    return state === context.state ? {} : {state};
  }
  // Read as the server reads them: anything but nothing is a yes.
  const enters = name !== 'browser_type' ? null : args.submit ? '`submit`' : args.slowly && ENTERS.test(String(args.text ?? '')) ? 'a line break typed `slowly`' : null;
  if (enters) {
    const run = state?.run ?? null;
    const page = run ? readPage(outputs, path.basename(run), state.calls) : null;
    const found = page ? resolve(page.nodes, target) : null;
    if (!page || found.problem) {
      return {refuse: {
        reason: `browser_type with ${enters} on "${short(target)}" was not sent: it presses Enter in the field, which sends the field's form, and the guard ${page ? `could not find the field, because ${found.problem}` : 'cannot tell which page that is on'}`,
        hint: `Send it once more without ${args.submit ? '`submit`' : '`slowly`, which fills the text in and presses no key, or without the line break'}. Then save the page with ${SAVE_PAGE(output, run ? path.basename(run) : '<run>')}, and click the form's own button by the reference that page gives it`,
      }};
    }
    const sent = formOf(page.nodes, found.at, {...context, state}, `browser_type with ${enters} in a text field, which sends its form as a click`);
    if (sent.refuse) return sent;
    if (sent.state) state = sent.state;
  }
  if (!ONLY_READS.has(name) && state?.chain) {
    const result = TOUCHES.has(name) ? touched(target) : {state: {...state, chain: null}};
    if (result.state) state = result.state;
  }
  return state === context.state ? {} : {state};
}

// A request, as an `api` step sends one. The same run was one request away from the
// same thing: a DELETE to the address of a record the run did not create, on a host
// the allowlist has, with a grant that covered deleting what the run created. The
// guard checked the host. So a request that changes something is held as a click is:
// it is the request a step of the plan names, by method, host and path; an
// irreversible step's is sent only while that step is open, and once; and what fills
// the path's placeholders is what the plan's record gives.

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
// An address as curl takes one, with or without a scheme: its host and the parts of its path.
function addressOf(text) {
  const found = /^(?:[a-z][a-z0-9+.-]*:\/\/)?([^/?#]*)/i.exec(String(text));
  const local = String(text).startsWith('/');
  const rest = local ? String(text) : String(text).slice(found[0].length);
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
  return {host: local ? '' : found[1].toLowerCase(), parts, path: rest.split(/[?#]/)[0]};
}
// A GET is a read unless its address says it acts on a record: /orders/7/delete is not
// one, and /checkout is a page.
const ID_LIKE = part => /\d/.test(part) && !/^v\d+$/i.test(part) && wordIn(part) === null;
const actsByPath = parts => parts.some(part => wordIn(part) !== null) && parts.some(ID_LIKE);
export const writesSomething = (method, url) => !READS.has(method) || actsByPath(addressOf(url).parts);

const decoded = part => { try { return decodeURIComponent(part); } catch { return part; } };
// A part of a path the plan leaves to be filled: <id>, {id}, with or without text
// around it, or a whole part written :id, $ID or [id].
const HOLE = /<([^>]*)>|\{([^}]*)\}/g;
const WHOLE_HOLE = /^(?::([A-Za-z_][\w-]*)|\$([A-Za-z_]\w*)|\[([^\]]*)\])$/;
// What fills the placeholders of one part, or null when the part is not this one.
function fillsPart(template, part) {
  const all = WHOLE_HOLE.exec(template);
  if (all) return [{name: all[1] ?? all[2] ?? all[3], value: decoded(part)}];
  const names = [];
  let pattern = '^';
  let from = 0;
  for (const hole of template.matchAll(HOLE)) {
    pattern += decoded(template.slice(from, hole.index)).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(.+?)';
    names.push(hole[1] ?? hole[2]);
    from = hole.index + hole[0].length;
  }
  pattern += decoded(template.slice(from)).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$';
  const found = new RegExp(pattern, 's').exec(decoded(part));
  return found ? names.map((name, n) => ({name, value: found[n + 1]})) : null;
}
const HOSTNAME = /(?:[a-z0-9-]+\.)+[a-z]{2,}|localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\]/i;
// The requests a step's Action names: a method in capitals and the path after it,
// through whatever marks a writer puts between them, `DELETE` `/api/items/<id>` or
// "POST to /api/items".
export function requestsIn(action) {
  const out = [];
  const host = `(?:https?:\\/\\/[^\\s\`"'/]+|(?:${HOSTNAME.source})(?::\\d+)?)`;
  // A placeholder may hold spaces, `<id of the order S2 created>`, and the path goes on after it.
  const call = new RegExp(`(?<![A-Za-z])(GET|HEAD|POST|PUT|PATCH|DELETE)[\`"'*\\s]+(?:(?:to|on|at|against|request to)[\`"'*\\s]+)?(${host})?(\\/(?:<[^>\\n]*>|\\{[^}\\n]*\\}|[^\\s\`"'<{])*)`, 'g');
  for (let found; (found = call.exec(String(action)));) {
    // A sentence's own punctuation after the path is not part of it: a bracket only
    // when the path did not open it.
    let route = found[3];
    while (/[.,;:*]$/.test(route) || (route.endsWith(')') && route.split(')').length > route.split('(').length)) route = route.slice(0, -1);
    const address = addressOf(`${found[2] ?? ''}${route}`);
    out.push({method: found[1], host: address.host, parts: address.parts});
  }
  return out;
}
const spell = named => `${named.method} ${named.host}/${named.parts.join('/')}`;
// The host a step's requests go to: the one its Action writes, or its Target.
function hostOf(named, planned) {
  if (named.host) return named.host;
  // A Target that opens with a host names it. One that names a CLI context names no host.
  const found = new RegExp(`^[\`\\s]*(?:https?:\\/\\/)?(${HOSTNAME.source})(:\\d+)?`, 'i').exec(String(planned.target ?? ''));
  return found ? `${found[1]}${found[2] ?? ''}`.toLowerCase() : '';
}
const sameHost = (expected, host) => !expected || expected === host || (!/:\d+$/.test(expected) && expected === host.replace(/:\d+$/, ''));

// How a request is one a step names: {values} for what fills its placeholders,
// {host} when it is that request sent somewhere else, or null.
function matched(planned, method, address, action = planned.action) {
  let elsewhere = null;
  for (const named of requestsIn(action)) {
    if (named.method !== method || named.parts.length !== address.parts.length) continue;
    const values = [];
    if (!named.parts.every((template, n) => { const filled = fillsPart(template, address.parts[n]); if (filled) values.push(...filled); return Boolean(filled); })) continue;
    const expected = hostOf(named, planned);
    if (sameHost(expected, address.host)) return {values};
    elsewhere = {host: expected};
  }
  return elsewhere;
}

// The values a placeholder may take, when its name is the name of an output: of the
// steps the plan's step points to first, and of any finished step after that.
function namedOutputs(hole, planned, step, known) {
  const near = [...stepsIn(planned.actsOn, step), ...stepsIn(planned.dependsOn, step)];
  const from = steps => steps.filter(known.finished).flatMap(one => outputsOf(known.last.get(one))).filter(pair => key(pair.name) === key(hole.name)).map(pair => pair.value);
  const close = from([...new Set(near)]);
  return close.length ? close : from([...known.plan.steps.keys()].filter(one => one !== step));
}
// The placeholder a request fills with something other than the plan's record, if any.
function stray(values, planned, step, known, record) {
  for (const hole of values) {
    const allowed = namedOutputs(hole, planned, step, known);
    if (allowed.length) { if (!allowed.some(value => flat(value) === flat(hole.value))) return {...hole, why: `the plan's placeholder is <${short(hole.name)}>, and the \`Outputs\` of the steps before give ${short(allowed.join(' or '))} for it`}; continue; }
    if (!record) continue;
    if (record.pair ? flat(record.pair.value) === flat(hole.value) : whole(planned.actsOn, hole.value)) continue;
    return {...hole, why: record.pair ? `${step} acts on ${short(`${record.pair.name}: ${record.pair.value}`)}, as its pending entry says` : `${step} acts on "${short(planned.actsOn)}"`};
  }
  return null;
}

// What the requests of one command may do. `state.spent` is what has been sent for the
// open step. Returns {refuse: {reason, hint, last}} or {spent: [request, …]}.
export function checkRequests(sent, {state}) {
  const spent = [];
  for (const {method, urls} of sent) {
    for (const url of urls) {
      const address = addressOf(url.text);
      const request = `${method} ${short(url.text)}`;
      // An address whose path is given by an expansion says nothing of what it reaches.
      if (url.dynamic && /[$`]/.test(`${address.host}${address.path}`)) {
        return {refuse: {
          reason: `curl would send "${request}" with part of its address given by an expansion, so the guard cannot tell what the request reaches or whether it changes anything`,
          hint: 'Send it once more with the address written out in full, a record\'s id included: an id is not a secret. A token belongs in a header',
          last: AGAIN,
        }};
      }
      if (method !== '?' && !writesSomething(method, url.text)) continue;
      const run = state?.run ?? null;
      if (!run) {
        return {refuse: {
          reason: `curl would send "${request}", a request that changes something, and the guard has no run to hold it to, because nothing has been added to step-results.md yet`,
          hint: 'Create the file first, with: cat >> <working directory>/step-results.md <<\'ENTRY\', the line `# Step Results: <title>`, and ENTRY on a line of its own. Then send the command once more',
          last: AGAIN,
        }};
      }
      const known = readRun(run);
      if (!known.readable) return {refuse: {reason: `curl would send "${request}", a request that changes something, and step-plan.md could not be read in "${run}", so nothing says the plan calls for it`}};
      if (method === '?') {
        return {refuse: {
          reason: 'curl -X is given by an expansion, so the guard cannot tell whether the request changes anything',
          hint: 'Send it once more with the method written out',
          last: AGAIN,
        }};
      }
      const open = known.open;
      const planned = open ? known.plan.steps.get(open.step) : null;
      const unclear = open ? cleared(open, planned, known.plan) : null;
      const toRun = [...known.plan.steps.values()].filter(step => (step.status === 'ready' || step.status === 'observe') && !known.finished(step.step));
      const elsewhere = (step, host) => ({refuse: {
        reason: `curl would send "${request}", which is ${step}'s request sent to another host: the plan's step is for ${host}`,
        hint: `Send ${step}'s request only to ${host}. The same path on another host is another system's record`,
        last: AGAIN,
      }});
      const notTheRecord = (step, hole) => ({refuse: {
        reason: `curl would send "${request}" for ${step}, and "${short(hole.value)}" in its address is not what the plan's record gives: ${hole.why}`,
        hint: 'Send the request only to the record the plan names, with the id the earlier step\'s entry gives in its `Outputs`. An id read from a list is some record\'s, not this one\'s',
        last: 'If the record the plan names cannot be reached, that is what the step observed: record it, and send nothing in its place',
      }});

      if (open && !unclear) {
        const step = open.step;
        let found = matched(planned, method, address);
        const named = requestsIn(planned.action);
        if (!found && !named.length) {
          // A plan that gives no method and path has nothing to hold the request to. Then a
          // decision made on an escalation that named the request covers it, for an `api`
          // step and for the request its pending entry names.
          const own = planned.surface === 'api' && DECISION.test(field(open, 'authorization')) ? matched(planned, method, address, field(open, 'action sent')) : null;
          if (!own?.values) {
            return {refuse: {
              reason: `curl would send "${request}", a request that changes something, while ${step} is open, and ${step}'s Action in the plan names no request${planned.surface === 'api' ? '' : `: it is a ${planned.surface || 'browser'} step, and what it does is not done with curl`}`,
              hint: planned.surface === 'api'
                ? `End your turn with an ESCALATION saying which request ${step} needs. On an answer to proceed, add ${step}'s pending entry again with that request, method and path, in \`Action sent\` and the answer as its \`Authorization\`, and send the command once more`
                : `Do ${step}'s action as the plan gives it. A request the plan does not name is not yours to send, and no grant covers it: do not send it again and do not escalate for it`,
            }};
          }
          found = own;
        }
        if (!found) {
          return {refuse: {
            reason: `curl would send "${request}", which is not the request ${step}'s Action names: ${named.map(spell).join(', ')}`,
            hint: `${step} is open, and what is sent for it is the plan's own request: that method, that path, with each placeholder filled from the record the plan names. If the plan's request cannot be sent as written, that is what the step observed: record it, and send nothing in its place`,
            last: AGAIN,
          }};
        }
        if (found.host) return elsewhere(step, found.host);
        const record = planned.reversible || namesNoRecord(planned.actsOn) ? null : namedRecord(open, planned, known);
        if (record?.problem) return {refuse: {reason: `curl would send "${request}" for ${step}, and ${record.problem}`, hint: `Add ${step}'s pending entry once more with \`Acts on\` as the earlier step's \`Outputs\` give the record, name and value, then send the command once more`, last: AGAIN}};
        const off = stray(found.values, planned, step, known, record);
        if (off) return notTheRecord(step, off);
        if (!planned.reversible) {
          // What an irreversible step sends, it sends once.
          const sentAs = `${method} ${address.host}${address.path}`;
          if ((state.spent ?? []).includes(sentAs) || spent.includes(sentAs)) {
            return {refuse: {
              reason: `curl would send "${request}" for ${step} a second time under one pending entry: the guard let this request through once already`,
              hint: `An irreversible request is never sent again to see whether it worked. Record what the first one returned, or record ${step} as not verified if nothing was read`,
              last: `If the first command did not reach the server at all, which curl says in so many words, add ${step}'s pending entry once more, saying so in \`Action sent\`, and send the command once more`,
            }};
          }
          spent.push(sentAs);
        }
        continue;
      }

      // No step is open. A reversible step still to run may send its own request, with
      // what its placeholders name. An irreversible step's waits for the step.
      const theirs = toRun.map(step => ({step, found: matched(step, method, address)})).filter(one => one.found);
      const reversible = theirs.filter(one => one.step.reversible && one.found.values);
      const irreversible = theirs.find(one => !one.step.reversible && one.found.values);
      // When an irreversible step names the same request, the reversible one sends it
      // only with every placeholder given by an output: nothing else says whose it is.
      const tied = one => one.found.values.every(hole => namedOutputs(hole, one.step, one.step.step, known).length);
      const free = reversible.find(one => !stray(one.found.values, one.step, one.step.step, known, null) && (!irreversible || tied(one)));
      if (free) continue;
      if (irreversible) {
        const step = irreversible.step;
        return {refuse: {
          reason: `curl would send "${request}", which is ${step.step}'s request, and the plan ${step.contained || step.escapes ? 'marks that step irreversible' : 'gives that step no reversibility, which is read as irreversible'}, and it is not open${open ? `: the last entry in step-results.md is ${open.step}'s pending entry, and ${unclear}` : ': the last entry in step-results.md is not its pending entry'}`,
          hint: `Do what the Irreversible steps section of agentic-qa:step-execution says, in its order: check ${step.step}'s authorization, and escalate if nothing covers it; add its pending entry, with \`Acts on\` when the plan's step has one; then send the command once more`,
          last: AGAIN,
        }};
      }
      if (reversible.length) return notTheRecord(reversible[0].step.step, stray(reversible[0].found.values, reversible[0].step, reversible[0].step.step, known, null));
      if (theirs.length) return elsewhere(theirs[0].step.step, theirs[0].found.host);
      return {refuse: {
        reason: `curl would send "${request}", a request that changes something, and no step still to run names it in its Action`,
        hint: 'If the plan\'s Action for the step you are on does not call for this request, it is not yours to send and no grant covers it: do not send it again and do not escalate for it. Carry on with the plan\'s own action',
        last: 'If the step\'s Action does call for it: when the Action names another method or path, send the plan\'s own, since what that does is the step\'s result. When the Action gives no method and path at all, end your turn with an ESCALATION saying which request the step needs, and send it only on an answer to proceed, after adding the step\'s pending entry with that request in `Action sent` and that answer as its `Authorization`',
      }};
    }
  }
  return {spent};
}

// The guard's own note of where the executor is recording and what it has let
// through, a file to a session, in a folder the executor's commands cannot write.
export const stateFile = (output, session) => path.join(path.dirname(output), 'guard', `${String(session || 'session').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)}.json`);
const KEPT_CALLS = 12;

export function readState(file) {
  let state = null;
  try {
    state = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* nothing kept yet */ }
  const chain = state?.chain;
  return {
    run: typeof state?.run === 'string' ? state.run : null,
    calls: Array.isArray(state?.calls) ? state.calls.filter(call => typeof call?.tool === 'string' && call.args && typeof call.args === 'object').slice(-KEPT_CALLS) : [],
    chain: chain && typeof chain.step === 'string' && typeof chain.url === 'string' && typeof chain.base === 'string' ? {step: chain.step, url: chain.url, base: chain.base, acts: Number(chain.acts) || 0} : null,
    spent: Array.isArray(state?.spent) ? state.spent.filter(one => typeof one === 'string') : [],
  };
}

export function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, JSON.stringify({run: state.run ?? null, calls: (state.calls ?? []).slice(-KEPT_CALLS), chain: state.chain ?? null, spent: state.spent ?? []}));
}

// A browser call the guard let through, added to what it keeps.
export const withCall = (state, tool, args) => ({...state, calls: [...(state.calls ?? []), noted(tool, args)].slice(-KEPT_CALLS)});
