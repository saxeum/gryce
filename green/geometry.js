/* geometry.js - turn the pure model into vertex buffers. Pure functions:
 * given the model, return Float32Arrays of interleaved (lon, lat, u, v).
 */

import { glyphs } from "./text.js";

// One textured quad, given its top-left (lon, lat) and its angular size. `lat`
// decreases downwards, so the cell's top edge sits at `lat`. uv comes from the
// atlas cell; the atlas already has its top row at v=0, so no flip.
export function glyphQuad(lon, lat, w, h, cell) {
  const { u0, v0, u1, v1 } = cell;
  const a = [lon, lat, u0, v0];
  const b = [lon + w, lat, u1, v0];
  const c = [lon, lat - h, u0, v1];
  const d = [lon + w, lat - h, u1, v1];
  return new Float32Array([...a, ...c, ...b, ...b, ...c, ...d]);
}

// A solid quad (no texture), from four (lon, lat) corners.
export function solidQuad(p0, p1, p2, p3) {
  const a = [p0[0], p0[1], 0, 0];
  const b = [p1[0], p1[1], 1, 0];
  const c = [p2[0], p2[1], 0, 1];
  const d = [p3[0], p3[1], 1, 1];
  return new Float32Array([...a, ...c, ...b, ...b, ...c, ...d]);
}

// The text as one vertex buffer. `cellFor(ch)` returns an atlas cell; `origin`
// is where line 0 sits on the balloon.
export function textBuffer(text, m, cellFor, origin) {
  const quads = glyphs(text, m, origin).map((g) => glyphQuad(g.lon, g.lat, m.advance, m.lineH, cellFor(g.ch)));
  return concat(quads);
}

// Every text block in one buffer: the active block draws in the text colour,
// the others are drawn the same way but from their own buffers, so the caller
// can tint them. Here we just concatenate like blocks.
export function textBuffers(blocks, m, cellFor) {
  return blocks.map((b) => textBuffer(b.text, m, cellFor, b.origin));
}

// A thin quad between two (lon, lat) points; `half` is the half-width in radians.
export function rung(lonA, latA, lonB, latB, half) {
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
  );
}

// The graticule: latitude circles and meridians every `stepDeg` degrees, as
// hairline strips. `halfRad` sets the line width.
export function graticule({ stepDeg = 15, halfRad = 0.0012, seg = 180 } = {}) {
  const strips = [];
  const s = (stepDeg * Math.PI) / 180;
  for (let latD = -90 + stepDeg; latD <= 90 - stepDeg; latD += stepDeg) {
    const lat = (latD * Math.PI) / 180;
    for (let i = 0; i < seg; i++) {
      strips.push(rung(-Math.PI + (2 * Math.PI * i) / seg, lat, -Math.PI + (2 * Math.PI * (i + 1)) / seg, lat, halfRad));
    }
  }
  for (let lonD = -180; lonD < 180; lonD += stepDeg) {
    const lon = (lonD * Math.PI) / 180;
    for (let i = 0; i < seg; i++) {
      strips.push(rung(lon, -Math.PI / 2 + (Math.PI * i) / seg, lon, -Math.PI / 2 + (Math.PI * (i + 1)) / seg, halfRad));
    }
  }
  return concat(strips);
}

export function concat(quads) {
  const out = new Float32Array(quads.length * 24);
  let o = 0;
  for (const q of quads) {
    out.set(q, o);
    o += q.length;
  }
  return out;
}
