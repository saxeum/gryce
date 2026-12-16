/* green - a WebGL text box.
 *
 *   index.html  the page and the canvas
 *   green.vert  vertex shader   (a glyph quad, in pixels)
 *   green.frag  fragment shader (sample the atlas, tint it)
 *   green.js    this file: build a glyph atlas, then draw the text the user
 *               types onto a WebGL2 canvas
 *
 * There is no DOM text field. The text lives in a string here, keys are read
 * off the window, and every glyph is a textured quad drawn by the shaders.
 * The font is Monofur Nerd Font at 20px: an offscreen 2D canvas rasterises
 * each glyph once into an atlas texture, which the fragment shader samples.
 *
 * The shaders are text files, fetched at startup, so the page has to be served
 * over HTTP (fetch() of a local file is blocked by same-origin rules).
 */

const FONT_PX = 20; // the font size, in CSS pixels
const LINE = 1.45; // line height, as a multiple of the font size
const PAD = 16; // margin around the text, in CSS pixels
const COLOR_TEXT = [0.85, 0.94, 0.85, 1.0]; // pale green
const COLOR_CARET = [0.43, 0.88, 0.43, 1.0]; // accent green
const COLOR_BG = [0.02, 0.03, 0.02, 1.0];

// printable ASCII, the range an atlas needs to cover for a text box
const CHARS = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i));

export async function run(canvas) {
  const gl = canvas.getContext("webgl2", { alpha: false });
  if (!gl) throw new Error("no WebGL2 context");

  const dpr = Math.min(devicePixelRatio || 1, 2);

  // the font has to be ready before measureText / fillText mean anything
  await document.fonts.load(`${FONT_PX}px "Monofur Nerd Font"`);

  const atlas = buildAtlas(gl, dpr);
  const prog = link(gl, ...(await shaders()));

  // one dynamic vertex buffer of quads: (x, y, u, v) per corner
  const vbo = gl.createBuffer();
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0); // aPos
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8); // aUV
  gl.bindVertexArray(null);

  gl.useProgram(prog);
  gl.uniform1i(gl.getUniformLocation(prog, "uAtlas"), 0);
  const uResLoc = gl.getUniformLocation(prog, "uRes");
  const uColorLoc = gl.getUniformLocation(prog, "uColor");

  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

  // --- the text box's state ------------------------------------------------
  let text = "";
  let caret = 0;

  window.addEventListener("keydown", (e) => {
    if (e.key === "Backspace") {
      if (caret > 0) {
        text = text.slice(0, caret - 1) + text.slice(caret);
        caret--;
      }
    } else if (e.key === "Delete") {
      text = text.slice(0, caret) + text.slice(caret + 1);
    } else if (e.key === "ArrowLeft") {
      caret = Math.max(0, caret - 1);
    } else if (e.key === "ArrowRight") {
      caret = Math.min(text.length, caret + 1);
    } else if (e.key === "Home") {
      caret = 0;
    } else if (e.key === "End") {
      caret = text.length;
    } else if (e.key === "Enter") {
      text = text.slice(0, caret) + "\n" + text.slice(caret);
      caret++;
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      text = text.slice(0, caret) + e.key + text.slice(caret);
      caret++;
    } else {
      return; // not a key we consume
    }
    e.preventDefault();
    dirty = true; // the render loop will pick up the new text
  });

  // One render loop redraws everything each frame: clearing, the text, and the
  // caret when its blink is on. Drawing the whole frame every tick means we
  // never depend on what the last frame left on the buffer (and the clear is
  // implicit -- the browser clears because preserveDrawingBuffer is off).
  let carry = new Float32Array(0); // the text quads, rebuilt only when text changes
  let dirty = true;

  function render() {
    const w = Math.floor(innerWidth * dpr);
    const h = Math.floor(innerHeight * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    gl.viewport(0, 0, w, h);
    gl.clearColor(...COLOR_BG);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(prog);
    gl.bindVertexArray(vao);
    gl.uniform2f(uResLoc, w, h);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);

    if (dirty) {
      carry = layout(text, w, atlas);
      dirty = false;
    }
    gl.uniform4fv(uColorLoc, COLOR_TEXT);
    gl.bufferData(gl.ARRAY_BUFFER, carry, gl.DYNAMIC_DRAW);
    gl.drawArrays(gl.TRIANGLES, 0, carry.length / 4);

    // caret: a solid block, blinking at ~2 Hz
    if (Math.floor(performance.now() / 530) % 2 === 0) {
      const p = caretPos(text, caret, w, atlas);
      const q = quad(p.x, p.y + atlas.caretInset, atlas.caretW, atlas.fontPx, atlas.white);
      gl.uniform4fv(uColorLoc, COLOR_CARET);
      gl.bufferData(gl.ARRAY_BUFFER, q, gl.DYNAMIC_DRAW);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }

    gl.bindVertexArray(null);
    requestAnimationFrame(render);
  }

  addEventListener("resize", () => (dirty = true));
  requestAnimationFrame(render);
}

// --- atlas ----------------------------------------------------------------
// Rasterise every glyph once into one texture, and remember each cell's UV.
function buildAtlas(gl, dpr) {
  const size = FONT_PX * dpr;
  const c = document.createElement("canvas").getContext("2d");
  c.font = `${size}px "Monofur Nerd Font"`;
  const m = c.measureText("M");
  const advance = Math.ceil(m.width) + 2; // monofur is monospaced
  const cellW = advance;
  const cellH = Math.ceil(size * LINE) + 2;

  const cols = 16;
  const rows = Math.ceil((CHARS.length + 1) / cols); // +1: a solid white cell
  const atlas = document.createElement("canvas");
  atlas.width = cols * cellW;
  atlas.height = rows * cellH;
  const ctx = atlas.getContext("2d");
  ctx.font = `${size}px "Monofur Nerd Font"`;
  ctx.textBaseline = "top";
  ctx.fillStyle = "#fff";

  const cells = new Map();
  const topGap = Math.round(size * 0.12); // a little air above the glyph
  CHARS.forEach((ch, i) => {
    const cx = (i % cols) * cellW;
    const cy = Math.floor(i / cols) * cellH;
    ctx.fillText(ch, cx + 1, cy + topGap);
    cells.set(ch, {
      u0: cx / atlas.width,
      v0: cy / atlas.height,
      u1: (cx + cellW) / atlas.width,
      v1: (cy + cellH) / atlas.height,
      w: cellW,
      h: cellH,
    });
  });

  // the last cell: a solid white block, used for the caret and any fill
  const wi = CHARS.length;
  const wx = (wi % cols) * cellW;
  const wy = Math.floor(wi / cols) * cellH;
  ctx.fillRect(wx, wy, cellW, cellH);

  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas);

  return {
    cells,
    fontPx: size,
    caretW: Math.max(1, Math.round(2 * dpr)),
    caretInset: Math.round(size * 0.16),
    advance: cellW,
    lineH: cellH,
    white: {
      u0: wx / atlas.width,
      v0: wy / atlas.height,
      u1: (wx + cellW) / atlas.width,
      v1: (wy + cellH) / atlas.height,
      w: cellW,
      h: cellH,
    },
  };
}

// one quad (6 verts of x,y,u,v) for a glyph cell placed at pen (x, y)
function quad(x, y, w, h, cell) {
  const { u0, v0, u1, v1 } = cell;
  // texImage2D already puts the image's top row at v=0, so screen-top maps to
  // v0 (the cell's top) -- no extra flip. Adding one turned the glyphs upside
  // down.
  const TL = [x, y, u0, v0];
  const TR = [x + w, y, u1, v0];
  const BL = [x, y + h, u0, v1];
  const BR = [x + w, y + h, u1, v1];
  return new Float32Array([...TL, ...BL, ...TR, ...TR, ...BL, ...BR]);
}

// lay the text out into a flat quad buffer; also tells us where the caret is
function layout(text, widthPx, atlas) {
  const pad = PAD * (widthPx / innerWidth); // PAD is in CSS px
  const { advance, lineH, cells } = atlas;
  const out = [];
  let x = pad;
  let y = pad;
  for (const ch of text) {
    if (ch === "\n") {
      x = pad;
      y += lineH;
      continue;
    }
    if (x + advance > widthPx - pad) {
      x = pad; // wrap
      y += lineH;
    }
    const cell = cells.get(ch) || cells.get("?");
    out.push(quad(x, y, advance, lineH, cell));
    x += advance;
  }
  return concat(out);
}

// the pixel position of the caret after `caret` characters
function caretPos(text, caret, widthPx, atlas) {
  const pad = PAD * (widthPx / innerWidth);
  const { advance, lineH } = atlas;
  let x = pad;
  let y = pad;
  let i = 0;
  for (const ch of text) {
    if (i === caret) break;
    if (ch === "\n") {
      x = pad;
      y += lineH;
    } else {
      if (x + advance > widthPx - pad) {
        x = pad;
        y += lineH;
      }
      x += advance;
    }
    i++;
  }
  return { x, y };
}

function concat(quads) {
  const out = new Float32Array(quads.length * 24);
  let o = 0;
  for (const q of quads) {
    out.set(q, o);
    o += q.length;
  }
  return out;
}

async function shaders() {
  const [v, f] = await Promise.all([fetchText("green.vert"), fetchText("green.frag")]);
  return [v, f];
}

async function fetchText(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.text();
}

function compile(gl, type, source, name) {
  const s = gl.createShader(type);
  gl.shaderSource(s, source);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    throw new Error(`${name}: ${gl.getShaderInfoLog(s)}`);
  }
  return s;
}

function link(gl, vertSrc, fragSrc) {
  const program = gl.createProgram();
  gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, vertSrc, "green.vert"));
  gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, fragSrc, "green.frag"));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(`link: ${gl.getProgramInfoLog(program)}`);
  }
  return program;
}
