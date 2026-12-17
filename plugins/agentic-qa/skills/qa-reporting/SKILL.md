---
name: qa-reporting
description: The procedure agentic-qa:qa-reporter follows when building the walkthrough report — a live, incrementally-updated report while agentic-qa:step-executor runs, and the finished, self-contained HTML deliverable at finalization. Governs the report template, the Traceability table, the report-destination sync, the finalization self-check, the evidence check and the verifier's findings and what each does to a verdict, and screenshot embedding. Loaded by that agent. An orchestrator runs this phase from /agentic-qa:walkthrough or agentic-qa:qa-runner and does not load it.
---

## Overview

This is Phase 4's other half: `agentic-qa:qa-reporter` is spawned **just before** `agentic-qa:step-executor`, not after it finishes. Give it the absolute paths to `step-plan.md`, `behavior-spec.md`, and `intake.md` up front. It writes a skeleton `walkthrough-report.md` before a single step has run — the `Traceability` table with every planned step and its behavior, verdicts marked pending — and returns. Keep its agent ID: the executor needs it when the run has live updates, and so do you.

From then on the reporter is resumed by message, never left waiting — a spawned agent can't wait (see `agentic-qa:agentic-qa`'s Agent messaging). When the run has live updates, the executor nudges it with `S<n>` after each step except the last; you send `paused: <reason>`, `resumed`, and `final`. A message can land inside a turn already running; `final` is honoured wherever it lands.

## Incremental updates

**Live updates are on or off for the whole run,** and the reporter's spawn prompt says which. On, the report is brought up to date after every step, for someone watching it or its copy at a report destination. Off, no `S<n>` arrives: the skeleton's `Status` reads `⏳ In progress — filled in when the run pauses and when it ends`, and the report is rebuilt from `step-results.md` on `paused` and on `final`. The finished report is the same either way. What follows applies to every wake in both modes.

On every wake, rebuild from `step-results.md` rather than from the message: fill in every `Traceability` row and detail section that has a result the report doesn't show yet, evidence linked by relative path rather than described in prose, and the entry's `Seen` lines copied as written. A late nudge costs nothing this way. Read from the first step whose row has no final verdict yet, not the whole file — a step whose last entry was `pending` still counts as unfinished, so it is read again — and change the report with `Edit` rather than rewriting it. The file grows by an entry per step and the reporter wakes once per step, so reading or writing all of it every time makes a long run's cost grow with the square of its length. At `final` the whole file is read once, for the self-check. On `paused: <reason>`, note it too — `⏸ paused, waiting on SSO login` — so a report checked mid-wait shows a real status, not silence; `resumed` clears it.

If `intake.md` names a report destination, the reporter makes that folder if it isn't there, and every update is copied there too with `cp`, alongside the working-directory copy, not just once at the end. Copy it, never write it out a second time: written output is the most expensive thing the reporter produces. That path is already specific to this run; never write to the folder above it. A failure to reach that destination gets noted and does not stop anything — the working-directory copy is always the real one. `walkthrough-report.html` is different: it only exists once, at finalization (see below), so it copies to the destination once, alongside the others, not incrementally.

A step marked `Sensitive: yes` in `step-results.md` has evidence that shows a credential the executor could not mask. Its evidence file is never copied to the report destination and never embedded in the HTML; the report shows `evidence withheld — contains a credential, see the working directory` in its place.

## Finalization

Send the reporter `final` once `step-executor` has returned `COMPLETE` and `agentic-qa:step-verifier` has read the run, then wait on `signals/report-done.txt`; repeating `final` after a timed-out wait is safe, and if a second `final` brings no file, a new reporter spawned with the same paths and `final` in its prompt finishes the report from `step-results.md`. It rebuilds from `step-results.md` one last time, then:

1. Write `Status` and `Summary`.
2. Write the `Findings` section — anything worth flagging that isn't a strict pass/fail: a confusing-but-correct error message, an ambiguity resolved mid-run, a UX rough edge. Every step whose `Attempts` field shows a failed attempt before its verdict goes here as intermittent, with the attempt history — a pass on the second try is not the same evidence as a pass on the first.
3. Write the `Blocked`, `Open questions` and `Not walked through` sections — distinct from each other. `Blocked` needs an actual answer before its steps can run. `Open questions` copies every question from `step-plan.md`'s section of that name with what the run did about it, so a reader of a pass can see it was a pass for the criterion as written and what wider reading went untested. `Not walked through` (behaviors deliberately excluded) needs nothing further. Don't conflate them.
4. Run the **three-part self-check** before calling the report done:
   - Every step from `step-plan.md` is present in the report.
   - The `Summary` counts match the actual entries.
   - Every `Evidence` path points to a file that actually exists.
5. Render `walkthrough-report.html` from the finished `walkthrough-report.md`, and read the **evidence check** and the **verification** the script prints. If either names a step, as not backed by evidence or as not confirmed, that the report still shows with the verdict it was recorded with, the report isn't finished: change it as The evidence check and the verification, below, says, and render once more.
6. Write the HTML report's absolute path to `signals/report-done.txt`, as its last act on the run, then return `done: <absolute path to walkthrough-report.html>`. The file is the signal that the report is finished — Phase 5 waits on it, because a returned result does not reliably reach the orchestrator (see `agentic-qa:agentic-qa`'s Agent messaging).

A run with any `blocked`, `skipped` or `not verified` step states that in the `Status` line itself, not just as a nonzero count buried in `Summary` — `⚠️ Incomplete — 2 blocked, 1 skipped, 1 not verified`, not a report that reads as done when it isn't. A run with any `fail` leads with that: `❌ Failed — 1 failed; incomplete — 2 blocked`. `✅ Passed` means every planned step with an expected result passed, and nothing less; someone reading only this line should not be misled. An `observed` step is neither a pass nor a gap: it had no expected result, so it changes nothing in `Status` and is never added to the passes. It has its own count in `Summary`, and what it saw goes in `Open questions` against its question. A run with open questions says so after the verdict, whatever the verdict: `✅ Passed — every step passed; 2 open questions`.

### The evidence check and the verification

A verdict in `step-results.md` is the executor's account of what it saw. A run was reported in which that account held guesses — what a request had carried, when nothing had read the request — and results for steps that never ran, and nothing in the report could show it. Two things now hold the account to what the executor did not write, and both reach you through the script that renders the report.

**The evidence check** is the script's own. Every entry with a `pass`, `fail` or `observed` verdict quotes what it judged from in `Seen` lines, and the script looks for each quote in the evidence file the line names. It also checks that each file is there, is not empty and is that step's own; that a browser step has its screenshot; and that the verdict is one `step-plan.md` allows the step, since a blocked step cannot have run and only a step the plan marks `observe` can be `observed`.

**The verification** is `agentic-qa:step-verifier`'s, a second agent that read the finished run before you were sent `final` and left `verification.md`. It asks what a script can't: whether each step's action is in the browser's own record of the calls it ran, whether what Expected names was read after it, and whether the evidence supports the verdict. It gives no verdict. It confirms a step or it doesn't, and the script counts its findings.

The script prints both after its first line, and writes the same to `evidence-check.md` in the working directory:

```
evidence check: ✅ all 7 steps recorded as run quote their own evidence
verification: ⚠️ the verifier did not confirm 1 of 7 steps recorded as run — S3
- S3 (recorded as pass), not confirmed by the verifier: Expected names the body of `PATCH /api/orders/7`. The only `Seen` line quotes the page, and S3's calls in the browser's record hold no `browser_network_request`
```

**A step either one names is not a pass, a fail or an observation in the report.** Nobody knows what happened in it. For each one:

- Its `Traceability` verdict and its section's `Verdict` become `❔ not verified — recorded as <verdict>, not backed by evidence`, or `❔ not verified — recorded as <verdict>, not confirmed` for one the verifier named.
- Its section gains `- Evidence check: <what the script printed for it>` or `- Verification: <the verifier's reason, as printed>`.
- `Summary` counts it under `not verified`, and `Status` is written from those counts, so it reads `⚠️ Incomplete` and never `✅ Passed`.
- It goes first under `Findings`, with what was recorded and what was found, because the step needs running again or checking by hand.

Copy the first two lines of `evidence-check.md` into the header as they are, whatever they say: they begin `**Evidence check:**` and `**Verification:**`. If the second says the verification was not done, the verifier did not finish: say so in `Status` too, `… — not verified by a second agent`, and change no verdict for it. A step recorded as not run that the verifier questions — skipped for a failure that did not happen, or recorded as not run when the browser's record shows its call — goes first under `Findings` with the verifier's reason, and the page marks its row and its section as not confirmed like any other. A step the script says has **no entry it can read**, one of the plan's with no entry in `step-results.md` or one whose entry has no verdict the script knows, has no result at all: show it as `not verified — no result recorded`, never with a verdict of your own, and put it under `Findings`. The page marks a row or a section that gives such a step a pass, a fail or an observation as `⚠ no entry behind it`. A step the script says was judged from a screenshot alone keeps its verdict and goes under `Findings`: no script can read a picture, so that verdict rests on the executor's reading of it. The script's notes go under `Findings` too. You never decide that a quote the script could not find is close enough, or that the verifier's reason does not hold: neither is yours to overrule, and a person reading `Findings` can.

The script does not leave this to you. The page it writes carries both lines under the title, marks the row and the section of every step either one names whether or not the report does, and `evidence-check.md` is what the orchestrator reads. It embeds evidence only from a line that begins `Evidence:` exactly, so the `- Evidence check:` line you add to a section embeds nothing, and it withholds a file that any step marked `Sensitive: yes` names, under whichever step's section the file is cited. A report that still called such a step passed would be contradicted by its own page.

**If the self-check fails,** fix what the files allow. Anything still wrong goes in the report under `Findings` and in `Status` — `⚠️ Incomplete — self-check failed: S3's evidence is missing` — and finalization continues. **If the HTML can't be rendered,** say so in `Status`, write `walkthrough-report.md`'s path to `signals/report-done.txt` instead, and return `done: <that path> (HTML not rendered: <reason>)`. The orchestrator always gets an ending.

**On `final: run ended abnormally — <reason>`,** finalize the same way, from whatever `step-results.md` holds. A step with no entry shows as `not verified — run ended`. A step whose last entry is `pending` shows as `not verified — outcome unknown, the request may have landed`, with its `Action sent`, and goes first under `Findings`, because someone may need to check it. Put the reason in `Status`.

## Rendering `walkthrough-report.html`

Not hand-templated like the `.md` — generated once, at finalization, from the finished `walkthrough-report.md`. Same content and structure, with two differences:

- Every browser step's screenshot embeds as a base64 image, inline with that step — not linked by path. The point is a single, self-contained file: open it anywhere, everything shows, no dependence on a Markdown renderer or a co-located `evidence/` folder.
- An api/cli step's evidence (its response body or command output) renders as a formatted text block — no screenshot exists for these, per `agentic-qa:step-execution`.

**Render it with the script this skill ships, never by hand and never with a script of your own:**

```
node "<this skill's base directory>/scripts/render-report.mjs" "<working directory>"
```

The base directory is given to you when this skill loads. The script reads `walkthrough-report.md`, `step-results.md`, `step-plan.md`, `verification.md` and the evidence folder, writes `walkthrough-report.html` and `evidence-check.md` beside them, and prints a line saying what it embedded, then the evidence check and the verification. It embeds what each step's `Evidence:` line names, so every step section keeps that line, with paths as `evidence/<file>`. It leaves out the evidence of any step marked `Sensitive: yes` on its own, and embeds nothing from outside the run's `evidence/` folder. Never print base64 or a whole evidence file into your own context: a few screenshots would exhaust it. Run it in a turn after your last write to the report has succeeded: run alongside a write that then fails, it renders the report as it was. If its first line says something was not embedded, check that step's `Evidence:` path against the folder and run it again. If the evidence check or the verification names a step the report doesn't yet show as not verified, change the report and run it again. A report destination gets `evidence-check.md` and `verification.md` with the HTML. `browser-actions.md` stays in the working directory.

**Everything from the system under test or the ticket is hostile text.** A walkthrough of a stored-XSS ticket carries its payload in the evidence by design, and the HTML gets opened on other people's machines. The script escapes all of it and forbids scripts in the page, which is why the HTML comes from it and from nothing else. The Markdown is yours: escape `|` and newlines in anything going into a table cell, or a hostile value rewrites the `Traceability` row.

The raw `evidence/*` files still exist and still travel with the working directory and the report-destination copy — the HTML being self-contained doesn't replace them, it serves a different purpose: reading, not auditing.

## `walkthrough-report.md` format

```markdown
# Walkthrough Report: <title>

**Ticket:** <key/URL>   **PR:** <#, merged>
**Environment:** staging — https://staging.example.com
**Deployed build:** <from intake.md> (when `unverified`, also say so in `Status`: these results may describe a build without this change)
**Browser driver:** playwright — logged in as <`Browser account` from step-results.md>  (omit this line when the run has no browser steps)
**Status:** ⏳ In progress — 4 of 7 steps run | ❌ Failed — 1 failed | ⚠️ Incomplete — 2 blocked, 1 skipped | ✅ Passed — every step passed
**Summary:** 3 passed, 1 failed, 2 blocked, 1 skipped, 0 not verified, 1 observed
**Evidence check:** <the first line of evidence-check.md, copied at finalization — omit until then>
**Verification:** <its second line, copied with it>

## Traceability
| Step | Behavior | Verdict |
|---|---|---|
| S1 | B1 — order confirmation email sends on checkout | ✅ Pass |
| S2 | B2 — order status updates when payment clears | ❌ Fail |
| S3 | B3 — cancelling a paid booking refunds it | ✅ Pass (irreversible, contained — pre-authorized) |
| S4 | B6 — cancellation exactly at the 24h boundary | ⏳ blocked — Unspecified Q2 |
| S8 | A1 — loyalty credit also reverses on refund | ⏭ skipped — depends on S2, which failed |
| S9 | B7 — refund notifies the card issuer | ❔ not verified — declined at escalation |
| S10 | A2 — cancelling a cancelled order | 👁 observed — Unspecified Q4 |
| S11 | B8 — archiving sends the new status | ❔ not verified — recorded as pass, not backed by evidence |
| S12 | B9 — the archive request carries the reason | ❔ not verified — recorded as pass, not confirmed |

## S1 — <short name>
- Behaviors: B1
- Verdict: ✅ Pass
- Expected: …
- Observed: …
- Seen: evidence/s1-response.json — `"status": "paid"`  (each `Seen` line of the entry, as written)
- Evidence: evidence/s1-response.json
- Reversibility: reversible

## Findings
- <worth flagging even though it isn't a strict pass/fail>

## Blocked — needs an answer
| Step | Behavior | Question |
|---|---|---|
| S4 | B6 | Is a cancellation at exactly 24:00:00 refunded? |

## Open questions
| # | Question | What this run did |
|---|---|---|
| Q1 | Must the search also find a cancelled order? | S7 passed as written; the wider reading was not tested |
| Q3 | What should a search with no results say? | not tested |
| Q4 | Should cancelling a cancelled order be refused? | S10 observed: the API answered 200 and the order stayed Cancelled |

## Not walked through
- <behaviors deliberately excluded from this run, and why>
```
