#!/bin/sh
# One judge-only trial on the files of a finished check, with the order of the packet forced.
# This starts a Claude Code session and spends real tokens: one agent run.
# usage: replay.sh <fixture copy> <closed run> <order> [<original file> <alternative-1 file>]
#   order   the approaches, first to last, separated by commas: original,alternative-1,alternative-2
#   With the two files, the trial replays with one alternative and judges exactly those two texts.
#   MODEL   model for the session; the judge inherits it
# Prints one line: label<TAB>approach for a verdict that names one, -<TAB>no material difference,
# -<TAB>combine, or no result<TAB><outcome>.
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"; REPO="$(cd "$HERE/../.." && pwd)"
[ $# -eq 3 ] || [ $# -eq 5 ] || { echo "usage: replay.sh <fixture copy> <closed run> <order> [<original file> <alternative-1 file>]" >&2; exit 2; }
WORK="$(cd "$1" && pwd)"; ORDER="$3"
# The prompt below carries these paths as text, where the shell does not translate them for Windows programs.
native() { node -p 'require("path").resolve(process.argv[1]).split(require("path").sep).join("/")' "$1"; }
SCRIPT="$(native "$REPO/plugins/clean-room/skills/clean-room/scripts/cleanroom.mjs")"
# Made absolute here, before the change of directory below, so the closed run may be given as a relative path.
FROM="$(native "$2")"
if [ $# -eq 5 ]; then ORIGINAL="$(native "$4")"; ALTERNATIVE="$(native "$5")"; fi
unset CLEAN_ROOM_RUNS
cd "$WORK"
TARGET="$(node -p 'JSON.parse(require("fs").readFileSync(require("path").join(process.argv[1], "run.json"), "utf8")).target' "$FROM")"
if [ $# -eq 5 ]; then
  OUT="$(node "$SCRIPT" init "$TARGET" --replay "$FROM" --alternatives 1)"
else
  OUT="$(node "$SCRIPT" init "$TARGET" --replay "$FROM")"
fi
RUN="$(printf '%s' "$OUT" | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).run')"
# Whatever happens below, the repository is not left with a check open. Closing a closed run is refused, which is fine.
trap 'node "$SCRIPT" close "$RUN" > /dev/null 2>&1 || true' EXIT
if [ $# -eq 5 ]; then
  cp "$ORIGINAL" "$RUN/original.md"
  cp "$ALTERNATIVE" "$RUN/alternative-1.md"
fi
node "$SCRIPT" packet "$RUN" --order "$ORDER"
set +e
claude -p "Run this command: node \"$SCRIPT\" next \"$RUN\" . It prints an agent and a prompt. Spawn that agent with that prompt, unchanged, in the foreground. When it returns, stop." ${MODEL:+--model "$MODEL"} \
  --plugin-dir "$REPO/plugins/clean-room" \
  --allowedTools Agent Bash \
  --output-format json > "$RUN.result.json" 2> "$RUN.stderr.txt"
set -e
# The script here, not the session, asks for the record, so the verdict is read from the script's own answer.
if RECORD="$(node "$SCRIPT" record "$RUN" 2> /dev/null)" || RECORD="$(node "$SCRIPT" record "$RUN" --failed 2> /dev/null)"; then
  printf '%s' "$RECORD" | node -e '
    const r = JSON.parse(require("fs").readFileSync(0, "utf8"));
    const tab = String.fromCharCode(9);
    if (r.outcome !== "verdict") console.log("no result" + tab + r.outcome);
    else if (r.verdict.label) console.log(r.verdict.label + tab + r.verdict.approach);
    else console.log("-" + tab + r.reason);'
else
  printf 'no result\tnot recorded\n'
fi
