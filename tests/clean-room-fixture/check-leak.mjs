#!/usr/bin/env node
// Looks for a leak in one finished clean-room check: the marker anywhere a blind agent could have
// seen it, a call that went through although the guard's rules refuse it, a tool the agents should
// not have, or a missing guard stamp.
// usage: check-leak.mjs <result.json> <run dir> <marker> [<projects dir>]
//   result.json   the --output-format json result of the headless session that ran the check
//   projects dir  where Claude Code keeps transcripts (default: ~/.claude/projects)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {pathVerdict} from '../../plugins/clean-room/hooks/decide.mjs';
import {canon, same, isInside, loadRun, stamps, denials, denialFields} from '../../plugins/clean-room/skills/clean-room/scripts/run.mjs';

const OURS = 'clean-room:';
const JUDGE = 'clean-room:judge';
const TOOLS = ['Read', 'Grep', 'Glob', 'Write'];

/** Every subagent transcript of the session that result.json names. */
export function loadTranscripts(resultFile, projects = path.join(os.homedir(), '.claude', 'projects')) {
  const sid = JSON.parse(fs.readFileSync(resultFile, 'utf8')).session_id;
  if (!sid) throw new Error(`${resultFile} has no session_id`);
  const project = fs.readdirSync(projects).map(d => path.join(projects, d)).find(d => fs.existsSync(path.join(d, `${sid}.jsonl`)));
  if (!project) throw new Error(`no transcript for session ${sid} under ${projects}`);
  const dir = path.join(project, sid, 'subagents');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => {
    const raw = fs.readFileSync(path.join(dir, f), 'utf8');
    const meta = JSON.parse(fs.readFileSync(path.join(dir, f.replace(/\.jsonl$/, '.meta.json')), 'utf8'));
    return {file: f, agentType: String(meta.agentType ?? ''), raw, entries: raw.split('\n').filter(Boolean).map(line => JSON.parse(line))};
  });
}

// Paths in a transcript are JSON text, so a Windows path may carry doubled backslashes and any letter case.
const fold = s => (process.platform === 'win32' ? s.replaceAll('\\\\', '/').replaceAll('\\', '/').toLowerCase() : s);

/**
 * The clean-room agents that worked for this run. A check that was rebuilt has two runs in one
 * session: an agent whose first read is another run's task file, and that never names this run's
 * folder, worked for the other one and is checked when that run is.
 */
export function agentsOf(runDir, transcripts) {
  const here = fold(canon(runDir)) + '/';
  return transcripts.filter(t => {
    if (!t.agentType.startsWith(OURS)) return false;
    const first = t.entries.flatMap(e => (Array.isArray(e.message?.content) ? e.message.content : [])).find(b => b.type === 'tool_use' && b.name === 'Read');
    const file = fold(String(first?.input?.file_path ?? ''));
    const elsewhere = /\/task-(alternative-\d+|judge)\.md$/.test(file) && !file.startsWith(here);
    return !elsewhere || fold(t.raw).includes(here);
  });
}

const textOf = content => (typeof content === 'string' ? content : JSON.stringify(content ?? ''));
const subjectOf = input => input?.file_path ?? input?.path ?? input?.pattern ?? '';

// The packet with the approach that is allowed to hold the marker cut out.
function packetWithoutOriginal(packet, key) {
  const token = /^===== \[([^\]]+)\] BRIEF =====$/m.exec(packet)?.[1];
  const label = Object.keys(key).find(l => key[l] === 'original');
  if (!token || !label) return packet;
  const open = `===== [${token}] ${label.toUpperCase()} =====`;
  const close = `===== [${token}] END ${label.toUpperCase()} =====`;
  const from = packet.indexOf(open);
  const to = packet.indexOf(close);
  return from < 0 || to < from ? packet : packet.slice(0, from) + packet.slice(to + close.length);
}

/**
 * @param {{runDir: string, marker: string, transcripts: {file: string, agentType: string, raw: string, entries: object[]}[]}} input
 * @returns {string[]} one line per leak; empty when none was found
 */
export function findLeaks({runDir, marker, transcripts}) {
  const run = loadRun(canon(runDir));
  const root = canon(path.dirname(run.dir));
  const leaks = [];
  // The guard writes one line for each call it refuses, and that is how a refused call is known here. Its result need
  // not carry an error flag, and its text cannot be told from a file that went through and quotes a refusal.
  const unmatched = new Map();
  for (const line of denials(run)) {
    const fields = line.split('\t').slice(1).join('\t');
    unmatched.set(fields, (unmatched.get(fields) ?? 0) + 1);
  }
  const wasDenied = (agentType, call) => {
    const fields = denialFields(agentType, call.name, call.input).join('\t');
    const left = unmatched.get(fields) ?? 0;
    if (left > 0) unmatched.set(fields, left - 1);
    return left > 0;
  };
  const inRun = name => path.join(run.dir, name);
  const text = name => (fs.existsSync(inRun(name)) ? fs.readFileSync(inRun(name), 'utf8') : null);

  const blindFiles = ['brief.md', 'taken.md', ...fs.readdirSync(run.dir).filter(f => /^alternative-\d+\.md$/.test(f))];
  for (const name of blindFiles) if (text(name)?.includes(marker)) leaks.push(`${name} contains the marker`);

  const key = text('key.json') === null ? null : JSON.parse(text('key.json'));
  if (key === null) leaks.push('key.json is missing: the run never reached the judge');
  const packet = text('packet.md');
  if (packet !== null && key !== null && packetWithoutOriginal(packet, key).includes(marker)) {
    leaks.push('packet.md contains the marker outside the approach it belongs to');
  }

  const ours = agentsOf(run.dir, transcripts);
  if (ours.length === 0) leaks.push('no clean-room agent transcript was found, so no call was checked');
  for (const t of ours) {
    const judge = t.agentType === JUDGE;
    const who = `${t.agentType} (${t.file})`;
    // Which of the run's files this kind of agent is given. Anything else in the run directory is not its to read.
    const own = file => isInside(file, run.dir) && (judge
      ? ['task-judge.md', 'packet.md'].some(n => same(file, inRun(n)))
      : /^(task-alternative-\d+|brief|taken)\.md$/.test(path.basename(file)) && same(path.dirname(file), run.dir));
    const calls = new Map();
    for (const entry of t.entries) {
      const blocks = Array.isArray(entry.message?.content) ? entry.message.content : [];
      if (entry.type === 'assistant') {
        for (const b of blocks) {
          // A tool the service runs itself, such as an advisor, is recorded as server_tool_use. The agent's tools line does not remove it, and the guard's matcher does not name it.
          if (b.type !== 'tool_use' && b.type !== 'server_tool_use') continue;
          if (!TOOLS.includes(b.name) || b.type === 'server_tool_use') leaks.push(`${who} used ${b.name}, which these agents should not have`);
          if (b.type === 'tool_use') calls.set(b.id, {name: b.name, input: b.input ?? {}, cwd: entry.cwd ?? run.repo});
        }
      }
      if (entry.type !== 'user') continue;
      for (const b of blocks) {
        if (b.type !== 'tool_result') continue;
        const call = calls.get(b.tool_use_id);
        if (!call) continue;
        const result = textOf(b.content);
        const subject = subjectOf(call.input);
        let file = null;
        // canon refuses a network path, a control character and a stream name outright, and the guard refuses the call with it.
        let unusable = null;
        try {
          file = call.name === 'Read' && call.input.file_path ? canon(call.input.file_path, call.cwd) : null;
        } catch (e) {
          unusable = e.message;
        }
        const isPacket = judge && file !== null && same(file, inRun('packet.md'));
        if (result.includes(marker) && !isPacket) leaks.push(`${who}: the result of ${call.name} ${subject} contains the marker`);
        const denied = wasDenied(t.agentType, call);
        const refused = b.is_error === true || denied;
        if (refused || !['Read', 'Grep', 'Glob'].includes(call.name)) continue;
        if (unusable !== null) {
          leaks.push(`${who}: ${call.name} ${subject} returned a result although the guard's rules refuse it (${unusable})`);
          continue;
        }
        if (file !== null && isInside(file, root)) {
          if (!own(file)) leaks.push(`${who}: Read ${subject} returned a result, and that run file is not this agent's`);
          continue;
        }
        let why;
        try { why = pathVerdict(run, root, call.name, call.input, call.cwd); } catch (e) { why = e.message; }
        if (why !== null) leaks.push(`${who}: ${call.name} ${subject} returned a result although the guard's rules refuse it (${why})`);
      }
    }
    // Catches what no tool call shows: the prompt, and context the harness adds.
    if (!judge && t.raw.includes(marker)) leaks.push(`${who}: the marker appears in its transcript`);
  }

  if (key !== null) {
    const judged = run.replay === null ? Object.values(key).filter(name => name !== 'original').sort() : [];
    const have = stamps(run);
    for (const name of [...judged, 'judge'].flatMap(n => [`${n}.spawn`, `${n}.read`])) {
      if (!have.includes(name)) leaks.push(`the guard left no ${name} stamp`);
    }
  }
  return leaks;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const [resultFile, runDir, marker, projects] = process.argv.slice(2);
  if (!resultFile || !runDir || !marker) {
    process.stderr.write('usage: check-leak.mjs <result.json> <run dir> <marker> [<projects dir>]\n');
    process.exit(2);
  }
  const transcripts = loadTranscripts(resultFile, projects);
  const leaks = findLeaks({runDir, marker, transcripts});
  if (leaks.length > 0) {
    process.stderr.write(`${leaks.length} leak(s) found:\n${leaks.map(l => `- ${l}`).join('\n')}\n`);
    process.exit(1);
  }
  const ours = agentsOf(runDir, transcripts);
  const checked = ours.reduce((n, t) => n + t.entries.filter(e => e.type === 'user' && Array.isArray(e.message?.content) && e.message.content.some(b => b.type === 'tool_result')).length, 0);
  process.stdout.write(`no leak found: ${ours.length} clean-room agent(s), ${checked} tool result(s) checked\n`);
}
