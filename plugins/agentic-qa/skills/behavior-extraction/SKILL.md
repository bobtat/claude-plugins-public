---
name: behavior-extraction
description: The extraction method agentic-qa:behavior-extractor follows when it drafts behavior-spec.md from a ticket — reading each kind of source, finding the benefit, splitting behaviors to one trigger each, writing Given/When/Then declaratively in the domain's words, anchoring every behavior to a quote, naming what a person could observe, and building the register of what the ticket leaves open. Loaded by that agent alongside agentic-qa:behavior-coverage, which owns the grounding categories and the file format.
---

# Extracting Behaviors from a Ticket

This is the method. `agentic-qa:behavior-coverage` owns the rest: the two grounding categories (from the acceptance criteria, or `Added`), the `behavior-spec.md` format, and the critic rounds. Where the two seem to disagree, `behavior-coverage` wins.

## The rule

> **Read no production code during extraction.** Not the diff, not the handler, not the file the ticket names.

The moment you read the implementation, every later "what should this do?" gets answered by what it *does* do, and a walkthrough built on that can only confirm the code does what it does. The ticket and the docs you were given are the only admissible sources. Where they are silent, the answer is a question — and that silence is itself a deliverable (the register below), not a gap to fill in quietly. Reading the code is the critic's job, not yours.

## Intake

| Source | How to read it | Watch for |
|---|---|---|
| Free-form text or a spec file | Directly | Mixed levels: a paragraph of behavior wrapped in implementation instructions. Extract only the behavior. |
| GitHub issue | Title, body, and the acceptance-criteria checklist if present | Behavior settled in the comment thread that never made it into the body |
| GitHub PR | Title, body, **and the linked issue** | **Not the diff.** See below. |
| JIRA / tracker ticket | Summary, description, acceptance criteria field | Criteria in attachments or linked sub-tasks; a "Definition of Done" that mixes process with behavior |

**A PR deserves its own warning.** It contains a description *and* the code that claims to satisfy it. Extract only from the description and the linked issue. If the description is just "implements ABC-123", the behaviors come from ABC-123. If there is nothing to extract from, say so and stop — a PR whose only specification is its own diff cannot be checked against a specification.

## The procedure

### 1. Find the benefit

Before listing anything, state who wants this and why, in one sentence:

```
As a   [role]
I want [capability]
So that [benefit]
```

The *so that* clause is the one that does work: it names the outcome the user is actually buying, and so which behaviors matter. `As a customer I want a refund when I cancel so that I'm not charged for a class I can't attend` is about money returned, not about a cancel button existing. Use the template as a filter, not a ceremony. A nightly job that retries failed webhooks has an operator as its role and delivery as its benefit; don't force it into a customer's shape. If the ticket cannot support a benefit clause, record that as a question.

### 2. List candidate behaviors

Sweep the ticket for anything that asserts what the system does. Roughly in order of reliability:

- Explicit acceptance criteria or a checklist
- Sentences with modal verbs — *should*, *must*, *will*, *cannot*, *is not allowed to*
- Rejections, validations, and error cases stated anywhere in prose
- Stated limits, thresholds, and defaults
- Screenshots, tables, and example payloads — often the only place a concrete expected value appears
- Non-functional statements with an observable outcome (a timeout, a retry count, an ordering guarantee)

**Rejection and error behaviors are behaviors.** Tickets bury them in prose while stating the happy path as a bullet, and extractions routinely drop them. Sweep for them deliberately.

### 3. Split until each behavior has one trigger

Each behavior is one Given / When / Then: some initial context, one event, the outcomes that follow. `And` joins fragments within a clause.

```
Given the class starts on 10 April at 18:00
  And the booking was paid in full
 When the customer cancels 3 days before the class
 Then the full amount is refunded
```

**One `When` per behavior.** A sentence needing "and" between two events is two behaviors. A sentence needing "and" between two outcomes of the same event is usually one behavior with a compound `Then` — keep it together only if the outcomes are genuinely inseparable (a state change and the notice it sends); split it if they can fail independently.

Write each declaratively, in the domain's vocabulary:

- `When the customer cancels 3 days before the class` — not `When the user clicks Cancel and confirms the dialog`
- `Given the booking was paid in full` — not `Given a row in bookings with status='PAID'`

A given states a situation; how the situation gets set up is the step planner's problem. Imperative phrasing encodes mechanism into the specification, and it quietly picks a surface: a `When` written as clicks forces a browser step for a rule an API call could check. The exception is when the interaction *is* the requirement — a keyboard-accessibility criterion, a specified wizard order.

### 4. Assign IDs and anchors

Every behavior gets a stable ID (`B1`, `B2`, …) that the step plan and the report reference, and an **anchor**: a short verbatim quote from the source, or `implied by: <quote>` when it follows directly from one. The grounding category it belongs in is decided by `agentic-qa:behavior-coverage`.

Anything you "know" a system like this should do — audit logging, idempotency, rate limits — is not in the ticket until someone wrote it there. Being right about it does not make it stated. Without a doc that says it, it is a question, not a behavior.

### 5. Name the observable outcome

For each behavior, write what a person could actually see from outside: a page that shows something, a response with a given status and body, a record that appears where a user can find it, a rejection with a specific reason, a message that arrives. This is what makes the behavior checkable against a running system at all, and it is what the planner uses to choose between browser, API, and CLI.

If the only outcome you can name is "an internal method gets called", the behavior is stated at the wrong altitude — step back to what a user or caller sees.

### 6. Build the register of what the ticket leaves open

This is a primary output, not an appendix. For each behavior, ask what the ticket does not say:

- **Boundaries.** "Within 24 hours" — is exactly 24 hours in or out? Off-by-one bugs live almost entirely here, and tickets almost never say.
- **Absence and emptiness.** Nothing entered, a missing field, an empty list, zero.
- **Repetition and concurrency.** What if it happens twice? At the same time?
- **Failure of a dependency.** The ticket assumes the payment provider answers. What if it times out?
- **Precedence.** Two stated rules that can both apply to one input — which wins?
- **Units, precision, rounding, timezone.** A money or time behavior with no rounding rule is unspecified.
- **Authorization.** Who is allowed to do this?

Write each as a direct question with the options you can see. `"Cancellation more than 24 hours ahead is refunded" — is a cancellation at exactly 24:00:00 refunded? (a) yes, boundary inclusive (b) no, strictly more than.` These go to the User Gate. Say which behaviors each one touches, and whether each can still be judged as written, as `agentic-qa:behavior-coverage` describes.

A register that comes back empty means the extraction was shallow. Real tickets leave boundaries open; go back and look again.

### 7. Record vocabulary and non-goals

- **Vocabulary** — the domain terms the ticket uses and what each means. Behaviors are written in these words, and the report reads in them.
- **Non-goals** — anything the ticket explicitly excludes, defers, or marks out of scope. Writing them down stops the planner from inventing steps for them and stops the report from listing them as gaps.

## Before you hand off

Do not end your turn until all four hold:

1. **No production code was read.** If you opened any, say so in the spec and name what you read: hiding it is the one thing that can't be recovered from.
2. **Every behavior has an anchor.** No unattributed behaviors.
3. **Every expected value traces to the ticket or a cited doc.** No number in a `Then` clause that the source did not contain.
4. **The register is non-empty**, or you can say why this ticket genuinely left nothing open.

## Anti-patterns

| Anti-pattern | What it looks like | Instead |
|---|---|---|
| Reading the code "just to orient" | Opening the handler before the draft is done | Don't. The critic reads the code; that split is the design |
| Silent inference | Standard behavior written up as if the ticket said it, because it is obviously right | Make it a question |
| Imperative behaviors | `When I click Save` | `When the order is submitted` |
| Restating the ticket | Behaviors that are the ticket's bullets copied verbatim | Behaviors are checkable claims: one trigger plus an observable outcome |
| Implementation vocabulary | `When the OrderService handler executes` | Domain vocabulary; the handler is not a behavior |
| Compound behaviors | Two `When`s joined by "and" | Split |
| Dropping the sad paths | Only happy-path behaviors survive extraction | Sweep for rejections deliberately (step 2) |
| Empty register | No open questions on a real ticket | Look at boundaries, absence, precedence, and dependency failure again |
