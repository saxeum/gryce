/* Unit tests for the vertex buffers: the mapping from the model to triangles. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as g from "../src/renderer/geometry.js";
import { metrics } from "../src/renderer/text.js";
import * as sheet from "../src/renderer/sheet.js";

const cell = { u0: 0, v0: 0, u1: 1, v1: 1 };
const stride = g.STRIDE; // floats per vertex: lon, lat, u, v, r, g, b, a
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

test("per-vertex colour: default is white, and a tint is carried on all 6 verts", () => {
  const white = g.glyphQuad(0, 0, 1, 1, cell);
  for (let i = 4; i < white.length; i += stride) {
    assert.deepEqual([white[i], white[i + 1], white[i + 2], white[i + 3]], g.WHITE);
  }
  const tinted = g.glyphQuad(0, 0, 1, 1, cell, [1, 0, 0.5, 1]);
  for (let i = 4; i < tinted.length; i += stride) {
    assert.ok(near(tinted[i], 1) && near(tinted[i + 1], 0) && near(tinted[i + 2], 0.5));
  }
});

test("gridBuffer lays cells out as (row, col) glyph slots", () => {
  const m = metrics(0.05, 1.5);
  const cells = [
    [{ ch: "a", hl: 0 }, { ch: "b", hl: 0 }],
    [{ ch: "c", hl: 0 }, null],
  ];
  const buf = g.gridBuffer(cells, m, () => cell, { lon: 0, lat: 0 });
  assert.equal(buf.length, 3 * 6 * stride, "3 non-blank cells draw");
  const v = verts(buf);
  // the first vertex of each quad: quad 0 'a', quad 1 'b', quad 2 'c'
  const topLeft = [v[0], v[6], v[12]];
  // 'b' is one advance right of 'a'; 'c' is one line height below 'a'
  assert.ok(near(topLeft[1][0] - topLeft[0][0], m.advance), "col 1 is one advance along");
  assert.ok(near(topLeft[2][1], -m.lineH), "row 1 is one line height below");
});

test("gridBuffer maps each cell's hl to a colour", () => {
  const m = metrics(0.05, 1.5);
  const colours = { 1: [1, 0, 0, 1], 2: [0, 1, 0, 1] };
  const cells = [[{ ch: "x", hl: 1 }, { ch: "y", hl: 2 }]];
  const buf = g.gridBuffer(cells, m, () => cell, { lon: 0, lat: 0 }, (cell) => colours[cell.hl] || g.WHITE);
  const v = verts(buf);
  const vc = (i) => { const o = i * stride; return [buf[o + 4], buf[o + 5], buf[o + 6]]; };
  assert.deepEqual(vc(0), [1, 0, 0], "the first cell takes hl 1's red");
  assert.deepEqual(vc(6), [0, 1, 0], "the second takes hl 2's green");
});

test("gridBuffer skips cells the atlas cannot draw but keeps columns aligned", () => {
  const m = metrics(0.05, 1.5);
  // a tab the atlas lacks, then 'z': the tab still consumes a column
  const cells = [[{ ch: "\t", hl: 0 }, { ch: "z", hl: 0 }]];
  const buf = g.gridBuffer(cells, m, (ch) => (ch === "\t" ? null : cell), { lon: 0, lat: 0 });
  assert.equal(buf.length, 6 * stride, "only 'z' draws");
  assert.ok(near(buf[0], m.advance), "'z' sits at col 1, not col 0");
});

test("rgbaFromInt unpacks a Neovim 24-bit colour", () => {
  assert.deepEqual(g.rgbaFromInt(0xff0000), [1, 0, 0, 1]);
  assert.deepEqual(g.rgbaFromInt(0x00ff00), [0, 1, 0, 1]);
  const c = g.rgbaFromInt(10198692); // a Comment fg
  assert.equal(c.length, 4);
  assert.ok(c[0] > 0 && c[0] < 1);
  assert.equal(g.rgbaFromInt(undefined), null, "no colour -> null, so the caller can fall back");
});

test("gridBackgrounds draws a quad only where a cell sets a background", () => {
  const m = metrics(0.05, 1.5);
  const cells = [[
    { ch: "a", hl: 0 },                            // default bg: no quad
    { ch: "b", hl: 49, background: 0x00ff00 },     // selected: a quad
  ]];
  const buf = g.gridBackgrounds(cells, m, { lon: 0, lat: 0 }, () => [0, 1, 0, 1], null);
  assert.equal(buf.length, 6 * stride, "one background quad for the selected cell");
  assert.ok(near(buf[0], m.advance), "the quad sits at the selected cell's column");
});

test("merge joins buffers of any length, measuring each (not one-quad-per-element)", () => {
  const a = new Float32Array([1, 2, 3]);
  const b = new Float32Array([4, 5]);
  const c = new Float32Array([]);
  const out = g.merge([a, b, c]);
  assert.equal(out.length, 5);
  assert.deepEqual([...out], [1, 2, 3, 4, 5]);
});

test("merge joins the multi-quad output of pageFill and pageBorder", () => {
  const corners = sheet.sheetCorners(0, 0, metrics());
  const fill = g.pageFill(corners, 24);
  const border = g.pageBorder(corners, 0.0012, 24);
  assert.ok(fill.length > 6 * g.STRIDE, "a fill is many quads, not one");
  const out = g.merge([fill, border]);
  assert.equal(out.length, fill.length + border.length, "every float is copied");
  assert.deepEqual([...out.slice(fill.length, fill.length + 8)], [...border.slice(0, 8)]);
});
