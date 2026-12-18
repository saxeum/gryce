/* Unit tests for the grid decoder (src/main/grid.js).
 *
 * The redraw stream is deltaed and Neovim never re-sends the whole screen, so a
 * decode bug is a wrong screen, not an error. These tests drive the decoder with
 * payloads shaped like a real Neovim 0.13's (`--embed --headless -u NONE`,
 * `nvim_ui_attach` ext_linegrid), and pin the three easy-to-get-wrong rules:
 * the run-length repeat, the hl-id inheritance, and scroll-that-moves.
 *
 * Event arities are Neovim's own (nvim_get_api_info().ui_events):
 *   grid_line(grid, row, col_start, data, wrap)
 *   grid_scroll(grid, top, bot, left, right, rows, cols)
 *   grid_cursor_goto(grid, row, col)
 *   win_viewport(grid, win, topline, botline, curline, curcol, line_count, scroll_delta)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createGrid, createGridSet, fitGrid, MAX_COLS, MIN_COLS } from "../src/main/grid.js";
import * as gridmod from "../src/main/grid.js";

// The visible rows, trailing blanks trimmed, for a quick compare.
const trimmed = (g) => g.text().map((s) => s.replace(/\s+$/, ""));

test("grid_line paints text at the right row and column", () => {
  const g = createGrid();
  const line = (row, start, data) => g.apply(["grid_line", [1, row, start, data, false]]);
  g.apply(["grid_resize", [1, 20, 3]]);
  line(0, 0, [["h", 0], ["i"]]); // the second cell inherits hl 0
  line(2, 5, [[" ", 0, 3], ["x"]]); // 3 blanks then x at col 8
  assert.deepEqual(trimmed(g).slice(0, 3), ["hi", "", "        x"]); // start 5 + 3 blanks -> x at col 8
});

test("grid_line cells are [text, hl_id, repeat]: repeat is a run length", () => {
  const g = createGrid();
  g.apply(["grid_resize", [1, 40, 2]]);
  // This is the shape a whole wide line arrives in: one cell, repeated 40.
  g.apply(["grid_line", [1, 0, 0, [["X", 0, 40]], false]]);
  const row0 = g.text()[0];
  assert.equal(row0.length, 40, "a repeat of 40 must give 40 columns");
  assert.equal(row0, "X".repeat(40));
});

test("a cell with no hl_id inherits the last one in the same event", () => {
  const g = createGrid();
  g.apply(["hl_attr_define", [5, { fg: 10198692 }]]); // e.g. Comment
  g.apply(["grid_resize", [1, 20, 2]]);
  // A highlighted run arrives as one id then bare chars -- NOT one id per cell.
  g.apply(["grid_line", [1, 0, 0, [["c", 5], ["o"], ["m"], ["m", 5, 2]], false]]);
  const cells = g.cells()[0];
  assert.deepEqual(
    cells.map((c) => c.hl),
    [5, 5, 5, 5, 5],
    "the bare cells must keep hl 5, not fall back to 0",
  );
  assert.equal(cells[0].fg, 10198692, "the hl attributes are resolved onto the cell");
});

test("grid_scroll moves rows; it does not clear them", () => {
  const g = createGrid();
  g.apply(["grid_resize", [1, 10, 4]]);
  for (let r = 0; r < 4; r++) {
    g.apply(["grid_line", [1, r, 0, [[String(r), 0]], false]]);
  }
  assert.deepEqual(trimmed(g), ["0", "1", "2", "3"]);
  // Scroll the whole grid up by 2: rows 2,3 move to 0,1; rows 2,3 blank.
  g.apply(["grid_scroll", [1, 0, 4, 0, 10, 2]]);
  assert.deepEqual(trimmed(g), ["2", "3", "", ""], "content moved, not cleared");
});

test("grid_scroll with a region: only the band moves, outside is untouched", () => {
  const g = createGrid();
  g.apply(["grid_resize", [1, 10, 5]]);
  for (let r = 0; r < 5; r++) {
    g.apply(["grid_line", [1, r, 0, [[String.fromCharCode(65 + r), 0]], false]]);
  }
  assert.deepEqual(trimmed(g), ["A", "B", "C", "D", "E"]);
  // scroll rows [1,4) up by 1 -> rows 1,2 take C,D; row 3 blanks; rows 0,4 stay.
  g.apply(["grid_scroll", [1, 1, 4, 0, 10, 1]]);
  assert.deepEqual(trimmed(g), ["A", "C", "D", "", "E"]);
});

test("grid_clear forgets the screen; grid_resize does not", () => {
  const g = createGrid();
  g.apply(["grid_resize", [1, 10, 2]]);
  g.apply(["grid_line", [1, 0, 0, [["x", 0]], false]]);
  g.apply(["grid_clear", [1]]);
  assert.deepEqual(trimmed(g), ["", ""]);
  // A resize changes dimensions, it does not clear: Neovim preserves cells and
  // sends only the deltas (measured: after growing a grid it repaints from the
  // old edge, assuming what was there survives).
  g.apply(["grid_line", [1, 0, 0, [["y", 0]], false]]);
  g.apply(["grid_resize", [1, 20, 3]]);
  assert.deepEqual(trimmed(g), ["y", "", ""], "content survives a grow");
  assert.deepEqual(g.size, { width: 20, height: 3 });
});

test("grid_resize drops cells outside the new bounds", () => {
  const g = createGrid();
  g.apply(["grid_resize", [1, 20, 3]]);
  g.apply(["grid_line", [1, 0, 0, [["w", 0], ["x"], ["y"], ["z"]], false]]);
  g.apply(["grid_line", [1, 2, 0, [["second row", 0]], false]]);
  g.apply(["grid_resize", [1, 2, 1]]); // shrink to 2 cols, 1 row
  assert.deepEqual(trimmed(g), ["wx"], "columns and rows past the new size are gone");
});

test("custom highlights arrive as runs; a non-zero id means colour", () => {
  const g = createGrid();
  g.apply(["hl_attr_define", [49, { fg: 14738154, bg: 1316379 }]]); // Visual
  g.apply(["hl_attr_define", [0, {}]]); // Normal
  g.apply(["grid_resize", [1, 20, 2]]);
  // "hello world", the first 6 cells selected (hl 49).
  g.apply(["grid_line", [1, 0, 0, [["h", 49, 5], [" ", 49], ["w"]], false]]);
  const cells = g.cells()[0];
  const selected = cells.slice(0, 6).filter((c) => c.hl === 49);
  assert.equal(selected.length, 6, "the selection shows as its own hl id");
  assert.equal(selected[0].bg, 1316379);
  assert.equal(cells[6].hl, 49, "the blank after the run inherits hl 49");
});

test("cursor and mode are tracked", () => {
  const g = createGrid();
  g.apply(["mode_info_set", [true, [{ name: "normal" }, { name: "insert" }]]]);
  g.apply(["grid_cursor_goto", [1, 4, 7]]);
  assert.deepEqual(g.cursor, { row: 4, col: 7 });
  g.apply(["mode_change", ["insert", 1]]);
  assert.equal(g.mode, "insert");
  assert.equal(g.modeName, "insert");
});

test("win_viewport uses Neovim's field order (no leftcol)", () => {
  const g = createGrid();
  // (grid, win, topline, botline, curline, curcol, line_count, scroll_delta)
  g.apply(["win_viewport", [2, 1000, 31, 39, 34, 0, 40, 0]]);
  assert.equal(g.viewport.topline, 31);
  assert.equal(g.viewport.botline, 39);
  assert.equal(g.viewport.curline, 34);
  assert.equal(g.viewport.lineCount, 40);
  assert.equal(g.scrolled(), true, "topline 31 means the window is scrolled");
  g.apply(["win_viewport", [2, 1000, 0, 8, 0, 0, 40, 0]]);
  assert.equal(g.scrolled(), false);
});

test("applyRedraw runs a whole notification's events in order", () => {
  const g = createGrid();
  g.applyRedraw([
    ["grid_resize", [1, 10, 2]],
    ["grid_line", [1, 0, 0, [["o", 0], ["k"]], false]],
    ["flush", []],
  ]);
  assert.deepEqual(trimmed(g), ["ok", ""]);
  assert.equal(g.flushed, true);
  g.clearFlushed();
  assert.equal(g.flushed, false);
});

test("unknown events are ignored, not fatal", () => {
  const g = createGrid();
  g.apply(["grid_resize", [1, 5, 1]]);
  for (const ev of [["mouse_on", []], ["busy_start", []], ["grid_destroy", [2]], ["something_new", [1, 2, 3]]]) {
    assert.doesNotThrow(() => g.apply(ev));
  }
});

test("fitGrid sizes to the buffer: cols = longest line + 1, rows = line count", () => {
  // In multigrid the message/cmdline is its own grid, so the window grid is pure
  // data -- N lines need exactly N rows (an extra row paints a "~" filler).
  //
  // One column PAST the longest line: in insert mode the cursor sits at the end
  // of the line (its column equals the line's length), one cell right of the
  // last character. A grid exactly as wide as the line leaves that cursor
  // outside it, and with 'nowrap' Neovim scrolls the window sideways (`leftcol`)
  // and paints row 0 from the line's second character -- the left end walks off
  // the sheet as you type. The extra column is blank (it paints no cells).
  assert.deepEqual(fitGrid(["abc", "de"]), { cols: MIN_COLS, rows: 2 });
  assert.deepEqual(fitGrid(["Z".repeat(40), "short"]), { cols: 41, rows: 2 });
  assert.deepEqual(fitGrid(["x"]), { cols: MIN_COLS, rows: 1 });
});

test("fitGrid can be given a minimum height (page filler rows)", () => {
  assert.deepEqual(fitGrid(["one"], { minRows: 5 }), { cols: MIN_COLS, rows: 5 });
  assert.equal(fitGrid(Array.from({ length: 10 }, () => "x"), { minRows: 5 }).rows, 10, "longer buffer wins");
});

test("fitGrid caps a pathological line and a very tall buffer", () => {
  const wide = fitGrid(["Z".repeat(5000)]);
  assert.equal(wide.cols, MAX_COLS, "a 5000-char line is capped, not asked for");
  const tall = fitGrid(Array.from({ length: 900 }, () => "x"));
  assert.equal(tall.rows, 500, "a 900-line buffer is capped");
});

test("fitGrid counts display cells, not code units", () => {
  // an astral char is one display glyph: [...str].length is 4 for these 4 emoji
  const { cols } = fitGrid(["😀😀😀😀"]);
  assert.equal(cols, MIN_COLS); // 4 (+1) cells -> floor at MIN_COLS
  const { cols: c2 } = fitGrid(["a".repeat(20)]);
  assert.equal(c2, 21); // 20 cells + the end-of-line cursor column
});

// --- multigrid: one grid per window -----------------------------------------
test("gridSet routes per-grid events to the grid they name", () => {
  const { createGridSet } = gridmod;
  const set = createGridSet();
  set.apply(["grid_resize", [2, 10, 2]]);
  set.apply(["grid_resize", [4, 10, 2]]);
  set.apply(["grid_line", [2, 0, 0, [["a", 0]], false]]);
  set.apply(["grid_line", [4, 0, 0, [["b", 0]], false]]);
  assert.equal(set.grids().get(2).text()[0].replace(/\s+$/, ""), "a");
  assert.equal(set.grids().get(4).text()[0].replace(/\s+$/, ""), "b");
});

test("gridSet ties a grid to a window via win_pos and answers by window", () => {
  const { createGridSet } = gridmod;
  const set = createGridSet();
  set.apply(["win_pos", [2, 1000, 0, 0, 20, 5]]);
  set.apply(["win_pos", [4, 1001, 0, 10, 20, 5]]);
  assert.equal(set.gridIdForWindow(1000), 2);
  assert.equal(set.gridIdForWindow(1001), 4);
  assert.equal(set.gridIdForWindow(9999), null, "an unknown window has no grid");
  assert.equal(set.gridForWindow(1000), set.grids().get(2));
});

test("gridSet applies global events to every grid, including ones seen later", () => {
  const { createGridSet } = gridmod;
  const set = createGridSet();
  set.apply(["hl_attr_define", [7, { foreground: 1122867 }]]);
  set.apply(["grid_resize", [2, 10, 1]]);
  set.apply(["grid_line", [2, 0, 0, [["x", 7]], false]]);
  assert.equal(set.grids().get(2).cells()[0][0].foreground, 1122867,
    "a grid created after the hl definition still knows the colour");
});

// --- the message grid: cmdline, messages, :echo output ----------------------
test("gridSet names the message grid from msg_set_pos", () => {
  const { createGridSet } = gridmod;
  const set = createGridSet();
  set.apply(["msg_set_pos", [3, 11, false, " ", 200, 1]]);
  assert.equal(set.messageGridId(), 3);
  assert.equal(set.messageRow(), 11);
  assert.equal(set.messageScrolled(), false);
  assert.ok(set.messageGrid(), "the message grid is reachable");
});

test("gridSet paints message content onto the message grid", () => {
  const { createGridSet } = gridmod;
  const set = createGridSet();
  set.apply(["msg_set_pos", [3, 11, false, " ", 200, 1]]);
  set.apply(["grid_line", [3, 0, 0, [["E", 30], ["4"], ["9"], ["2"], [":", 30], [" bad command", 30]], false]]);
  const g = set.messageGrid();
  assert.equal(g.text()[0].replace(/\s+$/, ""), "E492: bad command");
  assert.equal(g.cells()[0][0].foreground, undefined); // hl 30 not defined here
});

test("msg_clear empties the message grid but leaves the window grid alone", () => {
  const { createGridSet } = gridmod;
  const set = createGridSet();
  set.apply(["win_pos", [2, 1000, 0, 0, 20, 5]]);
  set.apply(["msg_set_pos", [3, 11, false, " ", 200, 1]]);
  set.apply(["grid_line", [2, 0, 0, [["buffer", 0]], false]]);
  set.apply(["grid_line", [3, 0, 0, [["a message", 0]], false]]);
  set.apply(["msg_clear", []]);
  assert.equal((set.messageGrid().text()[0] || "").replace(/\s+$/, ""), "", "the message is gone");
  assert.equal(set.grids().get(2).text()[0].replace(/\s+$/, ""), "buffer", "the buffer is untouched");
});

test("the message grid is separate from the window grid, and its caret too", () => {
  const { createGridSet } = gridmod;
  const set = createGridSet();
  set.apply(["win_pos", [2, 1000, 0, 0, 20, 5]]);
  set.apply(["msg_set_pos", [3, 11, false, " ", 200, 1]]);
  // the cmdline is typed on the message grid; its caret is that grid's cursor
  set.apply(["grid_line", [3, 0, 0, [[":", 0], ["e foo", 0]], false]]);
  set.apply(["grid_cursor_goto", [3, 0, 5]]);
  assert.equal(set.messageGrid().cursor.col, 5, "the cmdline caret lives on the message grid");
  assert.equal(set.grids().get(2).cursor.col, 0, "the window cursor is untouched");
});
