#!/usr/bin/env node
// Renders walkthrough-report.html from walkthrough-report.md, with each step's evidence
// embedded, as one self-contained file. Dependency-free Node.
//
//   node render-report.mjs <working directory>
//
// Everything it reads is hostile text: a walkthrough of a stored-XSS ticket carries its
// payload in the evidence by design, and the file this writes is opened on other
// people's machines. So nothing passes through as HTML. Every character of the report
// and of the evidence is escaped, the few constructs that become markup are built here,
// and the page forbids scripts and anything fetched from elsewhere.
//
// It also checks what step-results.md records as observed against the evidence, reads
// what the verifier found from verification.md, and says both on the page, in
// evidence-check.md and in what it prints. That part of the page is this script's and
// not the reporter's: a step whose entry the evidence does not back, or that the
// verifier did not confirm, is shown so whatever the report says of it. See
// check-evidence.mjs.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {CHECK_FILE, checkEvidence, checkFile, evidenceFile} from './check-evidence.mjs';

const IMAGE_TYPES = {'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp'};
// A text evidence file is shown whole up to this size, and cut with a note beyond it.
export const TEXT_LIMIT = 200_000;
// An image larger than this is named, not embedded: the page has to open.
export const IMAGE_LIMIT = 8_000_000;
export const WITHHELD = 'evidence withheld — contains a credential, see the working directory';
export const UNBACKED = '⚠ not backed by evidence';
export const UNCONFIRMED = '⚠ not confirmed';
export const UNREAD = '⚠ no entry behind it';
// The field is `Evidence` and nothing longer: `Evidence check: …` is this script's own
// line about a step, and the files it names are not that step's to show.
const EVIDENCE_LINE = /^\s*[-*]\s*\*{0,2}Evidence(?:\*{0,2}:|:\*{0,2})\s*(.*)$/i;
const EVIDENCE_PATH = /evidence\/[A-Za-z0-9._/-]*[A-Za-z0-9_-]/g;
const CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'";

export const escapeHtml = text => String(text).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));

// Inline Markdown: code spans, bold, emphasis and links to http(s). The text is escaped
// first, so whatever is left unmatched is shown as it was typed.
export function inline(text) {
  return String(text).split(/(`[^`]+`)/).map(part => {
    if (/^`[^`]+`$/.test(part)) return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
    return escapeHtml(part)
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => `<a href="${url}" rel="noreferrer noopener">${label}</a>`)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[\s(])\*([^*\s][^*]*)\*(?=$|[\s).,;:])/g, '$1<em>$2</em>');
  }).join('');
}

// Which steps have evidence that must not be shown. step-results.md is append-only and a
// step's last entry is its result, but a credential on screen in any attempt is still on
// the screenshot, so one `Sensitive: yes` in any entry withholds the step.
export function sensitiveSteps(results) {
  const steps = new Set();
  let step = null;
  for (const line of String(results).split('\n')) {
    const head = /^##\s+(S\d+)\b/.exec(line);
    if (head) step = head[1];
    else if (step && /^\s*[-*]\s*\*{0,2}Sensitive:?\*{0,2}:?\s*yes\b/i.test(line)) steps.add(step);
  }
  return steps;
}

// The evidence files of the steps marked sensitive. A file is withheld wherever the
// report names it, since another step's section can name it too.
export function sensitiveFiles(results) {
  const sensitive = sensitiveSteps(results);
  const files = new Set();
  let step = null;
  for (const line of String(results).split('\n')) {
    const head = /^##\s+(S\d+)\b/.exec(line);
    if (head) step = head[1];
    else if (/^#{1,6}\s/.test(line)) step = null;
    else if (step && sensitive.has(step)) for (const file of line.match(EVIDENCE_PATH) ?? []) files.add(file);
  }
  return files;
}

function renderEvidence(dir, relative, counts) {
  const name = escapeHtml(relative);
  const file = evidenceFile(dir, relative);
  if (!file) {
    counts.missing++;
    return `<p class="evidence-note">${name}: not found in this run's evidence folder</p>`;
  }
  const type = IMAGE_TYPES[path.extname(file).toLowerCase()];
  const size = fs.statSync(file).size;
  if (type) {
    if (size > IMAGE_LIMIT) {
      counts.missing++;
      return `<p class="evidence-note">${name}: ${size} bytes, too large to embed; see the working directory</p>`;
    }
    counts.images++;
    return `<figure><img alt="${name}" src="data:${type};base64,${fs.readFileSync(file).toString('base64')}"><figcaption>${name}</figcaption></figure>`;
  }
  const buffer = fs.readFileSync(file);
  if (buffer.subarray(0, 8000).includes(0)) {
    counts.missing++;
    return `<p class="evidence-note">${name}: not text and not an image this report can show; see the working directory</p>`;
  }
  counts.texts++;
  const text = buffer.toString('utf8');
  const cut = text.length > TEXT_LIMIT ? `\n… cut at ${TEXT_LIMIT} characters of ${text.length}; the whole file is in the working directory` : '';
  return `<figure><figcaption>${name}</figcaption><pre>${escapeHtml(text.slice(0, TEXT_LIMIT) + cut)}</pre></figure>`;
}


function cells(row) {
  const body = row.trim().replace(/^\|/, '').replace(/\|$/, '');
  return body.split(/(?<!\\)\|/).map(cell => cell.replace(/\\\|/g, '|').trim());
}

// A verdict cell is coloured by the verdict it leads with, not by any word in it:
// "skipped — depends on S2, which failed" is not a failure, and "not verified —
// recorded as pass" is not a pass.
const verdictClass = text => {
  const first = /✅|❌|⏳|⏭|❔|⏸|⚠️|👁|\b(?:not verified|pass(?:ed)?|fail(?:ed)?|blocked|skipped|paused|observed|pending)\b/i.exec(text)?.[0].toLowerCase();
  if (!first) return '';
  return first === '✅' || first.startsWith('pass') ? 'pass' : first === '❌' || first.startsWith('fail') ? 'fail' : 'open';
};

// Markdown to HTML for the constructs the report template uses: headings, paragraphs,
// lists, tables, fenced code, rules. Anything else is shown as escaped text. Given the
// evidence check, a step it found unbacked or the verifier did not confirm is marked in
// any table that gives the step a verdict and under the step's own heading, whether or
// not the report says so itself.
export function renderBody(markdown, dir, sensitive = new Set(), counts = {images: 0, texts: 0, withheld: 0, missing: 0}, check = null, withheld = new Set()) {
  const unbacked = check?.unbacked ?? new Map();
  // A step recorded as run that the verifier did not confirm, and one recorded as not
  // run that it questioned: skipped for a failure that did not happen, say.
  const unconfirmed = new Map([...(check?.verification?.unconfirmed ?? []), ...(check?.verification?.questioned ?? [])]);
  const unread = check?.unread ?? new Map();
  const lines = String(markdown).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let step = null;
  let paragraph = [];
  let list = null;
  const flush = () => {
    if (paragraph.length) out.push(`<p>${paragraph.map(inline).join('<br>\n')}</p>`);
    paragraph = [];
    if (list) out.push(`</${list}>`);
    list = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*(```+|~~~+)/.exec(line);
    if (fence) {
      flush();
      const body = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith(fence[1]); i++) body.push(lines[i]);
      out.push(`<pre>${escapeHtml(body.join('\n'))}</pre>`);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      const level = heading[1].length;
      const stepHead = level === 2 ? /^(S\d+)\b/.exec(heading[2]) : null;
      if (level <= 2) step = stepHead ? stepHead[1] : null;
      out.push(`<h${level}${stepHead ? ` id="${stepHead[1].toLowerCase()}"` : ''}>${inline(heading[2])}</h${level}>`);
      const found = stepHead && unbacked.get(stepHead[1]);
      if (found) out.push(`<p class="unbacked">${escapeHtml(`Evidence check: recorded as ${found.verdict}, ${UNBACKED.slice(2)} — ${found.problems.join('; ')}`)}</p>`);
      const doubted = stepHead && unconfirmed.get(stepHead[1]);
      if (doubted) out.push(`<p class="unbacked">${escapeHtml(`Verification: recorded as ${doubted.verdict}, ${UNCONFIRMED.slice(2)} — ${doubted.why}`)}</p>`);
      const missing = stepHead && unread.get(stepHead[1]);
      if (missing) out.push(`<p class="unbacked">${escapeHtml(`Evidence check: ${missing.problems.join('; ')}, so nothing recorded stands behind what is said of it here`)}</p>`);
      continue;
    }
    if (/^\s*\|/.test(line)) {
      flush();
      const rows = [];
      for (; i < lines.length && /^\s*\|/.test(lines[i]); i++) rows.push(cells(lines[i]));
      i--;
      const ruled = rows.length > 1 && rows[1].every(cell => /^:?-{1,}:?$/.test(cell));
      const head = ruled ? rows[0] : null;
      const body = ruled ? rows.slice(2) : rows;
      const stepColumn = head ? head.findIndex(cell => /^step$/i.test(cell)) : -1;
      const cell = (row, text, n) => {
        if (!/verdict/i.test(head?.[n] ?? '')) return `<td>${inline(text)}</td>`;
        const name = (row[stepColumn] ?? '').toUpperCase();
        // A step with no readable entry is flagged where the report gives it a result all the same.
        const claims = /^(pass|fail)$/.test(verdictClass(text)) || /^\W*observed\b/i.test(text);
        const flag = unbacked.has(name) && !/not backed/i.test(text) ? UNBACKED : unconfirmed.has(name) && !/not (backed|confirmed)/i.test(text) ? UNCONFIRMED
          : unread.has(name) && claims ? UNREAD : '';
        const kind = flag ? 'open' : verdictClass(text);
        return `<td${kind ? ` class="${kind}"` : ''}>${inline(text)}${flag ? ` — ${escapeHtml(flag)}` : ''}</td>`;
      };
      out.push('<table>' + (head ? `<thead><tr>${head.map(text => `<th>${inline(text)}</th>`).join('')}</tr></thead>` : '')
        + `<tbody>${body.map(row => `<tr>${row.map((text, n) => cell(row, text, n)).join('')}</tr>`).join('')}</tbody></table>`);
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      out.push('<hr>');
      continue;
    }
    const item = /^\s*([-*]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) {
      const kind = /\d/.test(item[1]) ? 'ol' : 'ul';
      if (paragraph.length || (list && list !== kind)) flush();
      if (!list) { out.push(`<${kind}>`); list = kind; }
      const evidence = EVIDENCE_LINE.exec(line);
      const files = evidence ? [...new Set(evidence[1].match(EVIDENCE_PATH) ?? [])] : [];
      let shown = '';
      if (files.length && step && sensitive.has(step)) {
        counts.withheld += files.length;
        shown = `<p class="evidence-note">${escapeHtml(WITHHELD)}</p>`;
      } else {
        const held = files.filter(file => withheld.has(file));
        counts.withheld += held.length;
        shown = files.filter(file => !withheld.has(file)).map(file => renderEvidence(dir, file, counts)).join('') + (held.length ? `<p class="evidence-note">${escapeHtml(WITHHELD)}</p>` : '');
      }
      out.push(`<li>${inline(item[2])}${shown}</li>`);
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    if (list) flush();
    paragraph.push(line.trim());
  }
  flush();
  return {html: out.join('\n'), counts};
}

const STYLE = `
body{font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0 auto;max-width:980px;padding:24px 16px;color:#1b1f24;background:#fff}
h1{font-size:1.6em;margin:0 0 .6em}h2{font-size:1.2em;margin:1.8em 0 .5em;padding-top:.6em;border-top:1px solid #d8dee4}h3{font-size:1.05em}
table{border-collapse:collapse;width:100%;margin:.6em 0;display:block;overflow-x:auto}th,td{border:1px solid #d8dee4;padding:6px 10px;text-align:left;vertical-align:top}th{background:#f3f5f7}
td.pass{background:#e9f7ee}td.fail{background:#fdecec}td.open{background:#fff6dd}
code,pre{font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}code{background:#f3f5f7;padding:1px 4px;border-radius:3px}
pre{background:#f3f5f7;padding:10px 12px;border-radius:6px;overflow-x:auto;white-space:pre-wrap;word-break:break-word}
figure{margin:.6em 0}figcaption{font-size:.85em;color:#57606a;margin:.2em 0}img{max-width:100%;border:1px solid #d8dee4;border-radius:4px}
.evidence-note{font-size:.9em;color:#8a4b00;margin:.3em 0}ul,ol{padding-left:1.4em}a{color:#0b57d0}
.check{border:1px solid #d8dee4;border-left-width:4px;border-radius:4px;padding:8px 12px;margin:.8em 0}.check p{margin:.2em 0}.check.ok{border-left-color:#2da44e}.check.bad{border-left-color:#bf8700;background:#fff8e6}
.check .about{font-size:.85em;color:#57606a}.unbacked{border-left:4px solid #bf8700;background:#fff8e6;padding:6px 10px;margin:.4em 0}
@media (prefers-color-scheme:dark){body{color:#e6e9ed;background:#15181c}th,pre,code{background:#22272e}th,td,img,h2,.check{border-color:#3a414a}td.pass{background:#143222}td.fail{background:#3c1a1a}td.open,.check.bad,.unbacked{background:#3a3012}figcaption,.check .about{color:#9aa4af}.evidence-note{color:#f0b46a}a{color:#8ab4f8}}
`.trim();

export const CHECK_ABOUT = 'Neither line is by the agent that ran the steps. The evidence check is made by the script that built this page: it looks for what each step\'s entry quotes in the evidence file the entry names, and checks that the file is that step\'s own. It does not judge what a quote means. Verification is a second agent\'s reading of the finished run, counted by the script from that agent\'s findings: whether each step\'s action is in the browser\'s own record of what it ran, and whether the evidence supports the verdict. It only withholds: it gives no verdict of its own.';

// The evidence check and the verification as the page shows them, under the title.
export function renderCheck(check) {
  const list = check.lines.length ? `<ul>${check.lines.map(line => `<li>${escapeHtml(line)}</li>`).join('')}</ul>` : '';
  const bad = check.counts.unbacked || check.counts.unconfirmed || check.counts.questioned || check.counts.unread || !check.verification.present || check.verification.unread.length;
  return `<div class="check ${bad ? 'bad' : 'ok'}"><p><strong>Evidence check:</strong> ${escapeHtml(check.summary)}</p><p><strong>Verification:</strong> ${escapeHtml(check.verification.summary)}</p>${list}<p class="about">${escapeHtml(CHECK_ABOUT)}</p></div>`;
}

export function renderPage(markdown, dir, results = '', check = null) {
  const body = renderBody(markdown, dir, sensitiveSteps(results), undefined, check, sensitiveFiles(results));
  const {counts} = body;
  const title = /^#\s+(.*)$/m.exec(markdown)?.[1] ?? 'Walkthrough Report';
  const banner = check ? renderCheck(check) : '';
  const html = !banner ? body.html : body.html.includes('</h1>') ? body.html.replace('</h1>', () => `</h1>\n${banner}`) : `${banner}\n${body.html}`;
  const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
${html}
</body>
</html>
`;
  return {page, counts};
}

function main(argv) {
  const dir = argv[2];
  if (!dir) {
    console.error('usage: render-report.mjs <working directory>');
    return 2;
  }
  const source = path.join(dir, 'walkthrough-report.md');
  let markdown;
  try {
    markdown = fs.readFileSync(source, 'utf8');
  } catch (err) {
    console.error(`cannot read ${source}: ${err.message}`);
    return 1;
  }
  let results = '';
  try {
    results = fs.readFileSync(path.join(dir, 'step-results.md'), 'utf8');
  } catch {
    // A run that never started a step has no results file, and nothing to withhold.
  }
  const check = checkEvidence(dir);
  const {page, counts} = renderPage(markdown, dir, results, check);
  const target = path.join(dir, 'walkthrough-report.html');
  fs.writeFileSync(target, page);
  try {
    fs.writeFileSync(path.join(dir, CHECK_FILE), checkFile(check));
  } catch (err) {
    console.error(`cannot write ${CHECK_FILE}: ${err.message}`);
  }
  console.log(`${target}: ${counts.images} screenshots and ${counts.texts} text files embedded, ${counts.withheld} withheld, ${counts.missing} not embedded`);
  console.log(`evidence check: ${check.summary}`);
  console.log(`verification: ${check.verification.summary}`);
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
