/* Unit tests for the byte <-> UTF-16 code-unit conversion (src/main/bridge.js).
 *
 * This is the exact seam the Bridge milestone exists to prove: Neovim counts
 * bytes, text.js indexes JS strings (UTF-16 code units). A caret that drifts by
 * one for every multibyte glyph on the line is the failure this pins down.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { codeUnitToByte, byteToCodeUnit } from "../src/main/bridge.js";

test("a plain ASCII line is its own byte length", () => {
  assert.equal(codeUnitToByte("hello", 5), 5);
  assert.equal(byteToCodeUnit("hello", 5), 5);
});

test("a 2-byte glyph counts as 2 bytes but 1 code unit", () => {
  const line = "héllo"; // é is 2 bytes
  assert.equal(codeUnitToByte(line, 1), 1); // after 'h'
  assert.equal(codeUnitToByte(line, 2), 3); // after 'hé'
  assert.equal(byteToCodeUnit(line, 3), 2);
  assert.equal(line.length, 5); // 5 code units, 6 bytes
});

test("a 4-byte glyph (surrogate pair) counts as 4 bytes, 2 code units", () => {
  const line = "a☃b"; // ☃ is 3 bytes, 1 code unit
  assert.equal(codeUnitToByte(line, 2), 4); // a + ☃ = 4 bytes
  assert.equal(byteToCodeUnit(line, 4), 2);
  const emoji = "a😀b"; // 😀 is 4 bytes, 2 code units
  assert.equal(codeUnitToByte(emoji, 3), 5); // a + 😀 = 5 bytes
  assert.equal(byteToCodeUnit(emoji, 5), 3);
  assert.equal(emoji.length, 4); // 4 code units
});

test("every glyph-boundary column round-trips, never splitting a glyph", () => {
  // Carets sit on glyph boundaries, not between the two code units of a
  // surrogate pair, and Neovim's byte columns are always glyph boundaries.
  // So the round-trip property is over boundary columns: 0 plus the end of
  // each code point.
  const line = "héllo☃ wörld😀!";
  const boundaries = [0];
  let cu = 0;
  for (const cp of line) { cu += cp.length; boundaries.push(cu); }
  for (const cu0 of boundaries) {
    const byte = codeUnitToByte(line, cu0);
    assert.equal(byteToCodeUnit(line, byte), cu0, `cu ${cu0} (byte ${byte})`);
  }
});

test("a byte column mid-glyph snaps down to the glyph start, never splits it", () => {
  const line = "héllo"; // 'é' occupies bytes 1..2
  assert.equal(byteToCodeUnit(line, 2), 1); // mid-é -> the start of é
  assert.equal(byteToCodeUnit(line, 1), 1); // exactly at é's first byte
});

test("the byte column past the end snaps to the line end", () => {
  assert.equal(byteToCodeUnit("hi", 99), 2);
  assert.equal(codeUnitToByte("hi", 99), 2); // slice clamps
});
