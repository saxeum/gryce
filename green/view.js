/* view.js - the camera: where we are looking from, how big things are drawn.
 * Pure state plus its transitions, no GL, no DOM. Every control is a method
 * here so the behaviour can be tested without a browser.
 */

import { ORIGIN } from "./text.js";

export const LIMITS = {
  ratioMin: 0.006,
  ratioMax: 0.35,
  ratioDefault: 0.045,
  ratioFactor: 1.15,
  camMin: 0.3,
  camMax: 20,
  rotStep: (7.5 * Math.PI) / 180,
  latLimit: (85 * Math.PI) / 180,
  camPerDelta: 0.0015, // camera zoom per wheel delta unit
  latPerDelta: 0.0008, // balloon turn per wheel delta unit
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export function createView() {
  return {
    lon0: ORIGIN.lon, // look at the text's start, not the far side
    lat0: ORIGIN.lat,
    ratio: LIMITS.ratioDefault,
    camZoom: 1,
    grid: true,
  };
}

export function reset() {
  return createView();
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

// ctrl +/- changes the font-size : radius ratio
export function bumpRatio(view, dir) {
  view.ratio = clamp(view.ratio * (dir > 0 ? LIMITS.ratioFactor : 1 / LIMITS.ratioFactor), LIMITS.ratioMin, LIMITS.ratioMax);
  return view;
}

export function zoomCamera(view, deltaY) {
  view.camZoom = clamp(view.camZoom * Math.exp(-deltaY * LIMITS.camPerDelta), LIMITS.camMin, LIMITS.camMax);
  return view;
}

export function turnBalloon(view, deltaY) {
  view.lat0 = clamp(view.lat0 + deltaY * LIMITS.latPerDelta, -LIMITS.latLimit, LIMITS.latLimit);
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
