/* text.js - the text model: the string, the caret, and where each glyph lands
 * in (u, v) on the curved sheet. Pure functions, no GL, no DOM.
 *
 * A line is a run of characters ending at '\n'. Lines wrap at W columns (the
 * sheet width), like Neovim's default wrap; a wrapped continuation is just the
 * next visual row. Consecutive visual rows drop by one line height in v.
 *
 * THERE IS ONE FONT SIZE, FONT, for the whole surface: every sheet, every
 * buffer. Growing the text is the camera's job (zoom in), not a per-buffer
 * property, which is what keeps a sheet always exactly W columns wide. `advance`
 * is one glyph cell's width and *is* that font size (radians of arc per glyph);
 * `lineH` is the line height.
 */

// Layout metrics, all in radians. `advance` is one glyph cell's width; it
// defaults to the one global FONT, and is a parameter only so the layout maths
// can be unit-tested at a known size.
export function metrics(advance = FONT, atlasLineRatio = 1.5) {
  return { advance, lineH: advance * atlasLineRatio };
}

// The font size, in degrees per glyph -- the unit the hud shows. One value for
// the whole surface: a sheet is always W columns wide at this size, and the way
// to make the text bigger or smaller is to zoom the camera, not to change the
// font (view.zoomCamera). The glyphs are drawn at radiusPx * FONT on screen, so
// zooming scales everything together and the sheet keeps its proportions.
export const GLYPH_DEG = 0.5;
export const FONT = (GLYPH_DEG * Math.PI) / 180;

// Where line 0 of a block sits by default. Each block carries its own origin (a
// new buffer is anchored wherever it was created -- a ctrl+click, or the next
// sheet to the right), so every placement function takes an optional origin and
// falls back to this. (lon, lat) are the sheet's (u, v): arc across, height.
export const ORIGIN = { lon: -0.85, lat: 0.35 };

// A sheet is W columns wide. Lines longer than W wrap onto the next visual row
// (Neovim default wrap) -- they never extend the sheet to the right. The width
// is 100 so an 80-column file plus a line-number gutter has margin before wrap.
export const FIELD_COLUMNS = 100;

// How many visual rows a logical line occupies at `cols` columns.
export function lineRows(line, cols = FIELD_COLUMNS) {
  return Math.max(1, Math.ceil(line.length / cols));
}

// logical caret index -> visual { row, col } (wrapped at cols). `col` is the
// visual column within the sheet (without any number-gutter offset).
export function visualLineCol(text, caret, cols = FIELD_COLUMNS) {
  const c = clampCaret(text, caret);
  const lines = splitLines(text);
  const { line, col } = lineCol(text, c);
  let row = 0;
  for (let l = 0; l < line; l++) row += lineRows(lines[l], cols);
  row += Math.floor(col / cols);
  return { row, col: col % cols };
}

// Where the camera settles for a block: the middle of that field in longitude,
// the insertion point's line in latitude. Longitude is a fixed offset from the
// block's own origin, so the view stands still while you type the buffer rather
// than dragging the text sideways under a pinned caret; latitude still follows
// the line you are on, so a tall block scrolls. Pure.
export function fieldAim(text, caret, m, origin = ORIGIN, opts = {}) {
  const cols = FIELD_COLUMNS;
  return {
    lon: origin.lon + (cols / 2) * m.advance,
    lat: caretLonLat(text, caret, m, origin, opts).lat,
  };
}

// split into lines, dropping the newline characters. Always at least one line.
export function splitLines(text) {
  return text.split("\n");
}

// caret index -> { line, col }
export function lineCol(text, caret) {
  const c = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, c);
  const line = countNewlines(before);
  const lastNl = before.lastIndexOf("\n");
  const col = c - (lastNl + 1);
  return { line, col };
}

// { line, col } -> caret index, clamped into the text
export function toIndex(text, line, col) {
  const lines = splitLines(text);
  const l = Math.max(0, Math.min(line, lines.length - 1));
  let idx = 0;
  for (let i = 0; i < l; i++) idx += lines[i].length + 1; // +1 for the '\n'
  return idx + Math.max(0, Math.min(col, lines[l].length));
}

// caret index -> (lon, lat) of that slot on the balloon. opts: { cols, offset }
// where cols is the wrap width and offset the number-gutter columns.
export function caretLonLat(text, caret, m, origin = ORIGIN, opts = {}) {
  const cols = opts.cols || FIELD_COLUMNS;
  const offset = opts.offset || 0;
  const v = visualLineCol(text, caret, cols);
  return { lon: origin.lon + (v.col + offset) * m.advance, lat: origin.lat - v.row * m.lineH };
}

// every glyph of the text as { ch, lon, lat }, wrapped at cols
export function glyphs(text, m, origin = ORIGIN, opts = {}) {
  const cols = opts.cols || FIELD_COLUMNS;
  const offset = opts.offset || 0;
  const out = [];
  let row = 0;
  let col = 0;
  for (const ch of text) {
    if (ch === "\n") {
      row++; col = 0;
      continue;
    }
    if (col >= cols) { row++; col = 0; }
    out.push({ ch, lon: origin.lon + (col + offset) * m.advance, lat: origin.lat - row * m.lineH });
    col++;
  }
  return out;
}

// nearest caret index to a point on the balloon. Longitude is scaled by cos(lat)
// so a glyph near the pole is not over-weighted in longitude.
//
// Walk lines, not every caret index: for a given line the nearest column is the
// rounded/clamped offset, so one candidate per line is enough. (The old loop
// called caretLonLat for every index, which is O(n^2) on a long file and made a
// wheel/click event take hundreds of ms.)
export function nearestCaret(text, lon, lat, m, origin = ORIGIN, opts = {}) {
  const cols = opts.cols || FIELD_COLUMNS;
  const offset = opts.offset || 0;
  let best = 0;
  let bestD = Infinity;
  const c = Math.cos(lat) || 1e-6;
  const lines = splitLines(text);
  let start = 0;
  let rowBase = 0;
  for (let line = 0; line < lines.length; line++) {
    const len = lines[line].length;
    const rows = lineRows(lines[line], cols);
    const vx = (lon - origin.lon) / m.advance - offset;
    for (let r = 0; r < rows; r++) {
      const startCol = r * cols;
      // Non-final visual rows cover glyph columns up to cols-1; the final row
      // also includes the end-of-line caret slot (startCol..len).
      const endCol = r === rows - 1 ? len : Math.min(len, startCol + cols - 1);
      const vcol = Math.ceil(vx - 0.5);
      const col = Math.max(startCol, Math.min(endCol, startCol + vcol));
      const visualCol = col - startCol;
      const dl = (origin.lon + (visualCol + offset) * m.advance - lon) * c;
      const lineLat = origin.lat - (rowBase + r) * m.lineH;
      const db = lineLat - lat;
      const d = dl * dl + db * db;
      if (d < bestD) {
        bestD = d;
        best = start + col;
      }
    }
    start += len + 1;
    rowBase += rows;
  }
  return best;
}

const countNewlines = (s) => {
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s[i] === "\n") n++;
  return n;
};

export const clampCaret = (text, caret) => Math.max(0, Math.min(caret, text.length));
