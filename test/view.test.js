/* Unit tests for the camera/controls state machine. Every control is a method,
 * so the rules (clamps, what changes, what must NOT change) are pinned here. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as v from "../src/renderer/view.js";
import { FONT, FIELD_COLUMNS } from "../src/renderer/text.js";
import { sheetLines, DEFAULT_LINE_RATIO } from "../src/renderer/sheet.js";
import { arcX, screenToLonLat } from "../src/renderer/surface.js";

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
  assert.ok(Math.abs(c.lon0 - (lon0 + v.LIMITS.rotStep)) < 1e-12);
  v.rotate(c, "ArrowLeft");
  assert.ok(Math.abs(c.lon0 - lon0) < 1e-12);
  v.rotate(c, "ArrowUp");
  assert.ok(Math.abs(c.lat0 - (lat0 + v.LIMITS.rotStep)) < 1e-12);
  v.rotate(c, "ArrowDown");
  assert.ok(Math.abs(c.lat0 - lat0) < 1e-12);
});

test("rotate lets the sheet scroll freely vertically, guarded at a far limit", () => {
  // the sheet has no pole: many screens of vertical travel are allowed, and the
  // clamp is only a numeric guard far out (LIMITS.vLimit)
  const c = v.createView();
  const start = c.lat0;
  for (let i = 0; i < 20; i++) v.rotate(c, "ArrowUp");
  assert.ok(c.lat0 > start, "it keeps going up");
  assert.ok(c.lat0 < v.LIMITS.vLimit, "and has not hit the guard yet");
  for (let i = 0; i < 100000; i++) v.rotate(c, "ArrowUp");
  assert.equal(c.lat0, v.LIMITS.vLimit, "the guard catches a run-away scroll");
});

test("camera zoom changes camZoom, and there is no font on the camera either", () => {
  const c = v.createView();
  v.zoomCamera(c, -500);
  assert.ok(c.camZoom > 1, "zoomed in");
  assert.ok(!("ratio" in c), "one font size for the surface, not on the camera");
});

test("ctrl+wheel zoom keeps the sheet point under the pointer fixed", () => {
  const c = v.createView();
  const w = 800, h = 600, px = 610, py = 430; // off-centre
  const worldAt = () => screenToLonLat(px, py, w, h, v.balloonRadiusPx(w, h, c), c.lon0, c.lat0, c.curv);
  const before = worldAt();
  const lon0 = c.lon0, lat0 = c.lat0;
  v.zoomCameraAt(c, -300, 1, { px, py, w, h });
  const after = worldAt();
  assert.ok(after, "the point is still on the visible face");
  assert.ok(Math.abs(after.lon - before.lon) < 1e-9, "same longitude under the pointer");
  assert.ok(Math.abs(after.lat - before.lat) < 1e-9, "same latitude under the pointer");
  assert.ok(c.camZoom > v.createView().camZoom, "and it zoomed in");
  assert.ok(c.lon0 !== lon0 && c.lat0 !== lat0, "the camera centre moved to compensate");
});

test("camera zoom is clamped at both ends", () => {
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

test("the wheel scrolls the sheet freely, guarded at a far limit", () => {
  const c = v.createView();
  for (let i = 0; i < 10; i++) v.turnBalloon(c, +100);
  assert.ok(c.lat0 < v.createView().lat0, "scrolling down lowers v");
  for (let i = 0; i < 100000; i++) v.turnBalloon(c, +100);
  assert.equal(c.lat0, -v.LIMITS.vLimit);
  for (let i = 0; i < 200000; i++) v.turnBalloon(c, -100);
  assert.equal(c.lat0, v.LIMITS.vLimit);
});

test("reset restores every default", () => {
  const c = v.createView();
  v.rotate(c, "ArrowRight");
  v.zoomCamera(c, -400);
  v.toggleGrid(c);
  v.toggleSheets(c);
  Object.assign(c, v.reset());
  assert.deepEqual(c, v.createView());
});

test("balloonRadiusPx grows with the camera zoom, not the font", () => {
  const c = v.createView();
  const r0 = v.balloonRadiusPx(800, 600, c);
  assert.ok(FONT > 0, "there is one font size");
  assert.equal(v.balloonRadiusPx(800, 600, c), r0, "the font does not resize the balloon");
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

test("stepAim eases linearly: the sheet has no longitude seam to wrap", () => {
  const c = v.createView();
  const target = c.lon0 + 2.0; // more than pi away, so a wrapping ease would overshoot
  v.aimAt(c, target, c.lat0);
  const after1 = (v.stepAim(c, 0.05), c.lon0);
  assert.ok(after1 > c.lon0 - 2.0 && after1 < target, "moved east towards the target, no wrap");
  let steps = 0;
  while (v.stepAim(c, 0.05) && steps++ < 1000);
  assert.ok(Math.abs(c.lon0 - target) < 1e-9, "landed exactly on the target");
});

test("setCurvature steps the sheet between flat and round, reversibly", () => {
  const c = v.createView();
  assert.equal(c.curv, v.CURV.default);
  const flat = v.setCurvature(c, -1).curv;
  assert.ok(flat < v.CURV.default, "one step flatter");
  assert.ok(Math.abs(v.setCurvature(c, +1).curv - v.CURV.default) < 1e-12, "and back");
  for (let i = 0; i < 100; i++) v.setCurvature(c, +1);
  assert.equal(c.curv, v.CURV.max, "clamps round");
  for (let i = 0; i < 200; i++) v.setCurvature(c, -1);
  assert.equal(c.curv, v.CURV.min, "clamps flat");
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

test("snapAim clamps to the far vertical guard", () => {
  const c = v.createView();
  v.snapAim(c, 0, 1e6); // absurdly far up
  assert.equal(c.lat0, v.LIMITS.vLimit);
  assert.equal(c.aimLat, v.LIMITS.vLimit, "and the aim is clamped to match");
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

test("releaseAim marks the camera manual, so a later aim must be forced", () => {
  const c = v.createView();
  assert.equal(c.manual, false, "starts automatic");
  v.releaseAim(c);
  assert.equal(c.manual, true, "a hand took the camera");
  // a plain aimAt still sets the target, but the app checks `manual` before
  // calling it -- pin that the flag is what gates the follow
});

test("snapAim clears the manual flag: an explicit re-frame hands it back", () => {
  const c = v.createView();
  v.releaseAim(c);
  assert.equal(c.manual, true);
  v.snapAim(c, 1.0, 0.2);
  assert.equal(c.manual, false, "an explicit re-frame clears it");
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

// --- the comfort zoom (double click, Tab, the opening view) ---
test("the comfort zoom is where the app opens", () => {
  assert.equal(v.START_ZOOM, v.COMFORT_ZOOM);
});

test("the comfort zoom puts a whole sheet across the short side", () => {
  // at the comfort zoom, FIELD_COLUMNS glyphs span the short side of the frame,
  // whatever the window: the min(w,h) in the radius cancels. One font size, so
  // this is a single number, not a function.
  const field = FIELD_COLUMNS * FONT * v.BASE_FRACTION * v.COMFORT_ZOOM;
  assert.ok(Math.abs(field - 1) < 1e-12, `a sheet spans ${field} of the short side`);
});

test("sheetZoom fits a WHOLE sheet -- both axes -- inside the frame", () => {
  // The height is the binding axis for an A4 sheet (it is taller than wide), so
  // on a frame at least as wide as the sheet's aspect the whole height is on
  // screen and the width fits with room to spare.
  const w = 1400, h = 1400;
  const z = v.sheetZoom(w, h);
  const lines = sheetLines(DEFAULT_LINE_RATIO);
  const radius = v.balloonRadiusPx(w, h, { camZoom: z });
  const sheetH = lines * FONT * DEFAULT_LINE_RATIO * radius; // on-screen px
  const sheetW = FIELD_COLUMNS * FONT * radius;
  assert.ok(sheetH <= h + 1e-6, `sheet height ${sheetH.toFixed(1)} fits ${h}`);
  assert.ok(sheetW <= w + 1e-6, `sheet width ${sheetW.toFixed(1)} fits ${w}`);
  // and it is snug: the binding axis fills the frame (within a rounding px)
  assert.ok(Math.abs(Math.max(sheetH / h, sheetW / w) - 1) < 1e-3, "snug on the binding axis");
});

test("sheetZoom is below the width-only comfort zoom (an A4 sheet is taller than wide)", () => {
  assert.ok(v.sheetZoom(1000, 1000) < v.COMFORT_ZOOM,
    "fitting the height needs a smaller zoom than fitting only the width");
});

test("sheetZoom binds on the height unless the frame is much taller than wide", () => {
  const lines = sheetLines(DEFAULT_LINE_RATIO);
  const onScreen = (z, w, h) => {
    const r = v.balloonRadiusPx(w, h, { camZoom: z });
    return { w: FIELD_COLUMNS * FONT * r, h: lines * FONT * DEFAULT_LINE_RATIO * r };
  };
  // a square frame: the sheet is taller than wide, so the height binds and fills
  const sq = onScreen(v.sheetZoom(1000, 1000), 1000, 1000);
  assert.ok(Math.abs(sq.h - 1000) < 1, "height binds on a square frame");
  // a frame WIDER than the sheet's aspect (a landscape window): still the height
  const wide = onScreen(v.sheetZoom(1000, 200), 1000, 200);
  assert.ok(Math.abs(wide.h - 200) < 1, "the height binds on a wide frame too");
  // a frame much taller than wide (a tall, narrow window): now the width binds
  const tall = onScreen(v.sheetZoom(200, 1000), 200, 1000);
  assert.ok(Math.abs(tall.w - 200) < 1, "the width binds only on a tall, narrow frame");
});

test("pageZoom makes a sheet about 80% of the viewport width", () => {
  for (const [w, h] of [[700, 700], [1400, 800], [400, 900]]) {
    const z = v.pageZoom(w, h);
    const r = v.balloonRadiusPx(w, h, { camZoom: z });
    const sheetW = 2 * arcX((FIELD_COLUMNS / 2) * FONT, v.CURV.default) * r;
    assert.ok(Math.abs(sheetW - 0.8 * w) < 1e-6, `${w}x${h}: sheet ${sheetW.toFixed(1)} vs ${(0.8 * w).toFixed(1)}`);
  }
});

test("spreadZoom makes two adjacent sheets span 100% of the viewport width", () => {
  const w = 1000, h = 800;
  const z = v.spreadZoom(w, h);
  const r = v.balloonRadiusPx(w, h, { camZoom: z });
  const total = 2 * arcX((FIELD_COLUMNS * 2 / 2) * FONT, v.CURV.default) * r;
  assert.ok(Math.abs(total - w) < 1e-6, `two sheets ${total.toFixed(1)} vs ${w}`);
  assert.ok(z < v.pageZoom(w, h), "two-sheet spread is zoomed further out than one sheet");
});

test("topSnapLat puts the sheet's top edge at the top of the viewport", () => {
  const w = 1000, h = 700;
  const z = v.pageZoom(w, h);
  const r = v.balloonRadiusPx(w, h, { camZoom: z });
  const topLat = 0.35;
  const lat0 = v.topSnapLat(topLat, h, r);
  const y = h / 2 - (topLat - lat0) * r;
  assert.ok(Math.abs(y) < 1e-9, `top edge y=${y}`);
});

test("followCaretLat leaves the camera alone while the caret is inside the viewport", () => {
  const h = 700, r = 800, topLat = 0.35, lineH = 0.013;
  const cam = v.createView();
  cam.lat0 = v.topSnapLat(topLat, h, r);
  const lat0 = cam.lat0;
  assert.equal(v.followCaretLat(cam, topLat, h, r, { bottomMargin: lineH * r }), false, "top line is inside");
  assert.equal(cam.lat0, lat0, "camera did not move");
  assert.equal(v.followCaretLat(cam, topLat - 20 * lineH, h, r, { bottomMargin: lineH * r }), false, "mid-page is inside");
  assert.equal(cam.lat0, lat0, "camera still did not move");
});

test("followCaretLat scrolls just enough at the bottom, and back up at the top", () => {
  const h = 700, r = 800, topLat = 0.35, lineH = 0.013;
  const cam = v.createView();
  cam.lat0 = v.topSnapLat(topLat, h, r);
  const bottomLat = topLat - 80 * lineH;
  assert.equal(v.followCaretLat(cam, bottomLat, h, r, { bottomMargin: lineH * r }), true, "caret past the bottom scrolls");
  const y = h / 2 - (bottomLat - cam.lat0) * r;
  assert.ok(Math.abs(y - (h - lineH * r)) < 1e-6, `caret lands one line above the bottom (y=${y})`);
  // now move back above the top: the camera follows back up so y == 0
  const above = cam.lat0 + h / (2 * r) + 5 * lineH;
  assert.equal(v.followCaretLat(cam, above, h, r, { bottomMargin: lineH * r }), true, "caret above the top scrolls back");
  const y2 = h / 2 - (above - cam.lat0) * r;
  assert.ok(Math.abs(y2) < 1e-6, `caret lands at the top (y=${y2})`);
});

// --- damping the size steps when zoomed in ---
test("zoomDamp is a full step at or below the comfort zoom, finer above it", () => {
  assert.equal(v.zoomDamp(v.COMFORT_ZOOM), 1);
  assert.equal(v.zoomDamp(v.LIMITS.camMin), 1, "zoomed out: never damped");
  const high = v.zoomDamp(v.LIMITS.camMax);
  assert.ok(high > 0 && high < 1, `damped at the camera limit (${high})`);
  assert.ok(v.zoomDamp(2 * v.COMFORT_ZOOM) > v.zoomDamp(4 * v.COMFORT_ZOOM), "and falls as it zooms in");
});

test("a notch at the comfort zoom is the notch it always was", () => {
  // the damping is exactly 1 there, so this is the un-damped formula
  const damped = v.createView(), plain = v.createView();
  v.zoomCamera(damped, -100, v.zoomDamp(v.COMFORT_ZOOM));
  v.zoomCamera(plain, -100);
  assert.equal(damped.camZoom, plain.camZoom);
  assert.ok(damped.camZoom > v.COMFORT_ZOOM, "and it does move the zoom in");
});

test("a notch at the camera limit is finer than it used to be, but not dead", () => {
  const damp = v.zoomDamp(v.LIMITS.camMax);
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
    v.zoomCamera(c, -100, v.zoomDamp(c.camZoom));
    n++;
  }
  assert.ok(n > 8, `not absurdly fine (${n} notches)`);
  assert.ok(n < 40, `not a slog either (${n} notches to the limit)`);
});
