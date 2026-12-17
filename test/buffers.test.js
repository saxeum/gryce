/* Unit tests for the set of text blocks. Pure: no GL, no DOM. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as b from "../src/renderer/buffers.js";
import { metrics, ORIGIN, RATIO, GLYPH_DEG } from "../src/renderer/text.js";

const m = metrics(0.05, 1.5);
const metricsFor = () => m; // all blocks share one ratio in these tests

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

test("a fresh block starts at the standard ratio, the same as the first", () => {
  const bufs = b.createBuffers();
  const first = b.activeBlock(bufs).ratio;
  assert.equal(first, RATIO.default, "the first block is the default size");
  b.addBlock(bufs, { lon: 0, lat: 0 });
  assert.equal(b.activeBlock(bufs).ratio, RATIO.default, "a ctrl+click block matches it");
  // the standard scale is 0.5 degrees per glyph, the unit the hud shows
  assert.ok(Math.abs((RATIO.default * 180) / Math.PI - GLYPH_DEG) < 1e-12, "0.5 deg/glyph");
  assert.ok(RATIO.default > RATIO.min, "above the floor, so it is legible");
});

test("bumpRatio scales one block only: blocks are independent in size", () => {
  const bufs = b.createBuffers();
  b.activeBlock(bufs).text = "small";
  b.addBlock(bufs, { lon: 0, lat: 0 });
  b.activeBlock(bufs).text = "big";
  const before = bufs.blocks[1].ratio;
  b.bumpRatio(b.activeBlock(bufs), +1);
  assert.ok(bufs.blocks[1].ratio > before, "the active block grew");
  assert.equal(bufs.blocks[0].ratio, RATIO.default, "the other block is untouched");
});

test("metricsOf reflects the block's own ratio", () => {
  const bufs = b.createBuffers();
  const a = b.activeBlock(bufs);
  const wide = b.metricsOf(a, 1.5);
  b.bumpRatio(a, +1);
  const wider = b.metricsOf(a, 1.5);
  assert.ok(wider.advance > wide.advance, "advance grows with the block ratio");
  assert.equal(wider.lineH, wider.advance * 1.5, "line height follows the ratio");
});

test("resetRatios puts every block back to the default scale", () => {
  const bufs = b.createBuffers();
  b.addBlock(bufs, { lon: 0, lat: 0 });
  b.bumpRatio(bufs.blocks[0], +1);
  b.bumpRatio(bufs.blocks[1], -1);
  b.resetRatios(bufs);
  assert.equal(bufs.blocks[0].ratio, RATIO.default);
  assert.equal(bufs.blocks[1].ratio, RATIO.default);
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
