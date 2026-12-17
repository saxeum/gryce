/* atlas.js - the glyph atlas: every printable ASCII char rasterised into one
 * texture, plus a solid white cell for lines and the caret.
 *
 * The atlas is rasterised at the size the glyphs are actually *drawn* at, not
 * once at a fixed size: the camera can magnify a glyph up to LIMITS.camMax, and
 * sampling a fixed 20px bitmap at 9x is exactly the aliasing you would expect.
 * So the renderer re-rasterises when the on-screen size drifts far enough from
 * the current one (see `rasterScaleFor` / `shouldRebuild`). The layout
 * proportions are pinned to the BASE size, so a re-raster changes only the
 * texel density -- never the text's shape or line spacing.
 *
 * The cell *coordinates* are computed by `cellCoords`, a pure function, so the
 * uv layout is testable without a canvas. `buildAtlas` does the DOM + GL work;
 * the two policy functions are pure so they can be tested without one too.
 */

export const FONT_PX = 20; // base rasterisation size, CSS px, before dpr and zoom
export const LINE_RATIO = 1.5; // cell height as a multiple of the font size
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

// Pure: the size the atlas *should* be rasterised at, as a multiple of the base
// (FONT_PX * dpr). The glyph cell should be as many texels wide as the glyph is
// device pixels wide on screen, so a texel maps ~1:1 to a pixel and LINEAR
// filtering has nothing to stretch. `advanceDev` is that on-screen advance (the
// block's ratio times the balloon radius, both in device px); `unitAdvanceDev`
// is the advance at scale 1. Clamped so a balloon zoomed far out does not
// rasterise sub-pixel glyphs, or far in overflow the texture (the caller also
// caps the top by GL_MAX_TEXTURE_SIZE).
export function rasterScaleFor(advanceDev, unitAdvanceDev, { min = 0.35, max = 16 } = {}) {
  if (!(advanceDev > 0) || !(unitAdvanceDev > 0)) return 1;
  return Math.max(min, Math.min(max, advanceDev / unitAdvanceDev));
}

// Pure: has the wanted size drifted far enough from the current one to be worth
// a fresh rasterisation? The gap is a ratio and lives in log space, so a slow
// zoom does not rebuild every frame while a real step still lands crisply.
export const REBUILD_RATIO = 1.25;
export function shouldRebuild(currentScale, wantedScale, ratio = REBUILD_RATIO) {
  if (!(currentScale > 0) || !(wantedScale > 0)) return true;
  return Math.abs(Math.log2(wantedScale / currentScale)) > Math.log2(ratio);
}

export function buildAtlas(gl, dpr, scale = 1) {
  const measure = document.createElement("canvas").getContext("2d");
  // The layout proportions are fixed by the BASE size, so re-rasterising for a
  // zoom changes only texel density -- the cells keep the base aspect and the
  // text never re-flows. `unitAdvance` (the advance at scale 1) is returned so
  // the caller can derive the wanted scale without measuring again.
  const baseSize = FONT_PX * dpr;
  measure.font = `${baseSize}px "Monofur Nerd Font"`;
  const unitAdvance = measure.measureText("M").width;
  const baseCellW = Math.ceil(unitAdvance) + 2;
  const baseCellH = Math.ceil(baseSize * LINE_RATIO) + 2;
  const layoutRatio = baseCellH / baseCellW;

  const size = baseSize * scale;
  measure.font = `${size}px "Monofur Nerd Font"`;
  const cellW = Math.ceil(measure.measureText("M").width) + 2;
  const cellH = Math.round(cellW * layoutRatio); // match the fixed layout aspect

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

  return {
    ...coords,
    texture: tex,
    lineRatio: layoutRatio, // fixed across scales: the text's proportions
    unitAdvanceDevicePx: unitAdvance, // advance at scale 1, for rasterScaleFor
    scale,
    cellFor: (ch) => coords.cells.get(ch) || coords.cells.get("?"),
  };
}
