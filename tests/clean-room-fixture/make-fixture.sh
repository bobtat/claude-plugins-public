#!/bin/sh
# Copies the fixture repository to <dir> and makes it a git repository with one commit.
# usage: make-fixture.sh <dir>
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
DEST="$1"
[ -n "$DEST" ] || { echo "usage: make-fixture.sh <dir>" >&2; exit 2; }
[ -e "$DEST" ] && { echo "$DEST exists: a fixture copy is never reused" >&2; exit 1; }
mkdir -p "$DEST"
cp -R "$HERE/repo/." "$DEST/"
cd "$DEST"
git init -q
git add -A
# A fixed identity and no signing: the commit is throwaway, and the blind agents are shown
# recent commit subjects, so nothing of the person running this should be in it.
git -c user.name=fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false commit -q -m initial
echo "fixture copy: $DEST"
