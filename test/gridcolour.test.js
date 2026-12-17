/* Unit tests for mapping a Neovim grid cell to a colour. Pure. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { textColour, backgroundColour } from "../src/renderer/gridcolour.js";

const near = (a, b) => Math.abs(a - b) < 1e-9;

test("a cell with its own foreground uses it", () => {
  const c = textColour({ hl: 1, foreground: 0xff0000 }, { fg: 0xffffff, bg: 0x000000 });
  assert.deepEqual(c, [1, 0, 0, 1]);
});

test("a cell with no foreground falls back to the grid default", () => {
  const c = textColour({ hl: 0 }, { fg: 0x00ff00, bg: 0x000000 });
  assert.ok(near(c[1], 1) && near(c[0], 0), "uses the default fg");
});

test("reverse swaps fg and bg — how a selection shows without a background", () => {
  const c = textColour({ hl: 49, reverse: true, foreground: 0x000000 }, { fg: 0xffffff, bg: 0x000000 });
  // reversed: the glyph takes the bg colour (black), painted over the fg
  assert.deepEqual(c, [0, 0, 0, 1]);
});

test("no colours anywhere falls back to the surface's own text colour", () => {
  const fallback = [0.85, 0.94, 0.85, 1];
  assert.deepEqual(textColour({ hl: 0 }, {}), fallback);
});

test("backgroundColour is null for the editor's default background", () => {
  assert.equal(backgroundColour({ hl: 0, background: 0x000000 }, { bg: 0x000000 }), null,
    "the default bg draws nothing behind the glyph");
  assert.equal(backgroundColour({ hl: 0 }, { bg: 0x000000 }), null, "no bg at all is also nothing");
});

test("backgroundColour returns a colour for a real highlight background", () => {
  const c = backgroundColour({ hl: 49, background: 0x00ff00 }, { bg: 0x000000 });
  assert.deepEqual(c, [0, 1, 0, 1], "the selection's background is drawn");
});

test("a reversed cell's background is its foreground", () => {
  const c = backgroundColour({ hl: 49, reverse: true, foreground: 0xff0000 }, { bg: 0x000000 });
  assert.deepEqual(c, [1, 0, 0, 1]);
});
