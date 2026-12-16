/* Unit tests for the balloon geometry. These pin the conventions the shader
 * mirrors, so a sign error in either is caught here. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as s from "../sphere.js";

const near = (a, b, eps = 1e-9) => Math.abs(a - b) < eps;
const vnear = (a, b, eps = 1e-9) => a.every((v, i) => Math.abs(v - b[i]) < eps);

test("toUnit gives the unit vector, and lon/lat 0 is +z", () => {
  vnear(s.toUnit(0, 0), [0, 0, 1]);
  vnear(s.toUnit(Math.PI / 2, 0), [1, 0, 0], 1e-12); // +90 lon is +x
  vnear(s.toUnit(0, Math.PI / 2), [0, 1, 0], 1e-12); // +90 lat is +y (north)
  const n = s.toUnit(1.1, -0.7);
  assert.ok(near(s.dot(n, n), 1), "unit length");
});

test("fromUnit inverts toUnit", () => {
  for (const [lon, lat] of [[0, 0], [1.2, 0.4], [-2.5, -0.9], [3.0, 1.2]]) {
    const { lon: L, lat: A } = s.fromUnit(s.toUnit(lon, lat));
    assert.ok(near(s.angleDelta(L, lon), 0, 1e-9), `lon ${lon}`);
    assert.ok(near(A, lat, 1e-9), `lat ${lat}`);
  }
});

test("viewBasis is orthonormal and right-handed", () => {
  for (const [lon0, lat0] of [[0, 0], [0.8, 0.5], [-2.0, -0.6]]) {
    const { f, right, up } = s.viewBasis(lon0, lat0);
    for (const v of [f, right, up]) assert.ok(near(s.dot(v, v), 1, 1e-9));
    assert.ok(near(s.dot(f, right), 0, 1e-9));
    assert.ok(near(s.dot(f, up), 0, 1e-9));
    assert.ok(near(s.dot(right, up), 0, 1e-9));
  }
});

test("project: the point we look at lands at screen centre, on the front", () => {
  const p = s.project(0.7, -0.3, 0.7, -0.3);
  assert.ok(near(p.x, 0, 1e-9), "x centred");
  assert.ok(near(p.y, 0, 1e-9), "y centred");
  assert.ok(near(p.z, 1, 1e-9), "dead centre is nearest the camera");
});

test("project: right is +x on screen, up is +y, and z faces the camera", () => {
  // from the origin, a point to the east appears to the right
  const east = s.project(0.2, 0, 0, 0);
  assert.ok(east.x > 0, "east -> screen right");
  assert.ok(near(east.y, 0, 1e-9));
  assert.ok(east.z > 0, "front");
  // a point north appears above
  const north = s.project(0, 0.2, 0, 0);
  assert.ok(north.y > 0, "north -> screen up");
  assert.ok(near(north.x, 0, 1e-9));
  // the antipode is behind the camera
  const back = s.project(Math.PI, 0, 0, 0);
  assert.ok(back.z < 0, "antipode is the back hemisphere");
});

test("unproject inverts project on the front hemisphere", () => {
  for (const [lon, lat] of [[0.3, 0.2], [-0.6, -0.4], [1.0, 0.7]]) {
    const p = s.project(lon, lat, 0.1, 0.05);
    assert.ok(p.z > 0, "test point must be on the front");
    const back = s.unproject(p.x, p.y, 0.1, 0.05);
    assert.ok(near(s.angleDelta(back.lon, lon), 0, 1e-9), `lon ${lon}`);
    assert.ok(near(back.lat, lat, 1e-9), `lat ${lat}`);
  }
});

test("unproject returns null off the disc", () => {
  assert.equal(s.unproject(0.9, 0.9, 0, 0), null); // 0.81+0.81 > 1
  assert.equal(s.unproject(1.2, 0, 0, 0), null);
  assert.ok(s.unproject(0.5, 0.5, 0, 0), "inside the disc is fine");
});

test("screenToLonLat: the canvas centre is the view centre", () => {
  const w = 800, h = 600, R = 100;
  const ll = s.screenToLonLat(w / 2, h / 2, w, h, R, 0.4, -0.2);
  assert.ok(near(s.angleDelta(ll.lon, 0.4), 0, 1e-9));
  assert.ok(near(ll.lat, -0.2, 1e-9));
});

test("screenToLonLat: screen +x maps to the east of the view centre", () => {
  const w = 800, h = 600, R = 200;
  const ll = s.screenToLonLat(w / 2 + R * 0.3, h / 2, w, h, R, 0, 0);
  assert.ok(ll.lon > 0, "clicking right of centre is east");
});

test("isVisible agrees with project's z sign", () => {
  for (const [lon, lat] of [[0, 0], [2.0, 0], [Math.PI, 0], [0.5, -0.5]]) {
    assert.equal(s.isVisible(lon, lat, 0.1, 0.0), s.project(lon, lat, 0.1, 0.0).z > 0);
  }
  assert.ok(!s.isVisible(Math.PI, 0, 0, 0), "the antipode is hidden");
  assert.ok(s.isVisible(0, 0, 0, 0), "the view centre is visible");
});
