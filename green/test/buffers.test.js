/* Unit tests for the set of text blocks. Pure: no GL, no DOM. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as b from "../buffers.js";
import { metrics, ORIGIN } from "../text.js";

const m = metrics(0.05, 1.5);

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

  const atRight = b.nearest(bufs, 0.5, 0, m);
  assert.equal(atRight.block, 1, "click near the right block selects it");
  const atLeft = b.nearest(bufs, -0.85, 0.35, m);
  assert.equal(atLeft.block, 0, "click near the left block selects it");
});

test("nearest returns the caret slot within the chosen block", () => {
  const bufs = b.createBuffers();
  b.activeBlock(bufs).text = "hello";
  // the third caret of "hello" is two advances right of its origin
  const lon = ORIGIN.lon + 2 * m.advance;
  const n = b.nearest(bufs, lon, ORIGIN.lat, m);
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
