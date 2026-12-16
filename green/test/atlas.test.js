/* Unit tests for the atlas cell layout, the part that does not need a canvas. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { cellCoords, CHARS, covers } from "../atlas.js";

test("the atlas covers all of printable ASCII", () => {
  assert.equal(CHARS.length, 95);
  assert.equal(CHARS[0], " ");
  assert.equal(CHARS[94], "~");
  for (const ch of "abcXYZ 019~!?") assert.ok(covers(ch), ch);
  assert.ok(!covers("\n"), "newline is not a glyph");
  assert.ok(!covers("é"), "non-ASCII is not in the atlas");
});

test("cellCoords: every cell is a well-formed uv rect inside [0,1]", () => {
  const c = cellCoords({ cols: 16, cellW: 10, cellH: 20, count: 95 });
  assert.equal(c.cells.size, 95);
  for (const [ch, r] of c.cells) {
    assert.ok(r.u0 >= 0 && r.u1 <= 1 && r.v0 >= 0 && r.v1 <= 1, ch);
    assert.ok(r.u1 > r.u0 && r.v1 > r.v0, ch);
  }
  assert.ok(c.white.u0 >= 0 && c.white.u1 <= 1);
});

test("cellCoords: the white cell is outside every glyph cell", () => {
  const c = cellCoords({ cols: 16, cellW: 10, cellH: 20, count: 95 });
  for (const [, r] of c.cells) {
    const overlaps = r.u0 < c.white.u1 && c.white.u0 < r.u1 && r.v0 < c.white.v1 && c.white.v0 < r.v1;
    assert.ok(!overlaps, "the white cell must not share texels with a glyph");
  }
});

test("cellCoords: a distinct uv per character", () => {
  const c = cellCoords({ cols: 16, cellW: 10, cellH: 20, count: 95 });
  const seen = new Set();
  for (const [, r] of c.cells) seen.add(`${r.u0},${r.v0}`);
  assert.equal(seen.size, 95, "no two glyphs share a cell");
});

test("cellCoords keeps the atlas a whole number of cells", () => {
  const { width, height, cols, cellW, cellH } = cellCoords({ cols: 16, cellW: 10, cellH: 20, count: 95 });
  assert.equal(width, cols * cellW);
  assert.equal(height % cellH, 0);
});
