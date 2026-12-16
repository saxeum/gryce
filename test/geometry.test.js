/* Unit tests for the vertex buffers: the mapping from the model to triangles. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as g from "../src/renderer/geometry.js";
import { metrics } from "../src/renderer/text.js";

const cell = { u0: 0, v0: 0, u1: 1, v1: 1 };
const stride = 4; // floats per vertex: lon, lat, u, v
// buffers are Float32Array: compare with a float32-sized tolerance
const EPS = 1e-6;
const near = (a, b) => Math.abs(a - b) < EPS;
const verts = (buf) => {
  const out = [];
  for (let i = 0; i < buf.length; i += stride) out.push([buf[i], buf[i + 1], buf[i + 2], buf[i + 3]]);
  return out;
};

test("a glyph quad is 6 vertices / 2 triangles, wound as a rectangle", () => {
  const q = g.glyphQuad(1, 2, 0.5, 1, cell);
  assert.equal(q.length, 6 * stride);
  const v = verts(q);
  // every vertex carries the uv it should
  for (const p of v) assert.ok(p[2] === 0 || p[2] === 1);
  // the lon span is exactly the glyph width, the lat span the line height
  const lons = v.map((p) => p[0]);
  const lats = v.map((p) => p[1]);
  assert.ok(near(Math.max(...lons) - Math.min(...lons), 0.5));
  assert.ok(near(Math.max(...lats) - Math.min(...lats), 1));
});

test("glyph quad uv order matches the corners (u0v0 top-left)", () => {
  const q = g.glyphQuad(0, 0, 1, 1, { u0: 0.1, v0: 0.2, u1: 0.3, v1: 0.4 });
  const v = verts(q);
  const want = (p, q) => p.every((x, i) => near(x, q[i]));
  assert.ok(want(v[0], [0, 0, 0.1, 0.2]), "top-left");
  assert.ok(want(v[1], [0, -1, 0.1, 0.4]), "bottom-left");
  assert.ok(want(v[2], [1, 0, 0.3, 0.2]), "top-right");
});

test("textBuffer emits 6 vertices per glyph and nothing for newlines", () => {
  const m = metrics(0.05, 1.5);
  const buf = g.textBuffer("ab\nc", m, () => cell);
  assert.equal(buf.length, 3 * 6 * stride, "3 glyphs, newline ignored");
});

test("textBuffer places glyphs exactly where the model says", () => {
  const m = metrics(0.05, 1.5);
  const buf = g.textBuffer("abc", m, () => cell);
  const v = verts(buf);
  // top-left corner of glyph 0, 1, 2 are at successive advances
  assert.ok(near(v[6][0] - v[0][0], m.advance));
  assert.ok(near(v[12][0] - v[0][0], 2 * m.advance));
});

test("graticule is non-empty, has both meridian and parallel families", () => {
  const buf = g.graticule();
  assert.ok(buf.length > 0);
  assert.equal(buf.length % (6 * stride), 0, "whole quads");
  // latitudes present: some vertices sit at latitudes other than the meridians'
  const lats = new Set(verts(buf).map((p) => Math.round(p[1] * 1000)));
  assert.ok(lats.size > 16, "several latitude bands");
});

test("a rung is a hairline: width is 2*halfRad, well under the grid spacing", () => {
  const half = 0.0012;
  const q = g.rung(0, 0, 0.1, 0, half); // a horizontal segment, 0.1 rad long
  const v = verts(q);
  const lats = v.map((p) => p[1]);
  const width = Math.max(...lats) - Math.min(...lats);
  assert.ok(near(width, 2 * half), `width ${width} == 2*halfRad`);
  const spacing = (15 * Math.PI) / 180;
  assert.ok(width < spacing / 50, "a hairline against the 15-degree grid");
});

test("a rung spans the two endpoints it is given", () => {
  const q = g.rung(-0.2, 0, 0.3, 0, 0.001);
  const lons = verts(q).map((p) => p[0]);
  assert.ok(near(Math.min(...lons), -0.2));
  assert.ok(near(Math.max(...lons), 0.3));
});

test("concat packs quads with no gaps", () => {
  const a = g.glyphQuad(0, 0, 1, 1, cell);
  const b = g.glyphQuad(2, 0, 1, 1, cell);
  const c = g.concat([a, b]);
  assert.equal(c.length, a.length + b.length);
  assert.deepEqual([...c.slice(0, a.length)], [...a]);
});
