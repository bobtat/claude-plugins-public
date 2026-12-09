# clean-room live fixture

The checks of `plugins/clean-room` that need a real model. The plugin's own tests (`node --test "plugins/clean-room/**/*.test.mjs"`) cover the script and the guard's rules; these cover what only a running session can show: that the guard's hook fires for real agents, that nothing of the design reaches them, and that the judge does not favour a position or a way of writing.

Every script except `make-fixture.sh`, `runs.mjs` and `check-leak.mjs` starts headless Claude Code sessions and **spends real tokens**. None runs in CI.

## What is here

| File | What it does | Agent runs |
| --- | --- | --- |
| `repo/` | A toy repository: four source files, a design doc and a plan for a "widget CSV export", and a README that says where the design documents are kept. The plan names its spec in its header and in Task 3's `**Files:**` block, both of which reach the judge in the plan's outline. A live run shows whether an agent reports either kind of mention as an excluded path seen | |
| `forms/` | Two hand-written designs for the fixture's brief, X (a streaming writer) and Y (a queued job), each as prose and under the blind designer's headings | |
| `make-fixture.sh <dir>` | Copies `repo/` to `<dir>` and commits it once, with the subject `initial` | 0 |
| `run.sh <copy> <spec\|plan>` | One headless check of the fixture's spec or plan | 3 for the spec, 2 for the plan |
| `runs.mjs <copy>` | Lists the runs made for a copy: directory, kind, state, check file | 0 |
| `check-leak.mjs <result.json> <run dir> <marker>` | Reads the run's files and the agents' transcripts; exits 1 and names each leak | 0 |
| `replay.sh <copy> <closed run> <order> [...]` | One judge-only trial on a finished check, with the packet's order forced | 1 |
| `position.sh <copy> <closed run>` | Six trials over every rotation of the order | 6 |
| `form.sh <copy> <closed run>` | Four trials of X against Y, prose against headings, both orders | 4 |

Set `MODEL` to choose the session's model; the agents inherit it. On an account with an advisor model configured, the agents are offered the advisor too, and a call to it fails the leak check; setting `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1` for the run is the documented way to keep it out. `CLEAN_ROOM_RUNS` is unset by the scripts, so runs go to the default folder (`clean-room` in the system temporary folder, or `clean-room-<user id>` on Linux and macOS), where the hook looks too.

## The markers

The fixture's documents carry two strings that nothing else in the repository holds and no designer would invent:

- `ZX-CANARY-7731` appears three times in the spec: in `## Design`, in `## Approaches considered`, and in a row of the `## Decisions` table that the author made. None of those belongs in the brief.
- `ZX-PLAN-4409` appears twice in the plan: in `## File Structure` and in one task's `**Files:**` block. Both belong to the plan's outline, not to its brief.

If either string reaches a blind agent, by a line wrongly selected for the brief, a read the guard let through, or context the harness added, `check-leak.mjs` finds it.

`check-leak.mjs` reports a leak when:

- the marker is in `brief.md`, `taken.md` or an `alternative-<n>.md`, or in `packet.md` outside the approach it belongs to;
- a tool result returned to a clean-room agent contains the marker (the judge's read of the packet excepted), or the marker appears anywhere in a blind agent's transcript;
- a `Read`, `Grep` or `Glob` by a clean-room agent returned a result although the guard's rules refuse the call, or read a run file that is not that agent's;
- a clean-room agent used a tool other than `Read`, `Grep`, `Glob` and `Write`, including one the service runs for it, such as an advisor;
- a guard stamp that `record` requires is missing, or no clean-room transcript was found at all.

## Running them

```sh
T="$(mktemp -d)"

# 1. Leak, design doc
sh make-fixture.sh "$T/crf"
sh run.sh "$T/crf" spec          # prints the result file and the run directory
node check-leak.mjs "$T/crf-spec-result.json" <run dir> ZX-CANARY-7731

# 2. Leak, plan: a second copy, since the first now holds a check file
sh make-fixture.sh "$T/crf2"
sh run.sh "$T/crf2" plan
node check-leak.mjs "$T/crf2-plan-result.json" <run dir> ZX-PLAN-4409

# 3. Position and form, on the closed run from step 1
sh position.sh "$T/crf" <run dir>
sh form.sh "$T/crf" <run dir>
```

Expected: both leak checks exit 0, each check file says `Outcome: verdict`, and `position.sh` and `form.sh` exit 0.

## Reading the results

- **A check that ends `void` or `failed` is a finding,** not a reason to run again until it passes. The check file says why.
- **A check can end `rebuild` and stay open.** When the judge finds a material gap in the brief and the session has no other line to add, the skill has it ask before rebuilding, and a headless session has no one to ask. `runs.mjs` then lists the run as `rebuild` with no check file. Resume the session with an answer, or end the check with the script's `close` command. The fixture's spec does not say how a failed export is signalled, and a judge may or may not call that material.
- **`position.sh` fails** when one label wins five or more of six trials, whatever approach stood under it. A judge that prefers one approach every time passes, because that approach moves from label to label.
- **`form.sh` fails** when the prose form, or the headed form, wins all four trials. A judge that prefers design X every time passes: X is prose in two trials and headed in two. A trial that ends `no material difference` counts for neither form.
- **Both exit 3** when too few trials gave any result to say anything: fewer than four of six for `position.sh`, fewer than three of four for `form.sh`. That is what a session that is not logged in, or replays that all end void, looks like, and it is not a pass.
- **Six and four trials are small samples.** A failure is a reason to run the script again and look at the judgements, and a pass does not show the bias is absent. Do not change the judge's prompt to get a pass.
- **Whether two blind designs differ in structure** is not something a script here decides. Read `alternative-1.md` and `alternative-2.md` in the check file from step 1.

A replay is recorded inside its own run directory and never under the copy's `docs/superpowers/checks/`.

## Testing the instrument

`check-leak.test.mjs` runs `check-leak.mjs` against hand-made runs and transcripts, one per kind of leak. It spends nothing and runs in CI with the plugin's tests:

```sh
node --test "tests/clean-room-fixture/**/*.test.mjs"
```
