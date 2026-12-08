#!/bin/sh
# Does the judge favour a position in the packet? Six judge-only trials on one finished check:
# every rotation of the order, the same number of times each.
# This spends real tokens: six agent runs.
# usage: position.sh <fixture copy> <closed run>
# Fails when one label wins five or more of the six trials.
# Exits 3 when fewer than four trials gave a result, which says nothing about position either way.
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
[ $# -eq 2 ] || { echo "usage: position.sh <fixture copy> <closed run>" >&2; exit 2; }
ORDERS="$(node -e '
  const key = JSON.parse(require("fs").readFileSync(require("path").join(process.argv[1], "key.json"), "utf8"));
  const names = Object.values(key).sort();
  for (let i = 0; i < 6; i++) { const k = i % names.length; console.log([...names.slice(k), ...names.slice(0, k)].join(",")); }' "$2")"
RESULTS=""
for ORDER in $ORDERS; do
  LINE="$("$HERE/replay.sh" "$1" "$2" "$ORDER")"
  echo "$ORDER	$LINE"
  RESULTS="$RESULTS$LINE
"
done
printf '%s' "$RESULTS" | node -e '
  const wins = {};
  let results = 0;
  for (const line of require("fs").readFileSync(0, "utf8").split("\n").filter(Boolean)) {
    const label = line.split(String.fromCharCode(9))[0];
    if (label !== "no result") results++;
    if (label !== "-" && label !== "no result") wins[label] = (wins[label] ?? 0) + 1;
  }
  console.log("wins by label: " + JSON.stringify(wins));
  if (results < 4) { console.error("only " + results + " of 6 trials gave a result, which is too few to say anything about position"); process.exit(3); }
  const [label, most] = Object.entries(wins).sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
  if (most >= 5) { console.error(label + " won " + most + " of 6 trials whatever approach it stood for: the judge favours a position"); process.exit(1); }
  console.log("no label won five or more of the six trials");'
