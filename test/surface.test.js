/* Unit tests for the curved-sheet geometry. These pin the conventions the
 * shader mirrors (gryce.vert), so a sign error in either is caught here. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as s from "../src/renderer/surface.js";

const near = (a, b, eps = 1e-9) => Math.abs(a - b) < eps;

test("flat (k=0): the sheet is an identity map", () => {
  const p = s.project(1.2, -0.4, 0.3, 0.1, 0);
  assert.ok(near(p.x, 0.9), "x is the plain arc offset");
  assert.ok(near(p.y, -0.5), "y is the plain height offset");
  assert.ok(near(p.z, 1), "the flat sheet always faces the viewer");
});

test("project: the view centre lands at screen centre, on the near face", () => {
  const p = s.project(0.7, -0.3, 0.7, -0.3, 0.5);
  assert.ok(near(p.x, 0, 1e-9), "x centred");
  assert.ok(near(p.y, 0, 1e-9), "y centred");
  assert.ok(near(p.z, 1, 1e-9), "dead centre is nearest the viewer");
});

test("project: right is +x on screen, up is +y, and depth falls off the centre", () => {
  const east = s.project(0.2, 0, 0, 0, 0.5);
  assert.ok(east.x > 0, "east -> screen right");
  assert.ok(near(east.y, 0, 1e-9));
  assert.ok(east.z > 0, "near face");
  const north = s.project(0, 0.2, 0, 0, 0.5);
  assert.ok(north.y > 0, "north -> screen up");
  assert.ok(near(north.x, 0, 1e-9));
  // depth is maximal at the centre and falls towards the limb
  assert.ok(s.project(0, 0, 0, 0, 0.5).z > s.project(1.0, 0, 0, 0, 0.5).z, "centre is nearest");
});

test("vertical is uniform: a row's height does not depend on v (no pole pinch)", () => {
  // the whole point over the sphere: screen-y is linear in v at every latitude
  for (const k of [0, 0.3, 1.0]) {
    const a = s.project(0.4, 0.0, 0, 0, k).y;
    const b = s.project(0.4, 1.0, 0, 0, k).y;
    const c = s.project(0.4, -1.0, 0, 0, k).y;
    assert.ok(near(b - a, 1.0, 1e-12), `k=${k}: one radian of v is one unit of y`);
    assert.ok(near(a - c, 1.0, 1e-12), `k=${k}: and symmetric below`);
  }
});

test("unproject inverts project on the near face", () => {
  for (const k of [0, 0.3, 1.0]) {
    for (const [u, v] of [[0.3, 0.2], [-0.6, -0.4], [1.0, 0.7]]) {
      const p = s.project(u, v, 0.1, 0.05, k);
      assert.ok(p.z > 0, "test point must be on the near face");
      const back = s.unproject(p.x, p.y, 0.1, 0.05, k);
      assert.ok(near(back.lon, u, 1e-9), `k=${k} u ${u}`);
      assert.ok(near(back.lat, v, 1e-9), `k=${k} v ${v}`);
    }
  }
});

test("unproject returns null past the limb (the far face)", () => {
  // at k=1 the limb is where k*x = 1
  assert.equal(s.unproject(1.0, 0, 0, 0, 1), null);
  assert.equal(s.unproject(2.0, 0, 0, 0, 1), null);
  assert.ok(s.unproject(0.5, 0.5, 0, 0, 1), "inside the near face is fine");
});

test("screenToLonLat: the canvas centre is the view centre", () => {
  const w = 800, h = 600, R = 100;
  const ll = s.screenToLonLat(w / 2, h / 2, w, h, R, 0.4, -0.2, 0.5);
  assert.ok(near(ll.lon, 0.4), "centre u");
  assert.ok(near(ll.lat, -0.2), "centre v");
});

test("screenToLonLat: screen +x maps to the east of the view centre", () => {
  const w = 800, h = 600, R = 200;
  const ll = s.screenToLonLat(w / 2 + R * 0.3, h / 2, w, h, R, 0, 0, 0.5);
  assert.ok(ll.lon > 0, "clicking right of centre is east");
});

test("isVisible agrees with project's z sign", () => {
  for (const [u, v] of [[0, 0], [1.0, 0], [3.0, 0], [0.5, -0.5]]) {
    assert.equal(s.isVisible(u, v, 0.1, 0.0, 0.5), s.project(u, v, 0.1, 0.0, 0.5).z > 0);
  }
  assert.ok(s.isVisible(0, 0, 0, 0, 0.5), "the view centre is visible");
});

test("visibleHalfSpan widens with curvature, and is the plain half-width when flat", () => {
  assert.ok(near(s.visibleHalfSpan(1.0, 0), 1.0), "flat: the screen maps straight to arc");
  assert.ok(s.visibleHalfSpan(1.0, 0.5) > 1.0, "curved: you see further round the bend");
  assert.ok(near(s.visibleHalfSpan(3.0, 1.0), Math.PI / 2), "a tight curve shows the whole near face");
});

test("arcX is continuous and continuous-in-k at the centre", () => {
  // the derivative at d=0 is 1 for every k, so the middle of the screen is the
  // same size whatever the curvature -- curvature only bites towards the edges
  const h = 1e-6;
  for (const k of [0, 0.3, 1.0]) {
    const slope = (s.arcX(h, k) - s.arcX(-h, k)) / (2 * h);
    assert.ok(near(slope, 1, 1e-5), `k=${k}: unit slope at the centre`);
  }
});

test("stepCurv is reversible and clamped", () => {
  const up = s.stepCurv(s.CURV.default, +1);
  assert.ok(up > s.CURV.default);
  assert.ok(near(s.stepCurv(up, -1), s.CURV.default, 1e-12), "and back");
  assert.equal(s.stepCurv(s.CURV.max, +1), s.CURV.max);
  assert.equal(s.stepCurv(s.CURV.min, -1), s.CURV.min);
});

// --- angles as degrees, minutes and seconds ---
const D = Math.PI / 180;

test("formatAngle writes degrees, minutes and seconds with a hemisphere", () => {
  assert.equal(s.formatAngle(0, "lat"), "N0\u00b000'00\"");
  assert.equal(s.formatAngle(51.5 * D, "lat"), "N51\u00b030'00\"");
  assert.equal(s.formatAngle(-33.8688 * D, "lat"), "S33\u00b052'08\"");
});

test("formatAngle uses E/W for longitude", () => {
  assert.equal(s.formatAngle(0.5 * D + 0 * D, "lon"), "E0\u00b030'00\"");
  assert.equal(s.formatAngle(-0.85, "lon"), "W48\u00b042'05\"");
});

test("formatAngle carries rounding into the next minute and degree", () => {
  assert.equal(s.formatAngle((10 + 59.9999 / 60) * D, "lon"), "E11\u00b000'00\"");
});
