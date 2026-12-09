---
description: Check a superpowers design doc or plan against alternatives designed blind from its requirements
argument-hint: [path to spec or plan] [--alternatives N]
allowed-tools: Agent, Bash(node:*), Read, Skill
---

## Task

Run a clean-room check on a superpowers design doc or implementation plan: fresh agents design from its requirements alone, and a fresh judge compares their work with the document.

**Load the `clean-room:clean-room` skill now and follow it,** with these arguments: `$ARGUMENTS`

With no arguments, the check takes the most recently modified file in `docs/superpowers/specs/` or `docs/superpowers/plans/`.

## Rules that hold throughout

The skill states these in full. They are repeated here because the check is worth nothing if one is broken.

- Never write, paste or summarise brief, alternative, packet, judgement or record text yourself. The script moves all text.
- Spawn only the agent that `next` names, with the prompt it prints, unchanged, in the foreground.
- Never message or resume one of the check's agents.
- Never edit the spec, the plan or the check file. The author's note goes through the script's `note` command.
- Never decide the outcome. The script's `record` command does.
- After reporting, change nothing until the person decides.
