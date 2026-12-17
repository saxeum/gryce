/* gridcolour.js - turn a Neovim grid cell into a colour.
 *
 * Neovim's cells carry an hl id; the attributes for that id arrive separately
 * (`hl_attr_define`) as { foreground, background, bold, reverse, ... }, and the
 * default fg/bg arrive once (`default_colors_set`). This module folds those into
 * an rgba the shader can use, with the rules a terminal would apply:
 *
 *   - `reverse` swaps fg and bg (that is how a selection with no explicit
 *     background still shows);
 *   - a missing fg falls back to the grid's default fg, a missing bg to the
 *     default bg;
 *   - a background equal to the default bg is "no background" -- the caller
 *     draws nothing behind the glyph, so the balloon shows through.
 *
 * Pure, no GL: the mapping is tested without a canvas.
 */
import { rgbaFromInt } from "./geometry.js";

// The colour to draw a glyph in. `cell` is { hl, foreground, background,
// reverse, ... } from the grid; `defaults` is { fg, bg } from
// default_colors_set. Returns [r,g,b,a], or null when there is nothing to draw
// (a fully transparent cell).
export function textColour(cell, defaults = {}, fallback = [0.85, 0.94, 0.85, 1]) {
  let fg = cell.foreground;
  let bg = cell.background;
  if (cell.reverse) [fg, bg] = [bg ?? defaults.bg, fg ?? defaults.fg];
  const r = rgbaFromInt(fg) || rgbaFromInt(defaults.fg) || fallback;
  return r;
}

// The colour to draw BEHIND a glyph: only when the cell has a background that
// differs from the editor default. Returns null when there is none (the common
// case -- most cells sit on the balloon).
export function backgroundColour(cell, defaults = {}) {
  let bg = cell.background;
  if (cell.reverse && cell.foreground !== undefined) bg = cell.foreground;
  if (bg === undefined || bg === null) return null;
  if (bg === defaults.bg) return null; // the editor's own background: no quad
  return rgbaFromInt(bg);
}

// Is this cell the cursor? The grid reports the cursor position separately;
// this is a convenience for a caller that has both.
export const isCursor = (row, col, cursor) => cursor && cursor.row === row && cursor.col === col;
