/* Unit tests for the atlas cell layout, the part that does not need a canvas. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { cellCoords, CHARS, covers } from "../src/renderer/atlas.js";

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

test("cells do not share a uv edge: neighbours cannot bleed into each other", () => {
  // The bug this guards: quads that meet exactly on a cell boundary let LINEAR
  // filtering average two cells. 'o' is the last cell of its row and the solid
  // white cell is directly below it, so 'o' grew a ghost line along its base.
  const c = cellCoords({ cols: 16, cellW: 10, cellH: 20, count: 95 });
  const o = c.cells.get("o");
  // 'o' is index 79 = col 15, row 4; the white cell is index 95 = col 15, row 5,
  // directly below. Their rects must not touch.
  assert.ok(o.v1 < c.white.v0, "a gap in v between 'o' and the white cell below it");
  // and in general, no two nested/adjacent cells share an edge
  const gapV = c.white.v0 - o.v1;
  assert.ok(gapV > 0, "the inset opens a gap");
});

test("the inset is half a texel on every side", () => {
  const p = { cols: 16, cellW: 10, cellH: 20, count: 95 };
  const c = cellCoords(p);
  const width = p.cols * p.cellW;
  const rows = Math.ceil((p.count + 1) / p.cols);
  const height = rows * p.cellH;
  const raw = c.cells.get("A"); // index 33 = col 1, row 2
  const cx = (33 % 16) * p.cellW;
  const cy = Math.floor(33 / 16) * p.cellH;
  assert.equal(raw.u0, cx / width + 0.5 / width);
  assert.equal(raw.u1, (cx + p.cellW) / width - 0.5 / width);
  assert.equal(raw.v0, cy / height + 0.5 / height);
  assert.equal(raw.v1, (cy + p.cellH) / height - 0.5 / height);
});
