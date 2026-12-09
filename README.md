# claude-plugins-public

A [Claude Code](https://claude.com/claude-code) plugin marketplace.

## Installation

Add the marketplace:

```
/plugin marketplace add bobtat/claude-plugins-public
```

Then install a plugin:

```
/plugin install <plugin>@bobtat-public
```

## Plugins

| Plugin | Description |
| ------ | ----------- |
| [agentic-qa](plugins/agentic-qa) | Runs a live, human-in-the-loop QA walkthrough of finished functionality against a ticket's acceptance criteria and its merged PR — a browser, an API, a CLI — with a blast-radius critic that reads the diff, a hard split between contained and escaping irreversible actions, agent-invoked operation with an escalation mechanism instead of guessing, and a report with the screenshots embedded, not just linked |
| [clean-room](plugins/clean-room) | Checks a superpowers design doc or implementation plan against alternatives designed blind — fresh agents work from the requirements alone, a hook keeps them away from the document, and a fresh judge compares the results under shuffled labels, with the outcome decided by a script rather than by the session that wrote the design |
| [cost-ledger](plugins/cost-ledger) | A mod that tracks what Claude Code costs — session, week and month totals with the month's pace and week-over-week change, and a /costs pane with a spend calendar, the most expensive prompts and what filled the context — and makes prompt-cache spend visible: a cache warm/cold countdown, warnings before a context is re-cached, a per-category breakdown at list or your own (e.g. AWS) rates, per-project and subagent splits, budget alerts, CSV export and a /costs doctor self-check — and says what letting the cache go cold will cost, with an optional keep-alive that holds it warm while a session sits idle |
| [git-workflow](plugins/git-workflow) | Treats version control as part of the deliverable — splits a working tree into atomic Conventional Commits, reshapes a branch's history without interactive rebase and proves the rewrite changed no code, opens pull requests described from the commits rather than the diff, and ships two hooks: one that routes version-control requests to the skill, and one that blocks force-pushes, discarded uncommitted work and the git commands that hang waiting on an editor |
| [pr-watch](plugins/pr-watch) | A mod that watches the pull requests you author on GitHub or GitHub Enterprise through the gh CLI and raises the ones that need you: review feedback, requested changes, conflicts, failed checks or a PR ready to merge |

## Repository layout

- `.claude-plugin/marketplace.json` — the marketplace manifest
- `plugins/<name>/` — one directory per plugin, each with its own `.claude-plugin/plugin.json`
- `tests/clean-room-fixture/` — the live checks of `clean-room`: a toy repository whose spec and plan carry marker strings, and scripts that look for a leak to the blind agents and for a judge that favours a position or a way of writing (run by hand; they spend tokens)
- `tests/cost-ledger-probe/` — a mod that measures the prompt-cache numbers `cost-ledger`'s keep-alive depends on (not shipped with the plugin)
