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

## Repository layout

- `.claude-plugin/marketplace.json` — the marketplace manifest
- `plugins/<name>/` — one directory per plugin, each with its own `.claude-plugin/plugin.json`
- `tests/cost-ledger-probe/` — a mod that measures the prompt-cache numbers `cost-ledger`'s keep-alive depends on (not shipped with the plugin)
