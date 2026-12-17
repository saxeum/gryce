/* view.js - the camera: where we are looking from, how big things are drawn.
 * Pure state plus its transitions, no GL, no DOM. Every control is a method
 * here so the behaviour can be tested without a browser.
 */

import { ORIGIN, RATIO, FIELD_COLUMNS } from "./text.js";
import { angleDelta } from "./sphere.js";

export const LIMITS = {
  camMin: 0.3,
  // Comfort means one field (FIELD_COLUMNS) across the short side, i.e.
  // zoom = 1/(FIELD_COLUMNS*ratio*BASE_FRACTION), and a block's ratio can be
  // tiny (RATIO.min is 0.0005), which wants a zoom of ~60. 40 covers everything
  // down to ratio ~0.0007; below that the camera is clamped and the field runs
  // a bit past the frame, which is the honest thing to show.
  camMax: 40,
  rotStep: (7.5 * Math.PI) / 180,
  latLimit: (85 * Math.PI) / 180,
  camPerDelta: 0.0015, // camera zoom per wheel delta unit
  latPerDelta: 0.0008, // balloon turn per wheel delta unit
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// How much of the short side the balloon's radius takes at zoom 1. The zoom
// controls all work in multiples of this, so it sits up here with them.
export const BASE_FRACTION = 0.42;

// A block is a field of FIELD_COLUMNS columns (see text.js), and the camera
// takes one field as its unit: at the comfort zoom the field spans the short
// side of the frame, so
//
//   FIELD_COLUMNS * ratio * BASE_FRACTION * min(w,h) * camZoom = min(w,h)
//
// and the min(w,h) cancels, leaving a zoom that depends only on the block's own
// font scale:
//
//   comfortZoom(ratio) = 1 / (FIELD_COLUMNS * ratio * BASE_FRACTION)
//
// So the comfort zoom is large for a small block and small for a grown one, and
// clamped to what the camera can do. The app opens here (for the default ratio
// that is START_ZOOM), double click and Tab settle here: a whole buffer on
// screen, at a size you can read, whichever block you land on.
export function comfortZoom(ratio) {
  return clamp(1 / (FIELD_COLUMNS * ratio * BASE_FRACTION), LIMITS.camMin, LIMITS.camMax);
}

// the comfort zoom of the standard scale: where the app opens, and the zoom
// above which size steps start to be damped (see stepDamp)
export const START_ZOOM = comfortZoom(RATIO.default);

// where the app opens in longitude: the middle of the standard field, so the
// view is pinned to the field, not to the caret (see text.fieldAim). The
// app-level settle corrects it after a load, where the block may sit elsewhere.
export const START_LON = ORIGIN.lon + (FIELD_COLUMNS / 2) * RATIO.default;

export function createView() {
  return {
    lon0: START_LON, // the middle of the field, not the text's start
    lat0: ORIGIN.lat,
    camZoom: START_ZOOM,
    grid: true,
    // where the camera is easing towards, and whether it still is. The camera
    // tracks the block's field (its assumed 80 columns, see text.fieldAim): it
    // holds in longitude so typing does not drag the text sideways, and follows
    // the line in latitude so a tall block scrolls.
    aimLon: START_LON, // same as lon0: nothing to ease towards on the first frame
    aimLat: ORIGIN.lat,
    following: false,
  };
}

export function reset() {
  return createView();
}

// Aim the camera at a point on the balloon: it will ease there over the next
// few frames. Called whenever the block's field moves -- a caret in a new line,
// a different block -- so the view settles rather than jumps. Longitude is eased
// the short way round, so crossing the +/-180 seam does not whip the balloon all
// the way about. Changed longitude is rare now (the field is a fixed offset from
// a block's origin), so in the common case only the latitude eases.
export function aimAt(view, lon, lat) {
  view.aimLon = lon;
  view.aimLat = lat;
  view.following = true;
  return view;
}

// Put the camera straight on a point, with no ease. For setting a view up --
// the app opening, a document loading -- where sliding in from wherever the
// camera happened to be would only be a distraction.
export function snapAim(view, lon, lat) {
  const la = clamp(lat, -LIMITS.latLimit, LIMITS.latLimit); // as aimAt would land
  view.aimLon = lon;
  view.aimLat = la;
  view.lon0 = lon;
  view.lat0 = la;
  view.following = false;
  return view;
}

// A font step is a similarity about the block's origin: the field, the text and
// the camera's view of them all scale by the same factor k (= newRatio/oldRatio,
// the inverse of the zoom compensation). Every glyph therefore keeps its exact
// screen position. We scale the camera's offset from the origin -- and its
// in-progress aim, so an ease already running continues in the scaled frame --
// instantaneously, because the zoom compensation lands instantaneously too; an
// eased re-aim would slide the text while the zoom had already jumped.
//
// In the settled case this lands exactly on the new fieldAim (the offset of the
// field centre, 40*ratio, scales to 40*newRatio), so it agrees with the plain
// re-aim there; and away from it, a view the user panned keeps its pan, which is
// what §4a asks of a font step ("change the font, not your framing").
export function scaleViewAbout(view, origin, k) {
  if (!k || k === 1) return view;
  view.lon0 = origin.lon + (view.lon0 - origin.lon) * k;
  view.lat0 = clamp(origin.lat + (view.lat0 - origin.lat) * k, -LIMITS.latLimit, LIMITS.latLimit);
  view.aimLon = origin.lon + (view.aimLon - origin.lon) * k;
  view.aimLat = clamp(origin.lat + (view.aimLat - origin.lat) * k, -LIMITS.latLimit, LIMITS.latLimit);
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

// How much to shrink one size step, for a camera at `camZoom`. At or below the
// standard reading zoom it is 1: a full step, the step the app has always used.
// Above it the step is damped, because the same fraction of a *bigger* picture
// is a bigger jump across the screen, and adjusting the size close in is the
// one place a coarse step hurts.
//
// The damping is the geometric mean of the two obvious rules -- a fixed
// fraction of the current zoom (1) and a fixed amount of zoom per notch
// (reading/camZoom). Taken literally, the first never gets fine enough up top
// and the second stretches the whole range to ~45 notches; halfway between them
// the near end is fine (a notch at the camera limit moves ~5% where it used to
// move ~16%) while the wheel still crosses the range in a couple of dozen
// turns. It is a smooth function of camZoom alone, so opposite steps still
// cancel while the zoom stands still.
// A font step must keep the text's on-screen size. The text's apparent size is
// proportional to ratio * camZoom (a glyph is `ratio` degrees of sphere, and the
// camera draws the sphere at camZoom), so to hold it while the font scales we
// scale the camera by the inverse: the new zoom is camZoom * oldRatio / newRatio.
// This is "proportional" compensation (docs/keymap-proposal.md §4a): it keeps a
// manual zoom, and reduces to the comfort zoom in the common case, since the app
// opens at comfortZoom(ratio) and nothing else moves the camera.
//
// The scale is exact (not damped) so the size really is held; the *step* it
// accompanies is damped (view.stepDamp), which is what decides how far the font
// moves per press. Clamped to the camera limits: at an extreme the font can
// outrun the zoom and the text does change size, which is the honest thing.
export function compensateFont(camZoom, oldRatio, newRatio) {
  if (!oldRatio || !newRatio) return camZoom;
  return clamp((camZoom * oldRatio) / newRatio, LIMITS.camMin, LIMITS.camMax);
}

export function stepDamp(camZoom) {
  return Math.min(1, Math.sqrt(START_ZOOM / camZoom));
}

// ctrl+wheel: camera zoom. `damp` in (0,1] scales a step down; the app passes
// stepDamp(camZoom), and 1 (the default) is the undamped step.
export function zoomCamera(view, deltaY, damp = 1) {
  view.camZoom = clamp(view.camZoom * Math.exp(-deltaY * LIMITS.camPerDelta * damp), LIMITS.camMin, LIMITS.camMax);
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

export function toggleGrid(view) {
  view.grid = !view.grid;
  return view;
}

// The balloon's screen radius in device px: a fraction of the short side, times
// the camera zoom.
export const balloonRadiusPx = (w, h, view) => BASE_FRACTION * Math.min(w, h) * view.camZoom;
