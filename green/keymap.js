/* keymap.js - which key means what, in each mode. Pure: given a mode and a key,
 * return an action for the app to carry out. No DOM, no clipboard, no GL.
 *
 * The editing keys follow helix where they can. helix is modal: keys do the
 * usual character insertion only in "insert" mode, and move/operate in
 * "normal" mode. So does this.
 *
 * The modes are helix's: *insert*, where keys type; *normal*, where they move
 * and operate; and *command*, the ":" line at the bottom, where a whole line is
 * typed and then run (":e hello.c"). Insert is the one you live in; the other
 * two are reached from it and hand you back.
 *
 * An action is one of:
 *   { insert: "<text>" }            type text at the caret (insert mode)
 *   { mode: "normal" | "insert" | "command" }   change mode
 *   { cmd: "<name>", ... }          a named command the app knows how to run
 *   { line: { ... } }               an edit to the ":" command line (command mode)
 *   null                            the key does nothing here (pass it on)
 *
 * Returning null lets the app keep its own bindings (ctrl+s, the graticule, the
 * camera) without this module having to know about them.
 */

// commands the app can run; kept as strings so this module stays pure
export const CMD = {
  left: "left",
  right: "right",
  up: "up",
  down: "down",
  wordBack: "wordBack",
  wordForward: "wordForward",
  wordEnd: "wordEnd",
  lineStart: "lineStart",
  lineEnd: "lineEnd",
  firstLine: "firstLine",
  lastLine: "lastLine",
  deleteChar: "deleteChar",
  backspaceChar: "backspaceChar",
  openLineBelow: "openLineBelow",
  openLineAbove: "openLineAbove",
  undo: "undo",
  redo: "redo",
  yank: "yank", // copy the block
  paste: "paste", // paste at the caret
  newline: "newline",
};

// Guaranteed no first key starts a multi-key sequence ambiguously: "g" is only
// ever the start of "gg", so it is safe to hold pending.
const NORMAL = {
  h: { cmd: CMD.left },
  l: { cmd: CMD.right },
  j: { cmd: CMD.down },
  k: { cmd: CMD.up },
  w: { cmd: CMD.wordForward },
  b: { cmd: CMD.wordBack },
  e: { cmd: CMD.wordEnd },
  "0": { cmd: CMD.lineStart },
  $: { cmd: CMD.lineEnd },
  g: { pending: "g" }, // gg -> first line
  G: { cmd: CMD.lastLine },
  ":": { mode: "command" }, // the ":" line: type a command, run it on Enter
  x: { cmd: CMD.deleteChar },
  X: { cmd: CMD.backspaceChar },
  i: { mode: "insert" },
  a: { mode: "insert", cmd: CMD.right }, // append: move right, then insert
  I: { mode: "insert", cmd: CMD.lineStart },
  A: { mode: "insert", cmd: CMD.lineEnd },
  o: { mode: "insert", cmd: CMD.openLineBelow },
  O: { mode: "insert", cmd: CMD.openLineAbove },
  u: { cmd: CMD.undo },
  U: { cmd: CMD.redo },
  y: { cmd: CMD.yank },
  p: { cmd: CMD.paste },
  Enter: { cmd: CMD.down },
};

// what a pending "g" leads to
const PENDING = {
  g: { g: { cmd: CMD.firstLine } },
};

// Normal mode: map a key (and any pending prefix) to an action. Returns
// { action, pending } where pending is the new prefix to remember.
export function normalKey(key, pending = "") {
  if (pending) {
    const table = PENDING[pending] || {};
    if (table[key]) return { action: table[key], pending: "" };
    return { action: null, pending: "" }; // unknown: drop the sequence
  }
  const a = NORMAL[key];
  if (!a) return { action: null, pending: "" };
  if (a.pending) return { action: null, pending: a.pending };
  return { action: a, pending: "" };
}

// Insert mode: a printable key inserts; Escape returns to normal; Enter is a
// newline. Anything else (arrows, ctrl chords) is left to the app.
export function insertKey(key, { ctrl = false, alt = false } = {}) {
  if (key === "Escape") return { action: { mode: "normal" }, pending: "" };
  if (key === "Enter") return { action: { insert: "\n" }, pending: "" };
  if (key === "Backspace") return { action: { cmd: CMD.backspaceChar }, pending: "" };
  if (key === "Delete") return { action: { cmd: CMD.deleteChar }, pending: "" };
  if (key.length === 1 && !ctrl && !alt) return { action: { insert: key }, pending: "" };
  return { action: null, pending: "" };
}

// Command mode (the ":" line): a printable key appends, Backspace rubs out,
// Enter submits the line, Escape throws it away. The line itself is the app's
// to hold -- this module only says what a key means.
export function commandKey(key, { ctrl = false, alt = false } = {}) {
  if (key === "Escape") return { action: { mode: "normal" }, pending: "" };
  if (key === "Enter") return { action: { line: { submit: true } }, pending: "" };
  if (key === "Backspace") return { action: { line: { backspace: true } }, pending: "" };
  if (key.length === 1 && !ctrl && !alt) return { action: { line: { insert: key } }, pending: "" };
  return { action: null, pending: "" };
}

// the three modes a block set can be in. "command" is the ":" line; the line's
// text lives with the app, not here.
export function createModeState() {
  return { mode: "normal", pending: "" };
}
