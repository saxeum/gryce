/* sheet.js - the page lattice: where the sheets of paper are, and which of them
 * carry text. Pure geometry, no GL, no DOM.
 *
 * The surface itself is continuous: text lives at every (u, v) on the curved
 * sheet (surface.js), and a line longer than W columns simply runs on into the
 * next sheet -- there is no gutter to break it (a deliberate choice: the sheets
 * butt edge to edge). The *lattice* is a guide laid over that continuum: an
 * imaginary page is W columns by P lines, tiled at exactly that pitch, and the
 * lattice shows where the paper is.
 *
 *   a sheet is W columns x P lines           (W = text.FIELD_COLUMNS)
 *   P is fixed by the page's aspect           (A4 portrait, by default)
 *   sheets tile with NO gutter                (pitch is exactly W x P cells)
 *   sheet (i, j)'s top-left is origin + (i*W*advance, -j*P*lineH)
 *
 * An empty slot is a faint outline; a sheet you have typed into "becomes paper"
 * -- it draws a visible shell (a fill and a border), so the page you are writing
 * on is the one that reads as a physical sheet.
 */

import { ORIGIN, FIELD_COLUMNS, metrics } from "./text.js";

// A4 portrait: 297mm tall by 210mm wide. A page of text W columns wide is
// P = aspect * W / lineRatio lines tall (a cell is lineRatio times as tall as it
// is wide). Rounded, since the lattice is a fixed integer cell count.
export const PAGE_ASPECT = 297 / 210;
export const DEFAULT_LINE_RATIO = 1.5;

// How many lines tall a W-column page is, at a given cell aspect. At the default
// 80 columns and 1.5 line ratio that is round(80 * 1.4142 / 1.5) = 75 lines.
export function sheetLines(lineRatio = DEFAULT_LINE_RATIO, cols = FIELD_COLUMNS) {
  return Math.max(1, Math.round((PAGE_ASPECT * cols) / lineRatio));
}

// The sheet's size in cells, at a given cell aspect.
export function sheetShape(lineRatio = DEFAULT_LINE_RATIO) {
  return { cols: FIELD_COLUMNS, lines: sheetLines(lineRatio) };
}

// The (u, v) top-left of sheet (i, j), given the lattice anchor and the cell
// metrics. i grows to the right, j grows downwards (v falls).
export function sheetOrigin(i, j, m = metrics(), origin = ORIGIN, lineRatio = DEFAULT_LINE_RATIO) {
  const { lines } = sheetShape(lineRatio);
  return { lon: origin.lon + i * FIELD_COLUMNS * m.advance, lat: origin.lat - j * lines * m.lineH };
}

// Which sheet a point (u, v) falls in: floor division on the lattice pitch.
export function sheetIndex(lon, lat, m = metrics(), origin = ORIGIN, lineRatio = DEFAULT_LINE_RATIO) {
  const { lines } = sheetShape(lineRatio);
  return {
    i: Math.floor((lon - origin.lon) / (FIELD_COLUMNS * m.advance)),
    j: Math.floor((origin.lat - lat) / (lines * m.lineH)),
  };
}

// The four corners of sheet (i, j) as (u, v) pairs [tl, tr, br, bl], so the
// caller can draw it as a pair of triangles or a border loop.
export function sheetCorners(i, j, m = metrics(), origin = ORIGIN, lineRatio = DEFAULT_LINE_RATIO) {
  const { cols, lines } = sheetShape(lineRatio);
  const tl = sheetOrigin(i, j, m, origin, lineRatio);
  const lon1 = tl.lon + cols * m.advance;
  const lat1 = tl.lat - lines * m.lineH;
  return [
    [tl.lon, tl.lat],
    [lon1, tl.lat],
    [lon1, lat1],
    [tl.lon, lat1],
  ];
}

// The top-left (0,0) corner of sheet (i, j) -- the anchor text starts from. This
// is `sheetOrigin` under a name that says what it is FOR: a block is anchored to
// a sheet corner, not to an arbitrary point, so "where does this text begin" has
// a lattice answer. (Sheet (0,0)'s corner is text.ORIGIN.)
export function sheetAnchor(i, j, m = metrics(), origin = ORIGIN, lineRatio = DEFAULT_LINE_RATIO) {
  return sheetOrigin(i, j, m, origin, lineRatio);
}

// The sheet a world point falls in, as a lattice index. `sheetIndex` already does
// this; this alias is the one the pointer path reads, so the intent ("which sheet
// is under the pointer") is legible at the call site.
export function sheetOf(lon, lat, m = metrics(), origin = ORIGIN, lineRatio = DEFAULT_LINE_RATIO) {
  return sheetIndex(lon, lat, m, origin, lineRatio);
}

// A sheet's position in the text's REGION, which decides its gutter. Text is
// anchored at the top-left (0,0) corner and flows right and down, so a sheet to
// the right has text ENTERING through its left edge (and its own top edge is
// flush with the row above it), a sheet below has text entering through its top,
// and a sheet down-and-right through both.
//
//   entersLeft / entersTop -- the text runs in across this edge, so it must be
//     flush (a margin there would open a gap in the middle of a line).
//   isHome -- the one sheet whose corner the text actually starts from, so it is
//     the only sheet that takes the text's LEADING gutter.
export function regionEdges(i, j) {
  return { entersLeft: i > 0, entersTop: j > 0, isHome: i === 0 && j === 0 };
}

// The leading gutter a sheet applies: how far in from its own frame the ink
// begins, as { top, left } in cells. The home sheet takes the text's full margin;
// a sheet the text enters from the left cannot take a left margin (the line is
// already running), and one it enters from the top cannot take a top margin --
// so the margin is the text anchor's, applied once, not re-applied per sheet.
// (Reading A of docs/sheets-gutters-and-focus.md.) At the default {0,0} this is
// exactly the edge-to-edge tiling, now stated rather than implicit.
export const GUTTER = { top: 0, left: 0 };
export function sheetGutter(i, j, gutter = GUTTER) {
  const { entersLeft, entersTop } = regionEdges(i, j);
  return {
    top: entersTop ? 0 : gutter.top,
    left: entersLeft ? 0 : gutter.left,
  };
}

// Which sheets overlap the visible window: centre (lon0, lat0), half-spans
// halfLon/halfLat in radians. Returns [{ i, j }], inclusive, so a caller can draw
// the whole lattice on screen. Clamped to `cap` sheets each way so a far zoom-out
// cannot ask for millions.
export function sheetsInView(lon0, lat0, halfLon, halfLat, m = metrics(), origin = ORIGIN, lineRatio = DEFAULT_LINE_RATIO, cap = 256) {
  const { lines } = sheetShape(lineRatio);
  const du = FIELD_COLUMNS * m.advance;
  const dv = lines * m.lineH;
  const i0 = Math.floor((lon0 - halfLon - origin.lon) / du);
  const i1 = Math.floor((lon0 + halfLon - origin.lon) / du);
  const j0 = Math.floor((origin.lat - (lat0 + halfLat)) / dv);
  const j1 = Math.floor((origin.lat - (lat0 - halfLat)) / dv);
  const out = [];
  for (let i = i0; i <= i1 && out.length < cap * cap; i++) {
    for (let j = j0; j <= j1 && out.length < cap * cap; j++) out.push({ i, j });
  }
  return out;
}

// The sheets that hold text, as a set keyed "i,j". A block's text spans from its
// origin across its lines and columns; every sheet that text touches is occupied,
// so its shell shows. `blocks` is buffers.blocks; `m` the cell metrics.
export function occupied(blocks, m = metrics(), origin = ORIGIN, lineRatio = DEFAULT_LINE_RATIO) {
  const { cols, lines } = sheetShape(lineRatio);
  const set = new Set();
  for (const b of blocks) {
    if (!b.text) continue;
    for (const g of glyphRuns(b)) {
      // a glyph at (u, v) relative to the block's own origin: which lattice cell,
      // hence which sheet
      const u = b.origin.lon + g.col * m.advance;
      const v = b.origin.lat - g.line * m.lineH;
      const i = Math.floor((u - origin.lon) / (cols * m.advance));
      const j = Math.floor((origin.lat - v) / (lines * m.lineH));
      set.add(`${i},${j}`);
      // a glyph sitting exactly on a sheet boundary also fills the cell to its
      // right in the eye of the reader, but the lattice pitch is exact, so one
      // cell belongs to one sheet -- no double counting.
    }
  }
  return set;
}

// Every glyph position of a block, as { line, col }, walking the string. A caret
// at the very end of a line (col == length) is not a glyph; the last glyph is at
// length - 1, so an empty line occupies nothing.
function* glyphRuns(b) {
  let line = 0;
  let col = 0;
  for (const ch of b.text) {
    if (ch === "\n") {
      line += 1;
      col = 0;
      continue;
    }
    yield { line, col };
    col += 1;
  }
}
