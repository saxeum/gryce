/* buffers.js - the set of text blocks painted on the balloon. Pure state, no
 * GL, no DOM.
 *
 * A "buffer" is one block of text with its own string, its own caret and its
 * own anchor on the surface. ctrl+click drops a new one wherever you click, so
 * you can write in more than one place; a plain click picks the nearest one to
 * edit.
 */

import { ORIGIN, RATIO, NEW_BLOCK_RATIO, clampCaret, nearestCaret, caretLonLat, metrics, stepRatio } from "./text.js";

export function createBlock(origin = ORIGIN, text = "", ratio = RATIO.default) {
  return {
    text,
    caret: 0,
    origin: { lon: origin.lon, lat: origin.lat },
    ratio, // font-size : radius, per block (ctrl +/- edits one block)
  };
}

// the layout metrics of a block, given the atlas line ratio
export const metricsOf = (block, lineRatio) => metrics(block.ratio, lineRatio);

// change one block's font scale (ctrl +/-), leaving every other block alone
export function bumpRatio(block, dir) {
  block.ratio = stepRatio(block.ratio, dir);
  return block;
}

export function createBuffers() {
  return { blocks: [createBlock()], active: 0 };
}

// the block being edited
export const activeBlock = (bufs) => bufs.blocks[bufs.active];

// a new block at `origin`, made active, with the caret at its beginning. A
// fresh ctrl+click block starts small (NEW_BLOCK_RATIO): it is a label on the
// planet, grown with ctrl + if wanted, not a full-size block by default.
export function addBlock(bufs, origin) {
  bufs.blocks.push(createBlock(origin, "", NEW_BLOCK_RATIO));
  bufs.active = bufs.blocks.length - 1;
  return bufs;
}

// Which block is nearest to a point on the balloon, and the caret slot within
// it. Distance is measured at the selected caret, longitude scaled by cos(lat)
// so a block near a pole is not over-weighted in longitude.
export function nearest(bufs, lon, lat, metricsFor) {
  let best = { block: 0, caret: 0, d: Infinity };
  bufs.blocks.forEach((b, i) => {
    const m = metricsFor(b);
    const caret = nearestCaret(b.text, lon, lat, m, b.origin);
    const p = caretLonLat(b.text, caret, m, b.origin);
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

// put every block's font scale back to the default (ctrl+shift+r)
export function resetRatios(bufs) {
  for (const b of bufs.blocks) b.ratio = RATIO.default;
  return bufs;
}

export function count(bufs) {
  return bufs.blocks.length;
}
