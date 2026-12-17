/* surface.js - the geometry of the canvas. Pure functions, no GL, no DOM.
 *
 * The surface is a CURVED SHEET, not a sphere: a very large virtual screen that
 * curves gently around the viewer, like a monitor, seen through the real screen
 * as a port. Text is written in (u, v): `u` is arc length across the sheet in
 * radians, `v` is height in radians. Both are UNBOUNDED -- the sheet has no pole
 * and no seam, so you pan and scroll it forever.
 *
 * The curvature k (= 1 / the sheet's radius) bends the horizontal axis:
 *
 *   screen-x(u) =  sin(k*(u - u0)) / k      (k > 0)
 *               =  u - u0                    (k = 0, flat)
 *   depth(u)    =  cos(k*(u - u0))          (> 0 is the near face, so visible)
 *   screen-y    =  v - v0                   (vertical stays linear)
 *
 * As k -> 0 that is a flat plane; k = 1 is a unit cylinder (a true curved
 * monitor); larger k curls tighter. Because `screen-y` is linear, a row is the
 * same height at every latitude -- the pole pinch of the old sphere is gone --
 * and vertical travel is unbounded. Only `screen-x` foreshortens, so a wide line
 * still runs off towards the limb, exactly as a real curved screen would.
 *
 * This module is the single source of truth for the projection; the vertex
 * shader mirrors it (see gryce.vert).
 */

// k lives in (0, 1]: 0 is perfectly flat, 1 is a unit cylinder. The floor is not
// 0 for the step control (a step must be reversible and never quite flat), but
// `flatBelow` is close enough to 0 that the shader/JS treat it as flat -- one
// branch, no divide-by-almost-zero.
export const CURV = {
  min: 0.02,
  max: 1.4,
  default: 0.32, // a gentle wrap: a wide editor does not smear at the edges
  factor: 1.25,
  flatBelow: 1e-4,
};

export const clampCurv = (k) => Math.max(CURV.min, Math.min(CURV.max, k));

// One press of the curvature control: scale by CURV.factor (or divide), so
// presses are reversible.
export const stepCurv = (k, dir) => clampCurv(k * (dir > 0 ? CURV.factor : 1 / CURV.factor));

// screen-x for an arc offset `d` at curvature `k`. Continuous at k = 0.
export function arcX(d, k) {
  return k < CURV.flatBelow ? d : Math.sin(k * d) / k;
}

// depth (near-face sign) for an arc offset `d` at curvature `k`.
export function arcZ(d, k) {
  return k < CURV.flatBelow ? 1 : Math.cos(k * d);
}

// Project a point on the sheet into view space. {x, y} are the screen position
// in units of the sheet's radius-at-zoom-1, {z} is depth (positive = visible).
export function project(u, v, u0, v0, k = CURV.default) {
  const d = u - u0;
  return { x: arcX(d, k), y: v - v0, z: arcZ(d, k) };
}

// Inverse of project's {x, y}: a screen position in units of the radius back to
// (u, v). Returns null where the sheet is not facing us (past the limb).
export function unproject(x, y, u0, v0, k = CURV.default) {
  if (k < CURV.flatBelow) return { lon: u0 + x, lat: v0 + y };
  const s = k * x; // sin(theta)
  if (s <= -1 || s >= 1) return null; // beyond the limb: not visible
  const d = Math.asin(s) / k;
  return { lon: u0 + d, lat: v0 + y };
}

// screen device px -> (u, v), or null if the point is off the sheet's near face
export function screenToLonLat(px, py, w, h, radiusPx, u0, v0, k = CURV.default) {
  return unproject((px - w / 2) / radiusPx, (h / 2 - py) / radiusPx, u0, v0, k);
}

// is a point on the sheet facing the viewer at (u0, v0)?
export function isVisible(u, v, u0, v0, k = CURV.default) {
  return arcZ(u - u0, k) > 0;
}

// The arc half-span visible across the sheet, given the half-width of the
// screen in radius-units. Flat: the screen maps straight to arc. Curved: the
// limb (where the surface turns away) sits at k*d = pi/2, so the span is
// min(asin(k*half), pi/2)/k.
export function visibleHalfSpan(halfUnits, k = CURV.default) {
  if (k < CURV.flatBelow) return halfUnits;
  const kx = k * halfUnits;
  if (kx >= 1) return Math.PI / (2 * k); // the whole near face is on screen
  return Math.asin(kx) / k;
}

// --- tiny vector helpers (kept for callers that still want them) ----------
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export function cross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

// linear difference (the sheet has no longitude seam to wrap, so this is just
// a - b; kept as a named export so view.js reads the same as before).
export const angleDelta = (a, b) => a - b;

// A height or arc-length in radians, written as degrees and minutes
// ("51deg28'"), with a hemisphere letter for each axis: v is N/S, u is E/W.
// Pure, so the formatting is testable without a camera.
export function formatAngle(rad, axis) {
  const deg = (rad * 180) / Math.PI;
  const hemi = axis === "lat" ? (deg < 0 ? "S" : "N") : deg < 0 ? "W" : "E";
  const a = Math.abs(deg);
  let d = Math.floor(a);
  let m = Math.floor((a - d) * 60);
  let sec = Math.round(((a - d) * 60 - m) * 60);
  if (sec === 60) { sec = 0; m += 1; } // rounding can carry into the minute
  if (m === 60) { m = 0; d += 1; }
  const pad = (n) => String(n).padStart(2, "0");
  return `${hemi}${d}\u00b0${pad(m)}'${pad(sec)}"`;
}
