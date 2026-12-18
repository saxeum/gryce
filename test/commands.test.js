/* Unit tests for the tmux-style prefix and its command table. Pure. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as c from "../src/renderer/commands.js";

const ev = (key, mods = {}) => ({ key, ctrlKey: !!mods.ctrl, shiftKey: !!mods.shift, altKey: !!mods.alt, metaKey: !!mods.meta });

test("the prefix is ctrl+b by default", () => {
  assert.ok(c.isPrefix(ev("b", { ctrl: true })), "ctrl+b");
  assert.ok(c.isPrefix(ev("B", { ctrl: true })), "case-insensitive");
  assert.ok(c.isPrefix(ev("b", { meta: true })), "cmd+b on a mac");
  assert.ok(!c.isPrefix(ev("b")), "a bare b is Neovim's");
  assert.ok(!c.isPrefix(ev("b", { ctrl: true, shift: true })), "ctrl+shift+b is not the prefix");
});

test("the prefix can be re-bound", () => {
  const p = { key: " ", ctrl: true, shift: false, alt: false };
  assert.ok(c.isPrefix(ev(" ", { ctrl: true }), p));
  assert.ok(!c.isPrefix(ev("b", { ctrl: true }), p));
});

test("each command key maps to a command name", () => {
  assert.equal(c.commandFor(ev("n")), "nextBlock");
  assert.equal(c.commandFor(ev("p")), "prevBlock");
  assert.equal(c.commandFor(ev("c")), "newBlock");
  assert.equal(c.commandFor(ev("d")), "deleteBlock");
  assert.equal(c.commandFor(ev("s")), "saveDocument");
  assert.equal(c.commandFor(ev("o")), "openDocument");
  assert.equal(c.commandFor(ev("+")), "zoomIn");
  assert.equal(c.commandFor(ev("=")), "comfortZoom");
  assert.equal(c.commandFor(ev("-")), "zoomOut");
  assert.equal(c.commandFor(ev("g")), "toggleGrid");
  assert.equal(c.commandFor(ev("v")), "toggleSheets");
  assert.equal(c.commandFor(ev("]")), "capGrow");
  assert.equal(c.commandFor(ev("[")), "capShrink");
  assert.equal(c.commandFor(ev(":")), null, "Neovim owns ':', so it is not a gryce command");
  assert.equal(c.commandFor(ev("?")), "help");
  assert.equal(c.commandFor(ev("q")), "quit");
});

test("an unbound key after the prefix is not a command", () => {
  assert.equal(c.commandFor(ev("z")), null);
  assert.equal(c.commandFor(ev("F1")), null);
});

test("pressing the prefix twice is the literal prefix", () => {
  assert.equal(c.commandFor(ev("b", { ctrl: true })), "literalPrefix");
  assert.equal(c.commandFor(ev("b", { meta: true })), "literalPrefix");
});
