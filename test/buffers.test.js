/* Unit tests for the set of text blocks. Pure: no GL, no DOM. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as b from "../src/renderer/buffers.js";
import { metrics, ORIGIN, FONT, GLYPH_DEG } from "../src/renderer/text.js";

const m = metrics(0.05, 1.5);
const metricsFor = () => m; // one font size for the whole surface

test("a fresh set has one empty block, active", () => {
  const bufs = b.createBuffers();
  assert.equal(b.count(bufs), 1);
  assert.equal(bufs.active, 0);
  assert.equal(b.activeBlock(bufs).text, "");
  assert.deepEqual(b.activeBlock(bufs).origin, { lon: ORIGIN.lon, lat: ORIGIN.lat });
});

test("addBlock appends a block at the origin and makes it active", () => {
  const bufs = b.createBuffers();
  b.addBlock(bufs, { lon: 0.4, lat: -0.2 });
  assert.equal(b.count(bufs), 2);
  assert.equal(bufs.active, 1);
  const blk = b.activeBlock(bufs);
  assert.deepEqual(blk.origin, { lon: 0.4, lat: -0.2 });
  assert.equal(blk.text, "");
  assert.equal(blk.caret, 0);
});

test("a block copies its origin, so later moves to the click do not leak in", () => {
  const bufs = b.createBuffers();
  const origin = { lon: 0.4, lat: -0.2 };
  b.addBlock(bufs, origin);
  origin.lon = 99;
  assert.equal(b.activeBlock(bufs).origin.lon, 0.4);
});

test("blocks are independent: editing one leaves the others alone", () => {
  const bufs = b.createBuffers();
  b.activeBlock(bufs).text = "first";
  b.addBlock(bufs, { lon: 0, lat: 0 });
  b.activeBlock(bufs).text = "second";
  assert.equal(bufs.blocks[0].text, "first");
  assert.equal(bufs.blocks[1].text, "second");
});

test("nearest picks the block whose text sits closest to the point", () => {
  const bufs = b.createBuffers();
  b.activeBlock(bufs).text = "aaa"; // around lon -0.85
  b.addBlock(bufs, { lon: 0.5, lat: 0 }); // "bbb" around lon 0.5
  b.activeBlock(bufs).text = "bbb";

  const atRight = b.nearest(bufs, 0.5, 0, metricsFor);
  assert.equal(atRight.block, 1, "click near the right block selects it");
  const atLeft = b.nearest(bufs, -0.85, 0.35, metricsFor);
  assert.equal(atLeft.block, 0, "click near the left block selects it");
});

test("nearest returns the caret slot within the chosen block", () => {
  const bufs = b.createBuffers();
  b.activeBlock(bufs).text = "hello";
  // the third caret of "hello" is two advances right of its origin
  const lon = ORIGIN.lon + 2 * m.advance;
  const n = b.nearest(bufs, lon, ORIGIN.lat, metricsFor);
  assert.equal(n.block, 0);
  assert.equal(n.caret, 2);
});

test("select clamps a stale block index and caret", () => {
  const bufs = b.createBuffers();
  b.addBlock(bufs, { lon: 0, lat: 0 });
  b.select(bufs, 99, 99);
  assert.equal(bufs.active, 1, "block index clamped");
  assert.equal(b.activeBlock(bufs).caret, 0, "caret clamped into an empty block");
  bufs.blocks[0].text = "abc";
  b.select(bufs, 0, 99);
  assert.equal(bufs.active, 0);
  assert.equal(b.activeBlock(bufs).caret, 3, "caret clamped to the text length");
});

test("select with no caret keeps the block's caret", () => {
  const bufs = b.createBuffers();
  b.addBlock(bufs, { lon: 0, lat: 0 });
  b.activeBlock(bufs).text = "xy";
  b.activeBlock(bufs).caret = 1;
  b.select(bufs, 1);
  assert.equal(b.activeBlock(bufs).caret, 1);
});

test("discardIfEmpty drops an empty block and selects the previous", () => {
  const bufs = b.createBuffers();
  b.activeBlock(bufs).text = "keep";
  b.addBlock(bufs, { lon: 0, lat: 0 }); // empty, active
  assert.equal(b.discardIfEmpty(bufs), true);
  assert.equal(b.count(bufs), 1);
  assert.equal(bufs.active, 0);
  assert.equal(b.activeBlock(bufs).text, "keep");
});

test("discardIfEmpty refuses the last block and any block with text", () => {
  const bufs = b.createBuffers();
  assert.equal(b.discardIfEmpty(bufs), false, "the only block stays");
  b.activeBlock(bufs).text = "x";
  b.addBlock(bufs, { lon: 0, lat: 0 });
  b.activeBlock(bufs).text = "y";
  assert.equal(b.discardIfEmpty(bufs), false, "a block with text stays");
  assert.equal(b.count(bufs), 2);
});

test("a block carries no font of its own: there is one size", () => {
  const bufs = b.createBuffers();
  assert.ok(!("ratio" in b.activeBlock(bufs)), "no per-block font");
  b.addBlock(bufs, { lon: 0, lat: 0 });
  assert.ok(!("ratio" in b.activeBlock(bufs)), "and none on a ctrl+click block either");
  // the standard size is 0.5 degrees per glyph, the unit the hud shows
  assert.ok(Math.abs((FONT * 180) / Math.PI - GLYPH_DEG) < 1e-12, "0.5 deg/glyph");
});

test("metricsOf is the one font for every block, whatever it is asked about", () => {
  const bufs = b.createBuffers();
  const a = b.activeBlock(bufs);
  b.addBlock(bufs, { lon: 0, lat: 0 });
  const c = b.activeBlock(bufs);
  const ma = b.metricsOf(a, 1.5);
  const mc = b.metricsOf(c, 1.5);
  assert.equal(ma.advance, FONT, "advance is the one font size");
  assert.deepEqual(ma, mc, "two blocks share the same metrics");
  assert.equal(ma.lineH, ma.advance * 1.5, "line height follows the atlas line ratio");
});

// --- per-block Neovim buffer handles (G5) ------------------------------------
import { createBuffers, createBlock, addBlock, forgetBuffers } from "../src/renderer/buffers.js";

test("a new block has no Neovim buffer until one is made", () => {
  assert.equal(createBlock().nvBuf, null);
});

test("forgetBuffers clears every block's handle (an engine restart)", () => {
  const bufs = createBuffers();
  addBlock(bufs, { lon: 0, lat: 0 });
  bufs.blocks[0].nvBuf = 2;
  bufs.blocks[1].nvBuf = 3;
  forgetBuffers(bufs);
  assert.deepEqual(bufs.blocks.map((b) => b.nvBuf), [null, null],
    "ids from the dead engine are dropped, not reused");
});

import * as sh from "../src/renderer/sheet.js";
import { FIELD_COLUMNS } from "../src/renderer/text.js";

test("blockSheet is the lattice cell a block's origin sits in", () => {
  const bufs = b.createBuffers(); // the default block is at ORIGIN = sheet (0,0)
  assert.deepEqual(b.blockSheet(bufs.blocks[0]), { i: 0, j: 0 });
  b.addBlockAtSheet(bufs, 1, 2);
  assert.deepEqual(b.blockSheet(b.activeBlock(bufs)), { i: 1, j: 2 });
});

test("addBlockAtSheet anchors to the sheet corner, not an arbitrary point", () => {
  const bufs = b.createBuffers();
  b.addBlockAtSheet(bufs, 2, 1);
  const blk = b.activeBlock(bufs);
  assert.deepEqual(blk.origin, sh.sheetAnchor(2, 1), "origin is exactly the sheet corner");
  assert.notEqual(blk.origin.lon, 0.4, "and not the click point");
});

test("caretAtSheet: home sheet -> caret 0; an extension sheet -> where text enters", () => {
  const bufs = b.createBuffers();
  const blk = bufs.blocks[0]; // home (0,0)
  // text long enough to reach sheet (1,0): W columns puts a char on sheet 1
  blk.text = "x".repeat(FIELD_COLUMNS + 3);
  assert.equal(b.caretAtSheet(blk, 0, 0), 0, "home sheet is the start");
  // sheet (1,0) is entered at line 0, column W (the first cell of the next sheet)
  assert.equal(b.caretAtSheet(blk, 1, 0), FIELD_COLUMNS, "enters at column W of line 0");
});

test("caretAtSheet: a sheet below the home enters at line P", () => {
  const bufs = b.createBuffers();
  const blk = bufs.blocks[0];
  const { lines } = sh.sheetShape();
  blk.text = Array.from({ length: lines + 2 }, () => "y").join("\n");
  // sheet (0,1) is entered at line P (the first line past the home sheet's P)
  const linesText = blk.text.split("\n").slice(0, lines).join("\n");
  assert.equal(b.caretAtSheet(blk, 0, 1), linesText.length + 1, "enters at the start of line P");
  assert.notEqual(b.caretAtSheet(blk, 0, 1), 0, "a lower sheet is not the start");
});

test("blockForSheet: finds the block anchored to a sheet, else its spiller", () => {
  const bufs = b.createBuffers();
  assert.equal(b.blockForSheet(bufs, 0, 0, undefined, undefined, sh.occupied), 0, "home sheet -> block 0");
  assert.equal(b.blockForSheet(bufs, 5, 5, undefined, undefined, sh.occupied), null, "an empty sheet -> none");
  // a long line spills into sheet (1,0)
  bufs.blocks[0].text = "z".repeat(FIELD_COLUMNS + 1);
  assert.equal(b.blockForSheet(bufs, 1, 0, undefined, undefined, sh.occupied), 0, "the spilling block owns it");
});
