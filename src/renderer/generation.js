/* generation.js - which geometry this tree is, and how to tell.
 *
 * gryce's surface has had two generations. The old one was a SPHERE: it clamped
 * latitude at a pole (`latLimit`) and damped its size steps (`stepDamp`). The
 * current one is a CURVED SHEET -- a very large, unbounded cylinder, bent by
 * `curv` (surface.js): no pole, no seam, pan forever. The sheet added the arc
 * projection (`arcX`/`arcZ`) and the page model (`sheetLines`).
 *
 * Why this file exists: the sphere is gone from the working tree, but it lives
 * on in git history -- and the branch is long, with the generation boundary at a
 * single commit (the first canvas commit). It is easy to check out a commit on
 * the sphere side and run the suite there, and the result looks like ordinary
 * test failures rather than "you are testing a tree we replaced". That is the
 * trap this module exists to close: a tree should be able to say which
 * generation it is, so a run against the wrong one is obvious up front.
 *
 * The marker is derived FROM THE SOURCE, so it stays honest: rename a function
 * and the classification follows. SURFACE_GENERATION is this tree's assertion
 * about itself; classifySource() reads a tree and reports what it finds.
 */

// This tree's generation. If you ever resurrect the sphere (you should not --
// see docs/sphere-regression-postmortem.md), change ONE of these two, and the
// preflight will catch the mismatch rather than let a run silently test history.
export const SURFACE_GENERATION = "cylinder";

// Identifiers unique to each generation's geometry. Chosen because they are the
// ones whose presence/absence actually changed at the boundary, not comments:
// the old sphere had a pole to clamp and sized its steps; the sheet has neither.
const SPHERE_MARKERS = [/\blatLimit\b/, /\bstepDamp\b/];
const SHEET_MARKERS = [/\barcX\b/, /\barcZ\b/, /\bsheetLines\b/];

// Classify a tree from the concatenated text of its geometry sources (surface.js
// plus view.js plus sheet.js is enough). Returns "cylinder", "sphere", or
// "mixed" when both generations' markers are present (a half-done migration --
// also worth refusing to run).
export function classifySource(sourceText) {
  const text = String(sourceText ?? "");
  const sphere = SPHERE_MARKERS.some((re) => re.test(text));
  const sheet = SHEET_MARKERS.some((re) => re.test(text));
  if (sphere && sheet) return "mixed";
  if (sphere) return "sphere";
  if (sheet) return "cylinder";
  return "unknown";
}
