/* text.js - the text model: the string, the caret, and where each glyph lands
 * in (longitude, latitude) on the balloon. Pure functions, no GL, no DOM.
 *
 * A line is a run of characters ending at '\n'. There is no word wrapping, by
 * design: a line marches on in longitude and the reader rotates the balloon to
 * follow it. Consecutive lines drop by one line height in latitude.
 */

// Layout metrics, all in radians. `advance` is one glyph cell's width and *is*
// the font-size : radius ratio; `lineH` is the line height.
export function metrics(ratio, atlasLineRatio) {
  return { advance: ratio, lineH: ratio * atlasLineRatio };
}

// The standard font scale, in degrees per glyph -- the unit the hud shows. Small:
// a block is a label on the planet, and you grow it with ctrl + if you want it
// large. The camera opens zoomed to match (view.START_ZOOM), so at startup the
// text is the same apparent size it would be at any other size, not tiny.
export const GLYPH_DEG = 0.5;

// The font-size : radius ratio for a block: its own, so each text block scales
// independently (ctrl +/-). Clamped, and stepped by a constant factor so presses
// are reversible.
//
// The floor is small on purpose. On-screen glyph size is ratio * radiusPx, and
// radiusPx grows with the camera zoom (up to LIMITS.camMax), so a ratio too
// small to read at zoom 1 is perfectly legible once you zoom in. What the floor
// really limits is how many glyphs fit round the balloon: 2*pi/ratio, so the
// default fills ~720 and the floor fills ~12566 -- a whole long text wrapped
// around the planet. The physical limit is smearing, when the on-screen advance
// falls below a pixel, and at max zoom in a 700px window that is ratio ~0.00009;
// the floor sits well above it, drawing ~6 px glyphs there.
export const RATIO = {
  min: 0.0005,
  max: 0.35,
  default: (GLYPH_DEG * Math.PI) / 180,
  factor: 1.15,
};

export const clampRatio = (r) => Math.max(RATIO.min, Math.min(RATIO.max, r));
export const stepRatio = (r, dir) => clampRatio(r * (dir > 0 ? RATIO.factor : 1 / RATIO.factor));

// Where line 0 of a block sits by default. Each block may carry its own origin
// (a new text buffer is anchored wherever it was created), so every placement
// function takes an optional origin and falls back to this.
export const ORIGIN = { lon: -0.85, lat: 0.35 };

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

// The block's size in radians: its widest line in longitude, its line count in
// latitude. Used to frame a block (double click). Pure.
export function extent(text, m) {
  const lines = splitLines(text);
  const cols = lines.reduce((n, l) => Math.max(n, l.length), 0);
  return { cols, rows: Math.max(1, lines.length), width: cols * m.advance, height: Math.max(1, lines.length) * m.lineH };
}

// The middle of a block's ink on the balloon: the camera aims here to centre it.
// Longitude is the midpoint of the widest line; latitude is the midpoint of the
// text's vertical span (the top-left is the origin, and lat falls as text goes
// down, so the centre is half a block below the origin). Pure.
export function center(text, m, origin = ORIGIN) {
  const { cols, rows } = extent(text, m);
  return { lon: origin.lon + (cols * m.advance) / 2, lat: origin.lat - (rows * m.lineH) / 2 };
}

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
