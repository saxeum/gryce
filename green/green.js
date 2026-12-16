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
 * Two sizes are independent: each block's `ratio` is its glyphs' angular size
 * (font size / balloon radius, changed with ctrl +/- for the active block
 * only), and `camZoom` is how large the balloon is drawn (ctrl+wheel). Camera
 * zoom leaves `ratio` alone, so the text keeps its proportions on the surface.
 *
 * The editing keys are modal, helix-style. We start in *insert* so the canvas
 * types as you go; Escape drops to *normal* for the motions. The keymap is in
 * keymap.js; this file only runs the actions it names.
 *
 * Controls (both modes):
 *   ctrl+s / ctrl+o save / open a document (JSON file)
 *   ctrl+c / ctrl+x / ctrl+v   copy / cut / paste via the system clipboard
 *   ctrl+arrows     rotate the balloon
 *   ctrl+wheel      camera zoom (font:radius held fixed)
 *   ctrl +/-        font scale of the active block (per block, not global)
 *   ctrl+shift+p    show the clipboard wound around the north pole
 *   ctrl+shift+[ ]  scale that polar cap
 *   wheel           turn the balloon: scroll down pulls the south up (scroll
 *                   semantics, the opposite of a drag)
 *   drag            turn the balloon with the surface under the pointer
 *   click           edit the nearest text block, caret where you clicked
 *   ctrl+click      start a new text block anchored there (standard scale)
 *   double click    put the caret where you clicked, take the block's zoom
 *   Tab / shift+Tab cycle the text blocks, each at its own comfort zoom
 *   ctrl+shift+r    reset the view      `   toggle the graticule
 *
 * Both size controls -- ctrl+wheel and ctrl +/- -- step finer once the camera is
 * zoomed in past the standard reading zoom (view.stepDamp), so a step close in
 * is a small move on screen. Double click and Tab settle on the comfort zoom of
 * the block they land on (view.comfortZoom), which is the zoom at which its
 * glyphs read at the standard apparent size.
 *
 * Insert mode:
 *   type            insert at the caret; Enter starts a new line
 *   arrows / Home / End   move the caret
 *   Escape          go to normal mode
 *
 * Normal mode (helix):
 *   h j k l         move     w / b / e   word motions
 *   0 $ gg G        line / text starts and ends
 *   i a I A         insert   o / O       open a line below / above
 *   x X             delete   y / p       yank / paste
 *   Escape          take back an empty block, or move to the previous one
 *
 * There can be more than one block of text on the balloon. The one being edited
 * is bright and carries the caret; the others are dimmed.
 */

import { buildAtlas, FONT_PX } from "./atlas.js";
import * as text from "./text.js";
import * as view from "./view.js";
import * as geometry from "./geometry.js";
import * as buffers from "./buffers.js";
import * as serialize from "./serialize.js";
import * as keymap from "./keymap.js";
import * as excmd from "./excmd.js";
import * as files from "./files.js";
import * as polarClip from "./polarClip.js";
import { screenToLonLat, isVisible, formatAngle } from "./sphere.js";

const COLOR_TEXT = [0.85, 0.94, 0.85, 1.0];
const COLOR_CARET = [0.43, 0.88, 0.43, 1.0];
const COLOR_GRID = [0.10, 0.18, 0.12, 1.0]; // very faint
const COLOR_TEXT_DIM = [0.34, 0.42, 0.36, 1.0]; // the blocks you are not editing
const COLOR_CLIP = [0.55, 0.75, 0.9, 1.0]; // the clipboard cap, so it reads as "other"
const COLOR_BG = [0.02, 0.03, 0.02, 1.0];

export async function run(canvas, ui = {}) {
  const { picker, toastEl, cmdEl } = ui;
  // Under Electron the preload exposes a sandboxed filesystem bridge; use it, so
  // ":e" / ":w" name real files. In a plain browser there is no bridge and the
  // fetch backend (installed lazily by files.js) is used instead. This is the
  // only place the app knows which world it is in.
  if (globalThis.greenFiles) files.useBackend(globalThis.greenFiles);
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
  let bufs = buffers.createBuffers(); // one text block to start (replaced on load)
  const cam = view.createView();
  let dirty = true;
  const bk = () => buffers.activeBlock(bufs); // the block being edited
  // the ":" command line, held here (keymap only says what a key means). `line`
  // is the text being typed; `error` is the last complaint, shown until the next
  // command. Command mode is keys.mode === "command".
  const cmdline = { line: "", error: "" };
  // "dirty" means "there are unsaved changes worth losing". An empty block is
  // not that: the app already treats an empty block as disposable (Escape takes
  // it back), so there is nothing for ":e" or ":q" to protect. Only a block
  // with text is worth refusing to clobber.
  const dirtyWork = (b) => b.dirty && b.text.length > 0;

  const metricsFor = (b) => buffers.metricsOf(b, atlas.lineRatio);
  const m = () => metricsFor(bk()); // the active block's metrics
  const size = () => ({ w: Math.floor(innerWidth * dpr), h: Math.floor(innerHeight * dpr) });
  const radius = () => view.balloonRadiusPx(size().w, size().h, cam);
  const allCells = atlas.cellFor;

  // --- input ---------------------------------------------------------------
  // --- keys ----------------------------------------------------------------
  // helix-style: the editing keys are modal. We start in *insert* so the canvas
  // types as you go; Escape drops to *normal*, where h/j/k/l and the rest move
  // and operate. App chords (ctrl+s, camera, graticule) work in either mode.
  const keys = keymap.createModeState();
  keys.mode = "insert";

  // the yanked text, laid out as a small cap around the north pole. ctrl+shift+p
  // toggles it; the scale steps with ctrl+shift+[ and ].
  const clip = { text: "", shown: false, scale: polarClip.POLAR.default };
  let clipBuf = new Float32Array(0);
  let clipKey = "";
  const capAdvance = polarClip.POLAR.capDeg * (Math.PI / 180) * 0.045; // a small glyph on the cap

  window.addEventListener("keydown", (e) => {
    const ctrl = e.ctrlKey || e.metaKey;
    const b = bk();

    // --- app chords, the same in both modes ---
    if (ctrl && !e.shiftKey && e.key.toLowerCase() === "s") {
      e.preventDefault();
      save();
      return;
    }
    if (ctrl && !e.shiftKey && e.key.toLowerCase() === "o") {
      e.preventDefault();
      picker?.click();
      return;
    }
    if (ctrl && e.shiftKey && e.key.toLowerCase() === "r") {
      e.preventDefault();
      Object.assign(cam, view.reset());
      buffers.resetRatios(bufs);
      done(true);
      return;
    }
    if (ctrl && e.key.startsWith("Arrow")) {
      e.preventDefault();
      view.releaseAim(view.rotate(cam, e.key)); // a hand on the balloon
      done(false); // and do NOT settle: re-aiming would fight the hand
      return;
    }
    if (ctrl && (e.key === "=" || e.key === "+")) {
      e.preventDefault();
      buffers.bumpRatio(b, +1, view.stepDamp(cam.camZoom));
      done(true);
      return;
    }
    if (ctrl && (e.key === "-" || e.key === "_")) {
      e.preventDefault();
      buffers.bumpRatio(b, -1, view.stepDamp(cam.camZoom));
      done(true);
      return;
    }
    if (ctrl && e.shiftKey && e.key.toLowerCase() === "p") {
      e.preventDefault();
      clip.shown = !clip.shown; // ctrl+shift+p: show the clipboard around the pole
      done(false);
      return;
    }
    if (ctrl && e.shiftKey && (e.key === "]" || e.key === "[")) {
      e.preventDefault();
      clip.scale = polarClip.stepScale(clip.scale, e.key === "]" ? +1 : -1);
      done(false);
      return;
    }
    if (ctrl && e.key.toLowerCase() === "c") {
      e.preventDefault();
      copyBlock();
      return;
    }
    if (ctrl && e.key.toLowerCase() === "x") {
      e.preventDefault();
      cutBlock();
      return;
    }
    if (ctrl && e.key.toLowerCase() === "v") {
      e.preventDefault();
      paste().then((did) => done(did));
      return;
    }
    if (ctrl) return; // leave any other ctrl chord to the browser

    // --- keys that are the same in both modes ---
    // arrow / Home / End move the caret in insert too (you expect a text field
    // to respond to them); h/j/k/l are the normal-mode equivalents.
    const ARROWS = {
      ArrowLeft: keymap.CMD.left,
      ArrowRight: keymap.CMD.right,
      ArrowUp: keymap.CMD.up,
      ArrowDown: keymap.CMD.down,
      Home: keymap.CMD.lineStart,
      End: keymap.CMD.lineEnd,
    };
    if (ARROWS[e.key] && keys.mode === "insert") {
      e.preventDefault();
      done(applyAction({ cmd: ARROWS[e.key] }));
      return;
    }
    if (e.key === "`") {
      e.preventDefault();
      view.toggleGrid(cam);
      done(false);
      return;
    }
    if (e.key === "Tab" && buffers.count(bufs) > 1) {
      e.preventDefault();
      buffers.select(bufs, (bufs.active + (e.shiftKey ? -1 : 1) + buffers.count(bufs)) % buffers.count(bufs));
      // land on the next block at its own comfort zoom: blocks carry their own
      // font scale, so one zoom cannot suit them all
      cam.camZoom = view.comfortZoom(bk().ratio);
      done(true); // and ease to its field (done -> settleView)
      return;
    }

    // In normal mode Escape leaves no pending key and takes back an empty block
    // (or selects the previous); in insert mode Escape is the way into normal.
    if (e.key === "Escape" && keys.mode === "normal") {
      e.preventDefault();
      keys.pending = "";
      if (!buffers.discardIfEmpty(bufs)) {
        if (buffers.count(bufs) > 1) buffers.select(bufs, (bufs.active - 1 + buffers.count(bufs)) % buffers.count(bufs));
      }
      done(true);
      return;
    }

    // --- the ":" command line ---
    // In command mode almost every key is line editing: the app chords above
    // still work (they returned already), everything else goes to the line.
    if (keys.mode === "command") {
      const { action } = keymap.commandKey(e.key, { ctrl, alt: e.altKey });
      if (!action) return; // not ours; let the browser have it
      e.preventDefault();
      done(applyAction(action));
      return;
    }

    // --- modal editing keys ---
    const { action, pending } = keys.mode === "insert"
      ? keymap.insertKey(e.key, { ctrl, alt: e.altKey })
      : keymap.normalKey(e.key, keys.pending);
    keys.pending = pending;
    if (!action) return; // not ours; let the browser have it
    e.preventDefault();
    done(applyAction(action));
  });

  // carry out one keymap action on the active block. Returns whether the caret
  // moved (so the camera should follow it).
  function applyAction(a) {
    const b = bk();
    if (a.line) return applyLine(a.line);
    if (a.mode) {
      keys.mode = a.mode;
      keys.pending = "";
      if (a.mode === "command") {
        cmdline.line = ""; // a fresh ":" line
        cmdline.error = "";
      }
      // some mode switches move first: a -> right, I -> line start, A -> line
      // end, o / O -> open a line. Run that here, then we are in insert.
      return a.cmd ? applyCommand(a.cmd) : false;
    }
    if (a.insert !== undefined) {
      ({ text: b.text, caret: b.caret } = text.insert(b.text, b.caret, a.insert));
      b.dirty = true;
      return true;
    }
    return applyCommand(a.cmd);
  }

  // run a named command on the active block; returns whether the caret moved
  function applyCommand(cmd) {
    const b = bk();
    switch (cmd) {
      case keymap.CMD.left: b.caret = text.moveCaret(b.text, b.caret, -1); break;
      case keymap.CMD.right: b.caret = text.moveCaret(b.text, b.caret, +1); break;
      case keymap.CMD.up: b.caret = text.moveLine(b.text, b.caret, -1); break;
      case keymap.CMD.down: b.caret = text.moveLine(b.text, b.caret, +1); break;
      case keymap.CMD.wordBack: b.caret = text.wordBack(b.text, b.caret); break;
      case keymap.CMD.wordForward: b.caret = text.wordForward(b.text, b.caret); break;
      case keymap.CMD.wordEnd: b.caret = text.wordEnd(b.text, b.caret); break;
      case keymap.CMD.lineStart: b.caret = text.lineStart(b.text, b.caret); break;
      case keymap.CMD.lineEnd: b.caret = text.lineEnd(b.text, b.caret); break;
      case keymap.CMD.firstLine: b.caret = 0; break;
      case keymap.CMD.lastLine: b.caret = b.text.length; break;
      case keymap.CMD.deleteChar: ({ text: b.text, caret: b.caret } = text.del(b.text, b.caret)); b.dirty = true; break;
      case keymap.CMD.backspaceChar: ({ text: b.text, caret: b.caret } = text.backspace(b.text, b.caret)); b.dirty = true; break;
      case keymap.CMD.openLineBelow:
        ({ text: b.text, caret: b.caret } = text.insert(b.text, text.lineEnd(b.text, b.caret), "\n"));
        b.dirty = true;
        break;
      case keymap.CMD.openLineAbove: {
        const at = text.lineStart(b.text, b.caret);
        ({ text: b.text, caret: b.caret } = text.insert(b.text, at, "\n"));
        b.caret = at; // sit on the new empty line
        b.dirty = true;
        break;
      }
      case keymap.CMD.yank: copyBlock(); return false;
      case keymap.CMD.paste: paste().then((did) => done(did)); return false;
      case keymap.CMD.undo:
      case keymap.CMD.redo:
        return false; // not wired yet
      default: return false;
    }
    return true;
  }

  // --- the ":" command line -------------------------------------------------
  // Edit and run the line. Keymap decides what a key means; this holds the text
  // (in cmdline) and, on submit, parses the line with excmd and runs it.
  function applyLine(edit) {
    if (edit.insert !== undefined) {
      cmdline.line += edit.insert;
      return false;
    }
    if (edit.backspace) {
      cmdline.line = cmdline.line.slice(0, -1);
      return false;
    }
    if (edit.submit) {
      runCommandLine(cmdline.line);
      return false;
    }
    return false;
  }

  // parse and run one ":" line. Always leaves command mode, like vim/helix: a
  // command that failed reports in the toast and drops you back to normal.
  function runCommandLine(line) {
    keys.mode = "normal";
    keys.pending = "";
    const parsed = excmd.parse(line);
    cmdline.line = "";
    if (parsed.error) {
      cmdline.error = parsed.error;
      flash(parsed.error);
      done(false);
      return;
    }
    runEx(parsed);
  }

  // carry out a parsed ":" command. Writes and reads are async (the file API is
  // over fetch), so this does not settle the view; the callbacks do.
  function runEx(c) {
    const b = bk();
    if (excmd.reads(c)) {
      const path = c.path;
      // refuse to throw away unsaved changes unless banged (:e! )
      if (dirtyWork(b) && !c.force) {
        cmdline.error = "unsaved changes (use :e! to discard)";
        flash(cmdline.error);
        done(false);
        return;
      }
      files.read(path).then((r) => {
        if (!r.ok) {
          flash(r.error);
          done(false);
          return;
        }
        openInto(b, path, r.text);
      });
      return;
    }
    if (excmd.writes(c)) {
      const path = excmd.target(c, b.path);
      if (!path) {
        flash("w: no file name");
        done(false);
        return;
      }
      files.write(path, b.text, { download: downloadText }).then((r) => {
        if (!r.ok) {
          flash(r.error);
          done(false);
          return;
        }
        b.path = path;
        b.dirty = false;
        cmdline.error = "";
        flash(r.downloaded ? `downloaded ${files.basename(path)}` : `wrote ${files.basename(path)}`);
        if (c.name === "writeQuit") quitBuffer(c.force);
        else done(false);
      });
      return;
    }
    if (c.name === "quit") quitBuffer(c.force);
  }

  // put a file's text into a block and name it. Used by ":e" and the file picker.
  function openInto(block, path, contents) {
    block.text = contents;
    block.caret = 0;
    block.path = path;
    block.dirty = false;
    cmdline.error = "";
    dirty = true;
    settleView(true);
    flash(`loaded ${files.basename(path)}`);
  }

  // ":q" (and the tail of ":wq"): drop the block, refusing if it is dirty and
  // not forced. Never removes the last block: an empty one is left instead.
  function quitBuffer(force) {
    const b = bk();
    if (dirtyWork(b) && !force) {
      cmdline.error = "unsaved changes (use :q! to discard)";
      flash(cmdline.error);
      done(false);
      return;
    }
    b.text = "";
    b.caret = 0;
    b.path = null;
    b.dirty = false;
    dirty = true;
    settleView(true);
    done(false);
  }

  // the browser's last-resort write: hand the user a download, since a page
  // cannot write a file by name on its own
  function downloadText(name, contents) {
    const blob = new Blob([contents], { type: "text/plain; charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = files.basename(name);
    a.click();
    URL.revokeObjectURL(url);
  }

  // mark the frame dirty and re-settle the view if the field moved; refresh the hud
  function done(moved) {
    dirty = true;
    if (moved) settleView();
    hud();
  }

  window.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      if (e.ctrlKey) view.zoomCamera(cam, e.deltaY, view.stepDamp(cam.camZoom));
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
        settleView(); // a click can change the block and the line, so re-settle
        hud();
      }
    }
    drag = null;
    canvas.releasePointerCapture(e.pointerId);
  });

  // double click: pick the block under the pointer, put the caret where you
  // clicked, and settle the view on that block at the comfort zoom -- a whole
  // 80-column field across the frame, not the block squeezed to fit. Framing the
  // whole block used to zoom a long line right out, the opposite of what you
  // want when you double click a word. The pan eases (aimAt), the zoom is set at
  // once.
  canvas.addEventListener("dblclick", (e) => {
    const ll = screenToLonLat(e.offsetX * dpr, e.offsetY * dpr, size().w, size().h, radius(), cam.lon0, cam.lat0);
    if (!ll) return;
    const n = buffers.nearest(bufs, ll.lon, ll.lat, metricsFor);
    buffers.select(bufs, n.block, n.caret);
    const b = bk();
    const a = text.fieldAim(b.text, b.caret, metricsFor(b), b.origin);
    cam.camZoom = view.comfortZoom(b.ratio);
    view.aimAt(cam, a.lon, a.lat);
    dirty = true;
    hud();
  });

  // --- save / load ---------------------------------------------------------
  // Save writes the whole document (every block) to a JSON file; load reads one
  // back. The format is in serialize.js. Both are also on ctrl+s / ctrl+o.
  function save() {
    const blob = new Blob([serialize.toJSON(bufs)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "green.json";
    a.click();
    URL.revokeObjectURL(url);
    flash("saved");
  }

  function loadFile(file) {
    const reader = new FileReader();
    reader.onload = () => {
      bufs = serialize.fromJSON(String(reader.result));
      dirty = true;
      settleView(true); // a load is a new view, not a slide from the old one
      flash("loaded");
    };
    reader.readAsText(file);
  }

  picker?.addEventListener("change", () => {
    const file = picker.files?.[0];
    if (file) loadFile(file);
    picker.value = ""; // so the same file can be picked again
  });

  // --- clipboard -----------------------------------------------------------
  // The system clipboard, so text moves to and from other apps. There is no
  // selection yet, so copy takes the whole active block. Paste inserts at the
  // caret and is async (the browser only reveals the clipboard on request).
  function copyBlock() {
    clip.text = bk().text; // show it as the polar cap too
    navigator.clipboard?.writeText(bk().text).then(() => flash("copied"), () => flash("copy blocked"));
  }

  function cutBlock() {
    const b = bk();
    navigator.clipboard?.writeText(b.text).then(() => {
      b.text = "";
      b.caret = 0;
      dirty = true;
      settleView();
      hud();
      flash("cut");
    }, () => flash("cut blocked"));
  }

  async function paste() {
    let s = "";
    try {
      s = await navigator.clipboard.readText();
    } catch {
      flash("paste blocked");
      return false;
    }
    if (!s) return false;
    const b = bk();
    ({ text: b.text, caret: b.caret } = text.insert(b.text, b.caret, s));
    flash("pasted");
    return true;
  }

  let flashTimer = 0;
  function flash(msg) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.dataset.show = "";
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => delete toastEl.dataset.show, 1200);
  }

  // Settle the view on the block's field: the middle of the assumed 80-column
  // buffer (column 40) in longitude, the insertion point's line in latitude
  // (text.fieldAim). Called after every edit, caret move and block change. The
  // longitude is a fixed offset from the block's origin, so typing does not
  // drag the text sideways; latitude still tracks the line, so a tall block
  // scrolls. It eases there rather than snapping, so a change is not a cut;
  // `now` snaps instead, for setting a view up (the app opening, a load), where
  // sliding in from wherever the camera happened to be is only a distraction.
  function settleView(now = false) {
    const b = bk();
    const a = text.fieldAim(b.text, b.caret, m(), b.origin);
    (now ? view.snapAim : view.aimAt)(cam, a.lon, a.lat);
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
      doc: serialize.toDoc(bufs), // exactly what save would write
      text: b.text, // the active block's text (the common case)
      caret: b.caret,
      mode: keys.mode, // "insert" | "normal" | "command"
      cmdline: { line: cmdline.line, error: cmdline.error },
      clip: { shown: clip.shown, scale: clip.scale, text: clip.text, glyphs: clip.shown && clip.text ? polarClip.layout(clip.text, { scale: clip.scale, poleLon: cam.lon0 }).glyphs.length : 0 },
      pending: keys.pending,
      active: bufs.active,
      blocks: bufs.blocks.map((k) => ({
        text: k.text,
        caret: k.caret,
        ratio: k.ratio,
        origin: { ...k.origin },
        path: k.path,
        dirty: k.dirty,
        glyphs: text.glyphs(k.text, metricsFor(k), k.origin),
      })),
      view: { ...cam },
      w,
      h,
      radiusPx: radius(),
      metrics: mm,
      caretAt: c,
      fieldAt: text.fieldAim(b.text, b.caret, mm, b.origin),
      glyphs: text.glyphs(b.text, mm, b.origin),
      caretVisible: isVisible(c.lon, c.lat, cam.lon0, cam.lat0),
    };
  }

  function hud() {
    publish();
    drawCmdline();
    const el = document.querySelector("#hud");
    if (el) {
      el.textContent =
        `${bk().text.length} chars · ${buffers.count(bufs)} block${buffers.count(bufs) > 1 ? "s" : ""}` +
        ` · ${formatAngle(cam.lat0, "lat")} ${formatAngle(cam.lon0, "lon")}` +
        ` · cam ${cam.camZoom.toFixed(2)}x · ratio ${((bk().ratio * 180) / Math.PI).toFixed(2)}°/glyph · ${cam.grid ? "grid" : "no grid"}`;
    }
  }

  // Show or hide the ":" line, with its text and a block caret. It is DOM text,
  // not on the balloon -- a command line is chrome, and it wants to be crisp and
  // legible at any camera zoom, which the surface is not. Text is set via
  // textContent on child spans, never innerHTML, so a path with "<" is safe.
  function drawCmdline() {
    if (!cmdEl) return;
    const show = keys.mode === "command";
    if (show) cmdEl.dataset.show = "";
    else delete cmdEl.dataset.show;
    if (!show) return;
    cmdEl.textContent = "";
    const prompt = document.createElement("span");
    prompt.textContent = ":";
    cmdEl.append(prompt);
    const body = document.createElement("span");
    body.textContent = cmdline.line;
    cmdEl.append(body);
    const caret = document.createElement("span");
    caret.className = "caret";
    caret.textContent = " ";
    cmdEl.append(caret);
    if (cmdline.error) {
      const err = document.createElement("span");
      err.className = "err";
      err.textContent = `  ${cmdline.error}`;
      cmdEl.append(err);
    }
  }

  // --- render --------------------------------------------------------------
  let carryKey = "";
  let blockBufs = []; // one vertex buffer per block
  let lastT = performance.now();

  // build the vertex buffer for the clipboard cap: each polar glyph becomes a
  // quad through the same glyphQuad path as ordinary text, so it lives on the
  // real sphere and is hidden round the back like everything else.
  function polarBuffer(text, scale) {
    const { glyphs } = polarClip.layout(text, { scale, poleLon: cam.lon0 });
    const quad = [];
    for (const g of glyphs) {
      const cell = atlas.cellFor(g.ch) || atlas.white;
      quad.push(...geometry.glyphQuad(g.lon, g.lat, capAdvance, capAdvance * atlas.lineRatio, cell));
    }
    return new Float32Array(quad);
  }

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
    view.stepAim(cam, dt); // ease the camera towards its aim (the block's field)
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

    // the clipboard cap, if shown: the yanked text wound around the north pole
    if (clip.shown && clip.text) {
      const capKey = `${clip.text}|${clip.scale}`;
      if (capKey !== clipKey) {
        clipBuf = polarBuffer(clip.text, clip.scale);
        clipKey = capKey;
      }
      if (clipBuf.length) draw(clipBuf, { colour: COLOR_CLIP, solid: 0, fade: 1 });
    }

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
