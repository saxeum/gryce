/* Unit tests for the page lattice: sheet geometry, the tiling, and which sheets
 * hold text. Pure, no GL, no DOM. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as sh from "../src/renderer/sheet.js";
import { metrics, FIELD_COLUMNS, FONT, ORIGIN } from "../src/renderer/text.js";
import * as b from "../src/renderer/buffers.js";

const m = metrics(); // the one surface font, 1.5 line ratio

test("a sheet is W columns by a whole number of lines (A4 portrait)", () => {
  const { cols, lines } = sh.sheetShape();
  assert.equal(cols, FIELD_COLUMNS, "W columns wide");
  assert.equal(lines, 75, "75 lines, so 80x75");
  // the page aspect is close to A4 portrait
  const aspect = (lines * 1.5) / cols;
  assert.ok(Math.abs(aspect - 297 / 210) < 0.01, `aspect ${aspect.toFixed(3)} is A4 portrait`);
});

test("sheets tile with no gutter: the pitch is exactly W x P cells", () => {
  const o00 = sh.sheetOrigin(0, 0, m);
  const o10 = sh.sheetOrigin(1, 0, m);
  const o01 = sh.sheetOrigin(0, 1, m);
  assert.deepEqual(o00, ORIGIN, "sheet (0,0) is anchored at the origin");
  assert.ok(Math.abs(o10.lon - (o00.lon + FIELD_COLUMNS * m.advance)) < 1e-12, "one sheet right is W columns, no gutter");
  assert.ok(Math.abs(o00.lat - o01.lat - 75 * m.lineH) < 1e-12, "one sheet down is P lines, no gutter");
});

test("sheetIndex inverts sheetOrigin, and a boundary belongs to the sheet to its right", () => {
  for (const [i, j] of [[0, 0], [1, 0], [0, 1], [3, 2], [-2, -1]]) {
    const o = sh.sheetOrigin(i, j, m);
    // a point a hair inside the sheet
    assert.deepEqual(sh.sheetIndex(o.lon + 1e-9, o.lat - 1e-9, m), { i, j }, `inside (${i},${j})`);
  }
  // exactly on the left edge is the sheet to the left; a hair right is this sheet
  const o = sh.sheetOrigin(1, 0, m);
  assert.deepEqual(sh.sheetIndex(o.lon, o.lat, m), { i: 1, j: 0 });
});

test("sheetCorners walks tl, tr, br, bl", () => {
  const [tl, tr, br, bl] = sh.sheetCorners(0, 0, m);
  assert.deepEqual(tl, [ORIGIN.lon, ORIGIN.lat]);
  assert.ok(tr[0] > tl[0] && tr[1] === tl[1], "top edge runs right at constant v");
  assert.ok(br[1] < tl[1] && bl[1] === br[1], "bottom edge is a line lower");
  assert.equal(bl[0], tl[0], "left edge is a column");
});

test("sheetsInView covers the window, and is capped", () => {
  const half = 0.3;
  const list = sh.sheetsInView(0, 0, half, half, m);
  assert.ok(list.length >= 1, "at least one sheet");
  // every returned sheet's centre is within the window plus one pitch
  for (const { i, j } of list) {
    const o = sh.sheetOrigin(i, j, m);
    assert.ok(Math.abs(o.lon - 0) < 0.3 + FIELD_COLUMNS * m.advance, "in x range");
    assert.ok(Math.abs(o.lat - 0) < 0.3 + 75 * m.lineH, "in y range");
  }
  // a huge window is capped, not unbounded
  const huge = sh.sheetsInView(0, 0, 1e6, 1e6, m, ORIGIN, 1.5, 8);
  assert.ok(huge.length <= 64, `capped (${huge.length})`);
});

test("occupied marks exactly the sheets a block's text touches", () => {
  const bufs = b.createBuffers();
  b.activeBlock(bufs).text = "hi";
  const occ = sh.occupied(bufs.blocks, m);
  assert.ok(occ.has("0,0"), "one line at the origin is sheet (0,0)");
  assert.equal(occ.size, 1, "and nothing else");

  // a block pushed across the sheet boundary occupies the sheet to its right
  const bufs2 = b.createBuffers();
  const bb = b.activeBlock(bufs2);
  bb.origin = { lon: ORIGIN.lon + FIELD_COLUMNS * m.advance + 0.001, lat: ORIGIN.lat };
  bb.text = "x";
  const occ2 = sh.occupied(bufs2.blocks, m);
  assert.ok(occ2.has("1,0"), "past the first column of the next sheet -> sheet (1,0)");
});

test("occupied ignores an empty block, and a block below spans the sheet below", () => {
  const bufs = b.createBuffers();
  assert.equal(sh.occupied(bufs.blocks, m).size, 0, "empty text occupies nothing");
  b.activeBlock(bufs).text = "a";
  b.activeBlock(bufs).origin = { lon: ORIGIN.lon, lat: ORIGIN.lat - 75 * m.lineH - 0.001 };
  const occ = sh.occupied(bufs.blocks, m);
  assert.ok(occ.has("0,1"), "a line a whole sheet down is sheet (0,1)");
});

test("sheetAnchor(i,j) is sheetOrigin(i,j) -- text starts at a sheet corner", () => {
  assert.deepEqual(sh.sheetAnchor(0, 0, m), sh.sheetOrigin(0, 0, m));
  assert.deepEqual(sh.sheetAnchor(1, 2, m), sh.sheetOrigin(1, 2, m));
  assert.deepEqual(sh.sheetAnchor(0, 0, m), ORIGIN, "and sheet (0,0) is text.ORIGIN");
});

test("sheetOf is sheetIndex -- which sheet a point falls in", () => {
  assert.deepEqual(sh.sheetOf(ORIGIN.lon + 1e-9, ORIGIN.lat - 1e-9, m), { i: 0, j: 0 });
  const o = sh.sheetOrigin(2, 3, m);
  assert.deepEqual(sh.sheetOf(o.lon + 1e-9, o.lat - 1e-9, m), { i: 2, j: 3 });
});

test("regionEdges: home is (0,0); text enters from the left/above off home", () => {
  assert.deepEqual(sh.regionEdges(0, 0), { entersLeft: false, entersTop: false, isHome: true });
  assert.deepEqual(sh.regionEdges(1, 0), { entersLeft: true, entersTop: false, isHome: false });
  assert.deepEqual(sh.regionEdges(0, 1), { entersLeft: false, entersTop: true, isHome: false });
  assert.deepEqual(sh.regionEdges(2, 3), { entersLeft: true, entersTop: true, isHome: false });
});

test("sheetGutter: the home sheet takes the margin; a flowing edge is flush", () => {
  const g = { top: 2, left: 3 };
  assert.deepEqual(sh.sheetGutter(0, 0, g), { top: 2, left: 3 }, "home takes the whole gutter");
  assert.deepEqual(sh.sheetGutter(1, 0, g), { top: 2, left: 0 }, "text enters left -> no left margin");
  assert.deepEqual(sh.sheetGutter(0, 1, g), { top: 0, left: 3 }, "text enters top -> no top margin");
  assert.deepEqual(sh.sheetGutter(1, 1, g), { top: 0, left: 0 }, "enters both -> flush");
});

test("the default gutter is zero: today's edge-to-edge tiling, stated", () => {
  for (const [i, j] of [[0, 0], [1, 0], [0, 1], [3, 4]]) {
    assert.deepEqual(sh.sheetGutter(i, j), { top: 0, left: 0 }, `(${i},${j}) flush`);
  }
});
