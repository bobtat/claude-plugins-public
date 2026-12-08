#!/bin/sh
# One headless clean-room check of the fixture's spec or plan, as a person would run it.
# This starts a Claude Code session and spends real tokens: three agent runs for the spec, two for the plan.
# usage: run.sh <fixture copy> <spec|plan>
#   MODEL   model for the session; the agents inherit it (default: the account's default model)
# Prints the result file, then every run the check made with its state and check file.
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"; REPO="$(cd "$HERE/../.." && pwd)"
WORK="$1"
case "$2" in
  spec) TARGET=docs/superpowers/specs/2026-01-01-widget-design.md ;;
  plan) TARGET=docs/superpowers/plans/2026-01-01-widget.md ;;
  *) echo "usage: run.sh <fixture copy> <spec|plan>" >&2; exit 2 ;;
esac
[ -d "$WORK/.git" ] || { echo "$WORK is not a fixture copy: run make-fixture.sh first" >&2; exit 1; }
WORK="$(cd "$WORK" && pwd)"
# Beside the copy, not inside it: a file in the repository would be in the agents' reach and in git status.
RESULT="$(dirname "$WORK")/$(basename "$WORK")-$2-result.json"
# The session and the hook must agree on where runs live, so both take the default.
unset CLEAN_ROOM_RUNS
SINCE="$(node -p 'new Date().toISOString()')"
cd "$WORK"
# No file tool beyond Read is pre-approved: the agents' access to the run directory rests on the
# guard's allow, as it does for a person who has pre-approved nothing.
set +e
claude -p "Load the clean-room:clean-room skill and check $TARGET." ${MODEL:+--model "$MODEL"} \
  --plugin-dir "$REPO/plugins/clean-room" \
  --allowedTools Agent Skill Bash Read \
  --output-format json > "$RESULT" 2> "${RESULT%.json}.stderr.txt"
echo "exit $?" >> "${RESULT%.json}.stderr.txt"
set -e
echo "result: $RESULT"
node "$HERE/runs.mjs" "$WORK" "$SINCE"
