/* Unit tests for turning the message grid into drawable runs. Pure. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { textRuns, messageRows, messageLine, rowHasText, cellColour, MSG_FG } from "../src/renderer/messageline.js";

const cell = (ch, extra = {}) => ({ ch, hl: 0, ...extra });

test("rowHasText tells a painted row from a padded empty one", () => {
  assert.equal(rowHasText([cell("a")]), true);
  assert.equal(rowHasText([cell(" "), cell(" ")]), false, "blanks only");
  assert.equal(rowHasText([]), false);
  assert.equal(rowHasText(null), false);
});

test("textRuns collapses equal-coloured cells into one run and trims the tail", () => {
  const row = [cell("h"), cell("i"), cell(" "), cell(" ", { foreground: 0xff0000 })];
  const runs = textRuns(row, {});
  assert.deepEqual(runs.map((r) => r.text), ["hi"], "trailing blanks dropped");
});

test("textRuns splits where the colour changes", () => {
  const row = [cell("E", { foreground: 0xff0000 }), cell("4"), cell("9"), cell("2", { foreground: 0xff0000 })];
  const runs = textRuns(row, {});
  assert.equal(runs.length, 3);
  assert.deepEqual(runs.map((r) => r.text), ["E", "49", "2"]);
  assert.deepEqual(runs[0].colour, [1, 0, 0, 1]);
});

test("cellColour falls back to the grid default, then the surface's own", () => {
  assert.deepEqual(cellColour(cell("x"), {}), MSG_FG, "no colour anywhere -> surface default");
  assert.deepEqual(cellColour(cell("x"), { fg: 0x00ff00 }), [0, 1, 0, 1], "grid default fg");
  assert.deepEqual(cellColour(cell("x", { reverse: true, background: 0x00ff00 }), {}), [0, 1, 0, 1],
    "a reversed cell takes its background");
});

test("messageRows keeps only rows with text, with their index", () => {
  const message = { rows: [[cell("E492")], [cell(" ")], [cell("more")]] };
  const rows = messageRows(message);
  assert.deepEqual(rows.map((r) => r.index), [0, 2]);
});

test("messageLine reports the caret from the message grid's own cursor", () => {
  const message = {
    rows: [[cell(":"), cell("e"), cell(" "), cell("f"), cell("o")]],
    cursor: { row: 0, col: 5 },
    defaults: {},
  };
  const m = messageLine(message, { cmdlineOpen: true });
  assert.equal(m.lines.length, 1);
  assert.deepEqual(m.lines[0].runs.map((r) => r.text), [":e fo"]);
  assert.deepEqual(m.caret, { line: 0, col: 5 });
});

test("textRuns keeps typed trailing spaces up to keepCols", () => {
  const row = [cell(":"), cell("e"), cell(" "), cell(" "), cell(" "), cell(" ")];
  assert.equal(textRuns(row, {}, undefined, 0).map((r) => r.text).join(""), ":e");
  assert.equal(textRuns(row, {}, undefined, 3).map((r) => r.text).join(""), ":e ");
  assert.equal(textRuns(row, {}, undefined, 4).map((r) => r.text).join(""), ":e  ");
});

test("messageLine keeps command-line trailing spaces when told how many columns", () => {
  const message = {
    rows: [[cell(":"), cell("e"), cell(" "), cell(" "), cell(" ")]],
    cursor: { row: 0, col: 3 },
    defaults: {},
  };
  const line = messageLine(message, { cmdlineOpen: true, keepCols: 3 });
  assert.equal(line.lines[0].runs.map((r) => r.text).join(""), ":e ");
  assert.deepEqual(line.caret, { line: 0, col: 3 });
});

test("messageLine is empty for an empty message grid", () => {
  assert.deepEqual(messageLine(null), { lines: [], caret: null });
  assert.deepEqual(messageLine({ rows: [[cell(" ")]], cursor: { row: 0, col: 1 } }).lines, []);
});

test("messageLine draws no caret for a plain message, only for a cmdline", () => {
  const message = { rows: [[cell("E492: bad")]], cursor: { row: 0, col: 0 }, defaults: {} };
  assert.equal(messageLine(message, { cmdlineOpen: false }).caret, null,
    "a message leaves the cursor at 0,0 -- no stray caret");
  assert.deepEqual(messageLine(message, { cmdlineOpen: true }).caret, { line: 0, col: 0 });
});
