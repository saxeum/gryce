/* messageline.js - turn Neovim's message grid into something drawable.
 *
 * The message grid (msg_set_pos) is where the cmdline, messages and `:echo`
 * output live. In multigrid it is a separate grid, so gryce reads it beside the
 * window cells and draws it as chrome along the bottom -- messages are not
 * document text and do not belong on the balloon.
 *
 * Pure: cells in, styled runs plus a caret column out. The DOM layer turns each
 * run into a span; a test can assert the runs without a browser.
 */
import { rgbaFromInt } from "./geometry.js";

// Neovim's default message colours, used when a cell carries none. These match
// the surface's own chrome, so an unhighlighted message looks like gryce's, and
// an error (which Neovim sends with its ErrorMsg highlight) keeps its colour.
export const MSG_FG = [0.81, 0.9, 0.81, 1];

// Is this a row with anything on it? A sized grid has rows of empty cells; only
// the ones with text are worth drawing.
export function rowHasText(row) {
  return !!row && row.some((c) => c && c.ch && c.ch !== " " && c.ch !== "");
}

// The rows of the message grid that carry text, trimmed of trailing blanks, as
// arrays of cells. Keeps the row index so the caller can tell an empty message
// grid (nothing to show) from one with content.
export function messageRows(message) {
  if (!message || !Array.isArray(message.rows)) return [];
  return message.rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => rowHasText(row));
}

// The colour of one message cell: its own foreground if it has one, else the
// fallback. `reverse` swaps in the background, which is how a selected item in a
// wildmenu shows.
export function cellColour(cell, defaults = {}, fallback = MSG_FG) {
  let fg = cell.foreground;
  if (cell.reverse) fg = cell.background ?? fg;
  return rgbaFromInt(fg) || rgbaFromInt(defaults.fg) || fallback;
}

// Split a message row into runs of equal colour, so the DOM layer makes one span
// per run rather than one per cell. Runs carry plain text and an rgba. Trailing
// blanks are dropped (the grid is padded to its width).
export function textRuns(row, defaults = {}, fallback = MSG_FG, keepCols = 0) {
  const raw = row || [];
  const cells = raw.map((c) => c || { ch: " ", hl: 0 });
  let end = cells.length;
  // Trim the grid's padding blanks, but keep at least `keepCols` columns: on an
  // open command line, typed trailing spaces are content, not padding.
  while (end > keepCols && (cells[end - 1].ch === " " || cells[end - 1].ch === "")) end--;
  const runs = [];
  for (let i = 0; i < end; i++) {
    const cell = cells[i];
    const colour = cellColour(cell, defaults, fallback);
    const ch = cell.ch === "" ? " " : cell.ch; // a wide-char tail paints a space
    const last = runs[runs.length - 1];
    if (last && sameColour(last.colour, colour)) last.text += ch;
    else runs.push({ text: ch, colour });
  }
  return runs;
}

const sameColour = (a, b) => a && b && a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];

// The whole message grid as one display model: the styled lines to show and the
// caret column (on the row it belongs to).
//
// The caret comes from the message grid's own cursor -- but ONLY while Neovim is
// in cmdline mode. A message (an error, a `:echo`) leaves the cursor at (0,0),
// where a caret would be a stray block in front of the text; measured, the cursor
// stays at its last column even after the cmdline closes. So `caret` is drawn
// only when the caller says the cmdline is open. Each row keeps its own run
// colours, which is how an error (Neovim sends it with its ErrorMsg highlight)
// stays coloured and a plain message does not.
export function messageLine(message, { cmdlineOpen = false, keepCols = 0 } = {}) {
  if (!message) return { lines: [], caret: null };
  const defaults = message.defaults || {};
  const rows = messageRows(message);
  if (!rows.length) return { lines: [], caret: null };
  const c = message.cursor;
  const caret =
    cmdlineOpen && c && Number.isFinite(c.col)
      ? { line: Math.max(0, c.row ?? 0), col: c.col }
      : null;
  const lines = rows.map(({ row, index }) => ({
    runs: textRuns(row, defaults, MSG_FG, caret && index === caret.line ? keepCols : 0),
  }));
  return { lines, caret };
}
