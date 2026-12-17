/* text.js - the text model: the string, the caret, and where each glyph lands
 * in (u, v) on the curved sheet. Pure functions, no GL, no DOM.
 *
 * A line is a run of characters ending at '\n'. There is no word wrapping yet
 * (a sheet is a fixed W columns wide; text past W runs on to the next sheet).
 * Consecutive lines drop by one line height in v.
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

// A sheet is W columns wide. The camera settles on the middle of that field
// (column W/2) rather than on the insertion point, so typing fills the sheet
// from a still frame instead of dragging the text sideways under a pinned caret.
// With word wrap off, a line longer than W runs on to the sheet to the right.
export const FIELD_COLUMNS = 80;

// Where the camera settles for a block: the middle of that field in longitude,
// the insertion point's line in latitude. Longitude is a fixed offset from the
// block's own origin, so the view stands still while you type the buffer rather
// than dragging the text sideways under a pinned caret; latitude still follows
// the line you are on, so a tall block scrolls. Pure.
export function fieldAim(text, caret, m, origin = ORIGIN) {
  return {
    lon: origin.lon + (FIELD_COLUMNS / 2) * m.advance,
    lat: caretLonLat(text, caret, m, origin).lat,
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

// move the caret up/down a line, keeping the column where possible
export function moveLine(text, caret, dir) {
  const { line, col } = lineCol(text, caret);
  const target = line + dir;
  const lines = splitLines(text);
  if (target < 0 || target >= lines.length) return caret;
  return toIndex(text, target, col);
}

export const lineStart = (text, caret) => toIndex(text, lineCol(text, caret).line, 0);
export const lineEnd = (text, caret) => {
  const { line } = lineCol(text, caret);
  return toIndex(text, line, splitLines(text)[line].length);
};

// caret index -> (lon, lat) of that slot on the balloon
export function caretLonLat(text, caret, m, origin = ORIGIN) {
  const { line, col } = lineCol(text, caret);
  return { lon: origin.lon + col * m.advance, lat: origin.lat - line * m.lineH };
}

// a character's quad origin: (lon, lat) of its top-left corner
export function charLonLat(text, index, m, origin = ORIGIN) {
  return caretLonLat(text, index, m, origin);
}

// every glyph of the text as { ch, lon, lat }
export function glyphs(text, m, origin = ORIGIN) {
  const out = [];
  let lon = origin.lon;
  let lat = origin.lat;
  for (const ch of text) {
    if (ch === "\n") {
      lon = origin.lon;
      lat -= m.lineH;
      continue;
    }
    out.push({ ch, lon, lat });
    lon += m.advance;
  }
  return out;
}

// nearest caret index to a point on the balloon. Longitude is scaled by cos(lat)
// so a glyph near the pole is not over-weighted in longitude.
export function nearestCaret(text, lon, lat, m, origin = ORIGIN) {
  let best = 0;
  let bestD = Infinity;
  const c = Math.cos(lat) || 1e-6;
  for (let i = 0; i <= text.length; i++) {
    const p = caretLonLat(text, i, m, origin);
    const dl = (p.lon - lon) * c;
    const db = p.lat - lat;
    const d = dl * dl + db * db;
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

// insert / delete, returning the new { text, caret }. Kept pure so the editor
// behaviour is testable without a DOM.
export function insert(text, caret, s) {
  const c = clampCaret(text, caret);
  return { text: text.slice(0, c) + s + text.slice(c), caret: c + s.length };
}

export function backspace(text, caret) {
  const c = clampCaret(text, caret);
  if (c === 0) return { text, caret: c };
  return { text: text.slice(0, c - 1) + text.slice(c), caret: c - 1 };
}

export function del(text, caret) {
  const c = clampCaret(text, caret);
  if (c >= text.length) return { text, caret: c };
  return { text: text.slice(0, c) + text.slice(c + 1), caret: c };
}

export function moveCaret(text, caret, dir) {
  return clampCaret(text, caret + dir);
}

// --- word motions (helix/vi style) ---------------------------------------
const isWord = (ch) => ch !== undefined && /[A-Za-z0-9_]/.test(ch);
const isSpace = (ch) => ch === " " || ch === "\t";

// next word start: skip the current run, then any whitespace
export function wordForward(text, caret) {
  let i = clampCaret(text, caret);
  const startIsWord = isWord(text[i]);
  while (i < text.length && isWord(text[i]) === startIsWord && !isSpace(text[i])) i++;
  while (i < text.length && isSpace(text[i])) i++;
  return i;
}

// previous word start
export function wordBack(text, caret) {
  let i = clampCaret(text, caret);
  while (i > 0 && isSpace(text[i - 1])) i--;
  while (i > 0 && isWord(text[i - 1])) i--;
  return i;
}

// end of the current/next word
export function wordEnd(text, caret) {
  let i = clampCaret(text, caret);
  if (i >= text.length) return text.length;
  i++;
  while (i < text.length && isSpace(text[i])) i++;
  while (i < text.length && isWord(text[i])) i++;
  return Math.max(0, Math.min(text.length, i - 1));
}

const countNewlines = (s) => {
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s[i] === "\n") n++;
  return n;
};

export const clampCaret = (text, caret) => Math.max(0, Math.min(caret, text.length));
