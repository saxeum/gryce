/* green - a text box painted on a balloon.
 *
 *   green.html  the page and the canvas
 *   green.vert  vertex shader   (a lon/lat point, projected orthographically)
 *   green.frag  fragment shader (sample the atlas, tint it, hide the far side)
 *   green.js    this file: the glyph atlas, the text layout in lon/lat, the
 *               graticule, and the controls
 *
 * The surface is a sphere -- a balloon -- and text is written *on* it in
 * (longitude, latitude). The whole globe is drawn, viewed orthographically
 * down the axis through (lon0, lat0): the visible surface is the front
 * hemisphere and the silhouette is a circle. The far hemisphere is discarded
 * in the fragment shader, so nothing wraps around or shows through.
 *
 * Two sizes matter and are deliberately independent:
 *   ratio    - the glyph's angular size: font size relative to the balloon's
 *              radius, in radians per glyph advance. ctrl +/- changes it.
 *   camZoom  - how big the balloon is on screen. ctrl+wheel changes it; the
 *              font:radius ratio is untouched, so text and balloon scale
 *              together and the text does not change shape on the surface.
 *
 * Controls:
 *   type        insert at the caret; Enter starts a new line
 *   arrows      move the caret
 *   ctrl+arrows rotate the balloon
 *   ctrl+wheel  camera zoom (font:radius ratio held fixed)
 *   ctrl +/-    font size relative to the balloon radius
 *   click       put the caret at that point on the surface
 *   drag        rotate the balloon
 *   r           reset view
 *   `           toggle the graticule
 *
 * No automatic word wrapping: a line runs as far as you type (rotate the
 * balloon to follow it) and only Enter starts a new one.
 *
 * Font is Monofur Nerd Font, rasterised once into an atlas.
 */

const FONT_PX = 20; // rasterisation size, CSS pixels
const LINE = 1.5; // line height, as a multiple of the font advance
const BASE_FRACTION = 0.42; // balloon radius as a fraction of the short side
const STEP = (15 * Math.PI) / 180; // graticule spacing

// the glyph's angular size, radians per advance. This *is* font:radius.
const RATIO_DEFAULT = 0.045;
const RATIO_MIN = 0.006;
const RATIO_MAX = 0.35;
const RATIO_FACTOR = 1.15; // per ctrl +/-

// camera zoom: how large the balloon is drawn, ratio untouched
const CAM_MIN = 0.3;
const CAM_MAX = 20;
const CAM_FACTOR = 1.15; // per ctrl+wheel notch

const ROT_STEP = (7.5 * Math.PI) / 180; // per ctrl+arrow
const LAT_LIMIT = (85 * Math.PI) / 180;

const LAT_TOP = 0.35; // latitude of the first line, radians
const LON_LEFT = -0.85; // longitude a line starts at, radians

const COLOR_TEXT = [0.85, 0.94, 0.85, 1.0];
const COLOR_CARET = [0.43, 0.88, 0.43, 1.0];
const COLOR_GRID = [0.14, 0.24, 0.16, 1.0];
const COLOR_BG = [0.02, 0.03, 0.02, 1.0];

const CHARS = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i));

export async function run(canvas) {
  const gl = canvas.getContext("webgl2", { alpha: false });
  if (!gl) throw new Error("no WebGL2 context");

  const dpr = Math.min(devicePixelRatio || 1, 2);
  await document.fonts.load(`${FONT_PX}px "Monofur Nerd Font"`);

  const atlas = buildAtlas(gl, dpr);
  const prog = link(gl, ...(await shaders()));

  const vbo = gl.createBuffer();
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0); // lonlat
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8); // uv
  gl.bindVertexArray(null);

  gl.useProgram(prog);
  gl.uniform1i(gl.getUniformLocation(prog, "uAtlas"), 0);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

  const U = {};
  for (const n of ["Lon0", "Lat0", "Radius", "Zoom", "Res", "Color", "Solid", "Fade"]) {
    U[n] = gl.getUniformLocation(prog, "u" + n);
  }

  const gridBuf = buildGraticule();

  // --- state ---------------------------------------------------------------
  let text = "";
  let caret = 0;
  let lon0 = 0;
  let lat0 = 0;
  let ratio = RATIO_DEFAULT; // radians per glyph advance
  let camZoom = 1;
  let grid = true;
  let dirty = true;

  // line height in radians, from the atlas proportions
  const lineRad = () => ratio * (atlas.lineH / atlas.advance);

  // --- keyboard ------------------------------------------------------------
  window.addEventListener("keydown", (e) => {
    let used = true;
    if (e.ctrlKey && e.key.startsWith("Arrow")) {
      rotateBy(e.key, ROT_STEP); // ctrl+arrows rotate the balloon
    } else if (e.ctrlKey && (e.key === "=" || e.key === "+")) {
      ratio = Math.min(RATIO_MAX, ratio * RATIO_FACTOR);
    } else if (e.ctrlKey && (e.key === "-" || e.key === "_")) {
      ratio = Math.max(RATIO_MIN, ratio / RATIO_FACTOR);
    } else if (e.key === "Backspace") {
      if (caret > 0) text = text.slice(0, --caret) + text.slice(caret + 1);
    } else if (e.key === "Delete") {
      text = text.slice(0, caret) + text.slice(caret + 1);
    } else if (e.key === "Enter") {
      text = text.slice(0, caret) + "\n" + text.slice(++caret);
    } else if (e.key === "ArrowLeft") {
      caret = Math.max(0, caret - 1);
    } else if (e.key === "ArrowRight") {
      caret = Math.min(text.length, caret + 1);
    } else if (e.key === "ArrowUp") {
      caret = moveLine(text, caret, -1);
    } else if (e.key === "ArrowDown") {
      caret = moveLine(text, caret, 1);
    } else if (e.key === "Home") {
      caret = lineStart(text, caret);
    } else if (e.key === "End") {
      caret = lineEnd(text, caret);
    } else if (e.key === "r") {
      lon0 = lat0 = 0;
      camZoom = 1;
      ratio = RATIO_DEFAULT;
    } else if (e.key === "`") {
      grid = !grid;
    } else if (e.key.length === 1 && !e.metaKey && !e.altKey) {
      text = text.slice(0, caret) + e.key + text.slice(++caret);
    } else {
      used = false;
    }
    if (used) {
      e.preventDefault();
      dirty = true;
      hud();
    }
  });

  // --- mouse ---------------------------------------------------------------
  window.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      if (e.ctrlKey) {
        // camera zoom: the ratio is untouched, so the whole balloon scales
        camZoom = Math.min(CAM_MAX, Math.max(CAM_MIN, camZoom * Math.exp(-e.deltaY * 0.0015)));
      } else {
        // plain wheel turns the balloon, like scrolling a globe
        lat0 = Math.max(-LAT_LIMIT, Math.min(LAT_LIMIT, lat0 + e.deltaY * 0.0008));
      }
      dirty = true;
      hud();
    },
    { passive: false },
  );

  let drag = null;
  canvas.addEventListener("pointerdown", (e) => {
    drag = { x: e.clientX, y: e.clientY, moved: false };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 2) drag.moved = true;
    const radPerPx = 1 / balloonRadiusPx();
    lon0 -= dx * radPerPx; // content follows the pointer
    lat0 = Math.max(-LAT_LIMIT, Math.min(LAT_LIMIT, lat0 + dy * radPerPx));
    drag.x = e.clientX;
    drag.y = e.clientY;
    dirty = true;
    hud();
  });
  canvas.addEventListener("pointerup", (e) => {
    if (drag && !drag.moved) placeCaret(e.offsetX * dpr, e.offsetY * dpr);
    drag = null;
    canvas.releasePointerCapture(e.pointerId);
  });

  function rotateBy(key, step) {
    if (key === "ArrowLeft") lon0 -= step;
    else if (key === "ArrowRight") lon0 += step;
    else if (key === "ArrowUp") lat0 = Math.min(LAT_LIMIT, lat0 + step);
    else if (key === "ArrowDown") lat0 = Math.max(-LAT_LIMIT, lat0 - step);
  }

  // the balloon's radius on screen, device px
  function balloonRadiusPx() {
    return BASE_FRACTION * Math.min(canvas.width, canvas.height) * camZoom;
  }

  // map a click on the disc back to (lon, lat) and snap to the nearest caret
  function placeCaret(px, py) {
    const w = canvas.width;
    const h = canvas.height;
    const R = balloonRadiusPx();
    const sx = (px - w / 2) / R;
    const sy = (h / 2 - py) / R;
    if (sx * sx + sy * sy > 1) return; // outside the balloon
    const sz = Math.sqrt(1 - sx * sx - sy * sy);
    const cl0 = Math.cos(lat0);
    const f = [cl0 * Math.sin(lon0), Math.sin(lat0), cl0 * Math.cos(lon0)];
    const rr = [Math.cos(lon0), 0, -Math.sin(lon0)];
    const up = [
      f[1] * rr[2] - f[2] * rr[1],
      f[2] * rr[0] - f[0] * rr[2],
      f[0] * rr[1] - f[1] * rr[0],
    ];
    const n = [
      sx * rr[0] + sy * up[0] + sz * f[0],
      sx * rr[1] + sy * up[1] + sz * f[1],
      sx * rr[2] + sy * up[2] + sz * f[2],
    ];
    const lon = Math.atan2(n[0], n[2]);
    const lat = Math.asin(Math.max(-1, Math.min(1, n[1])));
    caret = nearestCaret(text, lon, lat, ratio, lineRad());
    dirty = true;
    hud();
  }

  function hud() {
    const el = document.querySelector("#hud");
    if (el) {
      el.textContent =
        `${text.length} chars · ${Math.round((lon0 * 180) / Math.PI)}°, ${Math.round((lat0 * 180) / Math.PI)}°` +
        ` · cam ${camZoom.toFixed(2)}x · ratio ${(ratio * 180 / Math.PI).toFixed(2)}°/glyph · ${grid ? "grid" : "no grid"}`;
    }
  }

  // --- render --------------------------------------------------------------
  let textBuf = new Float32Array(0);
  let carryKey = "";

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
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);

    const lr = lineRad();
    gl.uniform1f(U.Lon0, lon0);
    gl.uniform1f(U.Lat0, lat0);
    gl.uniform1f(U.Radius, BASE_FRACTION * Math.min(w, h));
    gl.uniform1f(U.Zoom, camZoom);
    gl.uniform2f(U.Res, w, h);

    if (grid) {
      gl.uniform1f(U.Solid, 1);
      gl.uniform1f(U.Fade, 1);
      gl.uniform4fv(U.Color, COLOR_GRID);
      gl.bufferData(gl.ARRAY_BUFFER, gridBuf, gl.STATIC_DRAW);
      gl.drawArrays(gl.TRIANGLES, 0, gridBuf.length / 4);
    }

    const key = `${text}|${ratio}`;
    if (dirty || key !== carryKey) {
      textBuf = layout(text, atlas, ratio, lr);
      carryKey = key;
      dirty = false;
    }

    gl.uniform1f(U.Solid, 0);
    gl.uniform1f(U.Fade, 1);
    gl.uniform4fv(U.Color, COLOR_TEXT);
    gl.bufferData(gl.ARRAY_BUFFER, textBuf, gl.DYNAMIC_DRAW);
    gl.drawArrays(gl.TRIANGLES, 0, textBuf.length / 4);

    if (Math.floor(performance.now() / 530) % 2 === 0) {
      const c = caretLonLat(text, caret, ratio, lr);
      const q = quad(c.lon, c.lat, ratio * 0.12, lr * 0.85, atlas.white);
      gl.uniform1f(U.Solid, 1);
      gl.uniform1f(U.Fade, 1);
      gl.uniform4fv(U.Color, COLOR_CARET);
      gl.bufferData(gl.ARRAY_BUFFER, q, gl.DYNAMIC_DRAW);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }

    gl.bindVertexArray(null);
    requestAnimationFrame(render);
  }

  addEventListener("resize", () => (dirty = true));
  hud();
  requestAnimationFrame(render);
}

// --- caret helpers --------------------------------------------------------
// caret index -> line and column (lines are split on '\n'; no wrapping)
function lineCol(text, caret) {
  let line = 0;
  let col = 0;
  for (let i = 0; i < caret && i < text.length; i++) {
    if (text[i] === "\n") {
      line++;
      col = 0;
    } else col++;
  }
  return { line, col };
}

function lineBounds(text) {
  const bounds = [{ start: 0, len: 0 }];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") bounds.push({ start: i + 1, len: 0 });
    else bounds[bounds.length - 1].len++;
  }
  return bounds;
}

function moveLine(text, caret, dir) {
  const { line, col } = lineCol(text, caret);
  const bounds = lineBounds(text);
  const target = line + dir;
  if (target < 0 || target >= bounds.length) return caret;
  return bounds[target].start + Math.min(col, bounds[target].len);
}

const lineStart = (text, caret) => lineBounds(text)[lineCol(text, caret).line].start;
const lineEnd = (text, caret) => {
  const b = lineBounds(text)[lineCol(text, caret).line];
  return b.start + b.len;
};

// caret index -> (lon, lat) on the balloon
function caretLonLat(text, caret, ratio, lr) {
  const { line, col } = lineCol(text, caret);
  return { lon: LON_LEFT + col * ratio, lat: LAT_TOP - line * lr };
}

// nearest caret index to a clicked (lon, lat); longitude scaled by cos(lat)
function nearestCaret(text, lon, lat, ratio, lr) {
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i <= text.length; i++) {
    const p = caretLonLat(text, i, ratio, lr);
    const dl = (p.lon - lon) * Math.cos(lat);
    const db = p.lat - lat;
    const d = dl * dl + db * db;
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

// --- text layout in lon/lat ------------------------------------------------
// No wrapping: a line runs on in longitude until a '\n', which drops one line.
function layout(text, atlas, ratio, lr) {
  const quads = [];
  let lon = LON_LEFT;
  let lat = LAT_TOP;
  for (const ch of text) {
    if (ch === "\n") {
      lon = LON_LEFT;
      lat -= lr;
      continue;
    }
    quads.push(quad(lon, lat, ratio, lr, atlas.cells.get(ch) || atlas.cells.get("?")));
    lon += ratio;
  }
  return concat(quads);
}

// --- graticule -------------------------------------------------------------
function buildGraticule() {
  const half = STEP * 0.03; // half-thickness, radians
  const seg = 160;
  const strips = [];
  for (let latD = -75; latD <= 75; latD += 15) {
    const lat = (latD * Math.PI) / 180;
    for (let i = 0; i < seg; i++) {
      const a = -Math.PI + (2 * Math.PI * i) / seg;
      const b = -Math.PI + (2 * Math.PI * (i + 1)) / seg;
      strips.push(rung(a, lat, b, lat, half));
    }
  }
  for (let lonD = -180; lonD < 180; lonD += 15) {
    const lon = (lonD * Math.PI) / 180;
    for (let i = 0; i < seg; i++) {
      const a = -Math.PI / 2 + (Math.PI * i) / seg;
      const b = -Math.PI / 2 + (Math.PI * (i + 1)) / seg;
      strips.push(rung(lon, a, lon, b, half));
    }
  }
  return concat(strips);
}

function rung(lonA, latA, lonB, latB, half) {
  const dx = lonB - lonA;
  const dy = latB - latA;
  const len = Math.hypot(dx, dy) || 1;
  const nx = (-dy / len) * half;
  const ny = (dx / len) * half;
  return quad2(lonA - nx, latA - ny, lonA + nx, latA + ny, lonB - nx, latB - ny, lonB + nx, latB + ny);
}

// --- geometry --------------------------------------------------------------
function quad(lon, lat, w, h, cell) {
  const { u0, v0, u1, v1 } = cell;
  const a = [lon, lat, u0, v0];
  const b = [lon + w, lat, u1, v0];
  const c = [lon, lat - h, u0, v1];
  const d = [lon + w, lat - h, u1, v1];
  return new Float32Array([...a, ...c, ...b, ...b, ...c, ...d]);
}

function quad2(x0, y0, x1, y1, x2, y2, x3, y3) {
  const a = [x0, y0, 0, 0];
  const b = [x1, y1, 1, 0];
  const c = [x2, y2, 0, 1];
  const d = [x3, y3, 1, 1];
  return new Float32Array([...a, ...c, ...b, ...b, ...c, ...d]);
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

// --- atlas ----------------------------------------------------------------
function buildAtlas(gl, dpr) {
  const size = FONT_PX * dpr;
  const c = document.createElement("canvas").getContext("2d");
  c.font = `${size}px "Monofur Nerd Font"`;
  const advance = Math.ceil(c.measureText("M").width) + 2;
  const cellW = advance;
  const cellH = Math.ceil(size * LINE) + 2;

  const cols = 16;
  const rows = Math.ceil((CHARS.length + 1) / cols);
  const atlas = document.createElement("canvas");
  atlas.width = cols * cellW;
  atlas.height = rows * cellH;
  const ctx = atlas.getContext("2d");
  ctx.font = `${size}px "Monofur Nerd Font"`;
  ctx.textBaseline = "top";
  ctx.fillStyle = "#fff";

  const cells = new Map();
  const topGap = Math.round(size * 0.14);
  CHARS.forEach((ch, i) => {
    const cx = (i % cols) * cellW;
    const cy = Math.floor(i / cols) * cellH;
    ctx.fillText(ch, cx + 1, cy + topGap);
    cells.set(ch, {
      u0: cx / atlas.width,
      v0: cy / atlas.height,
      u1: (cx + cellW) / atlas.width,
      v1: (cy + cellH) / atlas.height,
    });
  });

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
    advance: cellW,
    lineH: cellH,
    white: {
      u0: wx / atlas.width,
      v0: wy / atlas.height,
      u1: (wx + cellW) / atlas.width,
      v1: (wy + cellH) / atlas.height,
    },
  };
}

// --- gl plumbing ----------------------------------------------------------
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
