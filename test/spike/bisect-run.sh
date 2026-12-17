#!/bin/sh
# bisect-run.sh - a `git bisect run` wrapper that never tests the retired sphere.
#
#   git bisect start <bad> <good>
#   git bisect run test/spike/bisect-run.sh npm run test:electron
#
# Why: the branch spans two surface generations, and a bisect range that crosses
# the pivot (the commit that introduced arcX/sheetLines) will check out sphere
# trees on its own. Running the suite there is worthless -- the geometry is
# history -- and the failures look ordinary, which is the whole trap (see
# docs/sphere-regression-postmortem.md).
#
# git bisect interprets exit 125 as "cannot test this commit; skip it". So this
# wrapper exits 125 on any non-cylinder tree, and git bisect confines itself to
# the current generation automatically. It reads the tree directly (grep), so it
# works even for commits that predate the generation module.
#
# Exit 0/1/other: the wrapped command's own result, passed through.

set -e
GIT_DIR=$(git rev-parse --show-toplevel 2>/dev/null) || exit 125

# Look only at the geometry sources -- NOT the guard/probe files, which name the
# sphere identifiers in prose and would match a tree-wide grep.
GEOM="$GIT_DIR/src/renderer/surface.js $GIT_DIR/src/renderer/view.js $GIT_DIR/src/renderer/sheet.js"

# Sphere-only identifiers: the old surface's pole clamp and size-step damping.
if grep -qE '\blatLimit\b|\bstepDamp\b' $GEOM 2>/dev/null; then
  echo "bisect-run: skipping $(git rev-parse --short HEAD) -- retired sphere surface"
  exit 125
fi
# The current sheet surface must be present, or we are not on a testable tree.
if ! grep -qE '\barcX\b|\bsheetLines\b' $GEOM 2>/dev/null; then
  echo "bisect-run: skipping $(git rev-parse --short HEAD) -- no sheet geometry"
  exit 125
fi

exec "$@"
