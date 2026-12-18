/* Unit tests for the text model. No DOM, no GL: just the string, the caret and
 * the lon/lat each glyph lands on. Run: node --test test/ */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as t from "../src/renderer/text.js";

const m = t.metrics(0.05, 1.5); // advance 0.05 rad, line height 0.075 rad

test("lineCol: start, ends and across newlines", () => {
  const s = "ab\ncde\nf";
  assert.deepEqual(t.lineCol(s, 0), { line: 0, col: 0 });
  assert.deepEqual(t.lineCol(s, 2), { line: 0, col: 2 });
  assert.deepEqual(t.lineCol(s, 3), { line: 1, col: 0 }); // just after '\n'
  assert.deepEqual(t.lineCol(s, 4), { line: 1, col: 1 });
  assert.deepEqual(t.lineCol(s, 7), { line: 2, col: 0 });
  assert.deepEqual(t.lineCol(s, s.length), { line: 2, col: 1 });
});

test("lineCol clamps a caret past the end", () => {
  assert.deepEqual(t.lineCol("ab", 99), { line: 0, col: 2 });
  assert.deepEqual(t.lineCol("ab", -5), { line: 0, col: 0 });
});

test("toIndex inverts lineCol", () => {
  const s = "ab\ncde\nf";
  for (let i = 0; i <= s.length; i++) {
    const { line, col } = t.lineCol(s, i);
    assert.equal(t.toIndex(s, line, col), i, `index ${i}`);
  }
});

test("toIndex clamps an over-long column to the line end", () => {
  const s = "ab\ncde";
  assert.equal(t.toIndex(s, 1, 99), 6); // end of line 1 ("cde")
  assert.equal(t.toIndex(s, 99, 0), 3); // line clamped to last, col 0 => its start
});

test("caretLonLat: column moves in longitude, line moves down in latitude", () => {
  const s = "ab\nc";
  const a = t.caretLonLat(s, 0, m);
  const b = t.caretLonLat(s, 1, m);
  const c = t.caretLonLat(s, 3, m); // start of line 1
  assert.ok(Math.abs(b.lon - (a.lon + m.advance)) < 1e-12, "col advances by one glyph");
  assert.ok(Math.abs(b.lat - a.lat) < 1e-12, "same line, same latitude");
  assert.ok(Math.abs(c.lon - a.lon) < 1e-12, "line start is back at the left margin");
  assert.ok(Math.abs(c.lat - (a.lat - m.lineH)) < 1e-12, "next line drops by one line height");
});

test("glyphs: one entry per non-newline char, in order, on the grid", () => {
  const g = t.glyphs("ab\ncd", m);
  assert.equal(g.length, 4);
  assert.deepEqual(g.map((x) => x.ch), ["a", "b", "c", "d"]);
  // 'c' is the first of line 1: x back at the margin, y one line down
  assert.ok(Math.abs(g[2].lon - g[0].lon) < 1e-12);
  assert.ok(Math.abs(g[2].lat - (g[0].lat - m.lineH)) < 1e-12);
  // consecutive glyphs advance by exactly one cell
  for (let i = 1; i < g.length; i++) {
    if (g[i].lat === g[i - 1].lat) assert.ok(Math.abs(g[i].lon - g[i - 1].lon - m.advance) < 1e-12);
  }
});

test("nearestCaret: a click at a caret's position returns that caret", () => {
  const s = "hello";
  for (let i = 0; i <= s.length; i++) {
    const p = t.caretLonLat(s, i, m);
    assert.equal(t.nearestCaret(s, p.lon, p.lat, m), i, `caret ${i}`);
  }
});

test("nearestCaret matches a brute-force scan of every caret index", () => {
  const s = "ab\ncde\n\nf\nlonger line here";
  const brute = (lon, lat) => {
    let best = 0, bestD = Infinity;
    const c = Math.cos(lat) || 1e-6;
    for (let i = 0; i <= s.length; i++) {
      const p = t.caretLonLat(s, i, m);
      const dl = (p.lon - lon) * c, db = p.lat - lat;
      const d = dl * dl + db * db;
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  };
  const pts = [[0, 0], [-0.85, 0.35], [0.5, -0.2], [-2, 1], [1.234, -0.567], [-0.8, 0.34]];
  for (const [lon, lat] of pts) {
    assert.equal(t.nearestCaret(s, lon, lat, m), brute(lon, lat), `point (${lon}, ${lat})`);
  }
});

test("nearestCaret: a click just past a glyph snaps to the nearer slot", () => {
  const s = "ab";
  const p1 = t.caretLonLat(s, 1, m);
  const near = t.nearestCaret(s, p1.lon + m.advance * 0.2, p1.lat, m);
  assert.equal(near, 1);
});

test("splitLines always yields at least one line", () => {
  assert.deepEqual(t.splitLines(""), [""]);
  assert.deepEqual(t.splitLines("a\nb"), ["a", "b"]);
  assert.deepEqual(t.splitLines("a\n"), ["a", ""]);
});

// --- the field: where the camera settles (not on the caret) ---
test("glyphs wrap at the sheet width", () => {
  const long = "a".repeat(t.FIELD_COLUMNS + 5);
  const g = t.glyphs(long, m);
  assert.equal(g.length, long.length, "every char kept");
  assert.equal(g[t.FIELD_COLUMNS].lon, g[0].lon, "char 91 wraps to column 0");
  assert.ok(Math.abs(g[0].lat - g[t.FIELD_COLUMNS].lat - m.lineH) < 1e-12, "and drops one row");
});

test("caretLonLat wraps at the sheet width", () => {
  const long = "a".repeat(t.FIELD_COLUMNS + 3);
  const p = t.caretLonLat(long, t.FIELD_COLUMNS + 3, m);
  assert.ok(Math.abs(p.lon - (t.ORIGIN.lon + 3 * m.advance)) < 1e-12, "col 3 of the next visual row");
  assert.ok(Math.abs(p.lat - (t.ORIGIN.lat - m.lineH)) < 1e-12, "one row down");
});

test("nearestCaret matches brute force with wrapping", () => {
  const s = "abcdefghijklmnopqrstuvwxy\nshort\n" + "z".repeat(30);
  const opts = { cols: 10 };
  const brute = (lon, lat) => {
    let best = 0, bestD = Infinity;
    const c = Math.cos(lat) || 1e-6;
    for (let i = 0; i <= s.length; i++) {
      const p = t.caretLonLat(s, i, m, t.ORIGIN, opts);
      const dl = (p.lon - lon) * c, db = p.lat - lat;
      const d = dl * dl + db * db;
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  };
  for (const [lon, lat] of [[-0.85, 0.35], [-0.6, 0.28], [-1.2, 0.1], [-0.5, 0.2]]) {
    assert.equal(t.nearestCaret(s, lon, lat, m, t.ORIGIN, opts), brute(lon, lat), `point (${lon},${lat})`);
  }
});

test("fieldAim is the middle of the 100-column field in longitude", () => {
  const m = t.metrics(0.05, 1.5);
  const origin = { lon: 1, lat: 2 };
  const a = t.fieldAim("hello", 3, m, origin);
  assert.equal(a.lon, 1 + (t.FIELD_COLUMNS / 2) * 0.05, "column 50, not the caret's column");
});

test("fieldAim does not move as the caret does (that is the point)", () => {
  const m = t.metrics(0.05, 1.5);
  const origin = { lon: 1, lat: 2 };
  const start = t.fieldAim("hello world", 0, m, origin);
  const end = t.fieldAim("hello world", 11, m, origin);
  assert.equal(start.lon, end.lon, "longitude is pinned to the field");
});

test("fieldAim follows the caret's line in latitude, so a tall block scrolls", () => {
  const m = t.metrics(0.05, 1.5);
  const origin = { lon: 0, lat: 0 };
  const first = t.fieldAim("one\ntwo\nthree", 0, m, origin);
  const third = t.fieldAim("one\ntwo\nthree", t.toIndex("one\ntwo\nthree", 2, 0), m, origin);
  assert.equal(first.lat, 0, "line 0 sits at the origin's latitude");
  assert.ok(Math.abs(third.lat - -2 * m.lineH) < 1e-12, "line 2 drops two line heights");
});

test("fieldAim sits beyond the text, so a fresh block leaves room ahead", () => {
  const m = t.metrics(0.05, 1.5);
  const origin = { lon: 0, lat: 0 };
  const empty = t.fieldAim("", 0, m, origin);
  assert.ok(empty.lon > origin.lon + 30 * m.advance, "a whole field ahead of column 0");
});
