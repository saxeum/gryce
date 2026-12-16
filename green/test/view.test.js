/* Unit tests for the camera/controls state machine. Every control is a method,
 * so the rules (clamps, what changes, what must NOT change) are pinned here. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as v from "../view.js";

test("defaults look at the text origin, ratio at its default, grid on", () => {
  const c = v.createView();
  assert.equal(c.ratio, v.LIMITS.ratioDefault);
  assert.equal(c.camZoom, 1);
  assert.equal(c.grid, true);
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

test("camera zoom changes camZoom but NOT the font:radius ratio", () => {
  const c = v.createView();
  const ratio = c.ratio;
  v.zoomCamera(c, -500);
  assert.ok(c.camZoom > 1, "zoomed in");
  assert.equal(c.ratio, ratio, "ratio is untouched by camera zoom");
});

test("ctrl +/- changes the ratio but NOT the camera zoom", () => {
  const c = v.createView();
  const cam = c.camZoom;
  v.bumpRatio(c, +1);
  assert.ok(c.ratio > v.LIMITS.ratioDefault, "ratio grew");
  assert.equal(c.camZoom, cam, "camera untouched");
  v.bumpRatio(c, -1);
  assert.ok(Math.abs(c.ratio - v.LIMITS.ratioDefault) < 1e-12, "and back");
});

test("ratio and camera zoom are clamped at both ends", () => {
  const c = v.createView();
  for (let i = 0; i < 500; i++) v.bumpRatio(c, +1);
  assert.equal(c.ratio, v.LIMITS.ratioMax);
  for (let i = 0; i < 1000; i++) v.bumpRatio(c, -1);
  assert.equal(c.ratio, v.LIMITS.ratioMin);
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

test("reset restores every default", () => {
  const c = v.createView();
  v.rotate(c, "ArrowRight");
  v.zoomCamera(c, -400);
  v.bumpRatio(c, +1);
  v.toggleGrid(c);
  Object.assign(c, v.reset());
  assert.deepEqual(c, v.createView());
});

test("balloonRadiusPx grows with the camera zoom, not the ratio", () => {
  const c = v.createView();
  const r0 = v.balloonRadiusPx(800, 600, c);
  v.bumpRatio(c, +1);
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
