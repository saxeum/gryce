/* view.js - the camera: where we are looking from, how big things are drawn.
 * Pure state plus its transitions, no GL, no DOM. Every control is a method
 * here so the behaviour can be tested without a browser.
 */

import { ORIGIN, RATIO } from "./text.js";
import { angleDelta } from "./sphere.js";

export const LIMITS = {
  camMin: 0.3,
  // A block can be small (a fresh one is a 0.5 deg/glyph label), and double
  // click frames it by zooming in; 20 was not enough headroom for that, so it
  // saturated on anything under ~6 deg. 40 leaves room down to the framing
  // floor below.
  camMax: 40,
  rotStep: (7.5 * Math.PI) / 180,
  latLimit: (85 * Math.PI) / 180,
  camPerDelta: 0.0015, // camera zoom per wheel delta unit
  latPerDelta: 0.0008, // balloon turn per wheel delta unit
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// The camera opens zoomed in, so the default block is legible straight away even
// though its ratio is small. The reference is the apparent size a block used to
// have at zoom 1 (ratio 0.045): the startup text keeps that size.
//
//   on-screen advance = ratio * BASE_FRACTION * min(w,h) * camZoom
//
// so holding the product ratio*camZoom fixed keeps the size. camZoom is only a
// number here; createView clamps nothing, and the controls clamp as usual.
export const REFERENCE_RATIO = 0.045;
export const START_ZOOM = REFERENCE_RATIO / RATIO.default;

export function createView() {
  return {
    lon0: ORIGIN.lon, // look at the text's start, not the far side
    lat0: ORIGIN.lat,
    camZoom: START_ZOOM,
    grid: true,
    // where the camera is easing towards, and whether it still is. The camera
    // follows the caret so that typing a long line scrolls the text under a
    // fixed insertion point instead of walking off the far side of the balloon.
    aimLon: ORIGIN.lon,
    aimLat: ORIGIN.lat,
    following: false,
  };
}

export function reset() {
  return createView();
}

// Aim the camera at a point on the balloon: it will ease there over the next
// few frames. Called whenever the caret moves, so the insertion point stays in
// view. Longitude is eased the short way round, so crossing the +/-180 seam
// does not whip the balloon all the way about.
export function aimAt(view, lon, lat) {
  view.aimLon = lon;
  view.aimLat = lat;
  view.following = true;
  return view;
}

// Stop following: a manual rotation takes over, and the camera must not fight
// the hand on the mouse by easing back.
export function releaseAim(view) {
  view.aimLon = view.lon0;
  view.aimLat = view.lat0;
  view.following = false;
  return view;
}

// One step of the ease, `dt` seconds after the last. Returns true while it is
// still moving, so the caller knows to keep drawing.
export function stepAim(view, dt, tau = 0.09) {
  if (!view.following) return false;
  const h = Math.max(0, Math.min(dt, 0.2)); // clamp so a long frame cannot jerk
  const k = 1 - Math.exp(-h / tau);
  view.lon0 += angleDelta(view.aimLon, view.lon0) * k;
  view.lat0 = clamp(view.lat0 + (view.aimLat - view.lat0) * k, -LIMITS.latLimit, LIMITS.latLimit);
  const dLon = Math.abs(angleDelta(view.aimLon, view.lon0));
  const dLat = Math.abs(view.aimLat - view.lat0);
  if (dLon < 1e-4 && dLat < 1e-4) {
    view.lon0 = view.aimLon;
    view.lat0 = clamp(view.aimLat, -LIMITS.latLimit, LIMITS.latLimit);
    view.following = false;
    return false;
  }
  return true;
}

// ctrl+arrows rotate the balloon
export function rotate(view, key) {
  const s = LIMITS.rotStep;
  if (key === "ArrowLeft") view.lon0 -= s;
  else if (key === "ArrowRight") view.lon0 += s;
  else if (key === "ArrowUp") view.lat0 = clamp(view.lat0 + s, -LIMITS.latLimit, LIMITS.latLimit);
  else if (key === "ArrowDown") view.lat0 = clamp(view.lat0 - s, -LIMITS.latLimit, LIMITS.latLimit);
  return view;
}

// drag: move the view by a pointer delta in device px, so the surface follows
// the pointer
export function rotateByPixels(view, dx, dy, radiusPx) {
  const radPerPx = 1 / radiusPx;
  view.lon0 -= dx * radPerPx;
  view.lat0 = clamp(view.lat0 + dy * radPerPx, -LIMITS.latLimit, LIMITS.latLimit);
  return view;
}

export function zoomCamera(view, deltaY) {
  view.camZoom = clamp(view.camZoom * Math.exp(-deltaY * LIMITS.camPerDelta), LIMITS.camMin, LIMITS.camMax);
  return view;
}

// wheel: a deltaY>0 is a scroll down. It turns the balloon the way a scroll
// moves a page, not the way a drag moves the surface: scrolling down brings the
// southern latitudes up into view (lat0 falls), scrolling up brings the north
// down (lat0 rises). This is the opposite of rotateByPixels, so the wheel is
// not simply "drag by another name" -- hence the minus.
export function turnBalloon(view, deltaY) {
  view.lat0 = clamp(view.lat0 - deltaY * LIMITS.latPerDelta, -LIMITS.latLimit, LIMITS.latLimit);
  return view;
}

// Frame a block: pick the camera zoom that makes something spanning `span`
// radians fill a comfortable part of the view. Used by double click.
//
// The visible hemisphere runs pi/2 radians from the centre to the limb, so the
// screen has about radiusPx/(pi/2) px per radian near the middle. A block of
// angular span `span` therefore spans span*radiusPx/(pi/2) px, and radiusPx is
// BASE_FRACTION*min(w,h)*camZoom -- so the min(w,h) cancels and the zoom is
// independent of the window size:
//
//   FRAME_FILL * min(w,h) = span * BASE_FRACTION * min(w,h) * camZoom / (pi/2)
//
// A floor on the span keeps an empty or one-glyph block from zooming to the
// limit, and the result is clamped to the camera's own range.
export const FRAME_FILL = 0.62; // how much of the view's short side to fill
export const FRAME_MIN_SPAN = (4 * Math.PI) / 180; // never frame tighter than ~4 deg

export function frameSpan(view, span) {
  const s = Math.max(Math.abs(span), FRAME_MIN_SPAN);
  const zoom = (FRAME_FILL * (Math.PI / 2)) / (BASE_FRACTION * s);
  view.camZoom = clamp(zoom, LIMITS.camMin, LIMITS.camMax);
  return view;
}

export function toggleGrid(view) {
  view.grid = !view.grid;
  return view;
}

// The balloon's screen radius in device px: a fraction of the short side, times
// the camera zoom.
export const BASE_FRACTION = 0.42;
export const balloonRadiusPx = (w, h, view) => BASE_FRACTION * Math.min(w, h) * view.camZoom;
