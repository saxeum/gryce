/* Unit tests for save/load. Pure: no files, no DOM. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as s from "../src/renderer/serialize.js";
import * as b from "../src/renderer/buffers.js";
import { ORIGIN } from "../src/renderer/text.js";

function sample() {
  const bufs = b.createBuffers();
  b.activeBlock(bufs).text = "hello\nworld";
  b.activeBlock(bufs).caret = 3;
  b.addBlock(bufs, { lon: 0.5, lat: -0.25 });
  b.activeBlock(bufs).text = "second";
  return bufs;
}

test("toDoc carries the active index, and each block's text, caret and origin", () => {
  const bufs = sample();
  const doc = s.toDoc(bufs);
  assert.equal(doc.gryce, s.FORMAT);
  assert.equal(doc.active, 1);
  assert.equal(doc.blocks.length, 2);
  assert.equal(doc.blocks[0].text, "hello\nworld");
  assert.equal(doc.blocks[0].caret, 3);
  assert.deepEqual(doc.blocks[1].origin, { lon: 0.5, lat: -0.25 });
  // there is one font size, so no per-block ratio is written: the whole surface
  // shares the font and the camera is the only size control
  doc.blocks.forEach((d) => assert.ok(!("ratio" in d), "no per-block ratio written"));
});

test("a round trip through JSON preserves everything that matters", () => {
  const before = sample();
  const after = s.fromJSON(s.toJSON(before));
  assert.equal(after.active, before.active);
  assert.equal(after.blocks.length, before.blocks.length);
  after.blocks.forEach((blk, i) => {
    assert.equal(blk.text, before.blocks[i].text);
    assert.equal(blk.caret, before.blocks[i].caret);
    assert.deepEqual(blk.origin, before.blocks[i].origin);
  });
});

test("a block's file path is carried, and a loaded block is not dirty", () => {
  const bufs = b.createBuffers();
  b.activeBlock(bufs).text = "x";
  b.activeBlock(bufs).path = "src/hello.c";
  b.activeBlock(bufs).dirty = true;
  const doc = s.toDoc(bufs);
  assert.equal(doc.blocks[0].path, "src/hello.c", "the path is in the document");
  const back = s.fromDoc(s.fromDoc(JSON.parse(JSON.stringify(doc)))); // full round trip
  assert.equal(back.blocks[0].path, "src/hello.c", "and survives");
  assert.equal(back.blocks[0].dirty, false, "but a loaded block is not dirty");
});

test("a block with no file records a null path", () => {
  const bufs = b.createBuffers();
  assert.equal(s.toDoc(bufs).blocks[0].path, null);
});

// The visual selection is not persisted, on purpose: it is a mode, not a
// position, and Vim's own session/view machinery does not round-trip it either
// (see the header of serialize.js and #45). A document writes caret, not a
// range. This pins the decision so a future change has to argue with it.
test("the document carries no selection range, only the caret", () => {
  const bufs = sample();
  const doc = s.toDoc(bufs);
  for (const blk of doc.blocks) {
    assert.ok(!("selection" in blk), "no selection field is written");
    assert.ok(!("anchor" in blk), "no anchor/range field is written");
    assert.ok(!("visual" in blk), "no visual span is written");
  }
  // and a hand-edited file that carries one is ignored, not adopted
  const back = s.fromDoc({ gryce: 1, active: 0, blocks: [{ text: "x", caret: 1, selection: [0, 5] }] });
  assert.ok(!("selection" in back.blocks[0]), "an unrecognised selection is dropped on load");
});

test("fromDoc of junk yields a single empty block, not a throw", () => {
  for (const junk of [null, undefined, 42, "nope", {}, { blocks: [] }, { blocks: "x" }]) {
    const bufs = s.fromDoc(junk);
    assert.equal(bufs.blocks.length, 1, JSON.stringify(junk));
    assert.equal(bufs.active, 0);
    assert.equal(bufs.blocks[0].text, "");
  }
});

test("fromJSON of non-JSON yields an empty document", () => {
  const bufs = s.fromJSON("this is not json");
  assert.equal(bufs.blocks.length, 1);
  assert.equal(bufs.blocks[0].text, "");
});

test("a bad field does not leak into the model", () => {
  const bufs = s.fromDoc({
    blocks: [
      { text: "ok", caret: 999, ratio: "big", origin: { lon: NaN, lat: "up" } }, // old ratio ignored
      { text: 5, caret: -3, origin: { lon: 0.2 } },
    ],
    active: 9,
  });
  assert.equal(bufs.blocks[0].caret, 2, "caret clamped to the text length");
  assert.ok(!("ratio" in bufs.blocks[0]), "an old per-block ratio is dropped");
  assert.equal(bufs.blocks[0].origin.lon, ORIGIN.lon, "NaN longitude falls back");
  assert.equal(bufs.blocks[0].origin.lat, ORIGIN.lat, "non-number latitude falls back");
  assert.equal(bufs.blocks[1].text, "", "non-string text becomes empty");
  assert.equal(bufs.blocks[1].caret, 0);
  assert.equal(bufs.blocks[1].origin.lon, 0.2, "a good coordinate is kept");
  assert.equal(bufs.blocks[1].origin.lat, ORIGIN.lat, "a missing one falls back");
  assert.equal(bufs.active, 1, "active index clamped to the last block");
});

test("fromDoc keeps the origin object distinct from ORIGIN (no aliasing)", () => {
  const doc = { gryce: 1, active: 0, blocks: [{ text: "x", caret: 0 }] };
  const bufs = s.fromDoc(doc);
  bufs.blocks[0].origin.lon = 42;
  assert.equal(ORIGIN.lon, -0.85, "the shared default was not mutated");
});
