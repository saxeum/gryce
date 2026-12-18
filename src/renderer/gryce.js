/* gryce - a text editor painted on a curved sheet. This file is the glue: it
 * wires the pure modules (surface, sheet, text, view, geometry, atlas, buffers)
 * to a WebGL2 context, the keyboard, the pointer and the embedded Neovim bridge.
 * All the interesting logic lives in those modules, which are unit-tested
 * without a display; this file is what the integration suite drives through the
 * real app.
 *
 * The surface is a CURVED SHEET (surface.js): a very large virtual screen that
 * bends gently around the viewer, seen through the real screen as a port. Text
 * is written in (u, v); the view is centred on (u0, v0) and the sheet curves
 * horizontally with `curv` (0 flat, 1 a unit cylinder). Vertical travel is
 * unbounded -- no poles -- and the far face (past the limb) is discarded.
 *
 * There is ONE font size (text.FONT) for the whole surface: every sheet, every
 * buffer. `camZoom` is how large the sheet is drawn, so it is the only control
 * on apparent text size. A sheet is always FIELD_COLUMNS wide at that fixed
 * size, which is what makes the grid a fixed column count.
 *
 * The editing keys are Neovim's: every key is forwarded to the embedded engine
 * (nvimkeys.encodeKey -> the bridge), so insert, normal, the motions and the
 * counts are stock. gryce's own chords live behind a prefix (commands.js); see
 * docs/keymap-proposal.md.
 *
 * Controls (see README.md for the full tables):
 *   all editing keys are stock Neovim's; gryce commands live behind C-b
 *   ctrl+c / ctrl+x / ctrl+v   copy / cut / paste the active block (OS clipboard)
 *   ctrl+wheel (or C-b +/-)    camera zoom about the pointer; the only text-size control
 *   alt+wheel                  scroll the active sheet vertically (camera fixed)
 *   alt+arrows                 move focus to the adjacent sheet (creating one if empty)
 *   bare wheel                 turn the sheet (scroll; opposite of a drag)
 *   drag                       rotate the sheet with the surface under the pointer
 *   click                      pick the nearest block, place the caret
 *   ctrl+click                 activate the sheet under the pointer, caret at its (0,0)
 *   double-click               frame the clicked sheet (~80% width, top-aligned)
 *   ctrl+double-click          frame the clicked sheet + nearest active neighbour
 *   alt+drag                   move a block; snap to a sheet on release
 *   shift+click/drag/double-click/wheel   forward the pointer to Neovim
 *   C-b n / p                  next / previous block
 *   C-b c                      new block at the view centre if its sheet is empty
 *   C-b d                      delete / take back the active block
 *   C-b s / o                  save / open the gryce document (JSON)
 *   C-b =                      comfort zoom: the whole sheet fits the frame
 *   C-b g / v                  toggle the graticule / sheet grid (page lattice)
 *   C-b , / .                  curvature flatter / rounder
 *   C-b [ / ]                  clipboard polar cap smaller / larger
 *   C-b t                      leave Terminal-JOB mode
 *   C-b ? / h                  cheat sheet
 *   C-b C-b                    send a literal C-b to Neovim
 *   C-b q                      quit
 *
 * There is ONE font size for the whole surface; apparent text size is the
 * camera zoom, damped once past the comfort zoom (view.zoomDamp). The active
 * block is drawn from Neovim's grid (colour, selection, messages); inactive
 * blocks are dimmed text. Each block owns its own Neovim buffer.
 */

import { buildAtlas, FONT_PX, rasterScaleFor, shouldRebuild } from "./atlas.js";
import * as text from "./text.js";
import * as view from "./view.js";
import * as geometry from "./geometry.js";
import * as sheet from "./sheet.js";
import * as buffers from "./buffers.js";
import * as serialize from "./serialize.js";
import * as nvimkeys from "./nvimkeys.js";
import * as commands from "./commands.js";
import * as polarClip from "./polarClip.js";
import * as inputlog from "./inputlog.js";
import { textColour, backgroundColour } from "./gridcolour.js";
import { messageLine } from "./messageline.js";
import { screenToLonLat, isVisible, formatAngle, visibleHalfSpan, arcX } from "./surface.js";

const COLOR_TEXT = [0.85, 0.94, 0.85, 1.0];
const COLOR_CARET = [0.43, 0.88, 0.43, 1.0];
const COLOR_GRID = [0.10, 0.18, 0.12, 1.0]; // very faint
// The page lattice. An empty slot is a faint outline; a sheet you have typed into
// "becomes paper" -- a barely-there fill with a firmer border, so the page you are
// writing on reads as a physical sheet against the black.
const COLOR_SHEET_EMPTY = [0.09, 0.13, 0.11, 1.0];
const COLOR_SHEET_FILL = [0.06, 0.09, 0.07, 1.0];
const COLOR_SHEET_EDGE = [0.14, 0.24, 0.17, 1.0];
const COLOR_TEXT_DIM = [0.34, 0.42, 0.36, 1.0]; // the blocks you are not editing
const COLOR_CLIP = [0.55, 0.75, 0.9, 1.0]; // the clipboard cap, so it reads as "other"
const COLOR_BG = [0.02, 0.03, 0.02, 1.0];

export async function run(canvas, ui = {}) {
  const { picker, toastEl, cmdEl, completeEl, cheatEl } = ui;
  // The editing bridge: the renderer has no editor, so the main process owns an
  // embedded Neovim and this is how keys go out and state comes back. Absent in
  // a plain browser run, where editing keys have no engine to reach.
  const nv = globalThis.gryceNvim || null;
  // Every Neovim call runs through one ordered queue, and each call carries the
  // block it belongs to. State read back from Neovim is applied to THAT block,
  // never to whatever bk() happens to be when the reply arrives -- so a switch
  // queued behind an in-flight keystroke cannot pour one block's text into
  // another.
  // Which engine process the block buffer ids (b.nvBuf, G5) belong to. Every
  // sync carries the generation; when it changes, the engine restarted and the
  // ids are stale -- and reusable, so a stale id could name the wrong buffer.
  let engineGen = null;
  // The grid bridge: Neovim as a UI (docs/grid-mode.md). When present, the active
  // block is drawn from Neovim's grid cells -- with Neovim's own colours and its
  // selection -- rather than from the block's text. Absent in a browser run, or
  // before the attach resolves, and then the text path below draws as before.
  const ngrid = globalThis.gryceGrid || null;

  // --- the input log: one record per key and pointer event, per session -----
  // gryceState shows the RESULT of an input, not the input itself, so "I pressed
  // X and nothing happened" is invisible to the tests and to a bug report. This
  // records every key and pointer event up front, with how it was routed, and
  // flushes the lines to a per-session file the main process writes (the
  // renderer is sandboxed and cannot touch disk). See inputlog.js / logsink.js.
  const inputLog = inputlog.createLog();
  let logFlushTimer = 0;
  // Hand the un-flushed lines to the main process. Batched (not one IPC per
  // mousemove) so a drag does not flood the channel. The route of an event is
  // decided after it is recorded, so formatting happens here, at flush time,
  // once every field is settled.
  function flushInputLog() {
    if (logFlushTimer) {
      clearTimeout(logFlushTimer);
      logFlushTimer = 0;
    }
    const pending = inputLog.takePending();
    if (!pending.length) return Promise.resolve();
    const lines = pending.map(inputlog.formatEntry);
    // fire and forget: a failed write must never disturb the session
    return Promise.resolve(globalThis.gryceLog?.append?.(lines)).catch(() => {});
  }
  // Record one event, and schedule a flush shortly after, so reading the log
  // mid-session is nearly current without paying an IPC per event.
  function journal(fields) {
    const rec = inputLog.record(fields);
    if (!logFlushTimer) logFlushTimer = setTimeout(flushInputLog, 150);
    return rec;
  }
  // Test seam: flush the input log now and resolve once the main process has
  // appended it to disk, so tests need no sleep for the 150ms batch timer.
  globalThis.gryceFlushLog = () => flushInputLog();
  // The session's own identity, so a report can name the file to read. Filled
  // from the main process; the renderer still logs in a plain browser run.
  globalThis.gryceSession = { sessionId: inputLog.sessionId, file: null, dir: null };
  // Ask the main process to open the session file, then note that the renderer
  // is up. In a plain browser run there is no bridge, so the note is still taken
  // (and shown by gryceInputLog), just not written anywhere.
  const started = globalThis.gryceLog?.start?.();
  if (started) started.then((r) => {
    if (r && r.ok) globalThis.gryceSession = { sessionId: r.sessionId, file: r.file, dir: r.dir };
    journal(inputlog.note("renderer ready"));
  });
  else journal(inputlog.note("renderer ready"));
  // Expose the log for the integration suite: a snapshot line, and a way to
  // read it as text (the same text the file holds, minus dropped old entries).
  globalThis.gryceInputLog = () => inputLog.text();
  globalThis.gryceInputCount = () => inputLog.size();
  // Drain the un-flushed tail as formatted lines, marking them taken. The main
  // process calls this on the way out (before-quit), so the last keystrokes of a
  // session reach the file even when the batched timer has not fired yet --
  // exactly the input a "it froze right after I..." report is about. Returns
  // plain strings, so it survives the IPC/Javascript boundary intact.
  globalThis.gryceInputDrain = () => inputLog.takePending().map(inputlog.formatEntry);
  // Projection seams for the integration suite: a world (u, v) to a CSS-pixel
  // screen point, and back to the sheet it lands on, using the SAME code the
  // pointer handlers use. Tests clicking a spot on a particular sheet must aim
  // with this rather than re-deriving the projection, or the two drift and a
  // click lands on the wrong sheet.
  globalThis.gryceScreenPoint = (lon, lat) => {
    const r = radius();
    const d = lon - cam.lon0;
    return {
      x: (size().w / 2 + arcX(d, cam.curv) * r) / dpr,
      y: (size().h / 2 - (lat - cam.lat0) * r) / dpr,
    };
  };
  // The order blocks are painted in (back to front). The active block is last --
  // drawn on top -- and this reads the SAME list the render loop builds, so a test
  // asserting "the active sheet renders on top" reads the real thing.
  globalThis.gryceDrawOrder = () =>
    bufs.blocks.map((_, i) => i).filter((i) => i !== bufs.active).concat(
      bufs.blocks[bufs.active] ? [bufs.active] : [],
    );
  // The lattice corner (0,0) of the sheet a world point falls in -- the exact
  // place an alt+drag snap lands a block. Exposed so a test can assert the snap
  // against the app's OWN lattice maths, not a re-derivation that can drift.
  globalThis.gryceCornerOf = (lon, lat) => {
    const m = metricsFor(bk());
    const { i, j } = sheet.sheetIndex(lon, lat, m);
    return sheet.sheetOrigin(i, j, m);
  };
  globalThis.gryceSheetAt = (x, y) => {
    const ll = screenToLonLat(x * dpr, y * dpr, size().w, size().h, radius(), cam.lon0, cam.lat0, cam.curv);
    if (!ll) return null; // past the limb: no sheet under the pointer
    return sheet.sheetIndex(ll.lon, ll.lat, metricsFor(bk()));
  };

  const gl = canvas.getContext("webgl2", { alpha: false, antialias: true });
  if (!gl) throw new Error("no WebGL2 context");

  const dpr = Math.min(devicePixelRatio || 1, 2);
  await document.fonts.load(`${FONT_PX}px "Monofur Nerd Font"`);

  let atlas = buildAtlas(gl, dpr); // replaced on a re-raster (rescaleAtlas)
  const prog = link(gl, ...(await shaders()));

  const vbo = gl.createBuffer();
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  const VSTRIDE = geometry.STRIDE * 4; // bytes per vertex: 8 floats
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, VSTRIDE, 0); // aLonLat
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 2, gl.FLOAT, false, VSTRIDE, 8); // aUV
  gl.enableVertexAttribArray(2);
  gl.vertexAttribPointer(2, 4, gl.FLOAT, false, VSTRIDE, 16); // aTint
  gl.bindVertexArray(null);

  gl.useProgram(prog);
  gl.uniform1i(gl.getUniformLocation(prog, "uAtlas"), 0);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

  const U = {};
  for (const n of ["Lon0", "Lat0", "Radius", "Zoom", "Curv", "Res", "Color", "Solid", "Fade"]) {
    U[n] = gl.getUniformLocation(prog, "u" + n);
  }

  // The graticule is a hairline of a constant width on screen, so it does not
  // thicken when you zoom the camera in. In radians that width is gridPx /
  // radiusPx, so the buffer is rebuilt only when the radius changes.
  const GRID_PX = 1; // device px
  let gridBuf = new Float32Array(0);
  let gridKey = "";
  // The page lattice: the empty slots, the filled sheets and their borders. Three
  // buffers, rebuilt only when the camera window, the curvature or the occupied
  // set moves.
  let latticeEmpty = new Float32Array(0);
  let latticeFill = new Float32Array(0);
  let latticeEdge = new Float32Array(0);
  let latticeKey = "";
  // The ACTIVE block's own paper, re-drawn just before the active block so it
  // sits on top of any other block it overlaps ("the active sheet renders on
  // top"). Same shapes as the lattice fill/edge, but only for the sheets the
  // active block occupies, and kept separately so they can be drawn LAST.
  let activePaperFill = new Float32Array(0);
  let activePaperEdge = new Float32Array(0);
  // Sheet occupancy depends only on the blocks (text + origins + active), not on
  // the camera. Cache it so panning/scrolling a long file does not re-walk every
  // glyph on every frame.
  let occupiedKey = "";
  let occupiedCache = new Set();
  let activeOccupiedCache = new Set();
  function latticeFor(rPx, blocksKey) {
    const { w, h } = size();
    const halfHUnits = (h / 2) / rPx;
    const halfWUnits = (w / 2) / rPx;
    const halfLon = visibleHalfSpan(halfWUnits, cam.curv) * 1.05;
    const halfLat = halfHUnits * 1.05;
    const mm = m();
    if (blocksKey !== occupiedKey) {
      occupiedCache = sheet.occupied(bufs.blocks, mm);
      activeOccupiedCache = sheet.occupied([bk()], mm);
      occupiedKey = blocksKey;
    }
    const occ = occupiedCache;
    // The active block's own sheets, so its paper can be drawn on top of any
    // other block that shares them.
    const mine = activeOccupiedCache;
    const occKey = [...occ].join("|");
    const mineKey = [...mine].join("|");
    const key = `${rPx.toFixed(2)}|${cam.lon0.toFixed(4)}|${cam.lat0.toFixed(4)}|${cam.curv.toFixed(4)}|${w}x${h}|${occKey}|${mineKey}`;
    if (key === latticeKey) return;
    const inView = sheet.sheetsInView(cam.lon0, cam.lat0, halfLon, halfLat, mm);
    const empties = [];
    const fills = [];
    const edges = [];
    const activeFills = [];
    const activeEdges = [];
    const halfRad = (GRID_PX / 2) / rPx;
    for (const { i, j } of inView) {
      const id = `${i},${j}`;
      if (occ.has(id)) {
        // typed into: it is paper now. A faint fill so the glyphs sit on a sheet,
        // and a firmer border.
        const corners = sheet.sheetCorners(i, j, mm);
        fills.push(geometry.pageFill(corners, 24, COLOR_SHEET_FILL));
        edges.push(geometry.pageBorder(corners, halfRad, 24, COLOR_SHEET_EDGE));
        // the active block's sheets: same paper, remembered so it can be drawn
        // above the other blocks (see the render pass below).
        if (mine.has(id)) {
          activeFills.push(geometry.pageFill(corners, 24, COLOR_SHEET_FILL));
          activeEdges.push(geometry.pageBorder(corners, halfRad, 24, COLOR_SHEET_EDGE));
        }
      } else {
        // an empty slot: a faint outline only, "where you could create a sheet"
        empties.push(geometry.pageBorder(sheet.sheetCorners(i, j, mm), halfRad, 24, COLOR_SHEET_EMPTY));
      }
    }
    latticeEmpty = geometry.merge(empties);
    latticeFill = geometry.merge(fills);
    latticeEdge = geometry.merge(edges);
    activePaperFill = geometry.merge(activeFills);
    activePaperEdge = geometry.merge(activeEdges);
    latticeKey = key;
  }
  function graticuleFor(rPx) {
    // The window the sheet shows depends on the camera centre, the curvature and
    // the screen size, so rebuild when any of them moves. Cheap: a few hundred
    // rungs, and only on change.
    const { w, h } = size();
    const halfHUnits = (h / 2) / rPx;
    const halfWUnits = (w / 2) / rPx;
    const halfLon = visibleHalfSpan(halfWUnits, cam.curv);
    const halfLat = halfHUnits;
    const key = `${rPx.toFixed(2)}|${cam.lon0.toFixed(4)}|${cam.lat0.toFixed(4)}|${cam.curv.toFixed(4)}|${w}x${h}`;
    if (key !== gridKey) {
      gridBuf = geometry.graticule({
        lon0: cam.lon0, lat0: cam.lat0, halfLon: halfLon * 1.05, halfLat: halfLat * 1.05,
        halfRad: (GRID_PX / 2) / rPx,
      });
      gridKey = key;
    }
    return gridBuf;
  }

  // --- state ---------------------------------------------------------------
  let bufs = buffers.createBuffers(); // one text block to start (replaced on load)
  const cam = view.createView();
  let dirty = true;
  const bk = () => buffers.activeBlock(bufs); // the block being edited
  // Neovim's OWN command line ("/" or ":" typed in normal mode), streamed back
  // in sync(). gryce draws it as chrome along the bottom, like vim's, so the
  // user sees the line Neovim is editing. `pos` is a 1-based caret column.
  const nvimCmdline = { open: false, type: "", line: "", pos: 1 };
  // The file completions for the current command line: Neovim offers them (it
  // paints a wildmenu), but the embed reads only the line, so gryce fetches and
  // draws them. `matches` are relative paths.
  const completion = { matches: [], sel: 0 };

  // The key helper panel: the prefix map (commands.HELP_ROWS), shown in the
  // corner. Two ways in -- arming the prefix, or C-b ? -- and in both it stays
  // up until the next key, whatever that key is. NO timer: a map that vanishes
  // after a beat is unreadable exactly when you have called it up to read it. It
  // is a hint, not a dialogue box: it never takes the keyboard, and the key that
  // lowers it is also the key that acts.
  let cheatUp = false;
  function cheatHTML() {
    const line = (r) => `  <span class="k">${r.key}</span>  ${r.what}`;
    return (
      "gryce  ·  prefix " + prefixLabel() + "\n" +
      commands.HELP_ROWS.map(line).join("\n") +
      "\npointer\n" +
      commands.HELP_POINTER.map(line).join("\n")
    );
  }
  function prefixLabel() {
    const p = commands.PREFIX;
    return (p.ctrl ? "C-" : "") + (p.alt ? "M-" : "") + (p.shift ? "S-" : "") + p.key;
  }
  // Show the helper. It stays until hideCheat(), which the next keydown calls
  // (see the top of onKeydown) -- there is no fade timer.
  function showCheat() {
    if (!cheatEl) return;
    cheatEl.textContent = cheatHTML();
    cheatEl.hidden = false;
    cheatUp = true;
  }
  function hideCheat() {
    if (!cheatEl) return;
    cheatUp = false;
    cheatEl.hidden = true;
  }
  // The editor's live state, read from Neovim. Milestone 1 keeps a single
  // buffer; the active block's text/caret are a read-only cache of this.
  let nvimMode = "n";
  // The active buffer's Neovim type ("", "terminal", "nofile", ...). A terminal
  // buffer is not text to lay out as glyphs, so the renderer needs to know.
  let nvimBuftype = "";
  const metricsFor = (b) => buffers.metricsOf(b, atlas.lineRatio);
  const m = () => metricsFor(bk()); // the active block's metrics
  // Reserve the bottom chrome (the HUD status line) when keeping the caret in
  // view: the last sheet/line should sit above the HUD, not underneath it.
  let bottomInsetPx = 0;
  function measureBottomInset() {
    const el = document.querySelector("#hud");
    const r = el ? el.getBoundingClientRect() : null;
    bottomInsetPx = r && r.height > 0
      ? Math.max(0, Math.round((innerHeight - r.top + 6) * dpr))
      : 0;
  }
  // Wrapped layout for the ACTIVE block: Neovim wraps at textCols and shifts
  // text right by the number gutter. Inactive blocks use the plain sheet width.
  const textOpts = () => ({ cols: gridLayout.textCols || text.FIELD_COLUMNS, offset: gridLayout.gutter || 0 });
  function activeCaretLonLat(b = bk(), mm = m()) {
    return text.caretLonLat(b.text, b.caret, mm, b.origin, textOpts());
  }
  function activeFieldAim(b = bk(), mm = m()) {
    return text.fieldAim(b.text, b.caret, mm, b.origin, textOpts());
  }
  const size = () => ({ w: Math.floor(innerWidth * dpr), h: Math.floor(innerHeight * dpr) });
  const radius = () => view.balloonRadiusPx(size().w, size().h, cam);
  const allCells = (ch) => atlas.cellFor(ch); // read the CURRENT atlas: it is replaced on a re-raster

  // --- the grid (Neovim's screen) ------------------------------------------
  // The last cells Neovim pushed, plus the defaults and cursor that go with
  // them. `null` until the first fetch resolves; while null the active block is
  // drawn from its own text, so a slow attach is not a blank canvas.
  let grid = null; // { cells, cursor, defaults }
  let lastFitText = null; // buffer text the grid was last SIZED to
  let gridLayout = { cols: text.FIELD_COLUMNS, gutter: 0, textCols: text.FIELD_COLUMNS };

  // Pull the grid for a buffer. The main process sizes the grid to the lines,
  // redraws, and returns the cells -- one round-trip, and the redraw! it sends
  // is a flush, so the cells are whole when this resolves (measured: no sleep
  // needed). Colours are resolved here, where geometry lives.
  //
  // Ordered by the single Neovim queue: callers await this inside their queue
  // job, so no coalescing/"busy" guard is needed.
  async function fetchGrid(text, { forceFit = false } = {}) {
    if (!ngrid) return;
    // Only resize/refit when the buffer text actually changed (or the caller
    // needs a refit, e.g. an option like `number` changed); a wheel or motion
    // on an unchanged buffer just needs the current grid re-read (redraw).
    // Careful: an empty buffer is text === "", which is falsy -- compare
    // against lastFitText directly so it still gets fitted.
    const needFit = (text !== null && text !== undefined && text !== lastFitText) || forceFit;
    const r = needFit ? await ngrid.fit(text.split("\n")) : await ngrid.read();
    if (needFit && r && r.ok) lastFitText = text;
    if (r && r.ok && Array.isArray(r.cells)) {
      if (r.layout) gridLayout = r.layout;
      grid = {
        cells: r.cells,
        cursor: r.cursor,
        defaults: r.defaultColors || {},
        mode: r.mode,
        // The message grid (cmdline, messages, :echo). In multigrid it is a
        // separate grid, so it arrives beside the window cells.
        message: r.message || null,
        t: performance.now(),
      };
      dirty = true;
      drawCmdline(); // the grid just changed: refresh the bottom line now
    }
  }

  // Re-rasterise the atlas when the glyphs on screen have drifted far enough
  // from the current texel density. The atlas is built once at startup, but the
  // camera can magnify a glyph up to LIMITS.camMax; sampling that fixed bitmap
  // up to ~9x is the aliasing the eye catches when you zoom into small text.
  // Policy (atlas.js): rasterise so a cell is as wide as the glyph is drawn, so
  // a texel maps ~1:1 to a pixel. The layout ratio is fixed by the base size, so
  // a re-raster changes only the texel density -- never the text's shape or line
  // spacing -- and a re-aim/z/zstep never re-flows the block. Cheap when nothing
  // moved: one ratio compare, no GL work, so calling it every frame is fine.
  let maxTexSizeCache = 0;
  const maxTexSize = () => (maxTexSizeCache ||= gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096);
  function rescaleAtlas() {
    const { w, h } = size();
    const rPx = view.balloonRadiusPx(w, h, cam);
    // the on-screen advance, in device px (FONT is rad/glyph, one size)
    const advanceDev = text.FONT * rPx;
    let wanted = rasterScaleFor(advanceDev, atlas.unitAdvanceDevicePx);
    // Keep the whole atlas within the driver's texture limit at this scale: the
    // atlas grows linearly with the scale, so cap it by the base dimensions.
    const maxTex = maxTexSize();
    const baseW = atlas.width / atlas.scale;
    const baseH = atlas.height / atlas.scale;
    const cap = Math.min(maxTex / baseW, maxTex / baseH);
    wanted = Math.min(wanted, cap);
    if (!shouldRebuild(atlas.scale, wanted)) return;
    const old = atlas;
    atlas = buildAtlas(gl, dpr, wanted);
    // the new texture is now bound (buildAtlas binds it); drop the old one
    if (old.texture !== atlas.texture) gl.deleteTexture(old.texture);
    dirty = true; // the uv cells changed: rebuild the block buffers
  }

  // --- input ---------------------------------------------------------------
  // --- keys ----------------------------------------------------------------
  // Neovim is the editing engine now: normal/insert/visual modes, motions,
  // operators and undo are all its own (plan §3). gryce forwards keystrokes and
  // reads the resulting state back; it keeps only its own gestures (camera
  // chords, Tab, click, the ":" line for now) and one local notion -- "command
  // mode", while gryce's own ":" line is open.
  const keys = { pending: "" };
  // Whether the tmux-style prefix is armed (the next key is a gryce command).
  // See docs/keymap-proposal.md.
  let prefixArmed = false;
  // A synchronous key counter, set at startup and bumped in the keydown handler.
  // The integration suite waits on it to know the listener is live and a key has
  // actually been handled (the Neovim round-trip that follows is async).
  globalThis.gryceGen = 0;
  // Pull Neovim's mode string ("n", "i", "v", ...) into gryce's HUD vocabulary.
  const gryceMode = (m) => (nvimCmdline.open ? "command" : m && m.startsWith("i") ? "insert" : "normal");

  // the yanked text, laid out as a small cap around the north pole. ctrl+shift+p
  // toggles it; the scale steps with ctrl+shift+[ and ].
  const clip = { text: "", shown: false, scale: polarClip.POLAR.default };
  let clipBuf = new Float32Array(0);
  let clipKey = "";
  const capAdvance = polarClip.POLAR.capDeg * (Math.PI / 180) * 0.045; // a small glyph on the cap

  window.addEventListener("keydown", (e) => {
    // Bump a synchronous counter on every keydown, before anything else. The
    // integration suite waits on it: the async Neovim round-trip a key triggers
    // may not be enqueued yet when the test examines state, and gryce's own
    // gestures (prefix commands, camera chords) never enqueue one at all, so the
    // suite needs a signal that this handler has run. A plain assignment is
    // synchronous, so it lands during the dispatch itself.
    globalThis.gryceGen = (globalThis.gryceGen || 0) + 1;
    // The key helper is dismissed by the next key, whatever it is. This runs
    // before any branch, so the key that raised it (the prefix, or C-b ?) cannot
    // lower it -- only a key AFTER that does.
    if (cheatUp) hideCheat();
    const ctrl = e.ctrlKey || e.metaKey;
    const b = bk();
    // Record the key before deciding anything, and keep the record so each
    // branch below can say where it sent the event (its `route`). `journal`
    // returns the entry; the flush that writes it happens shortly after.
    const rec = journal(inputlog.keyEvent(e));
    // If a ctrl+click on an empty cell is waiting out the double-click window,
    // a key press commits it first.
    flushPendingCtrl();

    // --- the prefix (docs/keymap-proposal.md) -------------------------------
    // By default every keystroke is Neovim's. gryce's own commands are reached
    // through a tmux-style prefix: arm it, then the next key is a gryce command.
    // Neovim sees neither the prefix nor the command key.
    if (prefixArmed) {
      e.preventDefault();
      prefixArmed = false;
      // the armed map was a hint; the top-of-keydown dismissal has already
      // lowered it, so there is nothing to do here.
      if (commands.isPrefix(e)) { rec.route = "prefix-literal"; return; } // C-b C-b is Neovim's page-up (a literal)
      const name = commands.commandFor(e);
      if (!name) { rec.route = "prefix-unknown"; flash(`no gryce command: ${e.key}`); done(false); return; }
      rec.route = `prefix:${name}`;
      runPrefix(name, e);
      return;
    }
    if (commands.isPrefix(e)) {
      e.preventDefault();
      rec.route = "prefix-armed";
      prefixArmed = true;
      showCheat(); // the moment you arm the prefix, show the map
      return;
    }

    // --- clipboard: a documented exception ----------------------------------
    // gryce's clipboard is still its own until milestone 6 wires Neovim's
    // registers to the OS clipboard (plan §6). ctrl+c/x/v copy/cut/paste the
    // whole active block, through Neovim so the two never diverge. These are the
    // only direct (unprefixed) gryce chords left; everything else is Neovim's.
    if (ctrl && e.key.toLowerCase() === "c") { e.preventDefault(); rec.route = "gryce:copy"; copyBlock(); return; }
    if (ctrl && e.key.toLowerCase() === "x") { e.preventDefault(); rec.route = "gryce:cut"; cutBlock(); return; }
    if (ctrl && e.key.toLowerCase() === "v") { e.preventDefault(); rec.route = "gryce:paste"; paste(); return; }

    // --- alt+arrows: sheet-to-sheet focus -------------------------------
    // The keyboard twin of ctrl+click: move to the neighbouring sheet in that
    // direction, focusing its block (or starting one on an empty sheet).
    if (e.altKey && !ctrl && (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      rec.route = "focus-sheet";
      stepSheetFocus(e.key);
      return;
    }

    // --- everything else is Neovim's ----------------------------------------
    // Translate the DOM event to Neovim's notation and forward it; read the
    // resulting state back. Escape, arrows, Tab, ctrl chords and every printable
    // key are Neovim's now (plan §1) -- including Esc, which is never
    // intercepted (keymap-proposal §3).
    const seq = nvimkeys.encodeKey(e.key, { ctrl: e.ctrlKey || e.metaKey, alt: e.altKey, shift: e.shiftKey });
    if (seq == null) { rec.route = "browser"; return; } // not ours; let the browser have it
    e.preventDefault();
    rec.route = "nvim";
    rec.nvim = seq;
    forward(seq);
  });

  // One gryce command, run after the prefix. `e` carries the modifiers (shift
  // picks e.g. capGrow vs capShrink; the table already named the command).
  function runPrefix(name, e) {
    const b = bk();
    switch (name) {
      case "nextBlock":
      case "prevBlock": {
        if (buffers.count(bufs) > 1) {
          const dir = name === "nextBlock" ? 1 : -1;
          buffers.select(bufs, (bufs.active + dir + buffers.count(bufs)) % buffers.count(bufs));
          cam.camZoom = comfortZoom();
          focusActiveBlock();
          settleView(false, true); // a switch is an explicit re-frame
        }
        done(false);
        return;
      }
      case "newBlock": {
        // Like ctrl+click at the view centre: create a sheet/block only if the
        // cell under the view centre is empty; otherwise focus its owner and
        // put the caret at the sheet entry. Never duplicate an occupied sheet.
        const m = metricsFor(bk());
        const { i, j } = sheet.sheetIndex(cam.lon0, cam.lat0, m);
        const owner = buffers.blockForSheet(bufs, i, j, m, undefined, sheet.occupied);
        const created = owner === null;
        if (created) {
          buffers.addBlockAtSheet(bufs, i, j, m);
        } else {
          buffers.select(bufs, owner, buffers.caretAtSheet(bufs.blocks[owner], i, j, m));
        }
        focusActiveBlock();
        if (created) frameSheetTop(i, j, bk());
        else settleView(false, true); // focusing an existing sheet: explicit re-frame
        done(false);
        return;
      }
      case "deleteBlock": {
        // Remember the block that goes, so its Neovim buffer can be released
        // (G5) -- otherwise the engine keeps an orphan buffer per deleted block.
        const doomed = bk();
        if (!buffers.discardIfEmpty(bufs) && buffers.count(bufs) > 1) {
          buffers.select(bufs, (bufs.active - 1 + buffers.count(bufs)) % buffers.count(bufs));
          releaseBuffer(doomed);
        } else if (doomed === bk()) {
          releaseBuffer(doomed);
        }
        focusActiveBlock();
        settleView(false, true); // a delete is an explicit re-frame
        done(false);
        return;
      }
      case "saveDocument":
        save();
        return;
      case "openDocument":
        picker?.click();
        return;
      case "comfortZoom":
        cam.camZoom = comfortZoom();
        settleView(false, true); // C-b = is an explicit re-frame
        done(false);
        return;
      // One font size for the whole surface: +/- zoom the camera, which is the
      // only way to change how big the text looks. About one wheel notch.
      case "zoomIn":
        view.zoomCamera(cam, -30, view.zoomDamp(cam.camZoom));
        done(false);
        return;
      case "zoomOut":
        view.zoomCamera(cam, +30, view.zoomDamp(cam.camZoom));
        done(false);
        return;
      case "camLeft":
      case "camRight":
      case "camUp":
      case "camDown": {
        const dir = { camLeft: "ArrowLeft", camRight: "ArrowRight", camUp: "ArrowUp", camDown: "ArrowDown" }[name];
        view.releaseAim(view.rotate(cam, dir)); // a hand on the balloon
        done(false); // and do NOT settle: re-aiming would fight the hand
        return;
      }
      case "toggleGrid":
        view.toggleGrid(cam);
        done(false);
        return;
      case "toggleSheets":
        view.toggleSheets(cam);
        done(false); // a redraw, not a move: nothing to settle
        return;
      case "curveFlatter":
      case "curveRounder":
        view.setCurvature(cam, name === "curveRounder" ? +1 : -1);
        done(false);
        return;
      case "capGrow":
        clip.scale = polarClip.stepScale(clip.scale, +1);
        clip.shown = true;
        done(false);
        return;
      case "capShrink":
        clip.scale = polarClip.stepScale(clip.scale, -1);
        clip.shown = true;
        done(false);
        return;
      case "help":
        // C-b ? is the reference map: it stays up until dismissed (any key).
        showCheat();
        flash("prefix keys: press any key to dismiss");
        done(false);
        return;
      case "exitTerminal":
        // leave Terminal-JOB mode through the bridge (the stock chord does not
        // work over nvim_input); a no-op outside a terminal.
        if (nv && nv.exitTerm) {
          queue(async () => {
            const r = await nv.exitTerm();
            if (r && r.ok) await applyNvimState(r, { block: b });
            done(false);
          });
        }
        done(false);
        return;
      case "quit":
        window.close();
        return;
      default:
        done(false);
    }
  }

  // Forward a keystroke string to Neovim and read the fresh state back. When
  // there is no bridge (a plain browser run, or tests of the pure modules), the
  // call is a no-op and the app still draws whatever it has.
  // Every call that talks to Neovim goes through this one chain, in order: a
  // keystroke must not overtake the startup seed, nor a load, nor another key.
  // The tail is published as gryceIdle so an integration test can wait for the
  // editor to settle before reading state (the calls are async by nature).
  let nvQueue = Promise.resolve();
  function queue(fn) {
    nvQueue = nvQueue.then(fn, fn); // run even if the previous step rejected
    globalThis.gryceIdle = nvQueue;
    return nvQueue;
  }

  // Rapid key repeats (holding j/k, or a fast keyboard repeat rate) can arrive
  // faster than one Neovim round-trip. Queueing one job per key let the backlog
  // build and kept moving/scrolling after the user stopped. Coalesce pending
  // keys into one nvim_input per job instead (still in arrival order relative to
  // other queued actions: a new job is only queued when one is not waiting).
  let pendingKeys = "";
  let keyFlushQueued = false;
  function forward(seq) {
    if (!nv) { done(false); return; }
    pendingKeys += seq;
    if (keyFlushQueued) return;
    keyFlushQueued = true;
    const target = bk();
    queue(async () => {
      keyFlushQueued = false;
      const keys = pendingKeys;
      pendingKeys = "";
      if (!keys) return;
      const r = await nv.input(keys);
      if (r && r.ok) await applyNvimState(r, { block: target });
      // done(true): a keystroke can move the caret to a new line, and the view
      // keeps the caret in view (settleView respects a manual/page-framed camera).
      done(true);
    });
  }

  // A new engine process started: every block's buffer id (G5) belonged to the
  // old engine, so drop them all and re-seed the block whose read saw the new
  // generation. Runs inside the same ordered job as the read that noticed it.
  async function recoverEngine(b) {
    buffers.forgetBuffers(bufs);
    if (!nv || !nv.newBuffer) return;
    const made = await nv.newBuffer(b.text.split("\n"));
    if (!made || !made.ok) return;
    b.nvBuf = made.bufferId;
    const r = await useBlockBuffer(b);
    if (r && r.ok) await applyNvimState(r, { block: b, forceGrid: true });
    const { line, col } = text.lineCol(b.text, b.caret);
    await nv.caret(line, col);
    const r2 = await nv.sync();
    if (r2 && r2.ok) await applyNvimState(r2, { block: b, forceGrid: true });
    publish();
  }

  // Pull Neovim's state onto the block it belongs to: its text/caret/path/flag
  // are a read-only cache of Neovim (plan §10, one source of truth).
  async function applyNvimState(st, { block = bk(), forceGrid = false } = {}) {
    const b = block;
    const prevText = b.text;
    const prevMode = nvimMode;
    const prevBufId = b.nvBuf;
    const prevCmdline = nvimCmdline.open;
    const prevBuftype = nvimBuftype;
    if (typeof st.generation === "number" && st.generation !== engineGen) {
      const restarted = engineGen !== null;
      engineGen = st.generation;
      if (restarted) { await recoverEngine(b); return; }
    }
    if (typeof st.text === "string") b.text = st.text;
    if (typeof st.caret === "number") b.caret = text.clampCaret(b.text, st.caret);
    nvimMode = st.mode || nvimMode;
    // Neovim's command line (":" / "/" in normal mode): mirror it so drawCmdline
    // can show it. Absent in the payload (no line open) clears it.
    if (st.cmdline) {
      nvimCmdline.open = true;
      nvimCmdline.type = st.cmdline.type || ":";
      nvimCmdline.line = st.cmdline.line || "";
      nvimCmdline.pos = st.cmdline.pos || (nvimCmdline.line.length + 1);
    } else {
      nvimCmdline.open = false;
      nvimCmdline.line = "";
    }
    // Fetch the file completions for this line (Neovim's wildmenu, surfaced),
    // on the same ordered path.
    await refreshCompletion();
    // The buffer's file and its modified flag, now that Neovim owns :e/:w.
    // "dirty" used to be gryce's own guess, but with :e/:w/:wq all Neovim's the
    // only honest source is Neovim itself: &modified is true iff the buffer
    // differs from its file, and it is exactly what a write clears. Mirror both.
    if ("path" in st) b.path = st.path ?? null;
    if (typeof st.buftype === "string") nvimBuftype = st.buftype;
    // Adopt the buffer Neovim is actually on, so a buffer its own :e opened is
    // not lost (the stale handle made the text seem to revert). But NOT every
    // buffer change is an edit target: `:terminal` also makes a new buffer
    // current, and a block must not be bound to a terminal buffer -- switching
    // away and back would then dump the shell into the block. Adopt only a
    // plain buffer (buftype ""), which is what a block's text always is.
    if (typeof st.bufferId === "number" && st.bufferId !== b.nvBuf && st.buftype === "") {
      b.nvBuf = st.bufferId;
    }
    if (typeof st.modified === "boolean") b.dirty = st.modified;
    dirty = true;
    // Refresh the grid from the same buffer text, so the surface draws what
    // Neovim just showed. Awaited: the grid is the only draw path for the active
    // block, so a state read is not complete until its cells are here. Skip
    // while Neovim is operator-pending (it defers every RPC except get_mode).
    //
    // A pure motion in normal/insert mode (j/k/h/l/arrows) does not change the
    // text, mode, command line or buffer, so the grid cells cannot have changed
    // -- gryce draws the caret itself from the synced caret index. Skipping the
    // grid fetch there cuts the per-key round-trip on long files (no 500-row
    // redraw/IPC), so held keys do not build a backlog.
    const textChanged = typeof st.text === "string" && st.text !== prevText;
    const modeChanged = nvimMode !== prevMode;
    const bufChanged = typeof st.bufferId === "number" && st.bufferId !== prevBufId;
    const cmdlineNow = nvimCmdline.open;
    const cmdlineChanged = cmdlineNow !== prevCmdline || cmdlineNow;
    const pureMotion = (nvimMode === "n" || nvimMode === "i")
      && !textChanged && !modeChanged && !bufChanged && !cmdlineChanged
      && nvimBuftype === "" && prevBuftype === "";
    const needGrid = forceGrid || !grid || !pureMotion;
    if (!st.blocking && needGrid) await fetchGrid(b.text, { forceFit: !pureMotion });
  }

  // Point Neovim at the active block. Each block owns its own Neovim buffer
  // (G5), so this is a SWITCH -- nvim_set_current_buf -- not a rewrite. That is
  // the whole point: the old code replaced one shared buffer's text, which threw
  // away the previous block's undo history, marks and registers every time you
  // Tabbed away and back. A switch keeps each block's history.
  //
  // A block that has no buffer yet (a fresh block, or the engine restarted since
  // it was made) gets one seeded with its text. The block's caret is in code
  // units; the bridge converts to Neovim's byte column.
  function focusActiveBlock() {
    if (!nv) return Promise.resolve();
    const b = bk();
    const { line, col } = text.lineCol(b.text, b.caret);
    return queue(async () => {
      if (b.nvBuf === null) {
        if (!nv.newBuffer) return; // no buffer API (browser/older preload)
        const made = await nv.newBuffer(b.text.split("\n"));
        if (!made || !made.ok) return;
        b.nvBuf = made.bufferId;
      }
      const r = await useBlockBuffer(b); // switch, and record whose reads these are
      if (r && r.ok) await applyNvimState(r, { block: b, forceGrid: true });
      await nv.caret(line, col);
      const r2 = await nv.sync();
      if (r2 && r2.ok) await applyNvimState(r2, { block: b, forceGrid: true });
      // Publish now: the switch set b.nvBuf and moved the caret, which the test
      // seam (and the HUD) should see without waiting for the next frame or key.
      publish();
    });
  }

  // Switch Neovim to a block's buffer. Every place that makes a block's buffer
  // current goes through here.
  async function useBlockBuffer(block) {
    return nv.useBuffer(block.nvBuf);
  }

  // Drop the Neovim buffer a block owned (":q", delete, a discarded empty block).
  // Fire-and-forget inside the queue, so the caller need not await it.
  function releaseBuffer(block) {
    if (!nv || !block || block.nvBuf === null || !nv.deleteBuffer) return;
    const id = block.nvBuf;
    block.nvBuf = null;
    queue(() => nv.deleteBuffer(id));
  }

  // Re-read Neovim without forwarding a key (after a click, a load, a block
  // switch). Returns a promise so callers can settle the view afterwards.
  function resync() {
    if (!nv) { done(false); return Promise.resolve(); }
    const target = bk();
    return queue(async () => {
      const r = await nv.sync();
      if (r && r.ok) await applyNvimState(r, { block: target });
      done(false);
    });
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
      const ctrl = e.ctrlKey || e.metaKey;
      // shift gates the wheel to Neovim: scroll the buffer under the pointer.
      if (e.shiftKey) {
        journal(inputlog.wheelEvent(e, { route: "nvim", nvim: true }));
        focusBlockAtPointer(e.offsetX, e.offsetY);
        nvimMouseAt(e.deltaY < 0 ? "up" : "down", e.offsetX, e.offsetY, { button: "wheel" });
        return;
      }
      // alt+wheel scrolls ONLY the active sheet vertically: the camera and the
      // other sheets stay fixed (so one of two side-by-side files can scroll).
      if (e.altKey) {
        journal(inputlog.wheelEvent(e, { route: "move-sheet" }));
        const b = bk();
        b.origin = { lon: b.origin.lon, lat: b.origin.lat + e.deltaY * view.LIMITS.latPerDelta };
        dirty = true;
        hud();
        return;
      }
      // Bare wheel scrolls the canvas (turns the balloon north/south);
      // ctrl+wheel zooms the camera about the pointer.
      if (ctrl) {
        journal(inputlog.wheelEvent(e, { route: "zoom" }));
        const { w, h } = size();
        view.zoomCameraAt(cam, e.deltaY, view.zoomDamp(cam.camZoom), {
          px: e.offsetX * dpr,
          py: e.offsetY * dpr,
          w,
          h,
        });
        cam.aimLon = cam.lon0;
        cam.aimLat = cam.lat0;
      } else {
        journal(inputlog.wheelEvent(e, { route: "turn" }));
        view.releaseAim(view.turnBalloon(cam, e.deltaY));
      }
      dirty = true;
      hud();
    },
    { passive: false },
  );

  let drag = null;
  // A ctrl+click on a black (empty) cell creates a sheet; defer it briefly so
  // that a ctrl+double-click on that black cell can cancel it and be a noop.
  let pendingCtrl = null;
  function flushPendingCtrl() {
    if (!pendingCtrl) return;
    const p = pendingCtrl;
    pendingCtrl = null;
    clearTimeout(p.timer);
    const created = activateSheetAt(p.ll.lon, p.ll.lat);
    dirty = true;
    if (!created) settleView(false, true);
    hud();
  }
  const buttonName = (n) => (n === 1 ? "middle" : n === 2 ? "right" : "left");
  function worldAtEvent(e) {
    return screenToLonLat(e.offsetX * dpr, e.offsetY * dpr, size().w, size().h, radius(), cam.lon0, cam.lat0, cam.curv);
  }
  canvas.addEventListener("pointerdown", (e) => {
    const ctrl = e.ctrlKey || e.metaKey;
    // shift gates the pointer to Neovim: all Neovim-destined mouse events carry
    // shift; without it the pointer belongs to the surface.
    if (e.shiftKey) {
      const button = buttonName(e.button);
      drag = { nvim: true, moved: false, button };
      journal(inputlog.mouseEvent("down", e, { route: "nvim", nvim: true }));
      focusBlockAtPointer(e.offsetX, e.offsetY);
      nvimMouseAt("press", e.offsetX, e.offsetY, { button });
      canvas.setPointerCapture(e.pointerId);
      return;
    }
    // alt+drag MOVES the block under the pointer (it snaps to a sheet on
    // release). The grab records the offset from the pointer to the block's
    // origin, so the block does not jump to the cursor on the first move. Only a
    // block the pointer is actually on can be grabbed; on empty space the gesture
    // does nothing (so it never silently teleports an unrelated block).
    if (e.altKey) {
      const ll = worldAtEvent(e);
      const hit = ll ? buffers.blockAt(bufs, ll.lon, ll.lat, m()) : null;
      journal(inputlog.mouseEvent("down", e, { route: hit === null ? "move-block:miss" : "move-block" }));
      if (hit === null) return; // nothing under the pointer: not a grab
      buffers.select(bufs, hit); // make the grabbed block active (keeps its caret)
      const b = bk();
      drag = { move: true, moved: false, grabLon: b.origin.lon - ll.lon, grabLat: b.origin.lat - ll.lat };
      view.releaseAim(cam); // a hand owns the camera now; do not chase the block
      canvas.setPointerCapture(e.pointerId);
      dirty = true;
      hud();
      return;
    }
    // drag rotates the surface. A press with no movement is a click: plain picks
    // the nearest block and places the caret; ctrl+click activates the sheet.
    journal(inputlog.mouseEvent("down", e, { route: "rotate" }));
    drag = { rotate: true, x: e.clientX, y: e.clientY, moved: false, ctrl };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!drag) return;
    // alt+drag: carry the block with the pointer. The origin follows unsnapped
    // while the pointer is down (the sheet it will land on is decided on
    // release), so the block tracks the cursor exactly.
    if (drag.move) {
      const ll = worldAtEvent(e);
      if (ll) {
        drag.moved = true;
        journal(inputlog.mouseEvent("move", e, { route: "move-block", drag: true }));
        buffers.moveBlock(bufs, bufs.active, ll.lon + drag.grabLon, ll.lat + drag.grabLat);
        dirty = true;
        hud();
      }
      return;
    }
    // Shift+drag extends Neovim's selection; the balloon does not move.
    if (drag.nvim) {
      if (!drag.moved) drag.moved = true;
      journal(inputlog.mouseEvent("move", e, { route: "nvim", nvim: true, drag: true }));
      nvimMouseAt("drag", e.offsetX, e.offsetY, { button: drag.button });
      return;
    }
    if (drag.rotate) {
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 2) drag.moved = true;
      journal(inputlog.mouseEvent("move", e, { route: "rotate", drag: true }));
      view.releaseAim(view.rotateByPixels(cam, dx, dy, radius()));
      drag.x = e.clientX;
      drag.y = e.clientY;
      dirty = true;
      hud();
    }
  });
  canvas.addEventListener("pointerup", (e) => {
    // shift: hand the pointer to Neovim. A drag releases the visual selection
    // where the pointer ended; a press sets the cursor to that cell.
    if (drag && drag.nvim) {
      journal(inputlog.mouseEvent("up", e, { route: "nvim", nvim: true, dragMoved: drag.moved }));
      nvimMouseAt("release", e.offsetX, e.offsetY, { button: drag.button });
      drag = null;
      canvas.releasePointerCapture(e.pointerId);
      return;
    }
    // alt+drag: drop the block on the nearest sheet. Snap the block's ORIGIN to
    // the sheet under the pointer, so it lands exactly on the lattice (its home
    // sheet is that cell) rather than wherever the cursor stopped. A press with
    // no movement is a plain grab-and-release: it just leaves the block active.
    if (drag && drag.move) {
      journal(inputlog.mouseEvent("up", e, { route: "move-block:drop", dragMoved: drag.moved }));
      if (drag.moved) {
        const ll = worldAtEvent(e);
        // Snap to the sheet under the pointer. Past the limb screenToLonLat gives
        // null; then snap by where the block itself now sits, so a drop always
        // lands on a sheet corner rather than leaving the block unsnapped.
        const b = bk();
        const p = ll || b.origin;
        buffers.moveBlockToSheet(bufs, bufs.active, p.lon, p.lat, m());
      }
      focusActiveBlock(); // focus on every alt+drop, moved or not (G5 race)
      dirty = true;
      hud();
      drag = null;
      canvas.releasePointerCapture(e.pointerId);
      return;
    }
    if (drag && drag.rotate) {
      if (!drag.moved) {
        const ll = worldAtEvent(e);
        if (ll) {
          if (drag.ctrl) {
            // ctrl+click ACTIVATES the sheet under the pointer: focus its block
            // (or start one on an empty sheet), then frame a newly created sheet.
            journal(inputlog.mouseEvent("up", e, { route: "click:sheet" }));
            const m = metricsFor(bk());
            const { i, j } = sheet.sheetIndex(ll.lon, ll.lat, m);
            const owner = buffers.blockForSheet(bufs, i, j, m, undefined, sheet.occupied);
            if (owner === null) {
              // Black cell: defer creation so ctrl+double-click can cancel it.
              if (pendingCtrl) clearTimeout(pendingCtrl.timer);
              const p = { ll: { lon: ll.lon, lat: ll.lat } };
              p.timer = setTimeout(() => { if (pendingCtrl === p) flushPendingCtrl(); }, 220);
              pendingCtrl = p;
            } else {
              // Focus and caret only; do NOT re-aim the camera here. You clicked
              // a sheet you can already see, and a settle started on the first
              // release would move the surface before a ctrl+double-click's
              // second release (which frames the spread instead).
              activateSheetAt(ll.lon, ll.lat);
              dirty = true;
              hud();
            }
          } else {
            // plain click picks the nearest block and places its caret.
            journal(inputlog.mouseEvent("up", e, { route: "click:select" }));
            const n = buffers.nearest(bufs, ll.lon, ll.lat, metricsFor);
            buffers.select(bufs, n.block, n.caret);
            focusActiveBlock();
            dirty = true;
            if (!cam.pageFramed) settleView(false, true);
            else settleView(false, false); // page-framed: keep framing, follow if needed
            hud();
          }
        }
      } else {
        journal(inputlog.mouseEvent("up", e, { route: "rotate-end", dragMoved: true }));
      }
    }
    drag = null;
    canvas.releasePointerCapture(e.pointerId);
  });

  // Frame a two-column spread around the clicked (active) sheet:
  //   - pair it with the nearest other active sheet to its left/right (same
  //     row), or if there is none, with a blank neighbour on whichever side
  //     needs the least camera movement for the active sheet;
  //   - the pair spans the full viewport width, top edge at the clicked sheet's
  //     top.
  function frameSheetSpread(i, j) {
    const mm = metricsFor(bk());
    const pitch = text.FIELD_COLUMNS * mm.advance;
    const clickedCenter = sheet.sheetOrigin(i, j, mm).lon + pitch / 2;
    const occ = sheet.occupied(bufs.blocks, mm);
    let other = null;
    let otherDist = Infinity;
    let otherMove = Infinity;
    for (const id of occ) {
      const [si, sj] = id.split(",").map(Number);
      if (sj !== j || si === i) continue;
      const d = Math.abs(si - i);
      const pairCenter = clickedCenter + ((si - i) * pitch) / 2;
      const move = Math.abs(pairCenter - cam.lon0);
      if (d < otherDist || (d === otherDist && move < otherMove)) {
        other = si; otherDist = d; otherMove = move;
      }
    }
    let centerLon;
    let sheets;
    if (other !== null) {
      centerLon = clickedCenter + ((other - i) * pitch) / 2;
      sheets = Math.max(2, otherDist + 1);
    } else {
      // no other active sheet left/right: pick the blank side requiring the
      // least movement for the active (clicked) sheet
      const leftCenter = clickedCenter - pitch / 2;
      const rightCenter = clickedCenter + pitch / 2;
      centerLon = Math.abs(leftCenter - cam.lon0) < Math.abs(rightCenter - cam.lon0)
        ? leftCenter : rightCenter;
      sheets = 2;
    }
    const topLat = sheet.sheetOrigin(i, j, mm).lat;
    const { w, h } = size();
    const zoom = view.spreadZoom(w, h, cam.curv, sheets);
    cam.camZoom = zoom;
    const rPx = view.BASE_FRACTION * Math.min(w, h) * zoom;
    view.snapAim(cam, centerLon, view.topSnapLat(topLat, h, rPx));
    cam.pageFramed = true;
    dirty = true;
  }

  // Frame the sheet under a world point: zoom to ~80% of viewport width and
  // snap its top edge to the top of the view. If the sheet has an owner block,
  // focus it and put the caret nearest the click. `sheets=2` gives the two-sheet
  // spread used by ctrl+double-click.
  function frameClickedSheet(ll, { sheets = 1 } = {}) {
    const m = metricsFor(bk());
    const { i, j } = sheet.sheetIndex(ll.lon, ll.lat, m);
    const owner = buffers.blockForSheet(bufs, i, j, m, undefined, sheet.occupied);
    if (owner !== null) {
      const b = bufs.blocks[owner];
      buffers.select(bufs, owner, text.nearestCaret(b.text, ll.lon, ll.lat, m, b.origin));
      focusActiveBlock(); // Neovim must follow the focus/caret
    }
    if (sheets === 2) frameSheetSpread(i, j);
    else frameSheetTop(i, j, bk());
  }
  canvas.addEventListener("dblclick", (e) => {
    // shift+double-click is Neovim's word-select: the two shift press/release
    // pairs were already forwarded above, so do not send another event.
    if (e.shiftKey) {
      journal(inputlog.mouseEvent("dblclick", e, { route: "nvim", nvim: true }));
      return;
    }
    const two = e.ctrlKey || e.metaKey;
    const ll = worldAtEvent(e);
    if (two) {
      // ctrl+double-click on a black (unoccupied) cell is a noop: cancel any
      // deferred creation from the first ctrl+click and change nothing.
      if (pendingCtrl) {
        clearTimeout(pendingCtrl.timer);
        pendingCtrl = null;
        journal(inputlog.mouseEvent("dblclick", e, { route: "noop:black-cell" }));
        return;
      }
      if (!ll) return;
      const m = metricsFor(bk());
      const { i, j } = sheet.sheetIndex(ll.lon, ll.lat, m);
      if (!sheet.occupied(bufs.blocks, m).has(`${i},${j}`)) {
        journal(inputlog.mouseEvent("dblclick", e, { route: "noop:black-cell" }));
        return;
      }
      journal(inputlog.mouseEvent("dblclick", e, { route: "zoom-sheet-pair" }));
      frameClickedSheet(ll, { sheets: 2 });
      dirty = true;
      hud();
      return;
    }
    // double-click frames the clicked sheet at 80% width, top-aligned.
    journal(inputlog.mouseEvent("dblclick", e, { route: "zoom-sheet" }));
    if (!ll) return;
    frameClickedSheet(ll, { sheets: 1 });
    dirty = true;
    hud();
  });

  // Activate sheet (i, j): focus the block that owns it and put the caret at
  // that sheet's (0,0). An empty sheet gets the old ctrl+click -- a new block
  // anchored to the sheet corner, framed at 80% width top-aligned.
  function activateSheet(i, j) {
    const m = metricsFor(bk());
    const owner = buffers.blockForSheet(bufs, i, j, m, undefined, sheet.occupied);
    const created = owner === null;
    if (created) {
      buffers.addBlockAtSheet(bufs, i, j, m); // an empty sheet: start text there
    } else {
      buffers.select(bufs, owner, buffers.caretAtSheet(bufs.blocks[owner], i, j, m));
    }
    focusActiveBlock(); // Neovim must follow the block and caret
    if (created) frameSheetTop(i, j, bk());
    return created;
  }

  // Activate the sheet under a world point.
  function activateSheetAt(lon, lat) {
    const m = metricsFor(bk());
    const { i, j } = sheet.sheetIndex(lon, lat, m);
    return activateSheet(i, j);
  }

  // Move focus one sheet in the arrow's direction from the caret's sheet.
  function stepSheetFocus(key) {
    const m = metricsFor(bk());
    const at = activeCaretLonLat(bk(), m);
    const { i, j } = sheet.sheetIndex(at.lon, at.lat, m);
    const di = key === "ArrowLeft" ? -1 : key === "ArrowRight" ? 1 : 0;
    const dj = key === "ArrowUp" ? -1 : key === "ArrowDown" ? 1 : 0;
    const created = activateSheet(i + di, j + dj);
    if (!created) settleView(false, true); // an existing sheet: an explicit re-frame
    done(false);
  }

  // Focus the block under the pointer, if any and not already active, before a
  // Neovim mouse event is forwarded. Neovim's mouse methods act on its current
  // window/buffer; this is the only block-focus routing the renderer does -- the
  // caret and selection that follow are Neovim's own.
  function focusBlockAtPointer(offsetX, offsetY) {
    const ll = screenToLonLat(offsetX * dpr, offsetY * dpr, size().w, size().h, radius(), cam.lon0, cam.lat0, cam.curv);
    if (!ll) return;
    const hit = buffers.blockAt(bufs, ll.lon, ll.lat, m());
    if (hit === null || hit === bufs.active) return;
    buffers.select(bufs, hit);
    focusActiveBlock();
    dirty = true;
    hud();
  }

  // Hand a screen point to Neovim as a pointer event: the block under the
  // pointer has already been focused (focusBlockAtPointer), so the grid cell is
  // projected onto the active block and sent to nvim_input_mouse as grid
  // (row, col).
  function nvimMouseAt(action, offsetX, offsetY, opts = {}) {
    if (!nv) return;
    const ll = screenToLonLat(offsetX * dpr, offsetY * dpr, size().w, size().h, radius(), cam.lon0, cam.lat0, cam.curv);
    if (!ll) return;
    const b = bk();
    const mm = metricsFor(b);
    // Visual grid cell under the pointer, including the number gutter and
    // wrapped rows; nvim_input_mouse takes grid (row,col) directly.
    const row = Math.max(0, Math.round((b.origin.lat - ll.lat) / mm.lineH));
    const col = Math.max(0, Math.round((ll.lon - b.origin.lon) / mm.advance));
    queue(async () => {
      const r = await nv.mouse(action, row, col, opts.button || "left", opts.mod || "");
      if (r && r.ok) {
        const st = await nv.sync();
        if (st && st.ok) await applyNvimState(st, { block: b });
      }
      done(false);
    });
    dirty = true;
    hud();
  }

  // --- save / load ---------------------------------------------------------
  // Save writes the whole document (every block) to a JSON file; load reads one
  // back. The format is in serialize.js. Both are also on ctrl+s / ctrl+o.
  function save() {
    const blob = new Blob([serialize.toJSON(bufs)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "gryce.json";
    a.click();
    URL.revokeObjectURL(url);
    flash("saved");
  }

  function loadFile(file) {
    const reader = new FileReader();
    globalThis.gryceLoadPending = new Promise((resolve) => {
      reader.onload = () => {
        // Release every old block's Neovim buffer (G5) before replacing the set,
        // so a document load does not leave one orphan buffer per old block. The
        // loaded blocks start with nvBuf null and get fresh buffers as they focus.
        for (const old of bufs.blocks) releaseBuffer(old);
        bufs = serialize.fromJSON(String(reader.result));
        dirty = true;
        focusActiveBlock(); // make the loaded active block's buffer and point at it
        settleView(true, true); // a load is an explicit re-frame, and not a slide
        flash("loaded");
        resolve();
      };
    });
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
      dirty = true;
      if (nv) {
        queue(async () => {
          // clear the block's OWN buffer (G5), so no other block is touched
          let r;
          if (b.nvBuf !== null && nv.setLines) {
            await useBlockBuffer(b);
            r = await nv.setLines([""]);
          } else {
            r = await nv.open([""]);
          }
          if (r && r.ok) await applyNvimState(r, { block: b });
          settleView(true, true);
          hud();
        });
      } else {
        b.text = "";
        b.caret = 0;
        settleView(true, true);
        hud();
      }
      flash("cut");
    }, () => flash("cut blocked"));
  }

  // One ordered job: read the clipboard, send it to Neovim, apply the result
  // and publish -- so a caller awaiting gryceIdle sees the pasted text.
  function paste() {
    return queue(async () => {
      let s = "";
      try {
        s = await navigator.clipboard.readText();
      } catch {
        flash("paste blocked");
        return false;
      }
      if (!s) return false;
      // Insert the clipboard text through Neovim, so it lands in the real buffer
      // (and the undo tree). A newline in the paste becomes <CR>.
      if (!nv) return false;
      // nvim_input reads "<...>" as key notation, so a literal "<" must be sent
      // as "<<" FIRST; only then turn line breaks into <CR> (else our own <CR>
      // would be escaped).
      const keys = s
        .replace(/\r\n?/g, "\n")
        .replace(/</g, "<<")
        .replace(/\n/g, "<CR>");
      const target = bk();
      const r = await nv.input(keys);
      if (r && r.ok) await applyNvimState(r, { block: target });
      done(true);
      flash("pasted");
      return true;
    });
  }

  let flashTimer = 0;
  function flash(msg) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.dataset.show = "";
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => delete toastEl.dataset.show, 1200);
  }

  // Settle the view on the block's field: the middle of the assumed 85-column
  // buffer (column 40) in longitude, the insertion point's line in latitude
  // (text.fieldAim). Called after every edit, caret move and block change. The
  // longitude is a fixed offset from the block's origin, so typing does not
  // drag the text sideways; latitude still tracks the line, so a tall block
  // scrolls. It eases there rather than snapping, so a change is not a cut;
  // `now` snaps instead, for setting a view up (the app opening, a load), where
  // sliding in from wherever the camera happened to be is only a distraction.
  // Ease (or snap, with now=true) the camera onto the active block's field.
  //
  // A hand owns the camera: once a drag, wheel or camera key has moved it,
  // view.manual is set, and the automatic follow leaves it alone -- this is why
  // typing no longer drags the view back to the field after you have moved it.
  // An *explicit* re-frame (a load, a block switch, a click, a double click,
  // C-b =) passes force=true: it clears `manual` and takes over again.
  function settleView(now = false, force = false) {
    const b = bk();
    const a = activeFieldAim(b, m());
    const { w, h } = size();
    const rPx = view.BASE_FRACTION * Math.min(w, h) * cam.camZoom;
    const margin = { bottomMargin: m().lineH * rPx + bottomInsetPx };
    if (force) {
      cam.manual = false;
      cam.pageFramed = false;
    }
    if (cam.pageFramed) {
      view.followCaretLat(cam, a.lat, h, rPx, margin);
      dirty = true;
      return;
    }
    if (cam.manual) {
      // A hand still owns the camera (drag/wheel), so do not recentre it on
      // every keystroke -- but never let j/k or typing walk the caret out of
      // the viewport: pan just enough to keep it visible at the edge.
      if (view.followCaretLat(cam, a.lat, h, rPx, margin)) dirty = true;
      return;
    }
    cam.pageFramed = false;
    (now ? view.snapAim : view.aimAt)(cam, a.lon, a.lat);
  }

  // The zoom at which the whole sheet -- all W columns and P lines -- fits the
  // frame, for the current window. A function of w/h, not a constant, because a
  // sheet is taller than it is wide and the frame need not be square.
  const comfortZoom = () => view.sheetZoom(size().w, size().h, atlas.lineRatio);

  // Frame a newly created sheet: ~80% of the viewport width, top edge snapped to
  // the top of the view. Pure camera move (snap, not ease), so the page is
  // immediately where the gesture put it.
  function frameSheetTop(i, j, block) {
    const mm = metricsFor(block);
    const corners = sheet.sheetCorners(i, j, mm);
    const topLon = (corners[0][0] + corners[1][0]) / 2;
    const topLat = corners[0][1];
    const { w, h } = size();
    const zoom = view.pageZoom(w, h, cam.curv);
    cam.camZoom = zoom;
    const rPx = view.BASE_FRACTION * Math.min(w, h) * zoom;
    view.snapAim(cam, topLon, view.topSnapLat(topLat, h, rPx));
    // Page-framed: typing keeps the top edge pinned here until the caret reaches
    // the viewport bottom (or top), instead of recentring the line on every key.
    // An explicit re-frame (C-b =, double-click, block switch) clears this.
    cam.pageFramed = true;
    dirty = true;
  }

  // Publish the live state so the integration suite (and any debugging) can read
  // it. Called on every input and every frame. Heavy, model-wide views (glyph
  // lists, doc, occupancy) are lazy getters: the app itself never pays for them
  // on a scroll frame, while a test or debugger reading gryceState still gets
  // the same fields.
  function publish() {
    const { w, h } = size();
    const mm = m();
    globalThis.gryceState = {
      get doc() { return serialize.toDoc(bufs); }, // exactly what save would write
      get text() { return bk().text; }, // the active block's text (the common case)
      get caret() { return bk().caret; },
      // Derived live from Neovim's mode and the line we are mirroring.
      mode: gryceMode(nvimMode), // "insert" | "normal" | "command"
      nvimMode, // the raw Neovim mode string ("n", "i", "v", ...)
      buftype: nvimBuftype, // "", "terminal", ... -- the active buffer's type
      cmdline: {
        // Neovim's own line (a bare ":" / "/" in normal mode), so a test can see
        // exactly what the bottom line shows and where its caret is.
        nvim: { open: nvimCmdline.open, type: nvimCmdline.type, line: nvimCmdline.line, pos: nvimCmdline.pos },
        // the file completions shown above the line (discovery made visible)
        completion: completion.matches.slice(),
      },
      clip: { shown: clip.shown, scale: clip.scale, text: clip.text, glyphs: clip.shown && clip.text ? polarClip.layout(clip.text, { scale: clip.scale, poleLon: cam.lon0 }).glyphs.length : 0 },
      // Each block's Neovim buffer id (G5), so a test can prove one buffer per
      // block and that a switch is a switch, not a rewrite. null before the
      // buffer is made; a runtime handle, never saved.
      get nvBufs() { return bufs.blocks.map((b) => b.nvBuf); },
      pending: keys.pending,
      hasNvim: !!nv,
      get active() { return bufs.active; },
      get blocks() {
        return bufs.blocks.map((k) => ({
          text: k.text,
          caret: k.caret,
          fontDeg: (text.FONT * 180) / Math.PI,
          origin: { ...k.origin },
          path: k.path,
          dirty: k.dirty,
          glyphs: text.glyphs(k.text, metricsFor(k), k.origin),
        }));
      },
      view: { ...cam },
      sheet: {
        cols: sheet.sheetShape().cols,
        lines: sheet.sheetShape().lines,
        // the sheets that currently hold text (the active block only when the
        // lattice is off), so a test can assert the page the text fills
        get occupied() { return [...(cam.sheets ? sheet.occupied(bufs.blocks, mm) : sheet.occupied([bk()], mm))]; },
      },
      // the glyph raster: which texel density the atlas was built at, so a test
      // can assert it re-rasterises when the camera magnifies the glyphs.
      atlas: { scale: atlas.scale, cellW: atlas.cellW, cellH: atlas.cellH, lineRatio: atlas.lineRatio },
      w,
      h,
      radiusPx: radius(),
      metrics: mm,
      get caretAt() { return activeCaretLonLat(bk(), mm); },
      get fieldAt() { return activeFieldAim(bk(), mm); },
      get glyphs() { const b = bk(); return text.glyphs(b.text, mm, b.origin, textOpts()); },
      get caretVisible() { const c = activeCaretLonLat(bk(), mm); return isVisible(c.lon, c.lat, cam.lon0, cam.lat0, cam.curv); },
      // the input log's identity and size, so a test can assert events were
      // recorded and name the session file a bug report should read.
      session: { ...globalThis.gryceSession, logged: inputLog.size() },
    };
  }

  function hud() {
    publish();
    drawCmdline();
    drawCompletion();
    const el = document.querySelector("#hud");
    if (el) {
      el.textContent =
        `${bk().text.length} chars · ${buffers.count(bufs)} block${buffers.count(bufs) > 1 ? "s" : ""}` +
        ` · ${formatAngle(cam.lat0, "lat")} ${formatAngle(cam.lon0, "lon")}` +
        ` · cam ${cam.camZoom.toFixed(2)}x · font ${((text.FONT * 180) / Math.PI).toFixed(2)}°/glyph · curv ${cam.curv.toFixed(2)} · ${cam.grid ? "grid" : "no grid"} ${cam.sheets ? "sheets" : "no sheets"}`;
    }
    measureBottomInset(); // the HUD's height is known once its text is set
  }

  // The command line's file argument, if it is a file command we can complete.
  // Returns { cmd, arg } or null. ":e", ":w", ":r", ":edit" ... all take a path;
  // the argument is everything after the first space.
  function fileCommandArg(line) {
    const m = /^([a-zA-Z]+)\s+(.*)$/.exec(line);
    if (!m) return null;
    const cmd = m[1].toLowerCase();
    if (!["e", "edit", "w", "write", "r", "read", "saveas", "sp", "split", "vsp", "vsplit", "tabedit", "tabe"].includes(cmd)) return null;
    return { cmd, arg: m[2] };
  }

  // Ask the bridge for the completions of the current line, and remember them.
  // Awaited inside applyNvimState, i.e. on the same ordered path as the state
  // read that produced the line -- no fire-and-forget UI update can land late.
  async function refreshCompletion() {
    if (!nv || !nv.complete || !nvimCmdline.open) {
      completion.matches = [];
      return;
    }
    const fa = fileCommandArg(nvimCmdline.line);
    if (!fa) {
      completion.matches = [];
      return;
    }
    const r = await nv.complete(fa.arg);
    if (!r || !r.ok) {
      completion.matches = [];
      return;
    }
    completion.matches = Array.isArray(r.matches) ? r.matches : [];
    completion.sel = Math.min(completion.sel, Math.max(0, completion.matches.length - 1));
    dirty = true;
    hud();
  }

  // Rename function placeholder: drawCmdline defined below.

  // Show or hide the command line, with its text and a block caret. It is DOM
  // text, not on the balloon -- a command line is chrome, and it wants to be
  // crisp and legible at any camera zoom, which the surface is not. Text is set
  // via textContent on child spans, never innerHTML, so a path with "<" is safe.
  //
  // Neovim owns the command line. What the bottom line shows, in priority order:
  //   1. the grid's message grid (G4): the cmdline Neovim is editing, a
  //      message it just printed, or an error -- with Neovim's own colours;
  //   2. the getCmdline() readback, as before (the fallback with no grid).
  // Neovim reports the cmdline as a distinct mode ("cmdline_normal" for ":",
  // "cmdline_insert" for a search), so the caret is drawn only then -- a message
  // leaves the cursor at 0,0 and would otherwise grow a stray block.
  function drawCmdline() {
    if (!cmdEl) return;
    const cmdlineOpen = String((grid && grid.mode) || "").startsWith("cmdline");
    // Keep typed trailing spaces on the command line: prompt + line length.
    const keepCols = nvimCmdline.open ? 1 + nvimCmdline.line.length : 0;
    const msg = grid ? messageLine(grid.message, { cmdlineOpen, keepCols }) : { lines: [], caret: null };
    const show = msg.lines.length > 0 || nvimCmdline.open;
    if (show) cmdEl.dataset.show = "";
    else delete cmdEl.dataset.show;
    if (!show) return;
    cmdEl.textContent = "";

    const append = (text, cls, colour) => {
      const span = document.createElement("span");
      if (cls) span.className = cls;
      if (colour) span.style.color = `rgba(${colour.map((c) => Math.round(c * 255)).join(",")})`;
      span.textContent = text;
      cmdEl.append(span);
      return span;
    };

    // The grid's message line: runs of Neovim's own coloured text, joined with
    // newlines for a multi-line message, with the caret IN the row Neovim put it.
    if (msg.lines.length > 0) {
      msg.lines.forEach((line, i) => {
        if (i) append("\n");
        const caretCol = msg.caret && msg.caret.line === i ? msg.caret.col : -1;
        // Walk the runs, splitting the one that holds the caret so a block sits
        // at the exact column (a caret before the char it would insert at). One
        // caret per line: if the split already drew it, do not draw a second.
        let col = 0;
        let drew = false;
        for (const run of line.runs) {
          if (caretCol < 0 || caretCol < col || caretCol > col + run.text.length) {
            append(run.text, null, run.colour);
          } else {
            const at = caretCol - col;
            append(run.text.slice(0, at), null, run.colour);
            append(run.text.charAt(at) || " ", "caret");
            append(run.text.slice(at + 1), null, run.colour);
            drew = true;
          }
          col += run.text.length;
        }
        if (caretCol >= 0 && !drew) append(" ", "caret"); // caret past the text
      });
      return;
    }

    // Neovim's line from the readback: prompt, text, and the caret drawn IN the
    // text at `pos` (1-based). A block caret sits before the character it would
    // insert at, so the text is split at pos-1. The trailing space keeps the
    // caret visible at end-of-line.
    const prompt = nvimCmdline.type === ":" ? ":" : nvimCmdline.type; // "/", "?", "=" ...
    const line = nvimCmdline.line;
    const at = Math.max(0, Math.min(line.length, nvimCmdline.pos - 1));
    append(prompt);
    append(line.slice(0, at));
    append(line.charAt(at) || " ", "caret");
    append(line.slice(at + 1));
  }

  // Draw the file-completion list above the command line: the matches Neovim
  // would show in its wildmenu. Shown only while a file command line is open and
  // there are matches; the first is highlighted (Neovim's Tab would take it).
  // A genuine tab-completion the user pressed Tab for is Neovim's own behaviour;
  // this is the LIST, which the embed otherwise loses.
  function drawCompletion() {
    if (!completeEl) return;
    const show = nvimCmdline.open && completion.matches.length > 0;
    if (show) completeEl.dataset.show = "";
    else delete completeEl.dataset.show;
    if (!show) return;
    completeEl.textContent = "";
    const max = 10; // show a bounded window; the rest are still reachable by typing
    for (let i = 0; i < completion.matches.length && i < max; i++) {
      const name = completion.matches[i];
      const span = document.createElement("span");
      span.className = i === completion.sel ? "sel" : "";
      span.textContent = (i === completion.sel ? "> " : "  ") + name + "\n";
      completeEl.append(span);
    }
    if (completion.matches.length > max) {
      const more = document.createElement("span");
      more.textContent = `  … ${completion.matches.length - max} more\n`;
      completeEl.append(more);
    }
  }

  // --- render --------------------------------------------------------------
  let carryKey = "";
  let blockBufs = []; // one vertex buffer per block
  let cellBuf = new Float32Array(0); // the active block drawn from the grid
  let cellBgBuf = new Float32Array(0); // its highlight backgrounds (a selection)
  let cellBufKey = "";

  // The colour a grid cell's glyph is drawn in, and the colour drawn behind it.
  // Bound to the current grid's defaults; a cell with no colour of its own takes
  // the surface's text colour, so plain text looks as it did before.
  function gridColourFns() {
    const defaults = (grid && grid.defaults) || {};
    return {
      fg: (cell) => textColour(cell, defaults, COLOR_TEXT),
      bg: (cell) => backgroundColour(cell, defaults),
    };
  }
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
    gl.drawArrays(gl.TRIANGLES, 0, buf.length / geometry.STRIDE);
  }

  // Test seam: how many frames the loop has drawn, and whether the last one
  // threw. A frame that throws stops requestAnimationFrame from rescheduling, so
  // the whole surface freezes while the published state still looks fine; the
  // integration suite asserts the count keeps climbing rather than trusting the
  // state alone.
  let frames = 0;
  globalThis.gryceFrames = () => frames;
  globalThis.gryceRenderError = () => globalThis.__gryceRenderError || null;
  globalThis.gryceFlushPendingCtrl = () => flushPendingCtrl();
  globalThis.gryceResync = () => resync();
  // Test seam: converge the camera ease deterministically (no rAF wait) and
  // publish a frame, so tests never hang on a throttled/occluded window.
  globalThis.gryceSettle = () => {
    let guard = 0;
    while (view.stepAim(cam, 0.05) && ++guard < 500) {}
    dirty = true;
    renderFrame();
    return cam.following;
  };
  // Draw one frame now, synchronously, and report what went wrong. The suite
  // uses this instead of waiting on requestAnimationFrame, which throttles when
  // the window is not presenting: a frame that throws is the failure that
  // matters, and it is visible without a live loop.
  globalThis.gryceRenderOnce = () => {
    try { renderFrame(); return null; } catch (e) { return String((e && e.stack) || e); }
  };
  function render() {
    if (globalThis.__GREEN_NO_LOOP__) { renderFrame(); return; }
    try { renderFrame(); } catch (e) { globalThis.__gryceRenderError = String(e && e.stack || e); throw e; }
  }
  function renderFrame() {
    frames++;
    const now = performance.now();
    const dt = (now - lastT) / 1000;
    lastT = now;
    view.stepAim(cam, dt); // ease the camera towards its aim (the block's field)
    rescaleAtlas(); // keep the glyph raster matched to the on-screen size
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
    gl.uniform1f(U.Curv, Math.max(cam.curv, 1e-4));
    gl.uniform2f(U.Res, w, h);

    const rPx = view.BASE_FRACTION * Math.min(w, h) * cam.camZoom;
    // One model key per frame: text + origin + active block. Reused by the
    // lattice occupancy cache, the block buffers and the grid cell cache.
    const active = bufs.active;
    const key = `${active}|` + bufs.blocks.map((b) => `${b.text}@${b.origin.lon},${b.origin.lat}`).join("\u0000");
    if (cam.grid) {
      gl.bufferData(gl.ARRAY_BUFFER, graticuleFor(rPx), gl.STATIC_DRAW);
      gl.uniform1f(U.Solid, 1);
      gl.uniform1f(U.Fade, 1);
      gl.uniform4fv(U.Color, COLOR_GRID);
      gl.drawArrays(gl.TRIANGLES, 0, gridBuf.length / geometry.STRIDE);
    }
    // The sheet grid (page lattice) is its own toggle: the empty slots, filled
    // sheets and borders, drawn under the text so nothing covers a glyph.
    if (cam.sheets) {
      latticeFor(rPx, key);
      if (latticeFill.length) draw(latticeFill, { colour: [1, 1, 1, 1], solid: 1, fade: 1 });
      if (latticeEmpty.length) draw(latticeEmpty, { colour: [1, 1, 1, 1], solid: 1, fade: 1 });
      if (latticeEdge.length) draw(latticeEdge, { colour: [1, 1, 1, 1], solid: 1, fade: 1 });
    }

    // rebuild the block buffers when any text or origin changed. The active
    // block is drawn from the grid, so only inactive blocks need text buffers.
    if (dirty || key !== carryKey) {
      blockBufs = bufs.blocks.map((b, i) => (
        i === active ? new Float32Array(0) : geometry.textBuffer(b.text, metricsFor(b), allCells, b.origin)
      ));
      carryKey = key;
      dirty = false;
    }
    // The active block is drawn ONLY from Neovim's grid (per-cell colour, and
    // the selection as highlight backgrounds). An inactive block is frozen text
    // (Neovim is not showing it), so it stays on the text path, dim. There is
    // no text fallback for the active block.

    // Draw one block. Split out so the pass can draw the active block LAST:
    // gryce paints back-to-front, so the block drawn last covers the ones before
    // it. Two blocks can share a sheet, and
    // the one you are editing must be the one you can read -- "the active sheet
    // renders on top".
    const paintBlock = (b, i, isActive) => {
      if (isActive) {
        if (!grid || !grid.cells.length) return;
        const ck = `${key}|${grid.t}|${b.origin.lon},${b.origin.lat}`;
        if (ck !== cellBufKey) {
          const { fg, bg } = gridColourFns();
          const origin = b.origin;
          cellBgBuf = geometry.gridBackgrounds(grid.cells, metricsFor(b), origin, bg, grid.defaults.bg);
          cellBuf = geometry.gridBuffer(grid.cells, metricsFor(b), allCells, origin, fg);
          cellBufKey = ck;
        }
        if (cellBgBuf.length) draw(cellBgBuf, { colour: [1, 1, 1, 1], solid: 1, fade: 1 });
        if (cellBuf.length) draw(cellBuf, { colour: [1, 1, 1, 1], solid: 0, fade: 1 });
        return;
      }
      draw(blockBufs[i], { colour: COLOR_TEXT_DIM, solid: 0, fade: 1 });
    };

    // The draw order: the inactive blocks first (dim, in array order), then the
    // active block LAST, so it lands on top of any block it overlaps. One list,
    // used here and published as a seam (gryceDrawOrder), so a test reads the
    // real order and cannot drift from what is drawn.
    const order = bufs.blocks.map((_, i) => i).filter((i) => i !== active);
    if (bufs.blocks[active]) order.push(active);
    for (const i of order) {
      if (i === active) {
        // the active block's own paper over the others, then its text on its paper
        if (cam.sheets && activePaperFill.length) draw(activePaperFill, { colour: [1, 1, 1, 1], solid: 1, fade: 1 });
        if (cam.sheets && activePaperEdge.length) draw(activePaperEdge, { colour: [1, 1, 1, 1], solid: 1, fade: 1 });
      }
      paintBlock(bufs.blocks[i], i, i === active);
    }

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
      const c = activeCaretLonLat();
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

  addEventListener("resize", () => { measureBottomInset(); dirty = true; });
  // Flush the input log when the page goes away, so the last keystrokes of a
  // session reach the file instead of dying in the pending buffer.
  addEventListener("pagehide", () => { if (logFlushTimer) { clearTimeout(logFlushTimer); flushInputLog(); } });

  // Attach the embedded Neovim and seed the active block's text into it. Until
  // this resolves gryce still draws its own text, so a slow start is not a blank
  // screen; once Neovim answers, it is the source of truth (plan §10).
  if (nv) {
    queue(async () => {
      // Each block owns a Neovim buffer (G5); make the active block's, seeded
      // with its text, then point Neovim at it. `open` is kept as the fallback
      // for a preload without the buffer API (a browser run has no bridge at all).
      const b0 = bk();
      if (nv.newBuffer) {
        const made = await nv.newBuffer(b0.text.split("\n"));
        if (made && made.ok) {
          b0.nvBuf = made.bufferId;
          const r = await nv.useBuffer(made.bufferId);
          if (r && r.ok) { await applyNvimState(r, { block: b0 }); dirty = true; hud(); }
          return;
        }
      }
      const r = await nv.open(b0.text.split("\n"));
      if (r && r.ok) { await applyNvimState(r, { block: b0 }); dirty = true; hud(); }
    });
  }
  // Attach the grid (Neovim as a UI) once, so the active block can be drawn from
  // Neovim's cells. Independent of the bridge: if it fails, the text path stays
  // and the app is exactly as it was before grid mode.
  if (ngrid) {
    queue(async () => {
      const r = await ngrid.attach();
      if (r && r.ok) await fetchGrid(bk().text);
    });
  }

  // Test seam: restore the whole view to its opening state -- the camera origin
  // and zoom (view.reset). There is one font size now, so there is no per-block
  // ratio to reset as the retired ctrl+shift+r also did. The keymap has no user
  // chord for a full reset ("C-b =" is the comfort zoom, keymap-proposal §3),
  // and the camera is pointer-primary, so the integration suite needs a
  // deterministic way back to the baseline between tests. Tests share one page,
  // so without this, camera rotation and panned zoom leak across cases.
  globalThis.gryceReset = () => {
    if (pendingCtrl) { clearTimeout(pendingCtrl.timer); pendingCtrl = null; }
    Object.assign(cam, view.reset());
    // Tests share one page; a loaded document may have left a block on a
    // non-lattice origin, which would make later sheet/click tests depend on
    // order. Restore every block to the default sheet corner with the camera.
    for (const b of bufs.blocks) b.origin = { lon: text.ORIGIN.lon, lat: text.ORIGIN.lat };
    frameSheetTop(0, 0, bk());
    dirty = true;
    hud();
  };

  measureBottomInset();
  // The default view frames the home sheet at ~80% of the viewport width with
  // its top edge at the top, same as a newly created or double-clicked sheet.
  frameSheetTop(0, 0, bk());
  if (!globalThis.__GREEN_NO_LOOP__) requestAnimationFrame(render);
  else render(); // one frame, for deterministic tests
  hud();
  return { get state() { return globalThis.gryceState; } };
}

// --- gl plumbing ----------------------------------------------------------
async function shaders() {
  const [v, f] = await Promise.all([fetchText("gryce.vert"), fetchText("gryce.frag")]);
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
  gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, vertSrc, "gryce.vert"));
  gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, fragSrc, "gryce.frag"));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`link: ${gl.getProgramInfoLog(program)}`);
  return program;
}
