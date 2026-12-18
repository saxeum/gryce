/* buffers.js - the set of text blocks painted on the balloon. Pure state, no
 * GL, no DOM.
 *
 * A "buffer" is one block of text with its own string, its own caret and its
 * own anchor on the surface. ctrl+click drops a new one wherever you click, so
 * you can write in more than one place; a plain click picks the nearest one to
 * edit.
 */

import { ORIGIN, FIELD_COLUMNS, clampCaret, nearestCaret, caretLonLat, metrics, toIndex, splitLines } from "./text.js";
import { sheetIndex, sheetOrigin, sheetShape } from "./sheet.js";

export function createBlock(origin = ORIGIN, text = "") {
  return {
    text,
    caret: 0,
    origin: { lon: origin.lon, lat: origin.lat },
    path: null, // the file this block was read from / will write to (":e" / ":w")
    dirty: false, // edited since the last read or write, so ":" can refuse to clobber
    // The Neovim buffer this block owns (G5). One buffer per block, so a block's
    // undo history survives a switch -- switching is focus (set_current_buf), not
    // rewriting one shared buffer. null until the renderer creates it (or again
    // after an engine restart, when the old id is meaningless and forgetBuffers
    // clears it). NOT part of the saved document: it is a runtime handle.
    nvBuf: null,
  };
}

// the layout metrics: one font size for the whole surface, so this does not
// depend on which block is asked about. Kept as a function of the atlas line
// ratio (the only per-surface number that varies) so callers read the same.
export const metricsOf = (_block, lineRatio) => metrics(undefined, lineRatio);

export function createBuffers() {
  return { blocks: [createBlock()], active: 0 };
}

// the block being edited
export const activeBlock = (bufs) => bufs.blocks[bufs.active];

// a new block at `origin`, made active, with the caret at its beginning. Every
// block shares the one font size, so a ctrl+click block and a fresh session look
// alike by construction.
export function addBlock(bufs, origin) {
  bufs.blocks.push(createBlock(origin));
  bufs.active = bufs.blocks.length - 1;
  return bufs;
}

// A block's HOME sheet: the lattice cell its origin sits at. A block is anchored
// to a sheet's (0,0) corner, so this is the sheet the text begins on; text that
// runs longer than a sheet spills into EXTENSION sheets to its right and below.
export function blockSheet(b, m = metrics(), origin = ORIGIN) {
  return sheetIndex(b.origin.lon, b.origin.lat, m, origin);
}

// A new block anchored to sheet (i, j)'s (0,0) corner -- the lattice form of
// "start writing here". The origin is the sheet corner, not the click point.
export function addBlockAtSheet(bufs, i, j, m = metrics(), origin = ORIGIN) {
  return addBlock(bufs, sheetOrigin(i, j, m, origin));
}

// The caret index at which text enters sheet (i, j) of block `b`. For the block's
// own home sheet that is 0 -- its (0,0), where the text begins. For an extension
// sheet it is the cell where the text crosses in: (j - homeJ) sheets down and
// (i - homeI) sheets across, so line = that many P-line pages and column = that
// many W-column pages. Clamped, so a sheet the text never reaches gives the
// nearest end rather than a bad index.
export function caretAtSheet(b, i, j, m = metrics(), origin = ORIGIN, lineRatio) {
  const home = blockSheet(b, m, origin);
  const { cols, lines } = sheetShape(lineRatio);
  const line = (j - home.j) * lines;
  const col = (i - home.i) * cols;
  if (line < 0 || col < 0) return 0; // a sheet before the block's home: its start
  return clampCaret(b.text, toIndex(b.text, line, col));
}

// Which block owns sheet (i, j): the one anchored there, else the one whose text
// spills into it. Returns the index, or null for an empty sheet. The first match
// in block order wins, so a sheet two blocks could claim resolves predictably.
export function blockForSheet(bufs, i, j, m = metrics(), origin = ORIGIN, occupiedFn = null) {
  const home = bufs.blocks.findIndex((b) => {
    const s = blockSheet(b, m, origin);
    return s.i === i && s.j === j;
  });
  if (home >= 0) return home;
  if (occupiedFn) {
    const occ = occupiedFn(bufs.blocks, m, origin);
    if (occ.has(`${i},${j}`)) {
      // the first block, in order, whose text reaches this sheet
      for (let k = 0; k < bufs.blocks.length; k++) {
        const one = occupiedFn([bufs.blocks[k]], m, origin);
        if (one.has(`${i},${j}`)) return k;
      }
    }
  }
  return null;
}

// MOVE a block: re-anchor it to an arbitrary (u, v) on the surface. Only the
// origin moves -- text, caret and the Neovim buffer handle are untouched, so the
// block keeps its undo history and the caret stays on the same character. The
// caret is an index into the text, not a position on the sheet, so it follows the
// block (text.caretLonLat derives its (u, v) from the new origin).
export function moveBlock(bufs, index, lon, lat) {
  const b = bufs.blocks[index];
  if (!b) return bufs;
  b.origin = { lon, lat };
  return bufs;
}

// MOVE a block so its home sheet is exactly the lattice cell the point (lon, lat)
// falls in: SNAP. The block's origin becomes that sheet's (0,0) corner, so a
// snapped block always sits on the lattice grid -- never a fraction of a sheet
// off, which is what makes "the nearest sheet" legible. `m` is the cell metrics.
export function moveBlockToSheet(bufs, index, lon, lat, m = metrics(), origin = ORIGIN) {
  const { i, j } = sheetIndex(lon, lat, m, origin);
  const a = sheetOrigin(i, j, m, origin);
  return moveBlock(bufs, index, a.lon, a.lat);
}

// A block's ink as a world-space box: lon0/lon1 across, lat1 (top) to lat0
// (bottom). An empty block still has a box one line tall, so it can be grabbed.
// This is the pure geometry the pointer hit-test and any "is this block here"
// question read.
export function blockExtent(b, m = metrics()) {
  const lines = splitLines(b.text);
  let cols = 0;
  let visualRows = 0;
  for (const line of lines) {
    const n = Array.from(line).length; // display cells, one per glyph
    if (n > cols) cols = n;
    visualRows += Math.max(1, Math.ceil(n / FIELD_COLUMNS));
  }
  return {
    lon0: b.origin.lon,
    lon1: b.origin.lon + Math.min(FIELD_COLUMNS, cols) * m.advance,
    lat1: b.origin.lat, // glyphs hang BELOW the origin line
    lat0: b.origin.lat - visualRows * m.lineH,
  };
}

// Is a world point inside a block's ink (plus a one-cell margin)? The margin lets
// a short or empty block -- a single character, or a block you just made -- be
// grabbed just outside its ink, which the eye reads as "on the block".
export function blockHit(b, lon, lat, m = metrics(), margin = 1) {
  const e = blockExtent(b, m);
  const pad = margin * m.advance;
  const padV = margin * m.lineH;
  return lon >= e.lon0 - pad && lon <= e.lon1 + pad && lat <= e.lat1 + padV && lat >= e.lat0 - padV;
}

// The block under a world point, or null -- the one a grab should pick. The
// ACTIVE block wins when the point is on it, because gryce draws the active block
// last (on top): a grab must take what the eye sees. Otherwise the last matching
// block in array order wins (the most recently added, also on top of the rest).
export function blockAt(bufs, lon, lat, m = metrics(), margin = 1) {
  const a = bufs.blocks[bufs.active];
  if (a && blockHit(a, lon, lat, m, margin)) return bufs.active;
  let hit = null;
  bufs.blocks.forEach((b, i) => {
    if (i !== bufs.active && blockHit(b, lon, lat, m, margin)) hit = i;
  });
  return hit;
}

// Which block is nearest to a point on the balloon, and the caret slot within
// it. Distance is measured at the selected caret, longitude scaled by cos(lat)
// so a block near a pole is not over-weighted in longitude.
export function nearest(bufs, lon, lat, metricsFor, opts = {}) {
  let best = { block: 0, caret: 0, d: Infinity };
  bufs.blocks.forEach((b, i) => {
    const m = metricsFor(b);
    const caret = nearestCaret(b.text, lon, lat, m, b.origin, opts);
    const p = caretLonLat(b.text, caret, m, b.origin, opts);
    const c = Math.cos(lat) || 1e-6;
    const dl = (p.lon - lon) * c;
    const db = p.lat - lat;
    const d = dl * dl + db * db;
    if (d < best.d) best = { block: i, caret, d };
  });
  return best;
}

// select a block and place its caret; clamps in case of a stale index
export function select(bufs, block, caret) {
  bufs.active = Math.max(0, Math.min(block, bufs.blocks.length - 1));
  const b = activeBlock(bufs);
  b.caret = clampCaret(b.text, caret ?? b.caret);
  return bufs;
}

// Discard the active block if it is empty and not the only one, and select the
// previous. Returns true if something was discarded. An empty block is the one
// you get from ctrl+click before you type; Escape is how you take it back.
export function discardIfEmpty(bufs) {
  const b = activeBlock(bufs);
  if (bufs.blocks.length <= 1 || b.text.length > 0) return false;
  bufs.blocks.splice(bufs.active, 1);
  bufs.active = Math.max(0, bufs.active - 1);
  return true;
}

export function count(bufs) {
  return bufs.blocks.length;
}

// Forget every block's Neovim buffer handle. Called when the engine restarts:
// the old ids belong to a dead process, and the next focus creates fresh ones.
export function forgetBuffers(bufs) {
  for (const b of bufs.blocks) b.nvBuf = null;
  return bufs;
}
