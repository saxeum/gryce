/* Unit tests for the modal keymap. Pure: mode + key in, action out. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as k from "../src/renderer/keymap.js";

test("insert mode: a printable key inserts itself", () => {
  assert.deepEqual(k.insertKey("a", {}).action, { insert: "a" });
  assert.deepEqual(k.insertKey(" ", {}).action, { insert: " " });
  assert.deepEqual(k.insertKey("7", {}).action, { insert: "7" });
});

test("insert mode: ctrl or alt chords are left to the app", () => {
  assert.equal(k.insertKey("s", { ctrl: true }).action, null);
  assert.equal(k.insertKey("a", { alt: true }).action, null);
  assert.equal(k.insertKey("ArrowLeft", {}).action, null);
});

test("insert mode: Escape goes to normal, Enter inserts a newline", () => {
  assert.deepEqual(k.insertKey("Escape", {}).action, { mode: "normal" });
  assert.deepEqual(k.insertKey("Enter", {}).action, { insert: "\n" });
});

test("insert mode: Backspace and Delete are commands, not characters", () => {
  assert.deepEqual(k.insertKey("Backspace", {}).action, { cmd: k.CMD.backspaceChar });
  assert.deepEqual(k.insertKey("Delete", {}).action, { cmd: k.CMD.deleteChar });
});

test("normal mode: the hjkl motions", () => {
  assert.deepEqual(k.normalKey("h").action, { cmd: k.CMD.left });
  assert.deepEqual(k.normalKey("l").action, { cmd: k.CMD.right });
  assert.deepEqual(k.normalKey("j").action, { cmd: k.CMD.down });
  assert.deepEqual(k.normalKey("k").action, { cmd: k.CMD.up });
});

test("normal mode: word motions w/b/e", () => {
  assert.deepEqual(k.normalKey("w").action, { cmd: k.CMD.wordForward });
  assert.deepEqual(k.normalKey("b").action, { cmd: k.CMD.wordBack });
  assert.deepEqual(k.normalKey("e").action, { cmd: k.CMD.wordEnd });
});

test("normal mode: i/a/I/A/o/O enter insert, some with a move first", () => {
  assert.deepEqual(k.normalKey("i").action, { mode: "insert" });
  assert.deepEqual(k.normalKey("a").action, { mode: "insert", cmd: k.CMD.right });
  assert.deepEqual(k.normalKey("I").action, { mode: "insert", cmd: k.CMD.lineStart });
  assert.deepEqual(k.normalKey("A").action, { mode: "insert", cmd: k.CMD.lineEnd });
  assert.deepEqual(k.normalKey("o").action, { mode: "insert", cmd: k.CMD.openLineBelow });
  assert.deepEqual(k.normalKey("O").action, { mode: "insert", cmd: k.CMD.openLineAbove });
});

test("normal mode: g is pending until the second g (gg -> first line)", () => {
  const one = k.normalKey("g");
  assert.equal(one.action, null, "g alone does nothing");
  assert.equal(one.pending, "g");
  const two = k.normalKey("g", one.pending);
  assert.deepEqual(two.action, { cmd: k.CMD.firstLine });
  assert.equal(two.pending, "");
});

test("normal mode: a broken g sequence is dropped, not run", () => {
  const r = k.normalKey("x", "g");
  assert.equal(r.action, null);
  assert.equal(r.pending, "");
});

test("normal mode: x/X delete, y/p yank/paste, u/U undo/redo", () => {
  assert.deepEqual(k.normalKey("x").action, { cmd: k.CMD.deleteChar });
  assert.deepEqual(k.normalKey("X").action, { cmd: k.CMD.backspaceChar });
  assert.deepEqual(k.normalKey("y").action, { cmd: k.CMD.yank });
  assert.deepEqual(k.normalKey("p").action, { cmd: k.CMD.paste });
  assert.deepEqual(k.normalKey("u").action, { cmd: k.CMD.undo });
  assert.deepEqual(k.normalKey("U").action, { cmd: k.CMD.redo });
});

test("normal mode: an unbound key does nothing (the app may still want it)", () => {
  assert.equal(k.normalKey("q").action, null);
  assert.equal(k.normalKey("ArrowLeft").action, null);
});

test("normal mode: ':' enters command mode", () => {
  assert.deepEqual(k.normalKey(":").action, { mode: "command" });
});

test("command mode: printable keys edit the line, Enter submits, Escape cancels", () => {
  assert.deepEqual(k.commandKey("e").action, { line: { insert: "e" } });
  assert.deepEqual(k.commandKey(" ").action, { line: { insert: " " } });
  assert.deepEqual(k.commandKey("Backspace").action, { line: { backspace: true } });
  assert.deepEqual(k.commandKey("Enter").action, { line: { submit: true } });
  assert.deepEqual(k.commandKey("Escape").action, { mode: "normal" });
});

test("command mode: ctrl/alt chords and named keys it does not use pass on", () => {
  assert.equal(k.commandKey("v", { ctrl: true }).action, null);
  assert.equal(k.commandKey("x", { alt: true }).action, null);
  assert.equal(k.commandKey("ArrowLeft").action, null);
});

test("a fresh mode state starts normal with no pending key", () => {
  assert.deepEqual(k.createModeState(), { mode: "normal", pending: "" });
});
