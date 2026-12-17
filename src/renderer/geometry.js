/* geometry.js - turn the pure model into vertex buffers. Pure functions:
 * given the model, return Float32Arrays of interleaved
 * (lon, lat, u, v, r, g, b, a).
 *
 * Colour is per-vertex. It is the one attribute the grid needs and the model
 * does not have: Neovim's grid carries an hl id per cell (docs/grid-mode.md §3),
 * so a glyph is not one colour but its own. Every builder takes an optional
 * rgba (default white, [1,1,1,1]); the shader multiplies it by the draw's
 * uniform uColor, so a caller that wants one flat colour passes white vertices
 * and sets uColor, exactly as before.
 */
import { glyphs } from "./text.js";

export const STRIDE = 8; // floats per vertex: lon, lat, u, v, r, g, b, a
export const WHITE = [1, 1, 1, 1];

// One textured quad, given its top-left (lon, lat) and its angular size. `lat`
// decreases downwards, so the cell's top edge sits at `lat`. uv comes from the
// atlas cell; the atlas already has its top row at v=0, so no flip.
export function glyphQuad(lon, lat, w, h, cell, rgba = WHITE) {
  const { u0, v0, u1, v1 } = cell;
  const [r, g, b, a] = rgba;
  const tl = [lon, lat, u0, v0, r, g, b, a];
  const tr = [lon + w, lat, u1, v0, r, g, b, a];
  const bl = [lon, lat - h, u0, v1, r, g, b, a];
  const br = [lon + w, lat - h, u1, v1, r, g, b, a];
  return new Float32Array([...tl, ...bl, ...tr, ...tr, ...bl, ...br]);
}

// A solid quad (no texture), from four (lon, lat) corners.
export function solidQuad(p0, p1, p2, p3, rgba = WHITE) {
  const [r, g, b, a] = rgba;
  const v = ([x, y]) => [x, y, 0, 0, r, g, b, a];
  return new Float32Array([...v(p0), ...v(p2), ...v(p1), ...v(p1), ...v(p2), ...v(p3)]);
}

// The text as one vertex buffer. `cellFor(ch)` returns an atlas cell; `origin`
// is where line 0 sits on the balloon.
export function textBuffer(text, m, cellFor, origin, rgba = WHITE) {
  const quads = glyphs(text, m, origin).map((g) => glyphQuad(g.lon, g.lat, m.advance, m.lineH, cellFor(g.ch), rgba));
  return concat(quads);
}

// A block painted from Neovim's GRID rather than from its own text. `cells` is
// rows of cells (src/main/grid.js: { ch, hl, ... } or null for blank); `colour(h)`
// maps an hl id to an rgba. This is how the surface shows Neovim's text and its
// highlighting: (row, col) is a glyph slot on the balloon exactly as
// text.js maps (line, col), because the grid is sized to the buffer and does not
// wrap (docs/grid-mode.md §3) -- so col is the glyph's longitude offset, row its
// latitude. Cells the atlas cannot draw (a tab, a wide char's trailing space)
// are skipped; the advance is still consumed, so columns stay aligned.
export function gridBuffer(cells, m, cellFor, origin, colour = () => WHITE) {
  const quads = [];
  for (let row = 0; row < cells.length; row++) {
    const line = cells[row];
    if (!line) continue;
    for (let col = 0; col < line.length; col++) {
      const cell = line[col];
      if (!cell || !cell.ch) continue; // blank, or a double-width continuation
      const cellUV = cellFor(cell.ch);
      if (!cellUV) continue; // not in the atlas (a tab, a control char)
      const lon = origin.lon + col * m.advance;
      const lat = origin.lat - row * m.lineH;
      quads.push(glyphQuad(lon, lat, m.advance, m.lineH, cellUV, colour(cell)));
    }
  }
  return concat(quads);
}

// The solid quads BEHIND grid glyphs: one per cell whose highlight has a
// background other than the editor's default. That is what makes a selection
// visible -- Neovim's Visual highlight is a background -- and any other
// background highlight (a search hit, a diff line) with it.
export function gridBackgrounds(cells, m, origin, colour = () => null, defaultBg = null) {
  const quads = [];
  for (let row = 0; row < cells.length; row++) {
    const line = cells[row];
    if (!line) continue;
    for (let col = 0; col < line.length; col++) {
      const cell = line[col];
      if (!cell) continue;
      const bg = cell.background;
      if (bg === undefined || bg === null || bg === defaultBg) continue;
      const rgba = colour(cell);
      if (!rgba) continue;
      const lon = origin.lon + col * m.advance;
      const lat = origin.lat - row * m.lineH;
      quads.push(solidQuad(
        [lon, lat],
        [lon + m.advance, lat],
        [lon, lat - m.lineH],
        [lon + m.advance, lat - m.lineH],
        rgba,
      ));
    }
  }
  return concat(quads);
}

// A Neovim colour is a 24-bit int; the shader wants 0..1 floats. Returns null for
// "no colour" (undefined), so a caller can fall back to the default.
export function rgbaFromInt(n, alpha = 1) {
  if (typeof n !== "number" || !Number.isFinite(n)) return null;
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, alpha];
}

// Every text block in one buffer: the active block draws in the text colour,
// the others are drawn the same way but from their own buffers, so the caller
// can tint them. Here we just concatenate like blocks.
export function textBuffers(blocks, m, cellFor) {
  return blocks.map((b) => textBuffer(b.text, m, cellFor, b.origin));
}

// A thin quad between two (lon, lat) points; `half` is the half-width in radians.
export function rung(lonA, latA, lonB, latB, half, rgba = WHITE) {
  const dx = lonB - lonA;
  const dy = latB - latA;
  const len = Math.hypot(dx, dy) || 1;
  const nx = (-dy / len) * half;
  const ny = (dx / len) * half;
  return solidQuad(
    [lonA - nx, latA - ny],
    [lonA + nx, latA + ny],
    [lonB - nx, latB - ny],
    [lonB + nx, latB + ny],
    rgba,
  );
}

// The graticule on the curved sheet: horizontal lines of constant v and
// vertical lines of constant u, every `stepDeg` degrees, filling the window the
// camera can see (centre (lon0, lat0), half-spans halfLon/halfLat in radians).
// Each line is subdivided into `seg` pieces so the curvature bends it smoothly.
// `halfRad` sets the line width. (On the old sphere these were parallels and
// meridians covering the whole globe; a sheet has neither, so we draw only the
// window on screen.)
export function graticule({ lon0 = 0, lat0 = 0, halfLon = Math.PI, halfLat = Math.PI, stepDeg = 15, halfRad = 0.0012, seg = 48, rgba = WHITE } = {}) {
  const strips = [];
  const s = (stepDeg * Math.PI) / 180;
  // horizontal lines: v = lat0 + n*s, spanning the visible u range
  const nLat0 = Math.ceil((lat0 - halfLat) / s);
  const nLat1 = Math.floor((lat0 + halfLat) / s);
  for (let n = nLat0; n <= nLat1; n++) {
    const v = n * s;
    for (let i = 0; i < seg; i++) {
      const uA = lon0 - halfLon + (2 * halfLon * i) / seg;
      const uB = lon0 - halfLon + (2 * halfLon * (i + 1)) / seg;
      strips.push(rung(uA, v, uB, v, halfRad, rgba));
    }
  }
  // vertical lines: u = lon0 + n*s, spanning the visible v range
  const nLon0 = Math.ceil((lon0 - halfLon) / s);
  const nLon1 = Math.floor((lon0 + halfLon) / s);
  for (let n = nLon0; n <= nLon1; n++) {
    const u = n * s;
    for (let i = 0; i < seg; i++) {
      const vA = lat0 - halfLat + (2 * halfLat * i) / seg;
      const vB = lat0 - halfLat + (2 * halfLat * (i + 1)) / seg;
      strips.push(rung(u, vA, u, vB, halfRad, rgba));
    }
  }
  return concat(strips);
}

// A page-shaped patch, subdivided across `u` so the sheet's curvature bends it.
// `corners` is [tl, tr, br, bl] as (u, v) pairs (see sheet.sheetCorners); the
// top and bottom edges are horizontal (constant v), so subdividing u alone
// follows the curve. Used for the paper fill behind a sheet's text.
export function pageFill(corners, seg = 24, rgba = WHITE) {
  const [tl, tr, br, bl] = corners;
  const quads = [];
  for (let i = 0; i < seg; i++) {
    const t0 = i / seg;
    const t1 = (i + 1) / seg;
    const uA = tl[0] + (tr[0] - tl[0]) * t0;
    const uB = tl[0] + (tr[0] - tl[0]) * t1;
    quads.push(solidQuad([uA, tl[1]], [uB, tl[1]], [uA, bl[1]], [uB, bl[1]], rgba));
  }
  return concat(quads);
}

// The border of a page: four subdivided rungs around `corners` ([tl,tr,br,bl]),
// each bent by the curvature. `halfRad` is the line half-width in radians.
export function pageBorder(corners, halfRad = 0.0012, seg = 24, rgba = WHITE) {
  const [tl, tr, br, bl] = corners;
  const strips = [];
  const edge = (a, b) => {
    for (let i = 0; i < seg; i++) {
      const t0 = i / seg;
      const t1 = (i + 1) / seg;
      const uA = a[0] + (b[0] - a[0]) * t0, vA = a[1] + (b[1] - a[1]) * t0;
      const uB = a[0] + (b[0] - a[0]) * t1, vB = a[1] + (b[1] - a[1]) * t1;
      strips.push(rung(uA, vA, uB, vB, halfRad, rgba));
    }
  };
  edge(tl, tr); // top
  edge(tr, br); // right
  edge(br, bl); // bottom
  edge(bl, tl); // left
  return concat(strips);
}

// Merge already-built vertex buffers (each a Float32Array of whole quads) into
// one. Unlike concat, which takes a list of single quads and can size its output
// from the count, this measures each buffer: use it to join the output of other
// builders (pageFill, pageBorder, textBuffer, ...).
export function merge(buffers) {
  let n = 0;
  for (const b of buffers) n += b.length;
  const out = new Float32Array(n);
  let o = 0;
  for (const b of buffers) {
    out.set(b, o);
    o += b.length;
  }
  return out;
}

// A flat sequence of quads. Each quad is 6 vertices of STRIDE floats, so the
// output grows in step with the input.
export function concat(quads) {
  const out = new Float32Array(quads.length * 6 * STRIDE);
  let o = 0;
  for (const q of quads) {
    out.set(q, o);
    o += q.length;
  }
  return out;
}
