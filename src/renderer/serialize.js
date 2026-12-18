/* serialize.js - turn the set of text blocks into a plain object and back, so a
 * document can be saved to a file and loaded again. Pure: no GL, no DOM, no
 * file access -- the caller does the reading and writing.
 *
 * The format is deliberately small and versioned:
 *
 *   { "gryce": 1, "active": 0, "blocks": [
 *       { "text": "...", "caret": 3, "origin": { "lon": .., "lat": .. } },
 *       ...
 *   ] }
 *
 * (There is one font size for the whole surface, so there is no per-block ratio
 * to store. An older file that carries one still opens: the ratio is ignored.)
 *
 * Load is forgiving: anything missing falls back to a default, and anything
 * unrecognised is ignored, so a hand-edited or older file still opens.
 *
 * The VISUAL SELECTION is deliberately NOT persisted. Milestone 2's Done-when
 * said "save->load round-trips the selection"; on inspection that is the wrong
 * contract, and #45 records the verdict:
 *
 *   - The selection is a MODE (visual), not a position. It is meaningful only
 *     while Neovim is in it; on load there is no "still in visual mode" to
 *     return to, so a restored range would either force the editor back into
 *     visual mode or paint a highlight that selects nothing.
 *   - Vim's own view/session machinery does not restore it either: ':mksession'
 *     and ':mkview' carry the cursor and the '< / '> marks, never an active
 *     visual mode. gryce persisting 'caret' matches that; persisting a range
 *     would not.
 *   - Within a session Neovim already has the way back: 'gv' reselects the last
 *     visual range, resolved by the engine rather than reconstructed by gryce.
 *
 * So the document stays document content -- text, caret, origin, path, active --
 * and transient editing state (the selection, registers, undo) stays the
 * engine's. 'caret' is the one position persisted, and it is the one Vim
 * restores too.
 */

import { ORIGIN, clampCaret } from "./text.js";
import { createBuffers, createBlock } from "./buffers.js";

export const FORMAT = 1;

// booleans/finite numbers only; a NaN or a string where a number belongs must
// not reach the geometry.
const num = (v, fallback) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);

export function toDoc(bufs) {
  return {
    gryce: FORMAT,
    active: bufs.active,
    blocks: bufs.blocks.map((b) => ({
      text: typeof b.text === "string" ? b.text : "",
      caret: b.caret,
      origin: { lon: b.origin.lon, lat: b.origin.lat },
      path: typeof b.path === "string" ? b.path : null, // the file it came from / writes to
    })),
  };
}

// rebuild a block set from a parsed object. Never throws on bad input; a file
// that is not ours at all yields a single empty block.
export function fromDoc(doc) {
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.blocks) || doc.blocks.length === 0) {
    return createBuffers();
  }
  const bufs = createBuffers();
  bufs.blocks = doc.blocks.map((raw) => {
    const r = raw && typeof raw === "object" ? raw : {};
    const text = typeof r.text === "string" ? r.text : "";
    const origin = r.origin && typeof r.origin === "object" ? r.origin : {};
    const b = createBlock({ lon: num(origin.lon, ORIGIN.lon), lat: num(origin.lat, ORIGIN.lat) }, text);
    b.caret = clampCaret(text, Math.round(num(r.caret, 0)));
    b.path = typeof r.path === "string" && r.path ? r.path : null;
    b.dirty = false; // a freshly loaded block matches its file
    return b;
  });
  bufs.active = Math.max(0, Math.min(Math.round(num(doc.active, 0)), bufs.blocks.length - 1));
  return bufs;
}

// a round-trip through JSON, exactly as the file would store it
export const toJSON = (bufs, space = 2) => JSON.stringify(toDoc(bufs), null, space);
export const fromJSON = (text) => {
  try {
    return fromDoc(JSON.parse(text));
  } catch {
    return createBuffers(); // not JSON at all: start clean rather than throw
  }
};
