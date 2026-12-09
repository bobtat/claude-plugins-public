# clean-room

A Claude Code plugin that checks a [superpowers](https://github.com/obra/superpowers) design doc or implementation plan against alternatives that were designed without seeing it.

## What It Does

A design written in a long session is shaped by everything that session read and decided along the way. Asking the same session for alternatives afterwards is a poor tool: it produces variations on the design it already holds, and it compares them as the party that wrote one of them. Asking a second time gives the same result with more words.

This plugin takes the other route. One command:

1. copies the **requirements** out of the document, by line range and byte for byte, into a brief;
2. gives that brief, and the codebase, to fresh agents who have never seen the document and are prevented from reading it, and has each design its own answer;
3. gives the brief, the document's own approach and the blind alternatives to a fresh judge, under shuffled labels, with no word about which is which;
4. writes everything to a check file beside the document and reports the verdict.

For a design doc there are two blind designers by default. The second is shown the first one's one-paragraph approach, described as something someone else is already developing, and is asked for an approach that differs in structure. That is the lever that moves a second agent off the answer the first one found. For a plan there is one blind planner by default.

"The original stands" and "no material difference" are ordinary results. The check is evidence for a decision; it changes nothing by itself.

## The Command

```
/clean-room:check                          the most recently modified spec or plan
/clean-room:check <path>                   that file
/clean-room:check <path> --alternatives N  1 to 4 blind alternatives
```

The kind comes from the folder: a file in a folder named `specs` is a design doc, and one in a folder named `plans` is a plan.

It refuses, with a one-line reason, when the file does not exist, when it is not in a folder named `specs` or `plans`, when the session's working directory is not inside the file's repository, and when a check is already open for that repository.

## What a Check Costs

| Document | Agent runs |
| --- | --- |
| Design doc | three: two blind designers and the judge |
| Plan | two: one blind planner and the judge |

The count doubles when the judge finds a material problem with the brief and the check is rebuilt once. With `--alternatives 4` and a rebuild, a check is ten agent runs at most, not counting an agent that is spawned a second time because its first spawn never started. Every agent runs on the session's model.

## The Outcomes

The script decides the outcome from the files of the run. The session that runs the check supplies no outcome and no reason.

| Outcome | When |
| --- | --- |
| `verdict` | The judge compared the approaches. The verdict is the original, one of the alternatives, `no material difference`, or `combine`. |
| `rebuild` | The judge found a material problem with the brief: a need an approach addresses that the brief never states, or a mechanism the brief prescribes. The brief is selected again and the check runs once more. |
| `brief-insufficient` | Nothing in the document states what is wanted, or a material problem remained after the rebuild. |
| `void` | Isolation could not be shown: the guard left no stamp for an agent, or an agent reported seeing an excluded path. |
| `failed` | An agent wrote nothing, or wrote output without its required sections. |
| `abandoned` | The check was closed by command after a judge had written, in this run or in the run before a rebuild. The record keeps the closed run's judgement, when it has one, under a heading that says it was not recorded as a verdict; for a rebuilt check it also keeps the first run's line ranges, brief problems and alternatives. |

## The Record

`docs/superpowers/checks/<document name>-check.md`, beside the `specs` and `plans` folders. An existing check file is never overwritten; a second check of the same document writes `-check-2.md`.

The record is meant to be committed, and the agents name files by full path. In the record a path under the repository is written relative to the repository, the run directory as `<run>` and the home folder as `~`, so the name of your user folder is not in it. Other identifying text an agent copies from the code is not removed; read the record before you commit it.

It holds the date, the target and the outcome with the script's reason; the line ranges that went to the brief and to the original; each alternative in full; the table of which label stood for which approach; the judgement, with the labels replaced by "the original" and "alternative 1"; the guard's denial log; for a rebuilt check, the first run's ranges, alternatives and brief problems without its verdict; and an author's note, where the session records which alternatives the document had already considered and any claim the code contradicts. The spec and the plan are never edited.

## Isolation

Three agents do the work: `blind-designer`, `blind-planner` and `judge`. A `PreToolUse` hook, the guard, holds them to this:

| Call | Allowed |
| --- | --- |
| Spawning one of them | Only with the one-line prompt exactly as the script printed it, with no model or other option set, for the task that is next, once, and not in the background. A second spawn is let through only when the first never read its task, half a minute or more after it: an Agent call that was declined or interrupted started no agent |
| `Read` | Its task file and brief (or packet), the first approach's summary for a later designer, any reference file the check names, and the repository outside the excluded paths |
| `Grep` | A directory that contains no excluded path. The guard looks under the directory when the call is made, so a folder made after the check began, or one under `node_modules`, counts as well |
| `Glob` | A folder of the repository that holds nothing excluded. A listing that starts above an excluded path is refused, because it would show the names of the files there; the task file names the folders an agent may list |
| `Write` | Its one output file, once |
| Any other tool | The three agents are defined with these four tools only, and the first live run confirmed that Claude Code offered them no other tool of its own. A tool the service adds, such as an advisor, is the exception: see the limits |

The excluded paths are the document's whole superpowers folder (specs, plans, checks and whatever else is there), every other `docs/superpowers` folder in the repository, every `.git`, `.claude` and `.superpowers` folder (the last is where superpowers keeps brainstorm screens, task briefs and review diffs), any other file the brief or the original was taken from, and everything outside the repository. The prompt is one line naming a task file, and the task file holds paths only, so the session has no place to add a hint.

The guard writes a stamp when it lets a spawn through and when the agent reads its task file. A check with no guard stamps is recorded `void`: if the hook did not run, the record says so instead of presenting a verdict. `next` stops at the first alternative written without its stamps, so a check that is already void spawns no further agent.

Every other agent and session passes straight through the guard. The hook still starts for each `Read`, `Grep`, `Glob`, `Write` and `Agent` call in a session where the plugin is installed, and exits at once when the call is not one of this plugin's.

## Limits

- **The memory index and git status reach the blind agents.** Claude Code gives every subagent the project's memory index and a git status with recent commit subjects. A memory entry or a commit subject that describes the design reaches them, and so does the path of an uncommitted spec or plan in that status; the plugin cannot remove them. What the memory index and git status show is not a reason to void a check: the agents report only what their own calls returned.
- **They keep `CLAUDE.md`,** on purpose: a design that ignores the project's rules is not a fair alternative.
- **The judge does not compare the tests of a plan.** A plan reaches the judge as an outline: its file list and each task's files and interfaces, without the steps, which is where a plan describes its tests. The judge is told to take a test the outline names as present. A real gap in the plan's tests is not something this check finds.
- **Blinding of the judge is best effort.** Labels are shuffled and the sections that would identify a blind agent are removed, but an approach can give away where it came from by its style or its level of detail.
- **Listing is narrower than reading.** An agent cannot list or search from a folder that contains an excluded path, since even a file name from there would count as seen. It starts from the folders and files its task file names. Where excluded folders sit beside most of the code, a `.claude` folder in every package for instance, that list is long and exploring takes more calls. Folders are named up to two hundred, the shallowest first, and files beside them up to sixty; the rest can still be read by path, and searched where the guard allows it. A folder is named only when the guard would let a search start there, so a folder with an excluded one somewhere under its `node_modules`, or with more than 5,000 folders under it, is left out and the folders inside it are named instead. `node_modules` itself is never named.
- **An advisor is not removed.** On an account with an advisor model configured, Claude Code offers every agent an `advisor` tool that the service runs. The agents' tool list does not remove it and the guard does not see it. The agents are told not to call it. If one does, the plugin cannot stop it, and its replies are stored encrypted, so what the second model was sent and what it said cannot be inspected. The fixture's leak checker reports the call. Claude Code's documentation gives no way to withhold the advisor from one kind of agent, and two ways to switch it off for a whole session: start Claude Code with `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1` set, or type `/advisor off` before the check. Neither has been tried with this plugin.
- **The exclusions are by path.** A copy of the document kept elsewhere in the repository, outside a `docs/superpowers` folder, is not excluded. Neither is a code comment that describes the design.
- **A design already built cannot be hidden.** If the code implements the document, the code shows the blind agents the answer. The skill asks before going on.
- **The guard holds the three agents, not the session that runs the check.** That session has a shell. The script keeps text out of its hands and decides the outcome, but a session set on defeating the check could. It can also send a message to an agent it spawned: the skill forbids that, and the guard refuses every call a resumed agent makes once its file is written, but the message itself cannot be stopped. The guard knows one agent from another by the agent id the session sends with each call, and ties a task to the first agent that reads it. A session that sends no id is held by agent type alone, and there an earlier designer resumed during a later designer's turn would be taken for the later one. Whether a given version of Claude Code sends the id has been read from its documentation, not observed in a live check.
- **The guard cannot require the foreground everywhere.** It refuses a spawn that asks for the background. In a session whose Agent tool launches every agent in the background without being asked, there is nothing to refuse: the skill then waits for each agent before going on. If the check is recorded as `failed` while an agent is still working, that agent's write is refused afterwards.
- **Superpowers documents only:** a file in a folder named `specs` or `plans`, and not one at the top of the repository, where excluding its parent folder would exclude all the code.
- **There is one check open per repo at a time.** A check that a crashed session left open is ended with the script's `close` command; the refusal names it.
- **No automatic trigger yet.** The check runs when you type the command.

## Requirements

- Node.js 22 or later, on the `PATH` as `node`. The script and the guard use built-in modules only.
- Claude Code 2.1.63 or later, tested on 2.1.340. The guard knows a spawn by the tool name `Agent`, which earlier versions call `Task`, and it tells a blind agent's calls from the session's by the `agent_type` and `agent_id` fields of the hook input. Where the hook does not see a spawn, `next` refuses after printing the same one five times, so the check stops instead of spending an agent run on every round.
- The superpowers plugin's document layout: `docs/superpowers/specs` and `docs/superpowers/plans`, or folders of those names elsewhere in the repository.

Run directories are kept under the system temporary folder, in `clean-room` on Windows and `clean-room-<user id>` on Linux and macOS, where the folder is created for that user alone. They hold the brief and the original of each check and are not removed automatically. Set `CLEAN_ROOM_RUNS` to keep them elsewhere; the value must be the same for the session and for the hook.

## Development

```
node --test "plugins/clean-room/**/*.test.mjs"
```

`tests/clean-room-fixture/` in this repository holds the live checks, which spend tokens and are run by hand.
