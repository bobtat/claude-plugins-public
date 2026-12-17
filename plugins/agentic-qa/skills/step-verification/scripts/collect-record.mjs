#!/usr/bin/env node
// Gathers, for a run's verifier, what no agent of the run wrote. Dependency-free Node.
//
//   node collect-record.mjs <working directory> [<Playwright's output directory>]
//
// A step's entry in step-results.md is the executor's account of what it did. A user
// reported a run whose account held steps that never happened. The Playwright server
// keeps its own account: started with --save-session, it appends every call it
// answered, with its arguments and what it returned, to session-<time>/session.md in
// its output directory. A call that threw, such as a click on an element that is not
// there, is not in it, and neither is one that was never made. A call the server
// answered with an error, such as a request read by a number that is not listed, is
// there with the error, and is shown here as FAILED. This script copies the calls
// made for this run into browser-actions.md, in order, for the verifier to hold the
// entries against.
//
// The server's log also holds what each call returned, which is the text of every
// page the run opened, unmasked. Nothing of that is copied. Once read, a log is
// written back with the returned text taken out, so it does not sit in a cache.
//
// It then runs the evidence check, so the verifier starts from what a script can
// settle: which quotes are in the files they name.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {CHECK_FILE, checkEvidence, checkFile} from '../../qa-reporting/scripts/check-evidence.mjs';

export const RECORD_FILE = 'browser-actions.md';
// A log nothing has added to for this long belongs to a session that is over.
const STALE_MS = 7 * 24 * 60 * 60 * 1000;
const LONG = 300;

// Where the plugin tells Playwright to write: see .mcp.json, and makePlace in the guard.
export function outputDirs(env = process.env, home = os.homedir()) {
  // Both are resolved, so that the same directory reached two ways is listed once.
  const dirs = [path.resolve(home, '.cache', 'agentic-qa', 'playwright-output')];
  if (env.CLAUDE_PLUGIN_DATA) dirs.push(path.resolve(env.CLAUDE_PLUGIN_DATA, '..', '..', '..', '..', '.cache', 'agentic-qa', 'playwright-output'));
  return [...new Set(dirs)];
}

// The log as the server writes it: a heading for each call, then its arguments and its
// result as JSON. A string in JSON holds no line feed, so text from a page cannot put
// one in front of a heading. It can hold U+2028, which a regular expression's ^ also
// takes for the start of a line, and a page did pass for a call that way. So the log
// is cut at the line feed and the heading's own text, and at nothing else.
const CALL = '\n### Tool call: ';
export function parseSession(text) {
  const calls = [];
  const parts = `\n${String(text).replace(/\r\n?/g, '\n')}`.split(CALL);
  for (const part of parts.slice(1)) {
    const end = part.indexOf('\n');
    const rest = end < 0 ? '' : part.slice(end);
    const block = label => {
      const open = `\n- ${label}\n\`\`\`json\n`;
      const from = rest.indexOf(open);
      const to = from < 0 ? -1 : rest.indexOf('\n```\n', from + open.length - 1);
      try {
        const value = to < 0 ? null : JSON.parse(rest.slice(from + open.length, to));
        return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
      } catch {
        return {};
      }
    };
    calls.push({tool: (end < 0 ? part : part.slice(0, end)).trim(), args: block('Args'), result: block('Result')});
  }
  return calls;
}

const clip = text => text.length > LONG ? `${text.slice(0, LONG)}… (${text.length} characters)` : text;
// A URL with what can carry a token taken out: everything after its first `?`, and
// the value of any key=value in its fragment, where a sign-in redirect puts one.
const maskQuery = text => String(text).replace(/\bhttps?:\/\/[^\s'"`)]+/g, url => {
  const query = url.indexOf('?');
  return query >= 0 ? `${url.slice(0, query)}?<masked>` : url.replace(/#.*$/, fragment => fragment.replace(/=[^&;]*/g, '=<masked>'));
});
const base = text => String(text).split(/[/\\]/).pop();
// The files a result links, by name. The server writes a link as it writes any path,
// so one under `Jo Smith\out` has a space in it and one under `Jo (x)` a bracket: a
// link is read to the last bracket of its line as well as to its first, and both
// names are kept. Lines are split on the line feed alone, as the log is.
const links = text => String(text ?? '').split('\n').flatMap(line => [
  ...[...line.matchAll(/\]\(([^)\s]+)\)/g)].map(found => found[1]),
  ...(/\]\((.*)\)/s.exec(line) ?? []).slice(1),
]).map(base).filter(Boolean);

const SECRET_NAME = /pass|token|secret|otp|credential|api.?key|\bpin\b/i;
// A value as the server may have written it in the code it ran: as it is, and escaped
// for each kind of quoted string.
const spellings = secret => [secret, JSON.stringify(secret).slice(1, -1), secret.replace(/\\/g, '\\\\').replace(/'/g, "\\'"), secret.replace(/\\/g, '\\\\').replace(/`/g, '\\`')];

// A call's arguments with anything typed into a field named like a secret masked, and
// the values that were. Nothing typed into a browser should be a secret, since a tool
// call's arguments are kept in the transcript; this is for the time one was. The field
// is named by `element` when the call gives one, and always by the code the server
// ran, which spells the locator out: a call with only a `target` reference names nothing.
function safeArgs(args, code = '') {
  const safe = {};
  const secrets = [];
  const hide = value => { if (typeof value === 'string' && value && value !== '<masked>') secrets.push(value); return '<masked>'; };
  const named = SECRET_NAME.test(`${args.element ?? ''} ${args.target ?? ''} ${code}`);
  for (const [name, value] of Object.entries(args)) {
    if ((name === 'text' || name === 'value') && named) safe[name] = hide(value);
    else if (name === 'fields' && Array.isArray(value)) {
      // A form's fields are filled a line of code each. A field can be called "Field 1"
      // and given by reference, and then only its line says it is the password box.
      const lines = code.split('\n').filter(line => SECRET_NAME.test(line));
      const inCode = field => typeof field.value === 'string' && field.value !== '' && lines.some(line => spellings(field.value).some(spelt => line.includes(spelt)));
      const byName = field => SECRET_NAME.test(`${field.name ?? ''} ${field.element ?? ''} ${field.target ?? ''}`) || /password/i.test(String(field.type ?? ''));
      const fields = value.filter(field => field && typeof field === 'object');
      // If the code names a secret and no field can be matched to that line, any of them may be it.
      const all = lines.length > 0 && !fields.some(field => byName(field) || inCode(field));
      safe[name] = value.map(field => field && typeof field === 'object' && 'value' in field && (all || byName(field) || inCode(field)) ? {...field, value: hide(field.value)} : field);
    } else safe[name] = typeof value === 'string' && name !== 'filename' ? maskQuery(value) : value;
  }
  return {safe, secrets};
}

// The code the server ran, with a secret taken out however the server wrote it: as it
// is, escaped for a quoted string, and, since a third spelling could be missed, with
// the text of every string typed by that call.
function safeCode(code, secrets) {
  if (!secrets.length) return maskQuery(code);
  const plain = secrets.flatMap(spellings).sort((a, b) => b.length - a.length).reduce((out, secret) => out.split(secret).join('<masked>'), code);
  return maskQuery(plain.replace(/\.(fill|type|pressSequentially|selectOption)\((['"`])(?:\\.|(?!\2)[^\\])*\2/g, '.$1($2<masked>$2'));
}

// A line of the list browser_network_requests prints: a number, a method, an address
// and a status. The number is the `index` a later browser_network_request reads by.
const REQUEST_LINE = /^\d+\. \[[A-Z]+\] \S.*$/gm;
const LISTED = 40;

// The files a call saved. The server links each one in its result, but for a page: a
// snapshot's link is replaced in the log by the file's text, which is there only if the
// file was. A call given a `filename` that saved nothing, such as the body of a request
// that had none, has neither.
function savedFiles(call) {
  const saved = [...links(call.result.result), ...(Array.isArray(call.result.saved) ? call.result.saved.map(String) : [])];
  if (typeof call.result.snapshot === 'string' && typeof call.args.filename === 'string') saved.push(base(call.args.filename));
  return [...new Set(saved)];
}

const failed = call => call.result.isError === true || (typeof call.result.error === 'string' && call.result.error !== '');

// What is kept of a call: its arguments, the code the server ran, where the page was
// afterwards, the names of files it saved, the requests a list of them named, and the
// error if the server answered with one. Not the page.
function reduced(call) {
  const code = typeof call.result.code === 'string' ? call.result.code : '';
  const {safe, secrets} = safeArgs(call.args, code);
  const clean = text => secrets.reduce((out, secret) => out.split(secret).join('<masked>'), maskQuery(text));
  const result = {};
  if (code) result.code = safeCode(code, secrets);
  if (typeof call.result.page === 'string') result.page = clean(call.result.page);
  const saved = savedFiles(call);
  if (saved.length) result.saved = saved;
  if (call.tool === 'browser_network_requests') {
    const listed = [...(String(call.result.result ?? '').match(REQUEST_LINE) ?? []), ...(Array.isArray(call.result.requests) ? call.result.requests.map(String) : [])];
    // The last of a long list: a request is told from an earlier step's by its number
    // being higher than any listed before the action, so the highest are what is kept.
    if (listed.length) result.requests = [...new Set(listed.map(line => clip(clean(line))))].slice(-LISTED);
  }
  if (failed(call)) {
    result.isError = true;
    // The first line says what went wrong. The rest can be the page.
    result.error = clip(clean(String(call.result.error ?? '').split('\n')[0]).slice(0, 200));
  }
  return {tool: call.tool, args: safe, result};
}

export function writeSession(calls) {
  return calls.map(reduced).map(call => `\n### Tool call: ${call.tool}\n- Args\n\`\`\`json\n${JSON.stringify(call.args, null, 2)}\n\`\`\`\n- Result\n\`\`\`json\n${JSON.stringify(call.result, null, 2)}\n\`\`\`\n`).join('');
}

// A file a browser tool saved for a run is named <run>-s<n>-<what>, and a storage state
// copied in for one <run>-session.json. That name is what ties a call to a run and a step.
const RUN_FILE = /^(walkthrough-[A-Za-z0-9][A-Za-z0-9-]*)-(?:s\d+-.+|session\.json)$/i;
function mark(call, run) {
  const names = typeof call.args.filename === 'string' ? [base(call.args.filename)] : [];
  const saved = failed(call) ? [] : savedFiles(call);
  for (const name of names) {
    if (!name.toLowerCase().startsWith(`${run.toLowerCase()}-`)) continue;
    const rest = name.slice(run.length + 1);
    const step = /^s(\d+)-(.+)$/i.exec(rest);
    // The name still says whose call it was. Whether a file came of it is another matter.
    if (step) return saved.includes(name) ? {mine: true, step: `S${Number(step[1])}`, what: step[2]} : {mine: true, asked: `S${Number(step[1])}`, what: step[2]};
    if (/^session\.json$/i.test(rest)) return {mine: true, step: null, what: rest};
  }
  return names.some(name => RUN_FILE.test(name)) ? {other: true} : {};
}

// The calls of one log that belong to a run: from after the last call made for another
// run before this run's first named file, to before the next call made for another
// run after its last. A session holds one walkthrough at a time, so that is all of it.
export function runCalls(calls, run) {
  const marks = calls.map(call => mark(call, run));
  const first = marks.findIndex(one => one.mine);
  if (first < 0) return [];
  const last = marks.findLastIndex(one => one.mine);
  let start = first;
  while (start > 0 && !marks[start - 1].other) start--;
  let end = last;
  while (end < calls.length - 1 && !marks[end + 1].other) end++;
  return calls.slice(start, end + 1).map((call, n) => ({...call, ...marks[start + n]}));
}

function describe(call, n) {
  const {args, result: kept} = reduced(call);
  // A file is shown by its name: the path to it is the same for every call, and holds the user's home.
  const shown = Object.fromEntries(Object.entries(args).map(([name, value]) => [name, typeof value !== 'string' ? value : name === 'filename' ? base(value) : clip(value)]));
  const lines = [`${n}. ${kept.isError ? 'FAILED ' : ''}${call.tool} ${JSON.stringify(shown)}`];
  if (kept.isError) lines.push(`   error: ${kept.error || 'the server gave none'}`);
  if (kept.code && call.tool !== 'browser_take_screenshot') lines.push(`   ran: ${clip(kept.code.replace(/\s*\n\s*/g, ' '))}`);
  const url = /Page URL:\s*(\S+)/.exec(kept.page ?? '')?.[1];
  const title = /Page Title:\s*(.*)/.exec(kept.page ?? '')?.[1]?.trim();
  if (url) lines.push(`   page after: ${url}${title ? ` — ${clip(title)}` : ''}`);
  for (const line of kept.requests ?? []) lines.push(`   listed: ${line}`);
  if (call.step) lines.push(`   saved for ${call.step}: ${call.what}`);
  else if (call.asked) lines.push(`   saved nothing: ${kept.isError ? 'the call failed' : 'the call returned nothing'}, so there is no ${call.what} for ${call.asked}`);
  else if (kept.saved) lines.push(`   saved: ${kept.saved.join(', ')}`);
  return lines.join('\n');
}

export function recordText(run, calls) {
  const head = `# Browser record: ${run}\n\n`;
  if (!calls.length) {
    return `${head}The browser's own log holds no call that saved a file named for this run. Either the run has no browser step that ran, or none of its calls gave a \`filename\` named \`${run}-s<n>-…\`, and then nothing here ties any call to it. A browser step recorded as run has nothing in this record to confirm it.\n`;
  }
  const steps = new Map();
  calls.forEach((call, n) => { if (call.step) steps.set(call.step, [...(steps.get(call.step) ?? []), `${call.what} (call ${n + 1})`]); });
  const saved = [...steps].sort((a, b) => Number(a[0].slice(1)) - Number(b[0].slice(1))).map(([step, files]) => `- ${step}: ${files.join(', ')}`).join('\n');
  return `${head}Written by collect-record.mjs from the log the Playwright server keeps of every call it ran: ${calls.length} calls, in the order they ran. No agent of the run wrote this, and the guard refuses the executor any write to the log or to this file. A call that threw, such as a click on an element that was not there, is not in the log, so it is not here, and neither is one that was never made. A call marked FAILED is one the server answered with an error: it did not do what it was asked, and saved nothing. What each call returned is left out, because it is the text of the page, except the requests a list of them named, which is how a request read by its number can be told; a URL's query string is masked.\n\n`
    + `A step's own calls are those after the last file saved for the step before it and up to the last file saved for it.\n\n## Calls\n\n${calls.map((call, n) => describe(call, n + 1)).join('\n')}\n\n## Files saved for each step\n\n${saved || '- none'}\n`;
}

// Reads every log in the output directories, writes back without page text the ones
// that held any, removes the ones long untouched, and returns the run's calls.
export function collectRecord(dir, {outputs = outputDirs(), now = Date.now()} = {}) {
  const run = path.basename(path.resolve(dir));
  const calls = [];
  const notes = [];
  for (const output of outputs) {
    let names;
    try {
      names = fs.readdirSync(output).filter(name => /^session-\d+$/.test(name)).sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)));
    } catch {
      continue;
    }
    for (const name of names) {
      const file = path.join(output, name, 'session.md');
      let text;
      let modified;
      try {
        text = fs.readFileSync(file, 'utf8');
        modified = fs.statSync(file).mtimeMs;
      } catch {
        continue;
      }
      const all = parseSession(text);
      const mine = runCalls(all, run);
      try {
        if (!mine.length && now - modified > STALE_MS) {
          fs.rmSync(file);
          continue;
        }
        // Only a log this run is in is rewritten: another session's may be in use.
        const plain = writeSession(all);
        if (mine.length && plain !== text) fs.writeFileSync(file, plain);
      } catch (err) {
        notes.push(`${name}/session.md could not be rewritten without its page text: ${err.message}`);
      }
      calls.push(...mine);
    }
  }
  return {run, calls, notes, text: recordText(run, calls)};
}

function main(argv) {
  const dir = argv[2];
  if (!dir) {
    console.error('usage: collect-record.mjs <working directory> [<Playwright\'s output directory>]');
    return 2;
  }
  if (!fs.existsSync(path.join(dir, 'step-results.md'))) {
    console.error(`${path.join(dir, 'step-results.md')} is not there: this is not a run's working directory, or no step was recorded`);
    return 1;
  }
  // Where the server writes follows the plugin's data directory, which a shell is not
  // told. The guard is, and has the verifier give the directory when it is not the usual one.
  const record = collectRecord(dir, {outputs: [...new Set([...outputDirs(), ...(argv[3] ? [path.resolve(argv[3])] : [])])]});
  const target = path.join(dir, RECORD_FILE);
  // A run's calls are gathered once more if the verifier is started again. By then
  // the log may have been cleared, and a record that holds calls is not replaced by none.
  const kept = !record.calls.length && fs.existsSync(target) && /^\d+\. /m.test(fs.readFileSync(target, 'utf8'));
  if (!kept) fs.writeFileSync(target, record.text);
  const steps = new Set(record.calls.map(call => call.step).filter(Boolean));
  console.log(kept ? `${target}: kept as it was, the log holds nothing new for this run`
    : `${target}: ${record.calls.length} browser calls, with files saved for ${steps.size} steps`);
  for (const note of record.notes) console.log(`- ${note}`);
  const check = checkEvidence(dir);
  fs.writeFileSync(path.join(dir, CHECK_FILE), checkFile(check));
  console.log(`evidence check: ${check.summary}`);
  for (const line of check.lines) console.log(`- ${line}`);
  return 0;
}

// Both sides are resolved: run through a link or a junction, the path typed is not the
// path this file has, and the script would do nothing and exit 0.
const invoked = () => {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};
if (process.argv[1] && invoked()) process.exitCode = main(process.argv);
