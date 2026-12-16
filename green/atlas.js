/* atlas.js - the glyph atlas: every printable ASCII char rasterised once into
 * one texture, plus a solid white cell for lines and the caret.
 *
 * The cell *coordinates* are computed by `cellCoords`, a pure function, so the
 * uv layout is testable without a canvas. `buildAtlas` does the DOM + GL work.
 */

export const FONT_PX = 20; // rasterisation size, CSS px
export const LINE_RATIO = 1.5; // line height as a multiple of the cell width
export const CHARS = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i));

// Pure: the uv rectangle of every cell, plus the solid-white cell last.
//
// Each rectangle is inset by half a texel. Without the inset the quad edges sit
// exactly on the boundary between two cells, and LINEAR filtering averages the
// two -- so a glyph would pick up its neighbour's ink. That is not hypothetical:
// 'o' is the last cell of its row and the solid-white cell is directly below it,
// so 'o' grew a bright ghost line along its base. Half a texel keeps every
// sample strictly inside its own cell.
export function cellCoords({ cols, cellW, cellH, count }) {
  const rows = Math.ceil((count + 1) / cols); // +1 for the white cell
  const width = cols * cellW;
  const height = rows * cellH;
  const insetU = 0.5 / width;
  const insetV = 0.5 / height;
  const rect = (cx, cy) => ({
    u0: cx / width + insetU,
    v0: cy / height + insetV,
    u1: (cx + cellW) / width - insetU,
    v1: (cy + cellH) / height - insetV,
  });
  const cells = new Map();
  for (let i = 0; i < count; i++) {
    cells.set(CHARS[i], rect((i % cols) * cellW, Math.floor(i / cols) * cellH));
  }
  const wi = count;
  const white = rect((wi % cols) * cellW, Math.floor(wi / cols) * cellH);
  return { cells, white, width, height, cellW, cellH, cols, rows, insetU, insetV };
}

// Does the atlas cover every glyph our text might use, and is the white cell on
// the grid? Pure, so a test can assert the coverage.
export function covers(ch) {
  return CHARS.includes(ch);
}

export function buildAtlas(gl, dpr) {
  const size = FONT_PX * dpr;
  const measure = document.createElement("canvas").getContext("2d");
  measure.font = `${size}px "Monofur Nerd Font"`;
  const cellW = Math.ceil(measure.measureText("M").width) + 2;
  const cellH = Math.ceil(size * LINE_RATIO) + 2;

  const coords = cellCoords({ cols: 16, cellW, cellH, count: CHARS.length });

  const atlas = document.createElement("canvas");
  atlas.width = coords.width;
  atlas.height = coords.height;
  const ctx = atlas.getContext("2d");
  ctx.font = `${size}px "Monofur Nerd Font"`;
  ctx.textBaseline = "top";
  ctx.fillStyle = "#fff";

  const topGap = Math.round(size * 0.14);
  CHARS.forEach((ch, i) => {
    const cx = (i % 16) * cellW;
    const cy = Math.floor(i / 16) * cellH;
    ctx.fillText(ch, cx + 1, cy + topGap);
  });
  // the solid white cell
  const wi = CHARS.length;
  ctx.fillRect((wi % 16) * cellW, Math.floor(wi / 16) * cellH, cellW, cellH);

  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas);

  return { ...coords, texture: tex, lineRatio: cellH / cellW, cellFor: (ch) => coords.cells.get(ch) || coords.cells.get("?") };
}
