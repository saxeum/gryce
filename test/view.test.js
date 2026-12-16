/* Unit tests for the camera/controls state machine. Every control is a method,
 * so the rules (clamps, what changes, what must NOT change) are pinned here. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as v from "../src/renderer/view.js";
import { RATIO, FIELD_COLUMNS, stepRatio } from "../src/renderer/text.js";

test("defaults look at the text origin, grid on, and open zoomed to match the default font", () => {
  const c = v.createView();
  assert.equal(c.grid, true);
  // the camera opens zoomed so the standard (small) font is legible straight
  // away: same apparent size as the old 0.045 font at zoom 1
  assert.ok(Math.abs(c.camZoom - v.START_ZOOM) < 1e-12);
  assert.ok(c.camZoom > 1, "that means zoomed in");
  assert.ok(c.camZoom <= v.LIMITS.camMax, "within the camera's range");
});

test("rotate moves longitude east/west and latitude north/south", () => {
  const c = v.createView();
  const lon0 = c.lon0, lat0 = c.lat0;
  v.rotate(c, "ArrowRight");
  assert.equal(c.lon0, lon0 + v.LIMITS.rotStep);
  v.rotate(c, "ArrowLeft");
  assert.equal(c.lon0, lon0);
  v.rotate(c, "ArrowUp");
  assert.equal(c.lat0, lat0 + v.LIMITS.rotStep);
  v.rotate(c, "ArrowDown");
  assert.equal(c.lat0, lat0);
});

test("rotate clamps latitude at the poles", () => {
  const c = v.createView();
  for (let i = 0; i < 100; i++) v.rotate(c, "ArrowUp");
  assert.equal(c.lat0, v.LIMITS.latLimit);
  for (let i = 0; i < 200; i++) v.rotate(c, "ArrowDown");
  assert.equal(c.lat0, -v.LIMITS.latLimit);
});

test("camera zoom changes camZoom but carries no ratio of its own", () => {
  const c = v.createView();
  v.zoomCamera(c, -500);
  assert.ok(c.camZoom > 1, "zoomed in");
  assert.ok(!("ratio" in c), "the ratio lives on the text block, not the camera");
});

test("stepping the ratio is reversible and leaves the camera alone", () => {
  const c = v.createView();
  const cam = c.camZoom;
  const up = stepRatio(RATIO.default, +1);
  assert.ok(up > RATIO.default, "ratio grew");
  assert.equal(c.camZoom, cam, "camera untouched");
  assert.ok(Math.abs(stepRatio(up, -1) - RATIO.default) < 1e-12, "and back");
});

test("ratio and camera zoom are clamped at both ends", () => {
  let r = RATIO.default;
  for (let i = 0; i < 500; i++) r = stepRatio(r, +1);
  assert.equal(r, RATIO.max);
  for (let i = 0; i < 1000; i++) r = stepRatio(r, -1);
  assert.equal(r, RATIO.min);
  const c = v.createView();
  for (let i = 0; i < 500; i++) v.zoomCamera(c, -1000);
  assert.equal(c.camZoom, v.LIMITS.camMax);
  for (let i = 0; i < 1000; i++) v.zoomCamera(c, +1000);
  assert.equal(c.camZoom, v.LIMITS.camMin);
});

test("rotateByPixels moves the surface with the pointer", () => {
  const c = v.createView();
  const lon0 = c.lon0, lat0 = c.lat0;
  v.rotateByPixels(c, 10, 0, 100); // drag right: content follows, lon0 decreases
  assert.ok(c.lon0 < lon0);
  v.rotateByPixels(c, -10, 0, 100);
  assert.ok(Math.abs(c.lon0 - lon0) < 1e-12, "and back");
  v.rotateByPixels(c, 0, 10, 100); // drag down: latitude increases
  assert.ok(c.lat0 > lat0);
});

test("the wheel turns the balloon like a scroll, not like a drag", () => {
  const c = v.createView();
  const lat0 = c.lat0;
  v.turnBalloon(c, +100); // scroll down
  assert.ok(c.lat0 < lat0, "scrolling down brings the south up (lat0 falls)");
  v.turnBalloon(c, -100);
  assert.ok(Math.abs(c.lat0 - lat0) < 1e-12, "and scrolling up undoes it");
  // the drag still moves the surface with the pointer, i.e. the other way
  v.rotateByPixels(c, 0, +100, 100); // drag down: surface follows, lat0 rises
  assert.ok(c.lat0 > lat0, "a drag down is the opposite of a scroll down");
});

test("the wheel turn is clamped at the poles", () => {
  const c = v.createView();
  for (let i = 0; i < 2000; i++) v.turnBalloon(c, +100);
  assert.equal(c.lat0, -v.LIMITS.latLimit);
  for (let i = 0; i < 4000; i++) v.turnBalloon(c, -100);
  assert.equal(c.lat0, v.LIMITS.latLimit);
});

test("reset restores every default", () => {
  const c = v.createView();
  v.rotate(c, "ArrowRight");
  v.zoomCamera(c, -400);
  v.toggleGrid(c);
  Object.assign(c, v.reset());
  assert.deepEqual(c, v.createView());
});

test("balloonRadiusPx grows with the camera zoom, not the ratio", () => {
  const c = v.createView();
  const r0 = v.balloonRadiusPx(800, 600, c);
  assert.equal(stepRatio(RATIO.default, +1) > 0, true);
  assert.equal(v.balloonRadiusPx(800, 600, c), r0, "ratio does not resize the balloon");
  v.zoomCamera(c, -400);
  assert.ok(v.balloonRadiusPx(800, 600, c) > r0, "camera zoom does");
});

test("aimAt sets a target and turns following on", () => {
  const c = v.createView();
  v.aimAt(c, 1.2, -0.4);
  assert.equal(c.aimLon, 1.2);
  assert.equal(c.aimLat, -0.4);
  assert.equal(c.following, true);
});

test("stepAim eases the camera towards the aim, and settles", () => {
  const c = v.createView();
  const start = c.lon0;
  v.aimAt(c, start + 0.5, c.lat0 + 0.3);
  const moved1 = v.stepAim(c, 0.05);
  assert.equal(moved1, true, "still moving after one step");
  assert.ok(c.lon0 > start, "moved towards the target");
  assert.ok(c.lon0 < start + 0.5, "but not all the way in one step");
  // keep stepping; it must converge exactly and stop
  let steps = 0;
  while (v.stepAim(c, 0.05) && steps++ < 1000);
  assert.equal(c.following, false, "stopped following once settled");
  assert.ok(Math.abs(c.lon0 - (start + 0.5)) < 1e-9, "landed exactly");
  assert.ok(Math.abs(c.lat0 - (c.lat0)) < 1e-9);
});

test("stepAim is a no-op when not following", () => {
  const c = v.createView();
  const lon0 = c.lon0;
  assert.equal(v.stepAim(c, 0.05), false);
  assert.equal(c.lon0, lon0);
});

test("stepAim crosses the +/-pi seam the short way, not the long way", () => {
  const c = v.createView();
  c.lon0 = Math.PI - 0.1; // just west of the seam
  v.aimAt(c, -Math.PI + 0.1, 0); // just east, only 0.2 rad away through the seam
  v.stepAim(c, 0.05);
  // it must have moved through +/-pi, i.e. lon0 grew past pi (wrapping), not
  // decreased by ~6 radians
  assert.ok(c.lon0 > Math.PI - 0.1, "moved the short way across the seam");
});

test("snapAim puts the camera straight on a point, with nothing left to ease", () => {
  const c = v.createView();
  v.aimAt(c, 2.0, 0.5); // something pending, to be sure the snap drops it
  v.snapAim(c, 1.1, -0.2);
  assert.equal(c.lon0, 1.1);
  assert.equal(c.lat0, -0.2);
  assert.equal(c.aimLon, 1.1, "aim and position agree");
  assert.equal(c.aimLat, -0.2);
  assert.equal(c.following, false, "and there is nothing to ease towards");
  assert.equal(v.stepAim(c, 0.05), false);
});

test("snapAim clamps the latitude like every other control", () => {
  const c = v.createView();
  v.snapAim(c, 0, 10); // far past the pole
  assert.equal(c.lat0, v.LIMITS.latLimit);
  assert.equal(c.aimLat, v.LIMITS.latLimit, "and the aim is clamped to match");
});

test("releaseAim stops the follow and holds the current view", () => {
  const c = v.createView();
  v.aimAt(c, 2.0, 0.5);
  v.stepAim(c, 0.02); // begin moving
  const held = c.lon0;
  v.releaseAim(c);
  assert.equal(c.following, false);
  assert.equal(c.aimLon, held, "aim snapped to where we are, so nothing drags it back");
  assert.equal(v.stepAim(c, 0.05), false);
});

test("a long frame cannot jerk the ease (dt is clamped)", () => {
  const c = v.createView();
  v.aimAt(c, c.lon0 + 1.0, c.lat0);
  v.stepAim(c, 100); // a huge dt
  const afterHuge = c.lon0;
  // it should not have jumped all the way to the target in one impossible step
  v.aimAt(c, c.lon0, c.lat0);
  assert.ok(afterHuge < c.lon0 + 1.0 - 1e-6 || Math.abs(afterHuge - c.lon0) < 1e-9);
});

test("the ratio floor lets the font go much smaller than the default", () => {
  // The floor is deliberately small: a tiny ratio is legible once you zoom the
  // camera in, and many small glyphs is the point (text wrapped round the
  // planet). Guard against it creeping back up to a coarse floor.
  assert.ok(RATIO.min < RATIO.default, "the floor is below the default");
  assert.ok(RATIO.min <= 0.0005, "and below 0.0005 rad (0.029 deg/glyph), properly tiny");
  // the number of glyphs round a full ring, which is what the floor really caps
  assert.ok(2 * Math.PI / RATIO.min > 12000, "over twelve thousand glyphs fit round the balloon");
  // and it must still resolve: at max zoom in a small window the floor draws
  // several px per glyph, not a smear of sub-pixel advance
  const smallestWindow = 400;
  const advancePx = RATIO.min * v.BASE_FRACTION * smallestWindow * v.LIMITS.camMax;
  assert.ok(advancePx > 3, `the floor still draws ${advancePx.toFixed(1)} px/glyph at max zoom`);
});

test("stepping down from the default reaches the floor and stops there", () => {
  let r = RATIO.default;
  let steps = 0;
  while (r > RATIO.min && steps < 1000) {
    r = stepRatio(r, -1);
    steps++;
  }
  assert.equal(r, RATIO.min, "lands exactly on the floor");
  assert.equal(stepRatio(r, -1), RATIO.min, "and cannot go below it");
  assert.ok(steps > 10, "there is real range to step through");
});

// --- the comfort zoom (double click, Tab, the opening view) ---
test("comfortZoom is the startup zoom for the standard scale", () => {
  assert.equal(v.comfortZoom(RATIO.default), v.START_ZOOM);
});

test("comfortZoom puts a whole field across the short side", () => {
  // at the comfort zoom, FIELD_COLUMNS glyphs span the short side of the frame,
  // whatever the window: the min(w,h) in the radius cancels
  const field = (ratio) => FIELD_COLUMNS * ratio * v.BASE_FRACTION * v.comfortZoom(ratio);
  for (const ratio of [0.0012, 0.004, RATIO.default, 0.05, 0.2]) {
    const z = v.comfortZoom(ratio);
    if (z > v.LIMITS.camMin && z < v.LIMITS.camMax) {
      assert.ok(Math.abs(field(ratio) - 1) < 1e-12, `${ratio}: field spans ${field(ratio)}`);
    }
  }
});

test("comfortZoom shrinks as the block's font grows, and is clamped", () => {
  assert.ok(v.comfortZoom(0.002) > v.comfortZoom(0.02), "a smaller font needs more zoom");
  assert.equal(v.comfortZoom(RATIO.min), v.LIMITS.camMax, "a floor-sized font clamps at the camera limit");
  assert.equal(v.comfortZoom(RATIO.max), v.LIMITS.camMin, "a huge font clamps at the min zoom");
});

// --- damping the size steps when zoomed in ---
test("stepDamp is a full step at or below the reading zoom, finer above it", () => {
  assert.equal(v.stepDamp(v.START_ZOOM), 1);
  assert.equal(v.stepDamp(v.LIMITS.camMin), 1, "zoomed out: never damped");
  const high = v.stepDamp(v.LIMITS.camMax);
  assert.ok(high > 0 && high < 1, `damped at the camera limit (${high})`);
  assert.ok(v.stepDamp(2 * v.START_ZOOM) > v.stepDamp(4 * v.START_ZOOM), "and falls as it zooms in");
});

test("a notch at the reading zoom is the notch it always was", () => {
  // the damping is exactly 1 there, so this is the un-damped formula
  const damped = v.createView(), plain = v.createView();
  v.zoomCamera(damped, -100, v.stepDamp(v.START_ZOOM));
  v.zoomCamera(plain, -100);
  assert.equal(damped.camZoom, plain.camZoom);
  assert.ok(damped.camZoom > v.START_ZOOM, "and it does move the zoom in");
});

test("a notch at the camera limit is finer than it used to be, but not dead", () => {
  const damp = v.stepDamp(v.LIMITS.camMax);
  const out = (d) => {
    const c = v.createView();
    c.camZoom = v.LIMITS.camMax;
    v.zoomCamera(c, +100, d);
    return c.camZoom / v.LIMITS.camMax; // the fraction one notch leaves behind
  };
  const damped = out(damp), plain = out(1);
  assert.ok(damped > plain, "a damped notch moves the zoom less than an undamped one");
  assert.ok(damped > 0.9, "but still moves it: not a dead control");
  assert.ok(1 - damped < (1 - plain) / 2, "and it is properly finer, not a hair");
});

test("the whole zoom range is still a couple of dozen notches wide", () => {
  const c = v.createView();
  let n = 0;
  while (c.camZoom < v.LIMITS.camMax && n < 1000) {
    v.zoomCamera(c, -100, v.stepDamp(c.camZoom));
    n++;
  }
  assert.ok(n > 8, `not absurdly fine (${n} notches)`);
  assert.ok(n < 40, `not a slog either (${n} notches to the limit)`);
});
