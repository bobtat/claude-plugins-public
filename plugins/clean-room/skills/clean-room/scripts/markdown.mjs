/**
 * @typedef {{bom: boolean, eol: '\n'|'\r\n', raw: string[],
 *   headings: {line: number, level: number, text: string}[],
 *   fences: {start: number, end: number}[],
 *   tables: {start: number, headerEnd: number, end: number}[]}} Doc
 * Line numbers are 1-based; raw[i] is line i+1 with its terminator.
 */

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const TABLE_DELIMITER = /^\s*\|[\s:|-]+\|?\s*$/;

const bare = line => line.replace(/\r?\n$/, '');

/** @returns {Doc} */
export function parseDoc(text) {
  const bom = text.charCodeAt(0) === 0xfeff;
  const body = bom ? text.slice(1) : text;
  const raw = body.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const eol = raw.length > 0 && raw[0].endsWith('\r\n') ? '\r\n' : '\n';

  const fences = [];
  const inFence = new Array(raw.length + 1).fill(false);
  let open = null;
  raw.forEach((line, i) => {
    const content = bare(line);
    if (open) {
      inFence[i + 1] = true;
      const close = new RegExp(`^ {0,3}${open.char}{${open.length},}[ \\t]*$`);
      if (close.test(content)) {
        fences.push({start: open.line, end: i + 1});
        open = null;
      }
      return;
    }
    const m = FENCE_OPEN.exec(content);
    if (m) {
      open = {line: i + 1, char: m[1][0], length: m[1].length};
      inFence[i + 1] = true;
    }
  });
  if (open) fences.push({start: open.line, end: raw.length});

  const headings = [];
  raw.forEach((line, i) => {
    if (inFence[i + 1]) return;
    const m = HEADING.exec(bare(line));
    if (m) headings.push({line: i + 1, level: m[1].length, text: m[2]});
  });

  const tables = [];
  const isRow = n => n <= raw.length && !inFence[n] && raw[n - 1].startsWith('|');
  for (let n = 1; n <= raw.length; n++) {
    if (!isRow(n)) continue;
    let end = n;
    while (isRow(end + 1)) end++;
    if (end > n && TABLE_DELIMITER.test(bare(raw[n]))) tables.push({start: n, headerEnd: n + 1, end});
    n = end;
  }

  return {bom, eol, raw, headings, fences, tables};
}

/** The raw lines start..end joined, terminators included. */
export function slice(doc, start, end) {
  return doc.raw.slice(start - 1, end).join('');
}
