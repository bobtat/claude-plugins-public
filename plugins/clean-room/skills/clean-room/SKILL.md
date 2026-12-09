---
name: clean-room
description: Use when checking a superpowers design doc or implementation plan against independently designed alternatives — fresh agents design from the requirements alone, then a fresh judge compares their work with the document. Called by /clean-room:check; also when the person asks for an independent check, a second opinion or blind alternatives for a file under docs/superpowers/specs or docs/superpowers/plans.
---

# Clean-room check

## What this is for

A design written in a long session is shaped by everything that session saw, so the alternatives it lists are rarely independent of the one it chose. This check gives the requirements, and nothing else from the document, to fresh agents who design their own answer, then has a fresh judge compare all the answers without being told which is which. The result is evidence for the person to decide with: "the original stands" is an ordinary result, and so is "no material difference".

You are the session that wrote or holds the document, which makes you the one party that cannot be neutral. So a script moves every piece of text, writes every prompt, picks the order the judge sees, and decides the outcome. Your part is to choose line numbers, run commands, and report.

## Hard rules

1. **Never write, paste or summarise** brief, alternative, packet, judgement or record text yourself. Text moves only through the script.
2. **Spawn only the agent `next` names, with the prompt it prints, unchanged,** one at a time, and in the foreground where the Agent tool gives the choice. No added sentence, no context, no model or other option, no second agent. The plugin's guard refuses anything else, and a refused spawn is not something to work around.
3. **Never message or resume** one of this check's agents. If one returns without having written its file, that is a failure to record, not something to repair.
4. **Never edit the spec, the plan or the check file.** The author's note goes through `note`.
5. **Never decide the outcome.** `record` does, from the run's files. Do not predict it, soften it or re-run a check because you disagree with it.
6. **Change nothing after reporting** until the person decides. A verdict for an alternative is not an instruction to adopt it.
7. Do not read files in the run directory. Everything you need comes back from the commands or is in the check file once it is written.

## The script

Run every command as `node "<this skill's base directory>/scripts/cleanroom.mjs" <command>`, from a session whose working directory is inside the repo of the file being checked. Quote every path. A refusal exits with code 2 and one line on stderr that starts `clean-room: `.

| Command | What it does | Prints |
| --- | --- | --- |
| `init [<target>] [--alternatives <1-4>]` | Opens a check on a spec or plan; with no target, the newest file in `docs/superpowers/specs` or `plans` | `{run, target, kind, alternatives, excluded, specLine}` |
| `init <target> --rebuild <run>` | Opens the second run of a check whose first run was marked for rebuild | the same |
| `list <file>` | A map of the file | `line<TAB>level<TAB>heading` per heading, then `lines<TAB>N` |
| `extract <run> --brief <file> <ranges> [--brief ...] [--original <file> <ranges> ...] [--reference <file> ...]` | Copies the chosen lines, byte for byte, into the run | nothing |
| `outline <run> <plan>` | Plan checks only: writes the plan's outline as the original | `{hasTasks}` |
| `next <run>` | Prepares the next agent's task | `{agent, prompt}` or `{"done": true}` |
| `record <run>` | Decides the outcome and writes the check file | `{outcome, reason, checkFile, verdict, problems}` |
| `record <run> --failed` | Records a run whose agent left no usable output, as `failed`, or wrote with no guard stamp, as `void` | the same |
| `record <run> --unplaceable <ranges>` | Records that nothing in the target states what is wanted | the same |
| `note <run> --considered` or `--corrections` | Appends the text on stdin to the author's note in the check file | nothing |
| `close <run>` | Ends an open check without a verdict | `{closed, checkFile}` |

Ranges are 1-based and inclusive: `3-5`, `3-5,9,14-20`, or `all`.

| Outcome | Meaning |
| --- | --- |
| `verdict` | The judge compared the approaches; `reason` is `the original`, `alternative <n>`, `no material difference` or `combine` |
| `rebuild` | The judge found a material problem with the brief; no check file yet, one second run is allowed |
| `brief-insufficient` | The brief could not carry the check: nothing placeable, or a material problem remained after the rebuild |
| `void` | Isolation could not be shown: a guard stamp is missing, or an agent reported seeing an excluded path |
| `failed` | An agent left no output, or output without its required sections |
| `abandoned` | The check was closed by command after a judge had written, in this run or in the run before a rebuild; the check file keeps what was written |

## Step 1: Start

Run `init` with the arguments you were given. If it refuses, relay the line verbatim and stop. When the refusal is that a check is already open for this repo, ask the person whether to `close` the run it names; do not close it unasked.

If the design in the target has already been built in this working tree, say so and ask whether to go on: the code will show a blind designer the answer, and the excluded paths cannot prevent that.

Keep `run`, `target`, `kind` and `specLine` from the output. Go on to the Step 2 section for that `kind`.

## Step 2: Select, for a design doc

Run `list` on the target, then read the target with `Read` so you have line numbers. Place every line by this table.

| Kind of text | Goes to |
| --- | --- |
| What is wanted and why: goals, non-goals, anti-goals, success criteria, scope | brief |
| A choice **the person** made, even when it names a mechanism ("Chosen by the user: full raw rows") | brief |
| Facts: measurements, probe results, how the existing system behaves, names of existing code | brief |
| A choice the author made, and anything that follows from it | original |
| A heading that names a component or mechanism the author chose | original, or neither |
| The approaches the author considered and why they were rejected | neither |
| Status lines, housekeeping | neither |

- A choice the person made goes to the brief. A choice you or an earlier session made goes to the original, however settled it feels.
- A heading that names a chosen component stays out of the brief. The script adds no headings, so a heading reaches the brief only when you select its line; select the lines under it without it when the heading gives the design away.
- When a line cannot be placed, it stays out of the brief. A requirement lost that way is something the judge can detect; a design leaked into the brief cannot be recovered within the run.
- No line may go to both sides, and a range may not start or end inside a fenced code block. Rows of a table may be selected without its header; the script adds the header.

Then run `extract <run> --brief <target> <ranges> --original <target> <ranges>`. If it refuses, fix the ranges and run it again.

If nothing in the target states what is wanted, run `record <run> --unplaceable <ranges>` with the ranges you could not place, tell the person what the check file says, and stop. No agents run.

## Step 2: Select, for a plan

The brief is the requirements the plan was written from. Read `specLine`, the plan's `**Spec:**` line:

1. **It names one file and nothing else:** that file, whole: `--brief <spec> all`.
2. **It names sections, several files, or adds prose:** the ranges it points at, across all the files it names; run `list` on each to find them.
3. **It is null, or a file it names does not exist:** ask the person which file holds the requirements. Do not search for a spec.

From the plan itself, add only sections that record decisions the person made during planning ("Owner decisions", "Rulings on spec gaps"): `--brief <plan> <ranges>`. A file the line names that is not Markdown (a mockup, data) is passed with `--reference <file>`.

Run `extract` with those `--brief` and `--reference` arguments and no `--original`, then `outline <run> <target>`. The outline leaves out the plan lines you gave to the brief by itself.

## Step 3: The agents

1. Run `next <run>`.
2. If it prints `{"done": true}`, the agents are finished: leave this list and go to Step 4: Record.
3. Otherwise spawn one agent: the Agent tool with `subagent_type` set to the printed `agent` and `prompt` set to the printed `prompt` and nothing else. Give a short `description` if the tool requires one. Set no model, isolation or other option, and do not ask for the background.
4. Wait until that agent has returned, before any other command. In some sessions the Agent tool launches every agent in the background and answers at once that the agent was launched or is still running; that answer is not the agent's return. Wait for the notice that it has finished, and run no command on this check until then. What the agent says when it returns does not matter; `next` looks at the files.
5. Go back to item 1 of this list.

If `next` refuses because a file `is not written yet`, the agent you spawned either is still running or returned without writing. If it has not returned, wait for it and run `next` again. Never run `record <run> --failed` for an agent that has not returned: that would close the check as failed under an agent that is still working. If it has returned and `next` says its agent `has not read its task`, the Agent call ended before the agent started, because it was declined, interrupted or failed: spawn that agent once more, with the type and the prompt `next` repeats. The guard refuses a second spawn for half a minute after the first and says how long is left; wait that long and spawn again. If it has returned and `next` does not say that, run `record <run> --failed` and go to Step 6: Report.

If `next` refuses with any other message ending `run record --failed`, run `record <run> --failed` and go to Step 6: Report. If the guard refuses a spawn, run `next` again and spawn exactly what it prints; if it is refused again, tell the person the guard's reason and stop. If `next` refuses because the guard `has seen none` of a spawn, the hook is not seeing the Agent tool: run `close <run>`, tell the person what `next` said, and stop.

## Step 4: Record

Run `record <run>` and read `outcome`.

- `rebuild`: read the `problems` that `record` printed, and look again at the lines you left out. A need the brief never stated may be in one of them; a prescribed mechanism may be a line that belongs to the original.
  - If a different choice of lines would answer a problem, run `init <target> --rebuild <run>`, choose the ranges again with the problems in mind, and repeat the sections Step 2 to Step 4 once with the new run. The script allows one rebuild.
  - If no line you left out would answer any of them, ask the person before spending the rebuild, and give them the problems as printed. Offer two choices: rebuild with the same lines, which will probably end `brief-insufficient`, or `close <run>` so that they can settle the gap in the document and check it afresh. Do not add a requirement to the brief yourself: the brief holds lines of the document and nothing else.
- Every other outcome is final. Do not start another check to get a different one.

## Step 5: The author's note

Only for outcome `verdict`. Read the check file, then add what only you can know, as facts with evidence:

- `note <run> --considered`: for each alternative, whether it matches an approach the spec says was considered, and if so the reason the spec gives for rejecting it. If it was not considered, say that.
- `note <run> --corrections`: each claim in an alternative or in the judgement that the code or the conversation contradicts, with its evidence (a file and line, or what the person said). Skip this when there is none.

Pass the text on stdin, for example with a quoted heredoc. No headings, and no argument for either side: the note says what is true, not what should be chosen.

## Step 6: Report

Tell the person, in plain terms:

- the outcome and the script's `reason`: "the judge preferred alternative 1", "the original stands", "no material difference", or that there is no verdict and why;
- for a verdict, at most five material differences from the check file, and for each alternative whether the spec had already considered it;
- the path to the check file;
- the question: keep the original, adopt an alternative, or combine?

Then stop. A change to the spec or plan goes back through superpowers' own approval, and only after the person answers.

## Limits

- The blind agents still receive the session's memory index and git status; the check cannot remove them.
- Blinding of the judge is best effort: an approach can give away where it came from by its style or its level of detail.
- A design that has already been built cannot be hidden: the code shows it.
- One check is open per repo at a time.
- Where the Agent tool always launches agents in the background, the guard cannot require the foreground; waiting for each agent, as Step 3 says, is what keeps the sequence.
