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

test("moveLine keeps the column where it can, clamps where it cannot", () => {
  // indices: 0a1b2c3d 4\n 5x6y 7\n 8a..13f
  const s = "abcd\nxy\nabcdef";
  assert.equal(t.moveLine(s, 3, +1), 7); // col 3 -> "xy" is 2 long, clamp to col 2
  assert.equal(t.moveLine(s, 2, +1), 7); // col 2 fits "xy" exactly
  assert.equal(t.moveLine(s, 6, +1), 9); // line 1 col 1 -> line 2 col 1
  assert.equal(t.moveLine(s, 6, -1), 1); // back up to line 0, col 1
  assert.equal(t.moveLine(s, 14, -1), 7); // col 6 clamped into "xy"
  assert.equal(t.moveLine(s, 0, -1), 0); // top edge: no move
  assert.equal(t.moveLine(s, s.length, +1), s.length); // bottom edge: no move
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

test("nearestCaret: a click just past a glyph snaps to the nearer slot", () => {
  const s = "ab";
  const p1 = t.caretLonLat(s, 1, m);
  const near = t.nearestCaret(s, p1.lon + m.advance * 0.2, p1.lat, m);
  assert.equal(near, 1);
});

test("editing: insert, backspace and delete keep the caret sensible", () => {
  let r = t.insert("ac", 1, "b");
  assert.deepEqual(r, { text: "abc", caret: 2 });
  r = t.backspace("abc", 2);
  assert.deepEqual(r, { text: "ac", caret: 1 });
  r = t.backspace("abc", 0); // at the start: no-op
  assert.deepEqual(r, { text: "abc", caret: 0 });
  r = t.del("abc", 1);
  assert.deepEqual(r, { text: "ac", caret: 1 });
  r = t.del("abc", 3); // at the end: no-op
  assert.deepEqual(r, { text: "abc", caret: 3 });
});

test("insert a newline splits the line", () => {
  const r = t.insert("abcd", 2, "\n");
  assert.deepEqual(r, { text: "ab\ncd", caret: 3 });
  assert.deepEqual(t.lineCol(r.text, r.caret), { line: 1, col: 0 });
});

test("moveCaret clamps at both ends", () => {
  assert.equal(t.moveCaret("ab", 0, -1), 0);
  assert.equal(t.moveCaret("ab", 2, +1), 2);
  assert.equal(t.moveCaret("ab", 1, +1), 2);
});

test("splitLines always yields at least one line", () => {
  assert.deepEqual(t.splitLines(""), [""]);
  assert.deepEqual(t.splitLines("a\nb"), ["a", "b"]);
  assert.deepEqual(t.splitLines("a\n"), ["a", ""]);
});

// --- word motions (helix h/j/k/l companions: w, b, e) ---
test("wordForward lands on the next word start", () => {
  const w = "hello world foo";
  assert.equal(t.wordForward(w, 0), 6);
  assert.equal(t.wordForward(w, 6), 12);
  assert.equal(t.wordForward(w, 12), w.length, "past the last word -> end");
});

test("wordForward skips trailing whitespace and reaches the end", () => {
  assert.equal(t.wordForward("a   b", 0), 4);
  assert.equal(t.wordForward("a   ", 0), 4);
});

test("wordBack lands on the previous word start", () => {
  const w = "hello world foo";
  assert.equal(t.wordBack(w, 15), 12);
  assert.equal(t.wordBack(w, 12), 6);
  assert.equal(t.wordBack(w, 6), 0);
  assert.equal(t.wordBack(w, 0), 0, "at the start, stays");
});

test("wordBack from mid-word goes to that word's start", () => {
  assert.equal(t.wordBack("hello world", 9), 6);
});

test("wordEnd lands on the last character of the current/next word", () => {
  const w = "hello world foo";
  assert.equal(t.wordEnd(w, 0), 4, "end of 'hello'");
  assert.equal(t.wordEnd(w, 6), 10, "end of 'world'");
  assert.equal(t.wordEnd(w, w.length), w.length);
});

// --- the damped font step (ctrl +/- when zoomed in) ---
test("a damped ratio step is smaller, and still exactly reversible", () => {
  const full = t.stepRatio(t.RATIO.default, +1);
  const damped = t.stepRatio(t.RATIO.default, +1, 0.2);
  assert.ok(damped > t.RATIO.default, "it still grows");
  assert.ok(damped < full, "but by less than a full step");
  assert.ok(Math.abs(t.stepRatio(damped, -1, 0.2) - t.RATIO.default) < 1e-12, "and back");
  assert.equal(t.stepRatio(t.RATIO.default, +1, 1), full, "damp 1 is the old step");
});

// --- the field: where the camera settles (not on the caret) ---
test("fieldAim is the middle of the 80-column field in longitude", () => {
  const m = t.metrics(0.05, 1.5);
  const origin = { lon: 1, lat: 2 };
  const a = t.fieldAim("hello", 3, m, origin);
  assert.equal(a.lon, 1 + (t.FIELD_COLUMNS / 2) * 0.05, "column 40, not the caret's column");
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
