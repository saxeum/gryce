/* green - a WebGL text box, wrapped onto a slightly curved sheet.
 *
 *   index.html  the page and the canvas
 *   green.vert  vertex shader   (bend the page onto a sphere, project it)
 *   green.frag  fragment shader (sample the atlas, tint it)
 *   green.js    this file: build a glyph atlas, lay text out into page-space
 *               quads, and let the shader wrap them onto a sphere
 *
 * There is no DOM text field. The text lives in a string here, keys are read
 * off the window, and every glyph is a textured quad. The quads are laid out
 * in flat "page space" (pixels, centred, unzoomed); the vertex shader bends
 * that page onto a huge sphere and projects it, so the text sits on a gently
 * curved surface. Three knobs drive it:
 *
 *   zoom   - text scale; the page is 1:1 with pixels at zoom 1
 *   curve  - how strongly the page is bent (0 = flat)
 *   The camera distance is derived from curve so that zoom and curve stay
 *   independent of zoom, which scales both text and radius together.
 *
 * Font is Monofur Nerd Font at 20px, rasterised once into an atlas.
 */

const FONT_PX = 20; // the font size, in CSS pixels
const LINE = 1.45; // line height, as a multiple of the font size
const PAD = 16; // margin around the text, in CSS pixels
const COLOR_TEXT = [0.85, 0.94, 0.85, 1.0]; // pale green
const COLOR_CARET = [0.43, 0.88, 0.43, 1.0]; // accent green
const COLOR_BG = [0.02, 0.03, 0.02, 1.0];

// Curvature is the sphere radius in CSS pixels: big = flat, small = strongly
// curved. The camera is a long lens (focal ~2x the window), so the visible
// patch is nearly orthographic and only the curvature bends the text.
// Curvature is a sphere radius in *unzoomed* page pixels, so it is relative to
// the text: zooming scales text and radius together and the shape is preserved.
const CURVE_DEFAULT = 1400; // a gentle but clearly visible bow
// Tightest bend allowed. The window edge sits at angle (width/2)/radius from the
// pole; past 90 deg the sphere folds over and the text inverts. 1.6 keeps the
// edge under ~62 deg on a wide monitor. See curveMinFor().
const CURVE_MIN = 350;
const CURVE_MAX = 1e6; // effectively flat
const CURVE_FACTOR = 1.3; // per keypress
const PAN_STEP = 40; // page px per arrow keypress

// focal length in pixels: a long lens keeps the centre 1:1 and distortion low
const focalFor = (widthPx) => 2 * widthPx;

// Smallest radius, in device pixels, that keeps the window's edge well short of
// the sphere's pole. Past 90 deg the far side of the sheet swings into view,
// which reads as inverted text; 1.5 rad (~86 deg) is a comfortable margin.
// This grows with the window, so a wide monitor cannot fold over.
const curveMinFor = (widthDevicePx) => Math.max(CURVE_MIN, widthDevicePx / 1.5);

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

  // glyphs are white-on-transparent, so their alpha must blend -- without this
  // every quad paints solid and the text merges into one block
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

  const U = {
    zoom: gl.getUniformLocation(prog, "uZoom"),
    pan: gl.getUniformLocation(prog, "uPan"),
    anchor: gl.getUniformLocation(prog, "uAnchor"),
    radius: gl.getUniformLocation(prog, "uRadius"),
    camZ: gl.getUniformLocation(prog, "uCamZ"),
    focal: gl.getUniformLocation(prog, "uFocal"),
    res: gl.getUniformLocation(prog, "uRes"),
    colour: gl.getUniformLocation(prog, "uColor"),
  };

  // --- the state -----------------------------------------------------------
  let text = "";
  let caret = 0;
  let zoom = 1;
  let curve = CURVE_DEFAULT; // sphere radius in unzoomed page px
  let pan = { x: 0, y: 0 }; // page-space pan, unzoomed px
  let dirty = true;

  window.addEventListener("keydown", (e) => {
    let used = true;
    if (e.key === "Backspace") {
      if (caret > 0) text = text.slice(0, --caret) + text.slice(caret + 1);
    } else if (e.key === "Delete") {
      text = text.slice(0, caret) + text.slice(caret + 1);
    } else if (e.key.startsWith("Arrow") && e.shiftKey) {
      panBy(e.key, PAN_STEP); // shift+arrows pan the view
    } else if (e.key === "ArrowLeft") {
      caret = Math.max(0, caret - 1);
    } else if (e.key === "ArrowRight") {
      caret = Math.min(text.length, caret + 1);
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      caret = caret; // no line navigation yet; swallow so it does not scroll
    } else if (e.key === "0" || e.key === "r") {
      resetView(); // zoom/curve/pan back to defaults
      caret = 0;
    } else if (e.key === "End") {
      caret = text.length;
    } else if (e.key === "Enter") {
      text = text.slice(0, caret) + "\n" + text.slice(++caret);
    } else if (e.key === "=" || e.key === "+") {
      zoom = Math.min(8, zoom * 1.12); // zoom in
    } else if (e.key === "-" || e.key === "_") {
      zoom = Math.max(0.15, zoom / 1.12); // zoom out
    } else if (e.key === "[") {
      setCurve(curve / CURVE_FACTOR); // smaller radius: more curve
    } else if (e.key === "]") {
      setCurve(curve * CURVE_FACTOR); // bigger radius: flatter
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      text = text.slice(0, caret) + e.key + text.slice(++caret);
    } else {
      used = false;
    }
    if (used) {
      e.preventDefault();
      dirty = true;
      updateHud();
    }
  });

  // pinch to zoom; two-finger trackpad gestures arrive as wheel + ctrlKey
  window.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      if (e.ctrlKey) {
        zoom = Math.min(8, Math.max(0.15, zoom * Math.exp(-e.deltaY * 0.01)));
      } else {
        // up (deltaY<0) = more curve = smaller radius
        curve = Math.min(CURVE_MAX, Math.max(CURVE_MIN, curve * Math.exp(e.deltaY * 0.001)));
      }
      dirty = true;
      updateHud();
    },
    { passive: false },
  );

  // drag the canvas to pan; the delta is screen px, converted to page px by
  // dividing out the zoom (the projection is ~1:1 near the centre)
  let dragging = null;
  canvas.addEventListener("pointerdown", (e) => {
    dragging = { x: e.clientX, y: e.clientY };
    canvas.setPointerCapture(e.pointerId);
    canvas.style.cursor = "grabbing";
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    pan.x += (e.clientX - dragging.x) / zoom;
    pan.y += (e.clientY - dragging.y) / zoom;
    dragging = { x: e.clientX, y: e.clientY };
    dirty = true;
    updateHud();
  });
  canvas.addEventListener("pointerup", (e) => {
    dragging = null;
    canvas.releasePointerCapture(e.pointerId);
    canvas.style.cursor = "text";
  });

  function setCurve(v) {
    curve = Math.min(CURVE_MAX, Math.max(CURVE_MIN, v));
  }

  // pan the view one step; arrows move the content the way you would expect
  function panBy(key, step) {
    if (key === "ArrowLeft") pan.x -= step;
    else if (key === "ArrowRight") pan.x += step;
    else if (key === "ArrowUp") pan.y -= step;
    else if (key === "ArrowDown") pan.y += step;
  }

  function resetView() {
    zoom = 1;
    curve = CURVE_DEFAULT;
    pan = { x: 0, y: 0 };
  }

  function updateHud() {
    const hud = document.querySelector("#hud");
    if (hud) {
      hud.textContent = `${text.length} chars · zoom ${zoom.toFixed(2)}x · radius ${Math.round(curve)}px · pan ${Math.round(pan.x)},${Math.round(pan.y)}`;
    }
  }

  // --- render loop ---------------------------------------------------------
  let carry = new Float32Array(0);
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

    // page-space quads (centred, unzoomed); rebuilt when the text changes
    const key = text + "|" + w;
    if (dirty || key !== carryKey) {
      carry = layout(text, w, h, atlas);
      carryKey = key;
      dirty = false;
    }

    // all of these are in device pixels. The sphere radius scales with zoom so
    // the text keeps its shape as it grows; the camera sits one focal length
    // above the (zoomed) surface, which is what keeps the centre 1:1.
    const focalDev = focalFor(w);
    // clamp the radius so the window edge never reaches the pole -- done here,
    // on the live size, so it holds however the window is resized
    const radiusDev = Math.max(curve * dpr * zoom, curveMinFor(w));
    gl.uniform1f(U.zoom, zoom);
    gl.uniform2f(U.anchor, PAD * dpr - w / 2, PAD * dpr - h / 2); // text top-left
    gl.uniform2f(U.pan, pan.x * dpr, pan.y * dpr); // pan is in CSS px
    gl.uniform1f(U.radius, radiusDev);
    gl.uniform1f(U.camZ, radiusDev + focalDev);
    gl.uniform1f(U.focal, focalDev);
    gl.uniform2f(U.res, w, h);

    gl.uniform4fv(U.colour, COLOR_TEXT);
    gl.bufferData(gl.ARRAY_BUFFER, carry, gl.DYNAMIC_DRAW);
    gl.drawArrays(gl.TRIANGLES, 0, carry.length / 4);

    // caret: a thin block at the current position, blinking at ~2 Hz
    if (Math.floor(performance.now() / 530) % 2 === 0) {
      const p = caretPos(text, caret, w, h, atlas);
      const q = quad(p.x, p.y, atlas.caretW, atlas.fontPx, atlas.white);
      gl.uniform4fv(U.colour, COLOR_CARET);
      gl.bufferData(gl.ARRAY_BUFFER, q, gl.DYNAMIC_DRAW);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }

    gl.bindVertexArray(null);
    requestAnimationFrame(render);
  }

  addEventListener("resize", () => (dirty = true));
  updateHud();
  requestAnimationFrame(render);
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
  const rows = Math.ceil((CHARS.length + 1) / cols); // +1: a solid white cell
  const atlas = document.createElement("canvas");
  atlas.width = cols * cellW;
  atlas.height = rows * cellH;
  const ctx = atlas.getContext("2d");
  ctx.font = `${size}px "Monofur Nerd Font"`;
  ctx.textBaseline = "top";
  ctx.fillStyle = "#fff";

  const cells = new Map();
  const topGap = Math.round(size * 0.12);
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

  // the last cell: a solid white block, for the caret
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

// one quad (6 verts of x,y,u,v). Screen-top maps to v0; texImage2D already has
// the image's top row at v=0, so no flip.
function quad(x, y, w, h, cell) {
  const { u0, v0, u1, v1 } = cell;
  const TL = [x, y, u0, v0];
  const TR = [x + w, y, u1, v0];
  const BL = [x, y + h, u0, v1];
  const BR = [x + w, y + h, u1, v1];
  return new Float32Array([...TL, ...BL, ...TR, ...TR, ...BL, ...BR]);
}

// Lay the text out in *page space*: pixels measured from the page's top-left,
// which the shader re-centres before bending. Wraps at the canvas width.
function layout(text, widthPx, heightPx, atlas) {
  const pad = PAD * dprOf(widthPx);
  const { advance, lineH, cells } = atlas;
  const quads = [];
  // lay out from the page top-left, then re-centre on the canvas so the shader
  // gets coordinates measured from the middle of the page
  const cx = widthPx / 2;
  const cy = heightPx / 2;
  let x = pad;
  let y = pad;
  for (const ch of text) {
    if (ch === "\n") {
      x = pad;
      y += lineH;
      continue;
    }
    if (x + advance > widthPx - pad) {
      x = pad;
      y += lineH;
    }
    quads.push(quad(x - cx, y - cy, advance, lineH, cells.get(ch) || cells.get("?")));
    x += advance;
  }
  return concat(quads);
}

function caretPos(text, caret, widthPx, heightPx, atlas) {
  const pad = PAD * dprOf(widthPx);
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
  return { x: x - widthPx / 2, y: y - heightPx / 2 };
}

// the layout works in device pixels; recover the dpr it was built at
function dprOf(widthPx) {
  return Math.min(devicePixelRatio || 1, 2);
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
