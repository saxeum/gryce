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
 * Press ` to toggle a faint graticule (every 15 deg), which makes the curl of
 * the surface visible and shows where you are on the balloon.
 *
 * Controls:
 *   click      put the caret at that point on the surface
 *   letters    type; Enter starts a new line
 *   drag       turn the balloon
 *   wheel      zoom
 *   arrows     turn the balloon (shift+arrow: half a screen)
 *   = / -      zoom
 *   r          reset view
 *   `          toggle the graticule
 *
 * Font is Monofur Nerd Font, rasterised once into an atlas.
 */

const FONT_PX = 20; // font size, CSS pixels
const LINE = 1.5; // line height, as a multiple of the font size
const BASE_FRACTION = 0.42; // balloon radius as a fraction of the short side
const STEP = (15 * Math.PI) / 180; // graticule spacing
const SPAN = Math.PI / 2; // text wraps after 90 deg of longitude
const LAT_TOP = 0.4; // latitude of the first line, radians (~23 deg)

const COLOR_TEXT = [0.85, 0.94, 0.85, 1.0];
const COLOR_CARET = [0.43, 0.88, 0.43, 1.0];
const COLOR_GRID = [0.16, 0.26, 0.18, 1.0];
const COLOR_BG = [0.02, 0.03, 0.02, 1.0];

const CHARS = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i));

export async function run(canvas) {
  const gl = canvas.getContext("webgl2", { alpha: false });
  if (!gl) throw new Error("no WebGL2 context");

  const dpr = Math.min(devicePixelRatio || 1, 2);
  await document.fonts.load(`${FONT_PX}px "Monofur Nerd Font"`);

  const atlas = buildAtlas(gl, dpr);
  const prog = link(gl, ...(await shaders()));

  // one interleaved format for everything: (lon, lat, u, v)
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

  // the balloon's screen radius (CSS px) at zoom 1, and the px-per-radian that
  // implies; both depend on the window, so they are recomputed each resize
  // uRadius is the balloon radius in px, so `scale` is that radius at zoom 1.
  // advRad = advance/scale keeps the glyphs a fixed size in px whatever the
  // balloon radius is.
  let scale = 1; // balloon radius, CSS px, at zoom 1
  const resize = () => {
    scale = BASE_FRACTION * Math.min(innerWidth, innerHeight);
  };
  resize();

  // --- state ---------------------------------------------------------------
  let text = "";
  let caret = 0;
  let lon0 = 0;
  let lat0 = 0;
  let zoom = 1;
  let grid = true;
  let dirty = true;

  const gridBuf = buildGraticule(atlas);

  window.addEventListener("keydown", (e) => {
    let used = true;
    if (e.key === "Backspace") {
      if (caret > 0) text = text.slice(0, --caret) + text.slice(caret + 1);
    } else if (e.key === "Delete") {
      text = text.slice(0, caret) + text.slice(caret + 1);
    } else if (e.key === "Enter") {
      text = text.slice(0, caret) + "\n" + text.slice(++caret);
    } else if (e.key === "ArrowLeft") {
      turn(-1, 0, e.shiftKey);
    } else if (e.key === "ArrowRight") {
      turn(1, 0, e.shiftKey);
    } else if (e.key === "ArrowUp") {
      turn(0, 1, e.shiftKey);
    } else if (e.key === "ArrowDown") {
      turn(0, -1, e.shiftKey);
    } else if (e.key === "=" || e.key === "+") {
      zoom = Math.min(16, zoom * 1.15);
    } else if (e.key === "-" || e.key === "_") {
      zoom = Math.max(0.4, zoom / 1.15);
    } else if (e.key === "r") {
      lon0 = lat0 = 0;
      zoom = 1;
    } else if (e.key === "`") {
      grid = !grid;
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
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

  window.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      zoom = Math.min(16, Math.max(0.4, zoom * Math.exp(-e.deltaY * 0.0012)));
      dirty = true;
      hud();
    },
    { passive: false },
  );

  // turn the balloon by a screen step; a "step" is a fraction of the radius
  function turn(sx, sy, big) {
    const radPerStep = (big ? 0.35 : 0.06) / zoom;
    lon0 += sx * radPerStep;
    lat0 = Math.max(-1.5, Math.min(1.5, lat0 + sy * radPerStep));
  }

  // --- drag: turn the balloon; a click without movement places the caret ----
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
    const radPerPx = 1 / (scale * zoom); // undo the projection zoom
    lon0 -= dx * radPerPx; // content follows the pointer
    lat0 = Math.max(-1.5, Math.min(1.5, lat0 + dy * radPerPx));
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

  // map a click on the disc back to (lon, lat), then to the nearest caret slot
  function placeCaret(px, py) {
    const w = canvas.width;
    const h = canvas.height;
    const R = scale * dpr * zoom;
    const sx = (px - w / 2) / R; // view-space x on the unit sphere
    const sy = (h / 2 - py) / R;
    const r2 = sx * sx + sy * sy;
    if (r2 > 1) return; // outside the balloon
    const sz = Math.sqrt(1 - r2);
    // rotate view-space back to lat/lon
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
    caret = nearestCaret(text, lon, lat, atlas, dpr, scale, zoom);
    dirty = true;
    hud();
  }

  function hud() {
    const el = document.querySelector("#hud");
    if (el) {
      el.textContent = `${text.length} chars · ${Math.round((lon0 * 180) / Math.PI)}°, ${Math.round((lat0 * 180) / Math.PI)}° · zoom ${zoom.toFixed(2)}x · ${grid ? "grid on" : "grid off"}`;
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

    gl.uniform1f(U.Lon0, lon0);
    gl.uniform1f(U.Lat0, lat0);
    gl.uniform1f(U.Radius, scale * dpr);
    gl.uniform1f(U.Zoom, zoom);
    gl.uniform2f(U.Res, w, h);

    // faint graticule, under the text
    if (grid) {
      gl.uniform1f(U.Solid, 1); // ignore the atlas: draw opaque lines
      gl.uniform1f(U.Fade, 1); // fade towards the limb
      gl.uniform4fv(U.Color, COLOR_GRID);
      gl.bufferData(gl.ARRAY_BUFFER, gridBuf, gl.STATIC_DRAW);
      gl.drawArrays(gl.TRIANGLES, 0, gridBuf.length / 4);
    }

    const advRad = atlas.advance / dpr / (scale * zoom || 1); // glyph advance
    const lineRad = atlas.lineH / dpr / (scale * zoom || 1); // line height
    const key = text + "|" + w + "|" + h + "|" + advRad.toFixed(9);
    if (dirty || key !== carryKey) {
      textBuf = layout(text, atlas, advRad, lineRad, dpr);
      carryKey = key;
      dirty = false;
    }

    gl.uniform1f(U.Solid, 0);
    gl.uniform1f(U.Fade, 1);
    gl.uniform4fv(U.Color, COLOR_TEXT);
    gl.bufferData(gl.ARRAY_BUFFER, textBuf, gl.DYNAMIC_DRAW);
    gl.drawArrays(gl.TRIANGLES, 0, textBuf.length / 4);

    // caret: a small solid block, blinking
    if (Math.floor(performance.now() / 530) % 2 === 0) {
      const c = caretLonLat(text, caret, atlas, dpr, advRad, lineRad);
      const q = quad(c.lon, c.lat, advRad, lineRad, atlas.white);
      gl.uniform1f(U.Solid, 1);
      gl.uniform1f(U.Fade, 1);
      gl.uniform4fv(U.Color, COLOR_CARET);
      gl.bufferData(gl.ARRAY_BUFFER, q, gl.DYNAMIC_DRAW);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }

    gl.bindVertexArray(null);
    requestAnimationFrame(render);
  }

  addEventListener("resize", () => {
    resize();
    dirty = true;
  });
  hud();
  requestAnimationFrame(render);
}

// --- text layout in lon/lat ------------------------------------------------
// Walk the string, wrapping at a longitude band, and emit a quad per glyph.
function layout(text, atlas, advRad, lineRad, dpr) {
  const quads = [];
  const span = SPAN;
  let lon = -span / 2;
  let lat = LAT_TOP;
  for (const ch of text) {
    if (ch === "\n") {
      lon = -span / 2;
      lat -= lineRad;
      continue;
    }
    if (lon + advRad > span / 2) {
      lon = -span / 2;
      lat -= lineRad;
    }
    quads.push(quad(lon, lat, advRad, lineRad, atlas.cells.get(ch) || atlas.cells.get("?")));
    lon += advRad;
  }
  return concat(quads);
}

// the (lon, lat) of a caret position: the top-left of slot `caret`
function caretLonLat(text, caret, atlas, dpr, advRad, lineRad) {
  const span = SPAN;
  let lon = -span / 2;
  let lat = LAT_TOP;
  let i = 0;
  for (const ch of text) {
    if (i === caret) break;
    if (ch === "\n") {
      lon = -span / 2;
      lat -= lineRad;
    } else {
      if (lon + advRad > span / 2) {
        lon = -span / 2;
        lat -= lineRad;
      }
      lon += advRad;
    }
    i++;
  }
  return { lon, lat };
}

// nearest caret index to a clicked (lon, lat)
function nearestCaret(text, lon, lat, atlas, dpr, scale, zoom) {
  const span = SPAN;
  const adv = atlas.advance / dpr / (scale * zoom);
  const lh = atlas.lineH / dpr / (scale * zoom);
  let best = 0;
  let bestD = Infinity;
  let x = -span / 2;
  let y = LAT_TOP;
  for (let i = 0; i <= text.length; i++) {
    const d = (x - lon) ** 2 + (y - lat) ** 2;
    if (d < bestD) {
      bestD = d;
      best = i;
    }
    if (i < text.length) {
      if (text[i] === "\n") {
        x = -span / 2;
        y -= lh;
      } else {
        if (x + adv > span / 2) {
          x = -span / 2;
          y -= lh;
        }
        x += adv;
      }
    }
  }
  return best;
}

// --- graticule -------------------------------------------------------------
// Latitude circles and meridians every STEP, as thin quad strips in lon/lat.
function buildGraticule(atlas) {
  const half = STEP * 0.04; // half-thickness of a line, in radians
  const seg = 160;
  const strips = [];
  // latitude circles
  for (let latD = -75; latD <= 75; latD += 15) {
    const lat = (latD * Math.PI) / 180;
    for (let i = 0; i < seg; i++) {
      const a = -Math.PI + (2 * Math.PI * i) / seg;
      const b = -Math.PI + (2 * Math.PI * (i + 1)) / seg;
      strips.push(rung(a, lat, b, lat, half));
    }
  }
  // meridians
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

// a thin quad between two lon/lat points, using the atlas' solid white cell
function rung(lonA, latA, lonB, latB, half) {
  const dx = lonB - lonA;
  const dy = latB - latA;
  const len = Math.hypot(dx, dy) || 1;
  const nx = (-dy / len) * half; // perpendicular offset, so the line has width
  const ny = (dx / len) * half;
  return quad2(lonA - nx, latA - ny, lonA + nx, latA + ny, lonB - nx, latB - ny, lonB + nx, latB + ny);
}

// --- geometry --------------------------------------------------------------
// One glyph quad (6 verts of lon,lat,u,v). Screen-top maps to v0: texImage2D
// already puts the image's top row at v=0.
function quad(lon, lat, w, h, cell) {
  const { u0, v0, u1, v1 } = cell;
  // lat decreases downwards on screen, so the cell's top edge is at `lat`
  const a = [lon, lat, u0, v0];
  const b = [lon + w, lat, u1, v0];
  const c = [lon, lat - h, u0, v1];
  const d = [lon + w, lat - h, u1, v1];
  return new Float32Array([...a, ...c, ...b, ...b, ...c, ...d]);
}

function quad2(x0, y0, x1, y1, x2, y2, x3, y3) {
  const cell = { u0: 0, v0: 0, u1: 1, v1: 1 };
  const a = [x0, y0, cell.u0, cell.v0];
  const b = [x1, y1, cell.u1, cell.v0];
  const c = [x2, y2, cell.u0, cell.v1];
  const d = [x3, y3, cell.u1, cell.v1];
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
    caretW: Math.max(1, Math.round(2 * dpr)),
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
