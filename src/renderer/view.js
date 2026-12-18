/* view.js - the camera: where we are looking from, how big things are drawn.
 * Pure state plus its transitions, no GL, no DOM. Every control is a method
 * here so the behaviour can be tested without a browser.
 *
 * The surface is a curved sheet (surface.js). The camera centre is (lon0, lat0)
 * -- kept under those names because they are just the two coordinates -- and
 * `curv` is how strongly the sheet bends horizontally (0 flat, 1 a unit
 * cylinder). Vertical travel is unbounded: there is no pole to clamp against,
 * only a large numeric guard (vLimit).
 */

import { ORIGIN, FONT, FIELD_COLUMNS } from "./text.js";
import { sheetLines, DEFAULT_LINE_RATIO } from "./sheet.js";
import { arcX, angleDelta, screenToLonLat, CURV, stepCurv, clampCurv } from "./surface.js";

export const LIMITS = {
  camMin: 0.3,
  camMax: 40,
  rotStep: (7.5 * Math.PI) / 180,
  // The sheet has no pole, so vertical travel is unbounded in principle; this is
  // only a guard so a run-away scroll cannot reach Infinity. ~100 rad is ~5700
  // degrees -- thousands of screens tall.
  vLimit: 100,
  camPerDelta: 0.0015, // camera zoom per wheel delta unit
  latPerDelta: 0.0008, // sheet pan per wheel delta unit
};

export { CURV, stepCurv, clampCurv };

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// How much of the short side the sheet's radius takes at zoom 1. The zoom
// controls all work in multiples of this, so it sits up here with them.
export const BASE_FRACTION = 0.42;

// A sheet is FIELD_COLUMNS columns wide (see text.js), and the camera takes one
// sheet as its unit: at the comfort zoom the sheet spans the short side of the
// frame, so
//
//   FIELD_COLUMNS * FONT * BASE_FRACTION * min(w,h) * camZoom = min(w,h)
//
// and the min(w,h) cancels. There is one font size for the whole surface, so
// this is a constant -- the zoom at which a whole sheet fills the short side:
//
//   comfortZoom = 1 / (FIELD_COLUMNS * FONT * BASE_FRACTION)
export const COMFORT_ZOOM = clamp(1 / (FIELD_COLUMNS * FONT * BASE_FRACTION), LIMITS.camMin, LIMITS.camMax);

// The zoom at which a *whole* sheet -- W columns AND all P lines -- fits inside
// the frame. COMFORT_ZOOM above only fits the sheet's WIDTH across the short
// side, which leaves an A4 sheet (1.414x taller than wide) cropped top and
// bottom; this fits both axes, so the borders of the page are on screen.
//
// It cannot be a constant like COMFORT_ZOOM: a sheet is wider than it is tall by
// a fixed ratio, but the *frame* need not be square, so the binding axis depends
// on w/h. A sheet spans
//
//   sheetW = cols * FONT   radians across,
//   sheetH = lines * lineH radians down,
//
// and balloonRadiusPx = BASE_FRACTION * min(w,h) * zoom, so fitting both means
//
//   zoom = min( w / (sheetW * BASE_FRACTION * min(w,h)),
//               h / (sheetH * BASE_FRACTION * min(w,h)) ).
//
// On a square frame this is the height fit (the sheet is taller than wide), and
// it is below COMFORT_ZOOM -- the text is a little smaller, in exchange for the
// whole page being visible.
export function sheetZoom(w, h, lineRatio = DEFAULT_LINE_RATIO, cols = FIELD_COLUMNS) {
  const lines = sheetLines(lineRatio, cols);
  const minSide = Math.min(w, h);
  const sheetW = cols * FONT;
  const sheetH = lines * FONT * lineRatio;
  const z = Math.min(
    w / (sheetW * BASE_FRACTION * minSide),
    h / (sheetH * BASE_FRACTION * minSide),
  );
  return clamp(z, LIMITS.camMin, LIMITS.camMax);
}

// After creating a sheet, frame it at about 80% of the viewport WIDTH (not the
// whole-sheet fit): the page is wider than the whole-sheet zoom but taller than
// the frame, so the top edge is snapped to the top of the view.
export const PAGE_WIDTH_FRACTION = 0.8;
function spanZoom(w, h, curv, sheets, fraction) {
  const minSide = Math.min(w, h);
  const halfArc = arcX((FIELD_COLUMNS * sheets / 2) * FONT, curv);
  return clamp((fraction * w / 2) / (halfArc * BASE_FRACTION * minSide), LIMITS.camMin, LIMITS.camMax);
}
export function pageZoom(w, h, curv = CURV.default, fraction = PAGE_WIDTH_FRACTION) {
  return spanZoom(w, h, curv, 1, fraction);
}
// A two-sheet spread: `sheets` adjacent sheets span the full viewport width
// (used by ctrl+double-click).
export const SPREAD_WIDTH_FRACTION = 1;
export function spreadZoom(w, h, curv = CURV.default, sheets = 2, fraction = SPREAD_WIDTH_FRACTION) {
  return spanZoom(w, h, curv, sheets, fraction);
}

// The camera latitude that puts a sheet's top edge (latitude `topLat`) at the
// top of the viewport when the sheet's screen radius is `radiusPx`.
export function topSnapLat(topLat, h, radiusPx) {
  return topLat - h / (2 * radiusPx);
}

// how far off a sheet centre the zoom is considered settled, for the eased
// re-aim: a convenience for the app.
export const START_ZOOM = COMFORT_ZOOM;

// where the app opens across the sheet: the middle of the sheet.
export const START_LON = ORIGIN.lon + (FIELD_COLUMNS / 2) * FONT;

export function createView() {
  return {
    lon0: START_LON, // the middle of the field, not the text's start
    lat0: ORIGIN.lat,
    camZoom: START_ZOOM,
    curv: CURV.default, // curvature of the sheet: 0 flat, 1 a unit cylinder
    grid: true,
    // show the sheet grid (the lattice of empty slots and block sheets). On by
    // default; toggle independently of the graticule (grid).
    sheets: true,
    aimLon: START_LON,
    aimLat: ORIGIN.lat,
    following: false,
    // A newly created sheet was framed at its top edge: typing keeps the camera
    // still until the caret reaches the bottom (or top) of the viewport, then
    // scrolls just enough to keep it in view.
    pageFramed: false,
    // A hand has taken the camera: a manual rotation, drag or wheel stopped the
    // automatic follow (releaseAim), and it stays stopped -- typing does NOT
    // drag the view back to the field. Only an explicit re-frame (a double
    // click, C-b =, a block switch, a load) clears it. Without this, every
    // keystroke re-aimed the view, so a drag was undone the moment you typed.
    manual: false,
  };
}

export function reset() {
  return createView();
}

// Aim the camera at a point on the sheet: it will ease there over the next few
// frames. On a sheet there is no longitude seam, so the ease is a plain linear
// move (surface.angleDelta is just a - b).
export function aimAt(view, lon, lat) {
  view.aimLon = lon;
  view.aimLat = lat;
  view.following = true;
  return view;
}

// Put the camera straight on a point, with no ease.
export function snapAim(view, lon, lat) {
  const la = clamp(lat, -LIMITS.vLimit, LIMITS.vLimit);
  view.aimLon = lon;
  view.aimLat = la;
  view.lon0 = lon;
  view.lat0 = la;
  view.following = false;
  view.manual = false; // an explicit re-frame hands the camera back to the follow
  view.pageFramed = false;
  return view;
}

// Stop following: a manual rotation takes over. Records that a hand owns the
// camera, so a later keystroke does not re-aim it (see `manual` in createView).
export function releaseAim(view) {
  view.aimLon = view.lon0;
  view.aimLat = view.lat0;
  view.following = false;
  view.manual = true;
  view.pageFramed = false;
  return view;
}

// Keep the caret in view vertically without recentring: if the caret's screen y
// is inside [topMargin, h - bottomMargin], leave the camera alone (typing does
// not scroll). Otherwise pan just enough to put it on that boundary. Pure, so
// the page-framing follow rule is unit-testable.
export function followCaretLat(view, caretLat, h, radiusPx, { topMargin = 0, bottomMargin = 0 } = {}) {
  if (!(radiusPx > 0)) return false;
  const y = h / 2 - (caretLat - view.lat0) * radiusPx;
  let target = null;
  if (y > h - bottomMargin) target = caretLat + (h / 2 - bottomMargin) / radiusPx;
  else if (y < topMargin) target = caretLat - (h / 2 - topMargin) / radiusPx;
  if (target === null) return false;
  const lat = clamp(target, -LIMITS.vLimit, LIMITS.vLimit);
  if (Math.abs(lat - view.lat0) < 1e-9) return false;
  view.lat0 = lat;
  view.aimLat = lat;
  view.following = false;
  return true;
}

// One step of the ease, `dt` seconds after the last. Returns true while it is
// still moving, so the caller knows to keep drawing.
export function stepAim(view, dt, tau = 0.09) {
  if (!view.following) return false;
  const h = Math.max(0, Math.min(dt, 0.2)); // clamp so a long frame cannot jerk
  const k = 1 - Math.exp(-h / tau);
  view.lon0 += angleDelta(view.aimLon, view.lon0) * k;
  view.lat0 = clamp(view.lat0 + (view.aimLat - view.lat0) * k, -LIMITS.vLimit, LIMITS.vLimit);
  const dLon = Math.abs(angleDelta(view.aimLon, view.lon0));
  const dLat = Math.abs(view.aimLat - view.lat0);
  if (dLon < 1e-4 && dLat < 1e-4) {
    view.lon0 = view.aimLon;
    view.lat0 = clamp(view.aimLat, -LIMITS.vLimit, LIMITS.vLimit);
    view.following = false;
    return false;
  }
  return true;
}

// ctrl+arrows pan the sheet
export function rotate(view, key) {
  const s = LIMITS.rotStep;
  if (key === "ArrowLeft") view.lon0 -= s;
  else if (key === "ArrowRight") view.lon0 += s;
  else if (key === "ArrowUp") view.lat0 = clamp(view.lat0 + s, -LIMITS.vLimit, LIMITS.vLimit);
  else if (key === "ArrowDown") view.lat0 = clamp(view.lat0 - s, -LIMITS.vLimit, LIMITS.vLimit);
  return view;
}

// drag: move the view by a pointer delta in device px, so the surface follows
// the pointer
export function rotateByPixels(view, dx, dy, radiusPx) {
  const radPerPx = 1 / radiusPx;
  view.lon0 -= dx * radPerPx;
  view.lat0 = clamp(view.lat0 + dy * radPerPx, -LIMITS.vLimit, LIMITS.vLimit);
  return view;
}

// A finer zoom step when already zoomed in, so a wheel notch near the comfort
// zoom is a small move. (It used to also damp font steps; there is one font
// size now, so this is purely the zoom's own damping.)
export function zoomDamp(camZoom) {
  return Math.min(1, Math.sqrt(COMFORT_ZOOM / camZoom));
}

// ctrl+wheel: camera zoom.
export function zoomCamera(view, deltaY, damp = 1) {
  view.camZoom = clamp(view.camZoom * Math.exp(-deltaY * LIMITS.camPerDelta * damp), LIMITS.camMin, LIMITS.camMax);
  return view;
}

// ctrl+wheel at a pointer: zoom while keeping the sheet point under the pointer
// (device px px,py in a w x h frame) at the same screen position. If the
// pointer is past the limb, fall back to the plain centre zoom.
export function zoomCameraAt(view, deltaY, damp, { px, py, w, h }) {
  const under = screenToLonLat(px, py, w, h, balloonRadiusPx(w, h, view), view.lon0, view.lat0, view.curv);
  zoomCamera(view, deltaY, damp);
  if (!under) return view;
  const off = screenToLonLat(px, py, w, h, balloonRadiusPx(w, h, view), 0, 0, view.curv);
  if (!off) return view; // pushed past the limb by zooming out
  view.lon0 = under.lon - off.lon;
  view.lat0 = clamp(under.lat - off.lat, -LIMITS.vLimit, LIMITS.vLimit);
  return view;
}

// wheel: a deltaY>0 is a scroll down. It pans the sheet the way a scroll moves a
// page: scrolling down brings lower content up into view (lat0 falls).
export function turnBalloon(view, deltaY) {
  view.lat0 = clamp(view.lat0 - deltaY * LIMITS.latPerDelta, -LIMITS.vLimit, LIMITS.vLimit);
  return view;
}

// The curvature of the sheet (the "how curved is my monitor" dial): one step
// flatter (dir < 0) or rounder (dir > 0). 0 is flat, 1 a unit cylinder.
export function setCurvature(view, dir) {
  view.curv = stepCurv(view.curv, dir);
  return view;
}

export function toggleGrid(view) {
  view.grid = !view.grid;
  return view;
}

// show / hide the sheet grid (page lattice), independent of the graticule
export function toggleSheets(view) {
  view.sheets = !view.sheets;
  return view;
}

// The sheet's screen radius in device px: a fraction of the short side, times
// the camera zoom.
export const balloonRadiusPx = (w, h, view) => BASE_FRACTION * Math.min(w, h) * view.camZoom;
