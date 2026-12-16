/* green - a text box painted on a balloon. This file is the glue: it wires the
 * pure modules (sphere, text, view, geometry, atlas) to a WebGL2 context, the
 * keyboard and the pointer. All the interesting logic lives in those modules,
 * which are unit-tested without a browser; this file is what the headless
 * driver drives.
 *
 * The surface is a sphere. Text is written in (longitude, latitude); the view
 * is orthographic down the axis through (lon0, lat0), so the visible surface is
 * the front hemisphere and the silhouette is a circle. The far hemisphere is
 * discarded in the fragment shader.
 *
 * Two sizes are independent: `ratio` is the glyph's angular size (font size /
 * balloon radius, changed with ctrl +/-), and `camZoom` is how large the
 * balloon is drawn (ctrl+wheel). Camera zoom leaves `ratio` alone, so the text
 * keeps its proportions on the surface.
 *
 * Controls:
 *   type            insert at the caret; Enter starts a new line
 *   arrows          move the caret
 *   ctrl+arrows     rotate the balloon
 *   ctrl+wheel      camera zoom (font:radius held fixed)
 *   ctrl +/-        font scale of the active block (per block, not global)
 *   wheel           turn the balloon
 *   drag            rotate the balloon
 *   click           edit the nearest text block, caret where you clicked
 *   ctrl+click      start a new text block anchored there
 *   Tab / shift+Tab cycle the text blocks
 *   Escape          take back an empty block, or move to the previous one
 *   ctrl+shift+r    reset the view      `   toggle the graticule
 *
 * There can be more than one block of text on the balloon. The one being edited
 * is bright and carries the caret; the others are dimmed.
 */

import { buildAtlas, FONT_PX } from "./atlas.js";
import * as text from "./text.js";
import * as view from "./view.js";
import * as geometry from "./geometry.js";
import * as buffers from "./buffers.js";
import { screenToLonLat, isVisible } from "./sphere.js";

const COLOR_TEXT = [0.85, 0.94, 0.85, 1.0];
const COLOR_CARET = [0.43, 0.88, 0.43, 1.0];
const COLOR_GRID = [0.10, 0.18, 0.12, 1.0]; // very faint
const COLOR_TEXT_DIM = [0.34, 0.42, 0.36, 1.0]; // the blocks you are not editing
const COLOR_BG = [0.02, 0.03, 0.02, 1.0];

export async function run(canvas) {
  const gl = canvas.getContext("webgl2", { alpha: false, antialias: true });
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
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
  gl.bindVertexArray(null);

  gl.useProgram(prog);
  gl.uniform1i(gl.getUniformLocation(prog, "uAtlas"), 0);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

  const U = {};
  for (const n of ["Lon0", "Lat0", "Radius", "Zoom", "Res", "Color", "Solid", "Fade"]) {
    U[n] = gl.getUniformLocation(prog, "u" + n);
  }

  // The graticule is a hairline of a constant width on screen, so it does not
  // thicken when you zoom the camera in. In radians that width is gridPx /
  // radiusPx, so the buffer is rebuilt only when the radius changes.
  const GRID_PX = 1; // device px
  let gridBuf = new Float32Array(0);
  let gridForRadius = -1;
  function graticuleFor(rPx) {
    if (Math.abs(rPx - gridForRadius) > 0.5) {
      gridBuf = geometry.graticule({ halfRad: (GRID_PX / 2) / rPx });
      gridForRadius = rPx;
    }
    return gridBuf;
  }

  // --- state ---------------------------------------------------------------
  const bufs = buffers.createBuffers(); // one text block to start
  const cam = view.createView();
  let dirty = true;
  const bk = () => buffers.activeBlock(bufs); // the block being edited

  const metricsFor = (b) => buffers.metricsOf(b, atlas.lineRatio);
  const m = () => metricsFor(bk()); // the active block's metrics
  const size = () => ({ w: Math.floor(innerWidth * dpr), h: Math.floor(innerHeight * dpr) });
  const radius = () => view.balloonRadiusPx(size().w, size().h, cam);
  const allCells = atlas.cellFor;

  // --- input ---------------------------------------------------------------
  window.addEventListener("keydown", (e) => {
    let used = true;
    let edit = false; // did this move the caret? then follow it with the camera
    const ctrl = e.ctrlKey || e.metaKey;
    const b = bk();

    if (ctrl && e.shiftKey && e.key.toLowerCase() === "r") {
      Object.assign(cam, view.reset()); // ctrl+shift+r: reset the view
      buffers.resetRatios(bufs); // and every block's font scale
    } else if (ctrl && e.key.startsWith("Arrow")) {
      view.releaseAim(view.rotate(cam, e.key)); // a hand on the balloon stops the follow
    } else if (ctrl && (e.key === "=" || e.key === "+")) {
      buffers.bumpRatio(b, +1); // font scale is per block
      edit = true;
    } else if (ctrl && (e.key === "-" || e.key === "_")) {
      buffers.bumpRatio(b, -1);
      edit = true;
    } else if (e.key === "Escape") {
      // take back an empty block you just made, or select the previous one
      if (!buffers.discardIfEmpty(bufs)) {
        if (buffers.count(bufs) > 1) buffers.select(bufs, (bufs.active - 1 + buffers.count(bufs)) % buffers.count(bufs));
      }
      edit = true;
    } else if (e.key === "`") {
      view.toggleGrid(cam);
    } else if (e.key === "Tab" && buffers.count(bufs) > 1) {
      buffers.select(bufs, (bufs.active + (e.shiftKey ? -1 : 1) + buffers.count(bufs)) % buffers.count(bufs));
      edit = true;
    } else if (e.key === "Backspace") {
      ({ text: b.text, caret: b.caret } = text.backspace(b.text, b.caret));
      edit = true;
    } else if (e.key === "Delete") {
      ({ text: b.text, caret: b.caret } = text.del(b.text, b.caret));
      edit = true;
    } else if (e.key === "Enter") {
      ({ text: b.text, caret: b.caret } = text.insert(b.text, b.caret, "\n"));
      edit = true;
    } else if (e.key === "ArrowLeft") {
      b.caret = text.moveCaret(b.text, b.caret, -1);
      edit = true;
    } else if (e.key === "ArrowRight") {
      b.caret = text.moveCaret(b.text, b.caret, +1);
      edit = true;
    } else if (e.key === "ArrowUp") {
      b.caret = text.moveLine(b.text, b.caret, -1);
      edit = true;
    } else if (e.key === "ArrowDown") {
      b.caret = text.moveLine(b.text, b.caret, +1);
      edit = true;
    } else if (e.key === "Home") {
      b.caret = text.lineStart(b.text, b.caret);
      edit = true;
    } else if (e.key === "End") {
      b.caret = text.lineEnd(b.text, b.caret);
      edit = true;
    } else if (e.key.length === 1 && !ctrl && !e.altKey) {
      ({ text: b.text, caret: b.caret } = text.insert(b.text, b.caret, e.key));
      edit = true;
    } else {
      used = false;
    }

    if (used) {
      e.preventDefault();
      dirty = true;
      if (edit) followCaret();
      hud();
    }
  });

  window.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      if (e.ctrlKey) view.zoomCamera(cam, e.deltaY);
      else view.releaseAim(view.turnBalloon(cam, e.deltaY));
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
    view.releaseAim(view.rotateByPixels(cam, dx, dy, radius()));
    drag.x = e.clientX;
    drag.y = e.clientY;
    dirty = true;
    hud();
  });
  canvas.addEventListener("pointerup", (e) => {
    if (drag && !drag.moved) {
      const ll = screenToLonLat(e.offsetX * dpr, e.offsetY * dpr, size().w, size().h, radius(), cam.lon0, cam.lat0);
      if (ll) {
        // ctrl+click drops a new block anchored where you clicked; a plain
        // click picks the nearest block and places its caret.
        if (e.ctrlKey || e.metaKey) {
          buffers.addBlock(bufs, ll);
        } else {
          const n = buffers.nearest(bufs, ll.lon, ll.lat, metricsFor);
          buffers.select(bufs, n.block, n.caret);
        }
        dirty = true;
        followCaret(); // a click moves the insertion point, so the camera follows it
        hud();
      }
    }
    drag = null;
    canvas.releasePointerCapture(e.pointerId);
  });

  // Keep the insertion point in view: aim the camera at the caret. Called after
  // every edit and caret move, so a long unwrapped line scrolls under a fixed
  // point instead of walking off the far side of the balloon.
  function followCaret() {
    const b = bk();
    const c = text.caretLonLat(b.text, b.caret, m(), b.origin);
    view.aimAt(cam, c.lon, c.lat);
  }

  // Publish the live state so a headless driver (and any debugging) can read
  // it. Called on every input and every frame, so it never lags behind the
  // model. Cheap: a handful of small objects.
  function publish() {
    const { w, h } = size();
    const b = bk();
    const mm = metricsFor(b);
    const c = text.caretLonLat(b.text, b.caret, mm, b.origin);
    globalThis.greenState = {
      text: b.text, // the active block's text (the common case)
      caret: b.caret,
      active: bufs.active,
      blocks: bufs.blocks.map((k) => ({
        text: k.text,
        caret: k.caret,
        ratio: k.ratio,
        origin: { ...k.origin },
        glyphs: text.glyphs(k.text, metricsFor(k), k.origin),
      })),
      view: { ...cam },
      w,
      h,
      radiusPx: radius(),
      metrics: mm,
      caretAt: c,
      glyphs: text.glyphs(b.text, mm, b.origin),
      caretVisible: isVisible(c.lon, c.lat, cam.lon0, cam.lat0),
    };
  }

  function hud() {
    publish();
    const el = document.querySelector("#hud");
    if (el) {
      el.textContent =
        `${bk().text.length} chars · ${buffers.count(bufs)} block${buffers.count(bufs) > 1 ? "s" : ""}` +
        ` · ${Math.round((cam.lon0 * 180) / Math.PI)}°, ${Math.round((cam.lat0 * 180) / Math.PI)}°` +
        ` · cam ${cam.camZoom.toFixed(2)}x · ratio ${((bk().ratio * 180) / Math.PI).toFixed(2)}°/glyph · ${cam.grid ? "grid" : "no grid"}`;
    }
  }

  // --- render --------------------------------------------------------------
  let carryKey = "";
  let blockBufs = []; // one vertex buffer per block
  let lastT = performance.now();

  function draw(buf, { colour, solid, fade }) {
    gl.uniform1f(U.Solid, solid);
    gl.uniform1f(U.Fade, fade);
    gl.uniform4fv(U.Color, colour);
    gl.bufferData(gl.ARRAY_BUFFER, buf, gl.DYNAMIC_DRAW);
    gl.drawArrays(gl.TRIANGLES, 0, buf.length / 4);
  }

  function render() {
    const now = performance.now();
    const dt = (now - lastT) / 1000;
    lastT = now;
    view.stepAim(cam, dt); // ease the camera towards the caret, if following
    const { w, h } = size();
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

    gl.uniform1f(U.Lon0, cam.lon0);
    gl.uniform1f(U.Lat0, cam.lat0);
    gl.uniform1f(U.Radius, view.BASE_FRACTION * Math.min(w, h));
    gl.uniform1f(U.Zoom, cam.camZoom);
    gl.uniform2f(U.Res, w, h);

    if (cam.grid) {
      gl.bufferData(gl.ARRAY_BUFFER, graticuleFor(view.BASE_FRACTION * Math.min(w, h) * cam.camZoom), gl.STATIC_DRAW);
      gl.uniform1f(U.Solid, 1);
      gl.uniform1f(U.Fade, 1);
      gl.uniform4fv(U.Color, COLOR_GRID);
      gl.drawArrays(gl.TRIANGLES, 0, gridBuf.length / 4);
    }

    // rebuild the block buffers when any text, origin or the ratio changed
    const key = bufs.blocks.map((b) => `${b.text}@${b.origin.lon},${b.origin.lat}@${b.ratio}`).join("\u0000");
    if (dirty || key !== carryKey) {
      blockBufs = bufs.blocks.map((b) => geometry.textBuffer(b.text, metricsFor(b), allCells, b.origin));
      carryKey = key;
      dirty = false;
    }
    // every block is drawn; the one being edited is bright, the rest dim
    bufs.blocks.forEach((b, i) => {
      draw(blockBufs[i], { colour: i === bufs.active ? COLOR_TEXT : COLOR_TEXT_DIM, solid: 0, fade: 1 });
    });

    if (Math.floor(performance.now() / 530) % 2 === 0) {
      const b = bk();
      const c = text.caretLonLat(b.text, b.caret, m(), b.origin);
      draw(geometry.glyphQuad(c.lon, c.lat, m().advance * 0.12, m().lineH * 0.85, atlas.white), {
        colour: COLOR_CARET,
        solid: 1,
        fade: 1,
      });
    }

    gl.bindVertexArray(null);

    publish();
    requestAnimationFrame(render);
  }

  addEventListener("resize", () => (dirty = true));
  if (!globalThis.__GREEN_NO_LOOP__) requestAnimationFrame(render);
  else render(); // one frame, for deterministic tests
  hud();
  return { get state() { return globalThis.greenState; } };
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
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`${name}: ${gl.getShaderInfoLog(s)}`);
  return s;
}

function link(gl, vertSrc, fragSrc) {
  const program = gl.createProgram();
  gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, vertSrc, "green.vert"));
  gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, fragSrc, "green.frag"));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`link: ${gl.getProgramInfoLog(program)}`);
  return program;
}
