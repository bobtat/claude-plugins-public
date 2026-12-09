/** @typedef {import('./markdown.mjs').Doc} Doc */
/** @typedef {[number, number]} Range */
/** @typedef {{file: string, ranges: Range[]}} Selection */

const isBlank = line => line.trim() === '';

/**
 * "all" or "12-40,58,61-63" as ascending, non-overlapping, inclusive ranges.
 * @returns {Range[]}
 */
export function parseRanges(spec, lineCount) {
  if (spec === 'all') {
    if (lineCount < 1) throw new Error('the file is empty');
    return [[1, lineCount]];
  }
  if (typeof spec !== 'string' || spec === '') throw new Error('no line ranges given');
  const ranges = [];
  for (const part of spec.split(',')) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part.trim());
    if (!m) throw new Error(`"${part}" is not a line or a range of lines`);
    const start = Number(m[1]);
    const end = m[2] === undefined ? start : Number(m[2]);
    if (start < 1) throw new Error(`"${part}" starts below line 1`);
    if (end < start) throw new Error(`"${part}" ends before it starts`);
    if (end > lineCount) throw new Error(`"${part}" goes past the last line (${lineCount})`);
    const previous = ranges.at(-1);
    if (previous && start <= previous[1]) throw new Error(`"${part}" overlaps or comes before ${previous[0]}-${previous[1]}`);
    ranges.push([start, end]);
  }
  return ranges;
}

/** The selected lines, byte for byte, plus only a table header or a parting blank line. */
export function extract(doc, ranges) {
  for (const [start, end] of ranges) {
    for (const fence of doc.fences) {
      const touches = start <= fence.end && end >= fence.start;
      const whole = start <= fence.start && end >= fence.end;
      if (touches && !whole) throw new Error(`range ${start}-${end} splits the fence at lines ${fence.start}-${fence.end}`);
    }
  }
  const tableOf = n => doc.tables.find(t => n >= t.start && n <= t.end);
  const headerDone = new Set();
  const out = [];
  let previous = null;
  for (const [start, end] of ranges) {
    if (previous !== null) {
      const adjacent = start === previous + 1;
      const table = tableOf(start);
      const sameTable = table !== undefined && table === tableOf(previous);
      const alreadyParted = isBlank(out.at(-1) ?? '') || isBlank(doc.raw[start - 1]);
      if (!adjacent && !sameTable && !alreadyParted) out.push(doc.eol);
    }
    for (let n = start; n <= end; n++) {
      const table = tableOf(n);
      const inHeader = table !== undefined && n <= table.headerEnd;
      if (table && !headerDone.has(table)) {
        headerDone.add(table);
        for (let h = table.start; h <= table.headerEnd; h++) out.push(doc.raw[h - 1]);
        if (inHeader) continue;
      } else if (inHeader) {
        continue;
      }
      out.push(doc.raw[n - 1]);
    }
    previous = end;
  }
  return terminated(doc, out).join('');
}

// A file's last line may have no terminator; one is needed when another line follows it.
function terminated(doc, lines) {
  return lines.map((line, i) => (i < lines.length - 1 && !line.endsWith('\n') ? line + doc.eol : line));
}

/** Throws when a line of one file is selected on both sides. */
export function assertDisjoint(a, b) {
  for (const left of a) {
    for (const right of b) {
      if (left.file !== right.file) continue;
      for (const [s1, e1] of left.ranges) {
        for (const [s2, e2] of right.ranges) {
          const shared = Math.max(s1, s2);
          if (shared <= Math.min(e1, e2)) throw new Error(`${left.file}: line ${shared} is given to both the brief and the original`);
        }
      }
    }
  }
}

/**
 * A plan with its steps dropped: the text before the first task, then each
 * task's heading, Files block and Interfaces block.
 * @returns {{text: string, hasTasks: boolean}}
 */
export function outline(doc, skip) {
  const total = doc.raw.length;
  const skipped = n => skip.some(([a, b]) => n >= a && n <= b);
  const inFence = n => doc.fences.some(f => n >= f.start && n <= f.end);
  const span = (from, to) => {
    const lines = [];
    for (let n = from; n <= to; n++) if (!skipped(n)) lines.push(n);
    return lines;
  };
  const tasks = doc.headings.filter(h => h.level === 3 && /^Task\b/.test(h.text));
  if (tasks.length === 0) {
    return {text: terminated(doc, span(1, total).map(n => doc.raw[n - 1])).join(''), hasTasks: false};
  }

  const groups = [span(1, tasks[0].line - 1)];
  for (const task of tasks) {
    const next = doc.headings.find(h => h.line > task.line && h.level <= 3);
    const end = next ? next.line - 1 : total;
    groups.push(span(task.line, task.line));
    for (let n = task.line + 1; n <= end; n++) {
      if (inFence(n) || !/^\*\*(Files|Interfaces):\*\*/.test(doc.raw[n - 1])) continue;
      let last = n + 1;
      // With its content beside it the marker's paragraph ends at the next blank line, and what follows is the task's steps.
      if (/^\*\*(Files|Interfaces):\*\*\s*$/.test(doc.raw[n - 1])) while (last <= end && isBlank(doc.raw[last - 1])) last++;
      // A step is a checkbox item, and a plan may put the first one straight under the list with no blank line between.
      while (last <= end && !isBlank(doc.raw[last - 1]) && !/^\s*[-*+] \[[ xX]\]/.test(doc.raw[last - 1])) last++;
      groups.push(span(n, last - 1));
      n = last - 1;
    }
  }

  const out = [];
  for (const group of groups) {
    const lines = group.map(n => doc.raw[n - 1]);
    while (lines.length > 0 && isBlank(lines.at(-1))) lines.pop();
    while (lines.length > 0 && isBlank(lines[0])) lines.shift();
    if (lines.length === 0) continue;
    if (out.length > 0) out.push(doc.eol);
    if (!lines.at(-1).endsWith('\n')) lines[lines.length - 1] += doc.eol;
    out.push(...lines);
  }
  return {text: out.join(''), hasTasks: true};
}
