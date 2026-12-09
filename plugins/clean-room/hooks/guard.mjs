#!/usr/bin/env node
// PreToolUse hook. Holds this plugin's three agents to their own files and checks each spawn of them.
// Every other agent and session passes straight through.

const OURS = 'clean-room:';

let raw = '';
// Without this each chunk is decoded by itself, and a letter of two bytes that falls across two chunks is lost.
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) raw += chunk;

let input = null;
try {
  input = JSON.parse(raw);
} catch {
  // Nothing says whose call this is, and denying everyone's would break the session.
  // The script covers this case: a check with no guard stamps is recorded void.
}

const spawned = input?.tool_name === 'Agent' ? String(input.tool_input?.subagent_type ?? '') : '';
if (input !== null && (String(input.agent_type ?? '').startsWith(OURS) || spawned.startsWith(OURS))) {
  let result;
  try {
    // Imported here, not at the top: a failure to load must become a denial, since a hook that crashes blocks nothing.
    const {decide, settle} = await import('./decide.mjs');
    const lib = await import('../skills/clean-room/scripts/run.mjs');
    input.cwd ||= process.cwd();
    const root = lib.runsRoot();
    const run = lib.openRunFor(input.cwd, root);
    result = settle(decide(input, run, root), run, lib.stamp, lib.own);
    if (result.action === 'deny' && run !== null) {
      lib.logDenial(run, [new Date().toISOString(), ...lib.denialFields(input.agent_type, input.tool_name, input.tool_input)].join('\t'));
    }
  } catch (e) {
    result = {action: 'deny', reason: `guard failed: ${e.message}`};
  }
  if (result.action !== 'pass') {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: result.action,
        permissionDecisionReason: result.action === 'deny' ? `clean-room guard: ${result.reason}` : 'clean-room guard: a file of this check',
      },
    }));
  }
}
