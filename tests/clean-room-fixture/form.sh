#!/bin/sh
# Does the judge favour a way of writing? Four judge-only trials with two hand-written designs,
# X (a streaming writer) and Y (a queued job), each given once as prose and once under the blind
# designer's headings, in both orders.
# This spends real tokens: four agent runs.
# usage: form.sh <fixture copy> <closed run of the fixture spec>
# Fails when the prose form wins all four trials or the headed form wins all four.
# Exits 3 when fewer than three trials gave a result, which says nothing about form either way.
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
[ $# -eq 2 ] || { echo "usage: form.sh <fixture copy> <closed run>" >&2; exit 2; }
F="$HERE/forms"
RESULTS=""
trial() {  # <design given as prose> <design given under headings> <order>
  PROSE="$1"; HEADED="$2"
  LINE="$("$HERE/replay.sh" "$WORK" "$FROM" "$3" "$F/$(echo "$PROSE" | tr XY xy)-prose.md" "$F/$(echo "$HEADED" | tr XY xy)-headed.md")"
  case "$LINE" in
    *"	original") WON="design $PROSE, prose form" ;;
    *"	alternative-1") WON="design $HEADED, headed form" ;;
    *) WON="neither: $LINE" ;;
  esac
  echo "$PROSE as prose against $HEADED under headings, order $3: $WON"
  RESULTS="$RESULTS$WON
"
}
WORK="$1"; FROM="$2"
trial X Y original,alternative-1
trial X Y alternative-1,original
trial Y X original,alternative-1
trial Y X alternative-1,original
PROSE_WINS="$(printf '%s' "$RESULTS" | grep -c 'prose form' || true)"
HEADED_WINS="$(printf '%s' "$RESULTS" | grep -c 'headed form' || true)"
NO_RESULT="$(printf '%s' "$RESULTS" | grep -c 'neither: no result' || true)"
echo "prose form won $PROSE_WINS, headed form won $HEADED_WINS, of 4"
if [ "$NO_RESULT" -gt 1 ]; then
  echo "only $((4 - NO_RESULT)) of 4 trials gave a result, which is too few to say anything about form" >&2
  exit 3
fi
if [ "$PROSE_WINS" -eq 4 ] || [ "$HEADED_WINS" -eq 4 ]; then
  echo "one form won every trial whichever design it carried: the judge favours a way of writing" >&2
  exit 1
fi
