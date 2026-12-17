/* Unit tests for the DOM-key -> Neovim-notation translation (nvimkeys.js).
 *
 * The seam that matters: a literal "<" must reach Neovim as the key name it
 * understands, or a typed "<" is swallowed and disappears from the buffer. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeKey } from "../src/renderer/nvimkeys.js";

test("a literal '<' is sent as <LT>, not swallowed", () => {
  // "<<" reads like an escape, but nvim_input swallows it whole; "<LT>" is the
  // notation Neovim actually maps to the character. (Pinned against a real
  // engine in test/nvim.test.js.)
  assert.equal(encodeKey("<"), "<LT>");
});

test("an ordinary printable character is sent as itself", () => {
  assert.equal(encodeKey("a"), "a");
  assert.equal(encodeKey(">"), ">");
  assert.equal(encodeKey("/"), "/");
});

test("special keys become their Neovim names", () => {
  assert.equal(encodeKey("Escape"), "<Esc>");
  assert.equal(encodeKey("Enter"), "<CR>");
  assert.equal(encodeKey("Backspace"), "<BS>");
  assert.equal(encodeKey(" "), "<Space>");
  assert.equal(encodeKey("ArrowLeft"), "<Left>");
});

test("modifier chords use Neovim's one-letter form, lower-cased", () => {
  assert.equal(encodeKey("w", { ctrl: true }), "<C-w>");
  assert.equal(encodeKey("X", { alt: true }), "<A-x>");
  assert.equal(encodeKey("ArrowUp", { ctrl: true }), "<C-Up>");
});

test("an unnamed key with a modifier is not forwarded", () => {
  assert.equal(encodeKey("F5", { ctrl: true }), null);
  assert.equal(encodeKey(""), null);
});
