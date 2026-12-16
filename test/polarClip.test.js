/* Unit tests for the polar-clipboard layout. Pure geometry: no GL, no DOM. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as p from "../src/renderer/polarClip.js";

// true angular distance between two lon/lat points, in radians
const angDist = (a, b) =>
  Math.acos(Math.min(1, Math.max(-1, Math.sin(a.lat) * Math.sin(b.lat) + Math.cos(a.lat) * Math.cos(b.lat) * Math.cos(a.lon - b.lon))));

test("clipLines splits on newlines and tolerates CRLF", () => {
  assert.deepEqual(p.clipLines("a\nb"), ["a", "b"]);
  assert.deepEqual(p.clipLines("a\r\nb"), ["a", "b"]);
  assert.deepEqual(p.clipLines(""), [""]);
  assert.deepEqual(p.clipLines(null), [""]);
});

test("a line's characters all sit at one latitude (a parallel of the pole)", () => {
  const lat = 1.2;
  const pts = p.ring(0, lat, [..."abcdefgh"]);
  for (const q of pts) assert.equal(q.lat, lat, "same latitude");
});

test("the ring winds evenly around the pole: bearings are distinct", () => {
  const pts = p.ring(0, 1.2, [..."abcd"]);
  const lons = pts.map((q) => ((q.lon % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2));
  assert.equal(new Set(lons.map((l) => l.toFixed(4))).size, 4, "each character at its own bearing");
  assert.ok(Math.max(...lons) > 1 && Math.min(...lons) < 1, "the ring spans well past the start");
});

test("a single character does not spin the ring", () => {
  const [q] = p.ring(0.5, 1.1, ["x"]);
  assert.equal(q.lon, 0.5, "sits on the pole's meridian");
  assert.equal(q.lat, 1.1);
});

test("the last line is the outermost ring; earlier lines sit nearer the pole", () => {
  const l = p.layout("ab\ncd", { scale: 1 }).glyphs;
  const line0 = l[0].lat, line1 = l[2].lat;
  assert.ok(line0 > line1, "line 0 is nearer the pole (higher latitude) than line 1");
  // the last line reaches the full cap; lines above it step in by one gap each
  assert.ok(Math.abs(line1 - (p.poleLat() - p.POLAR.capDeg * (Math.PI / 180))) < 1e-9, "the last line is the cap edge");
  assert.ok(Math.abs(line0 - line1 - p.POLAR.lineDeg * (Math.PI / 180)) < 1e-9, "lines are one gap apart");
});

test("scale shrinks the cap toward the pole", () => {
  const big = p.layout("abcdefgh", { scale: 1.0 });
  const small = p.layout("abcdefgh", { scale: 0.3 });
  // a single-line clipboard: its one ring is the outermost, at capDeg*scale
  assert.ok(small.glyphs[0].lat > big.glyphs[0].lat, "the scaled-down ring is nearer the pole");
  assert.ok(Math.abs(small.capDeg - big.capDeg * 0.3) < 1e-9, "capDeg scales too");
});

test("scale is clamped at both ends", () => {
  assert.equal(p.clampScale(999), p.POLAR.scaleMax);
  assert.equal(p.clampScale(-5), p.POLAR.scaleMin);
  assert.equal(p.stepScale(p.POLAR.scaleMax, +1), p.POLAR.scaleMax);
  assert.equal(p.stepScale(p.POLAR.scaleMin, -1), p.POLAR.scaleMin);
});

test("stepping the scale is reversible", () => {
  const up = p.stepScale(p.POLAR.default, +1);
  assert.ok(up > p.POLAR.default);
  assert.ok(Math.abs(p.stepScale(up, -1) - p.POLAR.default) < 1e-12);
});

test("the layout never runs past the pole onto the far side", () => {
  const { glyphs } = p.layout(Array.from({ length: 20 }, () => "x").join("\n"));
  for (const g of glyphs) {
    assert.ok(g.lat <= p.poleLat() + 1e-9, "no glyph above the pole");
    assert.ok(g.lat >= 0, "and none past the equator");
  }
});

test("an empty clipboard lays out nothing", () => {
  const { glyphs, capDeg } = p.layout("");
  assert.equal(glyphs.length, 0);
  assert.ok(capDeg > 0, "but the cap has a defined radius");
});
