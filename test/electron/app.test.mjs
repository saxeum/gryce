/* Integration tests: drive the real Electron app over CDP and assert on its
 * live state and the pixels it draws.
 *
 *   node test/electron/runner.mjs     (launches the app, then runs this file)
 *
 * The app publishes globalThis.gryceState each frame, so the tests read the
 * same numbers the renderer used, not a re-derived guess -- and Neovim's ":"
 * file commands go to the real filesystem, so the file tests read and write
 * real files on disk.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { launch } from "./cdp.mjs";
import { readFileSync, existsSync } from "node:fs";
// the camera limits are pure data, so the test can assert against the ceiling
// the app actually clamps to rather than a magic number that drifts from it
import { LIMITS } from "../../src/renderer/view.js";
import { FIELD_COLUMNS } from "../../src/renderer/text.js";
import { sheetLines } from "../../src/renderer/sheet.js";
import { screenToLonLat } from "../../src/renderer/surface.js";

let b;
// the app publishes gryceState synchronously on every input, so a plain read is
// current. A frame is drawn deterministically through the app's own test seam
// (gryceRenderOnce), so no test waits on requestAnimationFrame, which throttles
// when the window is occluded or not presenting.
const frame = async () => {
  await b.eval("gryceRenderOnce && gryceRenderOnce()");
};
const state = () => b.eval("gryceState");
// Converge the camera ease synchronously via the app's seam instead of polling
// frames: one call settles the camera and publishes the resulting frame.
async function settle() {
  await b.eval("gryceSettle()");
}

before(async () => {
  // The runner has already launched the app (with the ":" file root pointed at
  // a scratch dir) and opened its debug port; we only attach to it.
  b = await launch({ port: Number(process.env.GRYCE_CDP_PORT || 9333) });
  await b.ready(); // gryceState and the keydown listener are both live
  await frame();
});
after(async () => await b?.close());

const near = (a, b, eps) => Math.abs(a - b) < eps;
const deg = (r) => (r * 180) / Math.PI;

// A sheet is FIELD_COLUMNS wide at the one surface font size. Assert against the
// imported constants, not re-declared copies that drift.
const fontRad = (block) => (block.fontDeg * Math.PI) / 180;
const fieldFillsShortSide = (s, block) =>
  near(FIELD_COLUMNS * fontRad(block) * s.radiusPx, Math.min(s.w, s.h), 1e-6);
const SHEET_LINES = sheetLines();
const sheetFitsFrame = (s, block) => {
  const f = fontRad(block) * s.radiusPx;
  const ratio = s.metrics.lineH / s.metrics.advance;
  const sheetW = FIELD_COLUMNS * f;
  const sheetH = sheetLines(ratio, FIELD_COLUMNS) * f * ratio;
  return sheetW <= s.w + 2 && sheetH <= s.h + 2;
};

// Empty the buffer and restore the whole view (camera, font) to its opening
// state. Tests share one page, so each must start from a known editor state.
async function reset() {
  // The editing keys are modal and the mode persists for the page's life, so
  // first make sure we are in insert mode. Escape out of command mode first --
  // there "i" would be typed into the ":" line, not a mode switch.
  if ((await state()).mode === "command") {
    await b.key("Escape");
    await frame();
  }
  if ((await state()).mode !== "insert") {
    await b.key("i"); // normal mode: i returns to insert
    await frame();
  }
  // Collapse to a single block. Clear each block through Neovim itself -- normal
  // mode `gg` then `dG` wipes every line in one go. (Driving ArrowRight/Backspace
  // does NOT work: insert-mode Right stops at end-of-line, since Neovim's default
  // whichwrap is "b,s" with no `l`, so a multiline buffer is never reached, let
  // alone cleared.) Then Escape back to insert for the next round.
  await clearActiveBlock();
  for (let guard = 0; guard < 50; guard++) {
    const s = await state();
    if (s.blocks.length <= 1) break;
    await b.key("Escape"); // insert -> normal
    await b.gryce("d"); // prefix: discard the now-empty block
    await b.key("i"); // back to insert for the next round
    await clearActiveBlock();
  }
  // the surviving block: empty it, then restore the whole view -- camera origin
  // and zoom -- to its opening state. There is one font size now, so there are no
  // per-block ratios to reset. "C-b =" is only the comfort zoom (it leaves the
  // camera rotation alone), so the full reset the old ctrl+shift+r did is a test
  // seam now (keymap-proposal §3).
  await clearActiveBlock();
  await b.eval("gryceReset()");
  await frame();
}

// Empty the active block's buffer through Neovim (normal-mode `gg`, `dG`), then
// return to insert so the next test can type straight away.
async function clearActiveBlock() {
  if ((await state()).mode !== "insert") await b.key("i");
  await b.key("Escape"); // to normal
  await b.key("g");
  await b.key("g"); // start of buffer
  await b.key("d");
  await b.key("G"); // delete through the last line
  await b.key("i"); // back to insert
  await frame();
}

// A screen point on an unoccupied lattice sheet, using the app's own inverse
// projection (the default framing has the home sheet filling most of the view).
async function emptySheetPoint() {
  const pt = await b.eval(`(() => {
    for (let y = 40; y < innerHeight - 90; y += 20) {
      for (let x = 20; x < innerWidth - 20; x += 20) {
        const sh = gryceSheetAt(x, y);
        if (!sh) continue;
        if (!gryceState.sheet.occupied.includes(sh.i + "," + sh.j)) return { x, y, i: sh.i, j: sh.j };
      }
    }
    return null;
  })()`);
  assert.ok(pt, "an empty sheet is on screen");
  return pt;
}

async function newBlockOnEmptySheet() {
  const pt = await emptySheetPoint();
  await b.click(Math.round(pt.x), Math.round(pt.y), { ctrl: true });
  // Commit the deferred ctrl+click deterministically (it normally waits out the
  // double-click window) and let the queued focus job finish.
  await b.eval("gryceFlushPendingCtrl()");
  await b.eval("Promise.resolve(gryceIdle)");
  await frame();
  return pt;
}

// Open a file from GRYCE_ROOT through Neovim's own ":" line. The key round-trip
// already awaits the state read; resync once if the read landed before the file
// text did (never needed in practice, but removes any wall-clock assumption).
async function openFile(name, marker) {
  await b.key("Escape");
  await b.key(":");
  await b.type(`e ${name}`);
  await b.key("Enter");
  if (!(await state()).blocks[0].text.includes(marker)) {
    await b.eval("gryceResync()");
  }
  assert.ok((await state()).blocks[0].text.includes(marker), `${name} did not load`);
}

test("the app boots and publishes state", async () => {
  const s = await state();
  assert.ok(s, "gryceState exists");
  assert.equal(typeof s.w, "number");
  assert.ok(s.metrics.advance > 0);
});

test("typing inserts characters and advances the caret", async () => {
  await reset();
  await b.type("hello");
  const s = await state();
  assert.equal(s.text, "hello");
  assert.equal(s.caret, 5);
  assert.equal(s.glyphs.length, 5);
});

async function gridRows() {
  const r = await b.eval("gryceGrid.read()");
  return (r.cells || []).map((row) => (row || []).map((c) => (c && c.ch != null ? c.ch : " ")).join("").replace(/\s+$/, ""));
}

test("a new buffer shows ~ filler rows and keeps them while typing", async () => {
  await reset();
  let rows = await gridRows();
  assert.ok(rows.length >= 80, `the grid is a page tall (${rows.length} rows)`);
  assert.equal(rows[1].trim(), "~", "filler row below the empty buffer line");
  await b.type("hello");
  rows = await gridRows();
  assert.equal(rows[0].trim(), "hello", "typed text on line 1");
  assert.equal(rows[1].trim(), "~", "filler ~ stays below text");
});

test(":set number shows line numbers and :set nonumber hides them", async () => {
  await reset();
  await b.type("hello");
  await b.key("Escape");
  await b.key(":");
  await b.type("set number");
  await b.key("Enter");
  let rows = await gridRows();
  assert.match(rows[0], /^\s*1 hello/, "line number shown");
  await b.key(":");
  await b.type("set nonumber");
  await b.key("Enter");
  rows = await gridRows();
  assert.equal(rows[0].trim(), "hello", "line number hidden again");
});

test("Enter starts a new line: latitude drops, longitude returns to the margin", async () => {
  await reset();
  await b.type("ab");
  await b.key("Enter");
  await b.type("cd");
  const s = await state();
  assert.equal(s.text, "ab\ncd");
  const [a, c] = [s.glyphs[0], s.glyphs[2]];
  assert.ok(near(c.lon, a.lon, 1e-6), "line 2 starts at the margin");
  assert.ok(near(a.lat - c.lat, s.metrics.lineH, 1e-6), "dropped by one line height");
});

test("the bare wheel scrolls the canvas: down moves the south up", async () => {
  await reset();
  await b.type("abc");
  await settle(); // let the caret follow stop, so lat0 is still to begin with
  const before = await state();
  await b.wheel(+300); // scroll down: turns the balloon, not the camera
  const after = await state();
  assert.ok(after.view.lat0 < before.view.lat0, "scrolling down lowers the latitude we look at");
  assert.equal(after.view.camZoom, before.view.camZoom, "the wheel does not zoom");
  await b.wheel(-300);
  assert.ok(near((await state()).view.lat0, before.view.lat0, 1e-9), "and scrolling up comes back");
});

test("ctrl+wheel zooms the camera; the font is the one fixed size", async () => {
  await reset();
  await b.type("abc");
  const before = await state();
  await b.wheel(-300, { ctrl: true });
  const after = await state();
  assert.ok(after.view.camZoom > before.view.camZoom, "camera zoomed in");
  assert.equal(after.blocks[after.active].fontDeg, before.blocks[before.active].fontDeg, "font untouched");
  assert.ok(after.radiusPx > before.radiusPx, "the sheet grew on screen");
});

test("ctrl+wheel zooms about the pointer, not the view centre", async () => {
  await reset();
  await b.type("anchor");
  await settle();
  const s0 = await state();
  const css = await b.eval("({ w: innerWidth, h: innerHeight })");
  const cx = css.w * 0.3, cy = css.h * 0.7; // well off-centre
  const dpr = await b.eval("devicePixelRatio");
  const world = screenToLonLat(cx * dpr, cy * dpr, s0.w, s0.h, s0.radiusPx, s0.view.lon0, s0.view.lat0, s0.view.curv);
  assert.ok(world, "the pointer is over the sheet");
  await b.wheel(-300, { ctrl: true, x: cx, y: cy });
  await frame();
  const after = await state();
  assert.ok(after.view.camZoom > s0.view.camZoom, "zoomed in");
  const at = await projectPoint(world.lon, world.lat);
  assert.ok(Math.abs(at.x - cx) < 1 && Math.abs(at.y - cy) < 1,
    `the point under the pointer stayed put (${at.x.toFixed(1)},${at.y.toFixed(1)} vs ${cx.toFixed(1)},${cy.toFixed(1)})`);
});

test("C-b +/- zoom the camera: the one way to change text size", async () => {
  await reset();
  await b.type("a");
  await newBlockOnEmptySheet(); // a second block
  await b.type("b");
  const before = await state();
  await b.gryce("+");
  const after = await state();
  // one font size: the keyboard twin of ctrl+wheel zooms the camera, it does not
  // touch any block's font
  assert.ok(after.view.camZoom > before.view.camZoom, "C-b + zooms in");
  assert.equal(after.blocks[1].fontDeg, before.blocks[1].fontDeg, "no block font changed");
  assert.equal(after.blocks[0].fontDeg, before.blocks[0].fontDeg);
  // C-b - zooms back out. The step is damped (view.zoomDamp), so it is not
  // exactly reversible at the same zoom -- but it returns to (just about) where
  // it started, and to within a notch.
  await b.gryce("-");
  const back = await state();
  assert.ok(back.view.camZoom < after.view.camZoom, "C-b - zooms out");
  assert.ok(near(back.view.camZoom, before.view.camZoom, before.view.camZoom * 0.05),
    `C-b + then - returns to about the same zoom (${back.view.camZoom} vs ${before.view.camZoom})`);
});

test("ctrl+arrows rotate the balloon; plain arrows move the caret", async () => {
  await reset();
  await b.type("abcd");
  await settle(); // the caret follow must finish, or the baseline is still moving
  const s0 = await state();
  await b.gryce("ArrowRight");
  const s1 = await state();
  assert.ok(near(s1.view.lon0 - s0.view.lon0, LIMITS.rotStep, 1e-9), "rotated");
  assert.equal(s1.caret, s0.caret, "caret did not move");
  await b.key("ArrowLeft");
  const s2 = await state();
  assert.equal(s2.caret, s0.caret - 1, "caret moved");
  // A plain arrow must not *rotate* the view by a step. It does move the caret,
  // which re-aims the camera, so lon0 may ease a hair; what must not happen is a
  // fresh rotStep, so assert the change is far smaller than one.
  const step = LIMITS.rotStep;
  assert.ok(Math.abs(s2.view.lon0 - s1.view.lon0) < step / 2, "no rotation step from a plain arrow");
});

test("panning the sheet far in longitude carries the text out of the window", async () => {
  await reset();
  await b.type("HELLO");
  assert.ok((await state()).caretVisible, "visible to start");
  // the sheet has no far side to turn to; pan east until the caret is past the
  // limb, where the surface turns away and the fragment shader discards it
  for (let i = 0; i < 60; i++) await b.gryce("ArrowRight"); // well past the limb
  const s = await state();
  assert.ok(!s.caretVisible, "the caret is off-screen after panning away");
});

test("beyond the limb the sheet is not drawn: no text pixels after panning away", async () => {
  await reset();
  await b.type("HELLO");
  const front = await brightPixels();
  assert.ok(front > 0, "text is drawn when the sheet faces us");
  for (let i = 0; i < 60; i++) await b.gryce("ArrowRight");
  const back = await brightPixels();
  assert.equal(back, 0, "nothing bright is drawn once the text is past the limb");
});

test("clicking on the surface moves the caret there", async () => {
  await reset();
  await b.type("abcdefgh");
  const s0 = await state();
  // click near where the 2nd glyph is: project its lon/lat to the screen
  const target = s0.glyphs[2];
  const { x, y } = await b.eval(`(() => {
    const s = gryceState, v = s.view, k = v.curv, d = ${target.lon} - v.lon0;
    const px = Math.sin(k*d)/k;
    const py = ${target.lat} - v.lat0;
    return { x: (s.w/2 + px*s.radiusPx)/devicePixelRatio, y: (s.h/2 - py*s.radiusPx)/devicePixelRatio };
  })()`);
  await b.click(Math.round(x), Math.round(y));
  const s1 = await state();
  assert.ok(s1.caret > 0 && s1.caret < 8, `caret snapped near the click (got ${s1.caret})`);
});

test("C-b = is the comfort zoom: the sheet across the frame", async () => {
  await reset();
  await b.type("wow");
  // a manual zoom and rotation, so "=" has something to undo
  await b.gryce("ArrowRight");
  await b.wheel(-300, { ctrl: true });
  const moved = await state();
  const font = moved.blocks[moved.active].fontDeg;
  await b.gryce("=");
  await frame();
  const s = await state();
  // "=" sets the zoom so the block's whole sheet fits the frame (the same
  // comfort zoom a double click or a block switch gives). One font size, so this
  // is just the comfort zoom.
  assert.ok(sheetFitsFrame(s, s.blocks[s.active]), "the whole sheet fits the frame");
  assert.equal(s.blocks[s.active].fontDeg, font, "the font is untouched (it is not a reset)");
});

/* The key helper. It pops up when the prefix is armed, and STAYS on C-b ? until
 * the next key. Chrome (DOM), so a test can read its text and visibility. */
test("C-b ? shows the key helper and the next key dismisses it", async () => {
  await reset();
  await b.gryce("?"); // the help command, reached through the prefix
  await frame();
  const shown = await b.eval(`(() => {
    const el = document.querySelector("#cheat");
    return { hidden: el.hidden, text: el.textContent };
  })()`);
  assert.equal(shown.hidden, false, "the helper is up");
  assert.match(shown.text, /comfort zoom/, "and lists the prefix commands");
  assert.match(shown.text, /\bs \/ o\b/, "including save / open");
  assert.match(shown.text, /pointer/, "and the pointer map");
  // the next key dismisses it
  await b.key("x");
  await frame();
  assert.equal(await b.eval("document.querySelector('#cheat').hidden"), true, "a key dismisses it");
});

test("arming the prefix shows the helper without pressing anything else", async () => {
  await reset();
  assert.equal(await b.eval("document.querySelector('#cheat').hidden"), true, "hidden to start");
  await b.key("b", { ctrl: true }); // arm the prefix
  await frame();
  assert.equal(await b.eval("document.querySelector('#cheat').hidden"), false, "shown on arm");
  await b.key("g"); // run a prefix command (toggle grid)
  await frame();
  assert.equal(await b.eval("document.querySelector('#cheat').hidden"), true, "hidden once the command lands");
});

test("a bare r types an r after the prefix refactor", async () => {
  await reset();
  await b.key("r");
  assert.equal((await state()).text, "r", "plain r is just a letter");
});

/* A frame must not throw. requestAnimationFrame throttles when the window is
 * not presenting (the suite notes this), so waiting on live frames is flaky;
 * gryceRenderOnce draws one frame synchronously and reports any error. A throw
 * in a frame stops the loop rescheduling, so this is the guard that would have
 * caught a lattice bug that killed every frame -- the earlier version of this
 * test used a live-frame count and was defeated by rAF throttling. */
test("a frame renders without throwing", async () => {
  await reset();
  await b.type("hello");
  await b.eval("gryceRenderOnce && gryceRenderOnce()");
  assert.equal(await b.eval("gryceRenderOnce()"), null, "the frame draws cleanly");
  // through the sheet toggles too
  await b.gryce("v");
  assert.equal(await b.eval("gryceRenderOnce()"), null, "clean with sheets off");
  await b.gryce("v");
  await b.gryce("g");
  assert.equal(await b.eval("gryceRenderOnce()"), null, "clean with the graticule off");
  // and at a zoom that puts many sheets on screen
  for (let i = 0; i < 20; i++) await b.gryce("-");
  await b.eval("gryceRenderOnce()");
  assert.equal(await b.eval("gryceRenderOnce()"), null, "clean zoomed far out");
});

test("the page lattice reports the sheet the text fills", async () => {
  await reset();
  await b.type("hello");
  const s = await state();
  assert.equal(s.sheet.cols, 100, "a sheet is 100 columns");
  assert.equal(s.sheet.lines, 94, "and 94 lines (A4 portrait)");
  assert.deepEqual(s.sheet.occupied, ["0,0"], "a short text fills just the first sheet");
});

test("typing past the sheet's width wraps onto the next row (no sheet to the right)", async () => {
  await reset();
  await b.type("x".repeat(130));
  const s = await state();
  assert.deepEqual(s.sheet.occupied, ["0,0"], "the text stays on its sheet");
  assert.equal(s.blocks[0].text.length, 130, "all text kept");
  assert.ok(near(s.glyphs[FIELD_COLUMNS].lon, s.glyphs[0].lon, 1e-9), "char 101 wraps to column 0");
  assert.ok(near(s.glyphs[0].lat - s.glyphs[FIELD_COLUMNS].lat, s.metrics.lineH, 1e-9), "one visual row down");
});

test("C-b v toggles the sheet grid", async () => {
  await reset();
  await b.type("mine");
  let s = await state();
  assert.ok(s.view.sheets, "sheets are shown by default");
  assert.deepEqual(s.sheet.occupied, ["0,0"], "the active block's sheet");

  await b.gryce("v");
  await frame();
  s = await state();
  assert.equal(s.view.sheets, false, "C-b v turns the sheet grid off");
  // the occupied set now reflects only the active block, so it is a subset
  assert.ok(s.sheet.occupied.every((id) => id === "0,0"), "only the active sheet's paper remains");

  await b.gryce("v");
  await frame();
  assert.equal((await state()).view.sheets, true, "and C-b v turns it back on");
});

test("C-b g and C-b v toggle the graticule and sheet grid independently", async () => {
  await reset();
  let s = await state();
  assert.equal(s.view.grid, true, "graticule on by default");
  assert.equal(s.view.sheets, true, "sheet grid on by default");
  await b.gryce("g");
  await frame();
  assert.equal(await b.eval("gryceRenderOnce()"), null, "renders with the graticule off");
  s = await state();
  assert.equal(s.view.grid, false, "C-b g turns the graticule off");
  assert.equal(s.view.sheets, true, "leaving the sheet grid on");
  await b.gryce("v");
  await frame();
  assert.equal(await b.eval("gryceRenderOnce()"), null, "renders with both off");
  s = await state();
  assert.equal(s.view.sheets, false, "C-b v turns the sheet grid off");
  assert.equal(s.view.grid, false, "graticule stays off");
  await b.gryce("g");
  await frame();
  assert.equal(await b.eval("gryceRenderOnce()"), null, "renders with only the sheet grid off");
  s = await state();
  assert.equal(s.view.grid, true, "C-b g turns the graticule back on");
  assert.equal(s.view.sheets, false, "sheet grid stays off");
  await b.gryce("v");
  await frame();
  s = await state();
  assert.equal(s.view.sheets, true, "C-b v turns the sheet grid back on");
});

test("the view holds the block's field: typing does not drag the text sideways", async () => {
  await reset();
  await settle();
  const before = await state();
  await b.type("abcdefghijklmnopqrstuvwxyz0123456789");
  await settle();
  const after = await state();
  // the camera sits on the middle of the assumed 80-column field (column 40),
  // so it is pinned to the block's origin and does not move as the caret does
  assert.equal(after.view.lon0, before.view.lon0, "the longitude did not move while typing");
  assert.ok(near(after.view.lon0, after.fieldAt.lon, 1e-9), "and it is the field centre");
  const halfWidth = (FIELD_COLUMNS / 2) * fontRad(after.blocks[0]);
  assert.ok(near(after.fieldAt.lon, after.blocks[0].origin.lon + halfWidth, 1e-12), "column 40 of the field");
  assert.ok(after.caret > 30, "the caret really did run on");
});

test("the view eases to a new line rather than snapping", async () => {
  await reset();
  await b.gryce("="); // comfort zoom: an explicit re-frame (leaves page-framed mode)
  await settle();
  await b.type("first");
  await settle();
  await b.key("Enter"); // the caret drops a line; the field's latitude follows
  const mid = await state(); // captured right after the key, mid-ease
  assert.ok(mid.view.following, "still easing just after the key");
  assert.ok(Math.abs(mid.view.lat0 - mid.view.aimLat) > 1e-4, "not there yet");
  await settle();
  const settled = await state();
  assert.ok(!settled.view.following, "settled");
  assert.ok(Math.abs(settled.view.lat0 - settled.view.aimLat) < 1e-4, "landed on the aim");
  assert.ok(near(settled.view.lat0, settled.fieldAt.lat, 1e-9), "which is the new line");
});

test("a manual rotation releases the follow (the camera does not fight the hand)", async () => {
  await reset();
  await b.type("some text here");
  await settle();
  await b.gryce("ArrowRight"); // turn the balloon by hand
  await frame();
  const turned = await state();
  assert.equal(turned.view.following, false, "follow released");
  await frame();
  const later = await state();
  assert.equal(later.view.lon0, turned.view.lon0, "view stayed where the hand put it");
});

/* The drag-then-type bug: a manual drag moved the view, but the very next
 * keystroke re-aimed it back onto the field, because the keystroke path
 * (forward -> done(true)) re-settled the camera. It is a real freeze of the
 * user's hand, and it is silent -- the view just slides back. */
test("typing does not drag the view back after a manual pan", async () => {
  await reset();
  await b.type("some text here");
  await settle();
  // drag the balloon well off the field (drag() takes CSS px, the window is
  // 700x700; gryceState.w is device px, so do not use it here)
  const side = await b.eval("innerWidth");
  await b.drag(side / 2, side / 2, side / 2 + 120, side / 2 + 40);
  await frame();
  const dragged = await state();
  assert.equal(dragged.view.following, false, "the drag released the follow");
  assert.equal(dragged.view.manual, true, "and marked the camera manual");
  // now type: the view must NOT move
  for (const ch of "abc") await b.key(ch);
  await frame();
  const typed = await state();
  assert.ok(near(typed.view.lon0, dragged.view.lon0, 1e-9), "lon0 held through typing");
  assert.ok(near(typed.view.lat0, dragged.view.lat0, 1e-9), "lat0 held too");
  assert.equal(typed.view.manual, true, "still the hand's camera");
});

test("a double click hands the camera back after a manual pan", async () => {
  await reset();
  await b.type("abcdefghij");
  await settle();
  const side = await b.eval("innerWidth");
  await b.drag(side / 2, side / 2, side / 2 + 140, side / 2 + 30);
  await frame();
  assert.equal((await state()).view.manual, true, "manual after the drag");
  // double click a point on the field: frames the clicked sheet
  const before = await state();
  const at = await projectPoint(before.fieldAt.lon, before.fieldAt.lat);
  await b.dblclick(Math.round(at.x), Math.round(at.y));
  await settle();
  const after = await state();
  assert.equal(after.view.manual, false, "the double click took the camera back");
  assert.ok(near(after.view.lon0, after.fieldAt.lon, 1e-4), "and framed the field");
});

test("rapid key repeats coalesce instead of building a backlog", async () => {
  await reset();
  assert.ok(SANDBOX, "the runner provided a sandbox dir");
  const fs = await import("node:fs");
  fs.writeFileSync(`${SANDBOX}/repeat.txt`, Array.from({ length: 60 }, () => "abcdefgh").join("\n"));
  await openFile("repeat.txt", "abcdefgh");
  // Fire 20 j keydowns back to back, the way key repeat does, without waiting
  // for each round-trip (which would be the b.key helper's pacing).
  await b.eval(`(() => {
    for (let i = 0; i < 20; i++) window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    return true;
  })()`);
  await b.eval("Promise.resolve(gryceIdle)");
  const s = await state();
  // each line is "abcdefgh" (8) + newline (1): 20 lines down from (0,0) is 180
  assert.equal(s.caret, 180, `20 j presses moved exactly 20 lines (caret ${s.caret})`);
});

test("scrolling to the bottom of the buffer keeps the last sheet above the HUD", async () => {
  await reset();
  assert.ok(SANDBOX, "the runner provided a sandbox dir");
  const fs = await import("node:fs");
  // 94 lines fills exactly one 100x94 sheet, so its bottom border is at line 94
  fs.writeFileSync(`${SANDBOX}/fullpage.txt`, Array.from({ length: SHEET_LINES }, (_, i) => `line ${i + 1}`).join("\n"));
  await openFile("fullpage.txt", "line 94");
  await b.key("G"); // last line of the buffer
  await frame();
  const s = await state();
  const bottomLat = s.blocks[0].origin.lat - SHEET_LINES * s.metrics.lineH;
  const bottomY = await b.eval(`globalThis.gryceScreenPoint(${s.blocks[0].origin.lon}, ${bottomLat}).y`);
  const hudTop = await b.eval("document.querySelector('#hud').getBoundingClientRect().top");
  assert.ok(bottomY <= hudTop + 1, `sheet bottom (${bottomY.toFixed(1)}) sits above the HUD (${hudTop.toFixed(1)})`);
});

test("j/k keeps the caret in view after a manual canvas scroll", async () => {
  await reset();
  assert.ok(SANDBOX, "the runner provided a sandbox dir");
  const fs = await import("node:fs");
  fs.writeFileSync(`${SANDBOX}/scroll-lines.txt`, Array.from({ length: 160 }, (_, i) => `line ${i} of the big file`).join("\n"));
  await openFile("scroll-lines.txt", "line 0");
  // scroll the canvas by hand: the camera is manual now, caret still inside
  await b.wheel(+300);
  await frame();
  const scrolled = await state();
  assert.equal(scrolled.view.manual, true, "the wheel took the camera by hand");
  // move down with j until the caret would leave the viewport: the view must follow
  for (let i = 0; i < 120; i++) await b.key("j");
  const down = await state();
  const yDown = down.h / 2 - (down.caretAt.lat - down.view.lat0) * down.radiusPx;
  assert.ok(yDown >= 0 && yDown <= down.h, `caret stays in view moving down (y=${yDown.toFixed(1)})`);
  assert.notEqual(down.view.lat0, scrolled.view.lat0, "the camera followed the caret");
  // move back up with k: the view follows up again, never losing the caret
  for (let i = 0; i < 120; i++) await b.key("k");
  const up = await state();
  const yUp = up.h / 2 - (up.caretAt.lat - up.view.lat0) * up.radiusPx;
  assert.ok(yUp >= 0 && yUp <= up.h, `caret stays in view moving up (y=${yUp.toFixed(1)})`);
  assert.notEqual(up.view.lat0, down.view.lat0, "the camera followed back up");
});

test("a tab does not leave the caret left of the insertion point", async () => {
  // A tab is ONE code unit in the buffer but up to `tabstop` (8) CELLS on
  // Neovim's grid, and gryce draws the active block from the grid. An
  // indented C file is the shape that exposed it: the caret was drawn 7 cells
  // left of the real insertion point after one tab, and every keystroke after
  // the tab inherited the offset.
  await reset();
  assert.ok(SANDBOX, "the runner provided a sandbox dir");
  const fs = await import("node:fs");
  fs.writeFileSync(`${SANDBOX}/tabbed.c`, 'int main() {\n\tprintf("hi");\n}\n');
  await openFile("tabbed.c", 'printf("hi")');
  await b.key("Escape");
  await b.key("j"); // the indented line
  for (let i = 0; i < 10; i++) await b.key("l");
  await frame();
  const moved = await state();
  const drawnCol = (moved.caretAt.lon - moved.blocks[moved.active].origin.lon) / moved.metrics.advance;
  // Ten `l`s from the line start: the tab covers columns 0-7, so the tenth
  // character of the line is in grid column 17. A code-unit caret index would
  // put it at 10.
  assert.equal(Math.round(drawnCol), 17, `the caret is drawn in Neovim's column (${drawnCol})`);
  assert.equal(moved.gridCursor.col, 17, "and that is where Neovim's cursor is");
  assert.equal(moved.caretAt.lat, moved.fieldAt.lat, "the camera aims at the drawn caret");

  // the reported gesture: Tab in insert mode, then type. The caret must stay on
  // the insertion point, not fall back to one cell per tab.
  await b.key("i");
  await b.key("Tab");
  await b.type("XY");
  await frame();
  const typed = await state();
  const col = (typed.caretAt.lon - typed.blocks[typed.active].origin.lon) / typed.metrics.advance;
  assert.ok(typed.blocks[typed.active].text.includes("\tXY"), "a literal tab is in the buffer");
  assert.equal(Math.round(col), typed.gridCursor.col, `the caret is with the cursor (${col} vs ${typed.gridCursor.col})`);
  assert.ok(col > 17, "and it moved past the tab, not back onto it");
});

// The text path -- an INACTIVE block, and the click mapping -- counts a tab as
// up to `tabstop` cells too (text.js charCells). Before this it was one cell: a
// tab in a block's text drew as "?" (the atlas has no tab cell) and every glyph
// after it sat a cell short of where the sheet puts it, so a click past a tab
// landed on the wrong character.
test("a tab in the text path takes its cells, and a click past it lands right", async () => {
  await reset();
  assert.ok(SANDBOX, "the runner provided a sandbox dir");
  const fs = await import("node:fs");
  // a name of its own: the caret test above leaves tabbed.c MODIFIED, and `:e`
  // on a modified buffer of the same name is E37 ("No write since last
  // change"), which leaves the file unloaded (and, separately, wedges the next
  // block switch -- filed as its own bug, not something this test should trip).
  fs.writeFileSync(`${SANDBOX}/tab-text.c`, 'int main() {\n\tprintf("hi");\n}\n');
  await openFile("tab-text.c", 'printf("hi"');
  await b.key("Escape");
  const s0 = await state();
  // the published glyphs are the text path (no grid cells involved): the tab is
  // not a glyph, and the 'p' after it sits at the tab stop (cell 8)
  const glyphs = s0.blocks[s0.active].glyphs;
  assert.ok(glyphs.every((g) => g.ch !== "\t"), "a tab is never a glyph (it used to draw as ?)");
  const afterTab = glyphs.find((g) => g.ch === "p");
  const cell = (afterTab.lon - s0.blocks[s0.active].origin.lon) / s0.metrics.advance;
  assert.equal(Math.round(cell), 8, `the character after a tab starts at the tab stop (${cell})`);

  // a click on cell 10 of the indented line ('i' of printf: code unit 3, the tab
  // covering cells 0-7) must put the caret on that character, not seven cells left
  await b.gryce("="); // comfort zoom: the whole sheet in frame, so cell 10 is on screen
  await settle();
  const framed = await state();
  const origin = framed.blocks[framed.active].origin;
  const target = { lon: origin.lon + 10 * framed.metrics.advance, lat: origin.lat - framed.metrics.lineH };
  const pt = await projectPoint(target.lon, target.lat);
  assert.ok(pt.x > 0 && pt.x < framed.w && pt.y > 0 && pt.y < framed.h, "the target cell is on screen");
  await b.click(Math.round(pt.x), Math.round(pt.y));
  await frame();
  const clicked = await state();
  // line 1 starts at index 13; 'i' is code unit 3 of that line
  assert.equal(clicked.blocks[clicked.active].caret, 16, `the caret is on the 'i' (${clicked.blocks[clicked.active].caret})`);
  assert.equal(clicked.blocks[clicked.active].text[16], "i", "and that is the character there");
});

test("clicking places the caret and the view stays on the block's field", async () => {
  await reset();
  await b.type("abcdefghijklmnopqrstuvwxyz0123456789");
  await settle();
  const start = await state();
  // click on the first glyph: it is on screen because the view sits on the
  // field centre (column 40), which puts the buffer's start to the left
  const g = start.glyphs[0];
  const pt = await projectPoint(g.lon, g.lat);
  assert.ok(pt.x > 0 && pt.x < start.w, "the target glyph is on screen");
  await b.click(Math.round(pt.x), Math.round(pt.y));
  const clicked = await state();
  assert.ok(clicked.caret < 3, `caret snapped to the start (got ${clicked.caret})`);
  await settle();
  const settled = await state();
  // the caret moved, but the view did not chase it: it is still on the field
  assert.ok(near(settled.view.lon0, settled.fieldAt.lon, 1e-9), "still on the field centre");
  assert.equal(settled.view.lon0, start.view.lon0, "and it never moved for the click");
});

test("ctrl+click on an empty sheet starts a block anchored to the sheet corner", async () => {
  await reset();
  await b.type("first");
  assert.equal((await state()).blocks.length, 1);

  // ctrl+click on a sheet with no text: a new block begins there, anchored to
  // that sheet's (0,0) corner -- not to the raw point under the pointer.
  const spot = await emptySheetPoint();
  await b.click(spot.x, spot.y, { ctrl: true });
  await b.eval("gryceFlushPendingCtrl()");
  await b.eval("Promise.resolve(gryceIdle)");
  await frame();
  const after = await state();
  assert.equal(after.blocks.length, 2, "a second block exists");
  assert.equal(after.active, 1, "and it is the active one");
  assert.equal(after.blocks[1].text, "", "starting empty");
  assert.equal(after.blocks[1].caret, 0, "caret at its (0,0)");
  assert.equal(after.sheet.occupied.length, 2, "the new sheet's paper exists before typing");
  const framed = await sheetFrame(1);
  assert.ok(Math.abs(framed.width - 0.8 * framed.vw) < 2, `new sheet is ~80% of viewport width (${framed.width.toFixed(1)} vs ${(0.8 * framed.vw).toFixed(1)})`);
  assert.ok(Math.abs(framed.top) < 2, `top edge snapped to the viewport top (${framed.top.toFixed(1)})`);
  // the anchor is a lattice corner: origin sits on the sheet grid, and every
  // block shares the one font size
  assert.ok(Math.abs(after.blocks[1].fontDeg - 0.5) < 1e-9, "the one font, 0.5 deg/glyph");

  await b.type("second");
  const typed = await state();
  assert.equal(typed.blocks[0].text, "first", "the first block is untouched");
  assert.equal(typed.blocks[1].text, "second", "typing went into the new block");
});

test("ctrl+click on a sheet with text activates it, caret at that sheet's (0,0)", async () => {
  await reset();
  await b.type("first");
  // move the caret off (0,0) so activating the sheet has something to prove
  await b.key("End");
  await frame();
  assert.ok((await state()).blocks[0].caret > 0, "the caret moved off the start");
  // ctrl+click on the block's own (home) sheet: it activates, caret to (0,0).
  // Find a point the APP confirms is on sheet (0,0) (a prior test may have left
  // the camera rotated), by scanning the block's own glyphs.
  await settle();
  const spot = await aPointOnSheet(0, 0);
  assert.ok(spot, "a point on the home sheet is on screen");
  await b.click(spot.x, spot.y, { ctrl: true });
  const s = await state();
  assert.equal(s.active, 0, "the home sheet's block is active");
  assert.equal(s.blocks[0].caret, 0, "and the caret is back at the sheet's (0,0)");
});

test("every new block is anchored to a sheet corner, not the click point", async () => {
  await reset();
  await b.type("first");
  await settle();
  const before = await state();
  const home = before.blocks[0].origin;
  const font = before.blocks[0].fontDeg * Math.PI / 180; // one font, radians/glyph
  const u = FIELD_COLUMNS * font; // one sheet's width in u
  const v = SHEET_LINES * font * 1.5; // one sheet's height in v
  // a point at the centre of sheet (1,0), one sheet right of home
  const target = { lon: home.lon + u + u / 2, lat: home.lat - v / 2 };
  const at = await zoomUntilVisible(target.lon, target.lat);
  const css = await b.eval("({ w: innerWidth, h: innerHeight })");
  assert.ok(at.x > 0 && at.x < css.w && at.y > 0 && at.y < css.h, "sheet (1,0) is on screen");
  // the point really is on sheet (1,0), per the app's own inverse
  assert.deepEqual(await b.eval(`globalThis.gryceSheetAt(${Math.round(at.x)}, ${Math.round(at.y)})`), { i: 1, j: 0 });
  await b.click(Math.round(at.x), Math.round(at.y), { ctrl: true });
  await b.eval("gryceFlushPendingCtrl()");
  await b.eval("Promise.resolve(gryceIdle)");
  await frame();
  const made = (await state()).blocks[1];
  assert.ok(made, "a block was created on the empty sheet");
  // the origin is exactly the sheet corner -- a whole pitch from home, not the
  // raw click point
  assert.ok(Math.abs(made.origin.lon - (home.lon + u)) < 1e-9, `anchored to the corner in lon (${made.origin.lon})`);
  assert.ok(Math.abs(made.origin.lat - home.lat) < 1e-9, `anchored to the corner in lat (${made.origin.lat})`);
});

test("ctrl+click on a lower extension sheet focuses the block and carets where text enters", async () => {
  await reset();
  assert.ok(SANDBOX, "the runner provided a sandbox dir");
  const fs = await import("node:fs");
  // 120 short lines: the block runs past one 85-line page into sheet (0,1)
  fs.writeFileSync(`${SANDBOX}/long.txt`, Array.from({ length: 120 }, (_, i) => `line ${i}`).join("\n"));
  await openFile("long.txt", "line 0");
  await settle();
  const before = await state();
  assert.ok(before.sheet.occupied.includes("0,1"), "text reached the sheet below (0,1)");
  const home = before.blocks[0].origin;
  const font = before.blocks[0].fontDeg * Math.PI / 180;
  const u = FIELD_COLUMNS * font;
  const sheetH = SHEET_LINES * before.metrics.lineH;
  const target = { lon: home.lon + u / 2, lat: home.lat - sheetH * 1.5 }; // centre of sheet (0,1)
  const at = await zoomUntilVisible(target.lon, target.lat);
  await b.click(Math.round(at.x), Math.round(at.y), { ctrl: true });
  const s = await state();
  assert.equal(s.blocks.length, 1, "still one block (the text spilled, no new block)");
  assert.equal(s.active, 0, "the spilling block is active");
  assert.ok(s.blocks[0].caret >= SHEET_LINES * 6, `caret at the entry line, not (0,0) (got ${s.blocks[0].caret})`);
});

test("a plain click selects the nearest block to edit", async () => {
  await reset();
  await b.type("left");
  await settle();
  const first = (await state()).blocks[0];
  await newBlockOnEmptySheet(); // a second block, active
  await b.type("right");
  await settle();
  assert.equal((await state()).active, 1);
  // zoom out until both blocks are in shot: the view frames the active block's
  // own field at the comfort zoom, and the first block sits outside it
  for (let i = 0; i < 8; i++) await b.wheel(300, { ctrl: true });
  const before = await state();
  // click back on the first block's text; it should become active again
  const onFirst = await projectPoint(first.origin.lon + 0.4 * fontRad(first), first.origin.lat - 0.4 * before.metrics.lineH);
  assert.ok(onFirst.x > 0 && onFirst.x < before.w, "the first block is on screen now");
  await b.click(Math.round(onFirst.x), Math.round(onFirst.y));
  const back = await state();
  assert.equal(back.active, 0, "the near block is now the one being edited");
  // and typing goes there, leaving the other alone
  await b.type("!");
  const typed = await state();
  assert.ok(typed.blocks[0].text.includes("!"), "typed in the first block");
  assert.equal(typed.blocks[0].text.replace("!", ""), "left", "first block's text kept");
  assert.equal(typed.blocks[1].text, "right", "second untouched");
});

test("double-click frames the clicked sheet at 80% width, top-aligned, caret at click", async () => {
  await reset();
  await b.type("label");
  await settle();
  // Zoom out, so framing is a real change and the target glyph is well inside
  // the frame to click on -- but not so far that the glyph pitch goes sub-pixel.
  for (let i = 0; i < 3; i++) await b.wheel(300, { ctrl: true });
  await frame();
  const before = await state();
  assert.ok(!fieldFillsShortSide(before, before.blocks[0]), "zoomed out, away from the framing");
  // double click the third caret slot (3 glyph widths in), not halfway between
  // two slots, so the nearest-caret snap is unambiguous
  const home = before.blocks[0].origin;
  const at = await projectPoint(home.lon + 3 * fontRad(before.blocks[0]), home.lat - 0.5 * before.metrics.lineH);
  assert.ok(at.x > 0 && at.x < before.w && at.y >= 0 && at.y < before.h, "the target glyph is on screen");
  await b.dblclick(Math.round(at.x), Math.round(at.y));
  await settle();
  const after = await state();
  assert.ok(near(after.caret, 3, 0.9), `caret landed on the click (got ${after.caret})`);
  const framed = await sheetFrame(0);
  assert.ok(Math.abs(framed.width - 0.8 * framed.vw) < 2, `clicked sheet is ~80% of viewport width (${framed.width.toFixed(1)} vs ${(0.8 * framed.vw).toFixed(1)})`);
  assert.ok(Math.abs(framed.top) < 2, `clicked sheet top snapped to viewport top (${framed.top.toFixed(1)})`);
  assert.ok(near(after.view.lon0, after.fieldAt.lon, 1e-9), "centred on the sheet's field");
  assert.equal(after.view.following, false, "snapped, nothing still moving");
  assert.equal(after.view.pageFramed, true, "page-framed for typing");
});

test("ctrl+double-click with one active sheet frames it + a blank neighbour, two sheets wide", async () => {
  await reset();
  const s0 = await state();
  const home = s0.blocks[0].origin;
  const f = fontRad(s0.blocks[0]);
  const u = FIELD_COLUMNS * f;
  const pt = await projectPoint(home.lon + 0.7 * u, home.lat - 5 * s0.metrics.lineH);
  await b.dblclick(Math.round(pt.x), Math.round(pt.y), { ctrl: true });
  await frame();
  const left = await projectPoint(home.lon, home.lat);
  const right = await projectPoint(home.lon + 2 * u, home.lat);
  const css = await b.eval("({ w: innerWidth, h: innerHeight })");
  assert.ok(Math.abs((right.x - left.x) - css.w) < 3, `two sheets span 100% viewport width (${(right.x - left.x).toFixed(1)} vs ${css.w})`);
  assert.ok(Math.abs(left.y) < 2, `top of clicked sheet at viewport top (${left.y.toFixed(1)})`);
  assert.ok(Math.abs(right.y) < 2, "blank neighbour shares the same top row");
  assert.ok(Math.abs((left.x + right.x) / 2 - css.w / 2) < 3, "pair centred in the viewport");
});

test("ctrl+double-click pairs the clicked sheet with the nearest other active sheet", async () => {
  await reset();
  await b.type("left");
  await newBlockOnEmptySheet(); // creates a second active sheet on an empty cell
  await b.type("other");
  const s = await state();
  assert.equal(s.blocks.length, 2);
  // find the two active sheets and ctrl+double-click the home one
  const home = s.blocks[0].origin;
  const f = fontRad(s.blocks[0]);
  const u = FIELD_COLUMNS * f;
  const homeSheet = await b.eval(`(() => { const p = globalThis.gryceScreenPoint(${home.lon}, ${home.lat}); return globalThis.gryceSheetAt(p.x, p.y); })()`);
  const otherSheet = await b.eval(`(() => { const o = gryceState.blocks[1].origin; const p = globalThis.gryceScreenPoint(o.lon, o.lat); return globalThis.gryceSheetAt(p.x, p.y); })()`);
  assert.equal(otherSheet.j, homeSheet.j, "the second sheet is on the same row");
  // after creating the second sheet the camera moved; frame the clicked home sheet
  // on screen with a ctrl+double-click via its active area
  const sNow = await state();
  const target = await zoomUntilVisible(home.lon + 0.6 * u, home.lat - 30 * sNow.metrics.lineH);
  const cssNow = await b.eval("({ w: innerWidth, h: innerHeight })");
  assert.ok(target.x > 20 && target.x < cssNow.w - 20 && target.y > 20 && target.y < cssNow.h - 20, "the home sheet is on screen");
  await b.dblclick(Math.round(target.x), Math.round(target.y), { ctrl: true });
  await frame();
  const di = Math.abs(otherSheet.i - homeSheet.i);
  const lo = Math.min(homeSheet.i, otherSheet.i);
  const leftLon = home.lon + (lo - homeSheet.i) * u;
  const rightLon = leftLon + (di + 1) * u;
  const left = await projectPoint(leftLon, home.lat);
  const right = await projectPoint(rightLon, home.lat);
  const css = await b.eval("({ w: innerWidth, h: innerHeight })");
  assert.ok(Math.abs((right.x - left.x) - css.w) < 4, `pair spans the viewport (${(right.x - left.x).toFixed(1)} vs ${css.w})`);
  assert.ok(Math.abs(left.y) < 2, "top of clicked sheet at viewport top");
});

test("ctrl+double-click on a black cell is a noop", async () => {
  await reset();
  const before = await state();
  const pt = await emptySheetPoint();
  await b.dblclick(Math.round(pt.x), Math.round(pt.y), { ctrl: true });
  // The noop cancels the deferred creation; flush is a no-op too.
  await b.eval("gryceFlushPendingCtrl()");
  const after = await state();
  assert.equal(after.blocks.length, 1, "no block/sheet was created");
  assert.equal(after.active, before.active, "active block unchanged");
  assert.equal(after.view.lon0, before.view.lon0, "view longitude unchanged");
  assert.equal(after.view.lat0, before.view.lat0, "view latitude unchanged");
  assert.equal(after.view.camZoom, before.view.camZoom, "zoom unchanged");
});

test("double click does not zoom out to fit a long block", async () => {
  await reset();
  // A block longer than the 80-column field, so "fit the whole text" and the
  // sheet framing are genuinely different zooms.
  await b.type("short ".repeat(30).trim());
  await settle();
  const start = await state();
  // Zoom in on a point inside the sheet, so the anchored zoom keeps it in view.
  const target = { lon: start.fieldAt.lon, lat: start.fieldAt.lat - 10 * start.metrics.lineH };
  const zoomAt = await projectPoint(target.lon, target.lat);
  for (let i = 0; i < 5; i++) await b.wheel(-300, { ctrl: true, x: zoomAt.x, y: zoomAt.y });
  await settle();
  const before = await state();
  assert.ok(!fieldFillsShortSide(before, before.blocks[0]), "zoomed in, past the comfort zoom");

  // Double-click a point that is on the block's sheet.
  const at = await projectPoint(before.fieldAt.lon, before.fieldAt.lat - 10 * before.metrics.lineH);
  assert.ok(at.x > 0 && at.x < before.w && at.y > 0 && at.y < before.h, "the target is on screen");
  await b.dblclick(Math.round(at.x), Math.round(at.y));
  await settle();

  const after = await state();
  const b0 = after.blocks[after.active];
  const framed = await sheetFrame(after.active);
  assert.ok(Math.abs(framed.width - 0.8 * framed.vw) < 2, "frames the sheet at ~80% viewport width");
  assert.ok(Math.abs(framed.top) < 2, "top edge snapped to the viewport top");
  // and it did NOT fall to fit the whole block: the zoom that would fit every
  // glyph on screen is well below the sheet framing zoom.
  assert.ok(after.glyphs.length > FIELD_COLUMNS, "the block is longer than the field");
  const radiusPerZoom = after.radiusPx / after.view.camZoom;
  const fitAllZoom = Math.min(after.w, after.h) / (after.glyphs.length * fontRad(b0) * radiusPerZoom);
  assert.ok(after.view.camZoom > fitAllZoom * 1.2, `did not zoom out to fit the block (${after.view.camZoom.toFixed(2)} vs fit ${fitAllZoom.toFixed(2)})`);
  assert.ok(near(after.view.lon0, after.fieldAt.lon, 1e-9), "centred on the sheet's field");
});

test("double-click on an empty area of a sheet frames that sheet", async () => {
  await reset();
  await b.type("a");
  await newBlockOnEmptySheet(); // a second sheet with block 1
  if ((await state()).mode !== "insert") await b.key("i");
  await b.type("bb");
  const s = await state();
  const blk = s.blocks[1];
  const f = fontRad(blk);
  // a point in the middle of block 1's sheet, far from its two glyphs
  const target = { lon: blk.origin.lon + 40 * f, lat: blk.origin.lat - 30 * s.metrics.lineH };
  const pt = await projectPoint(target.lon, target.lat);
  await b.dblclick(Math.round(pt.x), Math.round(pt.y)); // bare: empty sheet area
  await frame();
  assert.equal((await state()).active, 1, "the clicked sheet's block is active");
  const framed = await sheetFrame(1);
  assert.ok(Math.abs(framed.width - 0.8 * framed.vw) < 2, `clicked sheet is ~80% of viewport width (${framed.width.toFixed(1)})`);
  assert.ok(Math.abs(framed.top) < 2, `clicked sheet top snapped to viewport top (${framed.top.toFixed(1)})`);
});

test("Tab lands on the next block, settled on a whole sheet", async () => {
  await reset();
  await b.type("one");
  await newBlockOnEmptySheet(); // a second block on an empty sheet
  await b.type("two");
  await settle();
  assert.equal((await state()).active, 1);
  await b.gryce("n");
  await settle();
  const first = await state();
  assert.equal(first.active, 0, "Tab cycled to the other block");
  assert.ok(sheetFitsFrame(first, first.blocks[0]), "settled on a whole sheet");
  assert.ok(near(first.view.lon0, first.fieldAt.lon, 1e-9), "on its field centre");
  await b.gryce("n");
  await settle();
  const second = await state();
  assert.equal(second.active, 1, "and back again");
  assert.ok(sheetFitsFrame(second, second.blocks[1]), "its sheet too");
  assert.ok(near(second.view.lon0, second.fieldAt.lon, 1e-9), "on its field centre");
});

test("the zoom step is finer once the camera is zoomed in", async () => {
  await reset();
  await b.type("abc");
  await settle();
  const atReadingZoom = await state();
  // a wheel notch at the comfort zoom
  await b.wheel(-100, { ctrl: true });
  const fracAtReading = (await state()).view.camZoom / atReadingZoom.view.camZoom;
  await b.wheel(+100, { ctrl: true }); // undo
  // Zoom in, then measure a notch again. The COUNT matters: the camera clamps at
  // LIMITS.camMax (view.js), and a handful of notches of -300 reach it -- after
  // that the camera is pinned, so a "notch" is a no-op and frac is exactly 1.
  // The test used 25 notches, which saturate on every run; that made the final
  // assertion (frac > 1) impossible. Six notches land well below the ceiling, so
  // the measurement is of the zoom curve rather than of the clamp.
  for (let i = 0; i < 6; i++) await b.wheel(-300, { ctrl: true });
  const zoomed = await state();
  assert.ok(zoomed.view.camZoom > atReadingZoom.view.camZoom, "we are zoomed in");
  assert.ok(zoomed.view.camZoom < LIMITS.camMax, `still below the clamp, so a notch can move (${zoomed.view.camZoom.toFixed(2)} < ${LIMITS.camMax})`);
  await b.wheel(-100, { ctrl: true });
  const fracZoomed = (await state()).view.camZoom / zoomed.view.camZoom;
  assert.ok(fracZoomed < fracAtReading, `finer when zoomed in (${fracZoomed.toFixed(4)} < ${fracAtReading.toFixed(4)})`);
  assert.ok(fracZoomed > 1, `but a notch still moves the zoom (${fracZoomed.toFixed(4)})`);
});

test("the glyph atlas re-rasterises as you zoom, so text is not magnified", async () => {
  // The complaint this fixes: zooming in on small text left it aliased, because
  // the atlas was rasterised once at startup and only the camera uniform changed.
  // Now the atlas is rebuilt when the on-screen glyph size drifts far enough from
  // the rasterised one, so a cell stays ~1:1 with the drawn glyph.
  await reset();
  await b.type("Wg");
  await settle();
  const atRest = await state();
  // at the reading zoom the atlas is near scale 1, and the cell tracks the glyph
  assert.ok(near(atRest.atlas.scale, 1, 0.45), `built for the on-screen size at rest (scale ${atRest.atlas.scale})`);
  const cellFor = (s) => s.atlas.cellW; // cell width in texels
  const advanceDev = (s) => fontRad(s.blocks[0]) * s.radiusPx; // on-screen advance, device px
  assert.ok(Math.abs(cellFor(atRest) - advanceDev(atRest)) / advanceDev(atRest) < 0.5, "cell ~ the drawn glyph at rest");
  // zoom in hard: the atlas must grow with the glyph, not stay fixed
  for (let i = 0; i < 15; i++) await b.wheel(-300, { ctrl: true });
  await frame();
  const zoomed = await state();
  assert.ok(zoomed.view.camZoom > atRest.view.camZoom * 3, "we are zoomed in a long way");
  assert.ok(zoomed.atlas.scale > atRest.atlas.scale * 2, `the atlas scaled up (${zoomed.atlas.scale.toFixed(2)} > ${atRest.atlas.scale})`);
  // and the texel density still tracks the drawn size, so no big magnification
  const ratio = cellFor(zoomed) / advanceDev(zoomed);
  assert.ok(ratio > 0.5 && ratio < 2, `cell stays near the drawn glyph (ratio ${ratio.toFixed(2)})`);
  // zomming back out returns the atlas towards 1:1, so it is not a one-way ratchet
  for (let i = 0; i < 30; i++) await b.wheel(+300, { ctrl: true });
  await frame();
  const back = await state();
  assert.ok(back.atlas.scale < zoomed.atlas.scale, `shrinks back down (${back.atlas.scale.toFixed(2)})`);
});

test("the active block is bright; the inactive block is still drawn", async () => {
  await reset();
  await b.type("AAAAAAAAAA");
  // zoom out a few notches so the neighbouring sheet is in view too
  for (let i = 0; i < 4; i++) await b.wheel(300, { ctrl: true });
  await frame();
  const one = await brightPixels(60); // includes dim inactive text
  await newBlockOnEmptySheet();
  await b.type("BBBBBBBBBBBBBBBBBBBB");
  for (let i = 0; i < 4; i++) await b.wheel(300, { ctrl: true });
  await frame();
  const two = await brightPixels(60);
  assert.ok(two > one, `more ink on the balloon with a second block (${two} > ${one})`);
  assert.equal((await state()).blocks.length, 2, "two blocks exist");
});

// project a {lon, lat} to screen px using the app's live view
// A point on the balloon that projects to a chosen *screen* offset from the view
// centre, in fractions of the frame. Tests that click "away from the origin"
// must use this rather than a fixed lon/lat offset: the visible hemisphere is
// pi/2 radians centre-to-limb at any zoom, so a fixed offset in radians lands
// further off-screen the more the camera is zoomed in.
async function projectFraction(fx, fy) {
  return b.eval(`(() => {
    const s = gryceState, v = s.view;
    return { x: (s.w / 2 + (${fx}) * s.w) / devicePixelRatio, y: (s.h / 2 + (${fy}) * s.h) / devicePixelRatio };
  })()`);
}

// Zoom out one step at a time until `lon/lat` is comfortably on screen, then wait
// for the camera to stop easing (its projection must be stable across frames), so
// a click aimed with the result lands where we measured. Returns the screen point.
async function zoomUntilVisible(lon, lat) {
  // projectPoint returns CSS pixels; gryceState.w/h are DEVICE pixels. Compare in
  // CSS, or an "on screen" test passes for a point the window does not show.
  const css = await b.eval("({ w: innerWidth, h: innerHeight })");
  let at = await projectPoint(lon, lat);
  const on = (p) => p.x > 40 && p.x < css.w - 40 && p.y > 40 && p.y < css.h - 40;
  for (let i = 0; i < 16 && !on(at); i++) {
    await b.wheel(300, { ctrl: true });
    await frame();
    at = await projectPoint(lon, lat);
  }
  // let the ease settle: the same world point must project to the same pixel
  for (let i = 0; i < 200; i++) {
    const p2 = await projectPoint(lon, lat);
    if (Math.abs(p2.x - at.x) < 0.5 && Math.abs(p2.y - at.y) < 0.5) break;
    at = p2;
    await frame();
  }
  return at;
}

// A screen point the app itself places on sheet (i, j), or null. Scans the
// active block's glyphs, so it works even if a prior test left the camera
// rotated (which reset() deliberately does not restore).
async function aPointOnSheet(i, j) {
  const s = await state();
  const css = await b.eval("({ w: innerWidth, h: innerHeight })");
  const cands = (s.glyphs || []).slice(0, 200);
  for (const g of cands) {
    const p = await projectPoint(g.lon, g.lat);
    if (!(p.x > 20 && p.x < css.w - 20 && p.y >= 0 && p.y < css.h - 20)) continue;
    const sheet = await b.eval(`globalThis.gryceSheetAt(${Math.round(p.x)}, ${Math.round(p.y)})`);
    if (sheet.i === i && sheet.j === j) return { x: Math.round(p.x), y: Math.round(p.y) };
  }
  return null;
}


async function projectPoint(lon, lat) {
  // the app's OWN forward projection, so a click aimed here lands where the app
  // will read it back (re-deriving the maths here drifts and mis-aims)
  return b.eval(`globalThis.gryceScreenPoint(${lon}, ${lat})`);
}

// A sheet's top edge as projected on screen: left/right/top in CSS px, and the
// viewport size in CSS px.
async function sheetFrame(blockIndex) {
  const s = await state();
  const blk = s.blocks[blockIndex];
  const f = fontRad(blk);
  const tl = await projectPoint(blk.origin.lon, blk.origin.lat);
  const tr = await projectPoint(blk.origin.lon + FIELD_COLUMNS * f, blk.origin.lat);
  const css = await b.eval("({ w: innerWidth, h: innerHeight })");
  return { left: tl.x, right: tr.x, top: tl.y, width: tr.x - tl.x, vw: css.w, vh: css.h };
}

test("Escape is Neovim's; the prefix takes back an empty block", async () => {
  await reset();
  await b.type("keep");
  await newBlockOnEmptySheet();
  assert.equal((await state()).blocks.length, 2, "a second, empty block");
  await b.key("Escape"); // insert -> normal (Neovim's own mode change)
  await frame();
  assert.equal((await state()).mode, "normal", "Escape leaves insert mode");
  // a second Escape is still Neovim's (nothing to leave); gryce's take-back is
  // C-b d (keymap-proposal §3)
  await b.key("Escape");
  await frame();
  assert.equal((await state()).blocks.length, 2, "a second Escape does not touch blocks");
  await b.gryce("d");
  await frame();
  const after = await state();
  assert.equal(after.blocks.length, 1, "the empty block is gone");
  assert.equal(after.active, 0, "back on the first block");
  assert.equal(after.blocks[0].text, "keep", "and its text is untouched");
});

// --- helix-style modal editing -------------------------------------------

test("normal mode: h/l move by a character, and w jumps by a word", async () => {
  await reset();
  await b.type("hello world");
  await b.key("Escape"); // insert -> normal
  assert.equal((await state()).mode, "normal");
  const end = (await state()).caret;
  await b.key("w"); // back to a word start
  await b.key("b");
  assert.ok((await state()).caret <= end, "b does not run past the end");
  await b.key("0");
  assert.equal((await state()).caret, 0, "0 is line start");
  await b.key("l").then(async () => {
    assert.equal((await state()).caret, 1, "l moves right one");
  });
});

test("normal mode: G to the last line, gg to the first (column kept)", async () => {
  await reset();
  await b.type("one\ntwo\nthree");
  await b.key("Escape");
  await b.key("G");
  const s = await state();
  // Stock Neovim: G puts the cursor on the last LINE, and its normal-mode
  // cursor clamps to the last glyph (never one past the end), so the caret
  // lands on "three"'s final 'e', index text.length - 1.
  assert.equal(s.caret, s.text.length - 1, "G is the last glyph, Neovim-clamped");
  await b.key("g");
  await b.key("g");
  // gg goes to the FIRST line but keeps the column (Neovim's default
  // startofline=false), clamped to the shorter line: from col 4 on "three",
  // line "one" clamps to col 2 -> caret 2. This is stock Neovim, not a gryce
  // keymap; "0gg" is what reaches column 0.
  const afterGG = await state();
  assert.equal(afterGG.caret, 2, "gg keeps the column, clamped to the line");
  await b.key("0");
  assert.equal((await state()).caret, 0, "0 is the line start");
});

test("normal mode: i returns to insert, and typing goes in", async () => {
  await reset();
  await b.type("ab");
  await b.key("Escape");
  await b.key("0"); // to the start
  await b.key("i"); // insert before the first char
  assert.equal((await state()).mode, "insert");
  await b.type("X");
  assert.equal((await state()).text, "Xab");
});

test("normal mode: o opens a new line below and inserts", async () => {
  await reset();
  await b.type("top");
  await b.key("Escape");
  await b.key("o");
  assert.equal((await state()).mode, "insert");
  await b.type("below");
  assert.equal((await state()).text, "top\nbelow");
});

test("normal mode: x deletes the character under the caret", async () => {
  await reset();
  await b.type("abc");
  await b.key("Escape");
  await b.key("0");
  await b.key("x");
  assert.equal((await state()).text, "bc");
});

// --- clipboard is Neovim's ------------------------------------------------

test("ctrl+c/x/v reach Neovim: nothing is intercepted by gryce", async () => {
  await reset();
  await b.type("12");
  await b.key("Escape");
  // <C-x> decrements the number under the cursor -- a stock Neovim behaviour,
  // and proof the chord reached the engine rather than a gryce clipboard.
  await b.key("0");
  await b.key("x", { ctrl: true });
  assert.equal((await state()).text, "11", "<C-x> decremented through Neovim");
  // <C-c> leaves insert mode (Neovim's interrupt), not a copy.
  await b.key("i");
  assert.equal((await state()).mode, "insert");
  await b.key("c", { ctrl: true });
  assert.equal((await state()).mode, "normal", "<C-c> left insert mode, as Neovim does");
  // <C-v> starts blockwise-visual mode -- Neovim's, not a paste.
  await b.key("v", { ctrl: true });
  const m = await state();
  assert.ok(m.nvimMode === "\x16" || m.nvimMode.startsWith("\x16"), `<C-v> is blockwise-visual (${JSON.stringify(m.nvimMode)})`);
  const log = await b.eval("gryceInputLog()");
  assert.match(log, /key.*route=nvim/, "the chords are logged as Neovim's");
  assert.ok(!/route=gryce:(copy|cut|paste)/.test(log), "no gryce clipboard route remains");
});

test("a paste event goes in at the caret through Neovim (multiline, mode-aware)", async () => {
  await reset();
  await b.type("XY");
  await b.key("Escape");
  await b.key("0");
  await b.key("l"); // caret between X and Y
  await b.key("i"); // insert mode: nvim_paste inserts at the caret
  await b.paste("MM");
  assert.equal((await state()).text, "XMMY", "pasted between X and Y");
  // multiline text: Neovim's bracketed paste splits the lines itself
  await b.key("Escape");
  await b.key("g");
  await b.key("g");
  await b.key("d");
  await b.key("d"); // clear the line
  await b.key("i");
  await b.paste("one\r\ntwo");
  const lines = (await state()).text.split("\n");
  assert.deepEqual(lines, ["one", "two"], "CRLF paste became two lines via nvim_paste");
});

// --- save / load ----------------------------------------------------------

test("the published doc is the whole document, ready to save", async () => {
  await reset();
  await b.type("save me");
  await newBlockOnEmptySheet();
  await b.type("second");
  const doc = (await state()).doc;
  assert.equal(doc.gryce, 1, "versioned");
  assert.equal(doc.blocks.length, 2);
  assert.equal(doc.blocks[0].text, "save me");
  assert.equal(doc.blocks[1].text, "second");
  assert.ok(!("ratio" in doc.blocks[0]), "no per-block font: one size for the surface");
  assert.ok(typeof doc.blocks[0].origin.lon === "number", "and its anchor");
});

test("ctrl+s writes the document to a file, with a visible toast", async () => {
  await reset();
  await b.eval(`(() => {
    window.__dl = null;
    const orig = document.createElement.bind(document);
    document.createElement = (tag) => {
      const el = orig(tag);
      if (tag === "a") el.click = () => { window.__dl = el.download; };
      return el;
    };
  })()`);
  await b.type("saved via chord");
  await b.gryce("s");
  assert.equal(await b.eval("window.__dl"), "gryce.json", "the chord downloads the document");
  assert.equal(await b.eval("document.querySelector('#toast').textContent"), "saved", "and says so");
  assert.ok(await b.eval("document.querySelector('#toast').hasAttribute('data-show')"), "the toast is shown");
});

test("loading a document replaces the block set", async () => {
  await reset();
  const doc = {
    gryce: 1,
    active: 1,
    blocks: [
      // an old file's per-block ratios are ignored: one font size for the surface
      { text: "loaded one", caret: 2, ratio: 0.06, origin: { lon: -0.5, lat: 0.2 } },
      { text: "loaded two", caret: 0, ratio: 0.045, origin: { lon: 0.3, lat: -0.1 } },
    ],
  };
  // exercise the real load path the picker uses
  await b.eval(`(async () => {
    const f = new File([${JSON.stringify(JSON.stringify(doc))}], "gryce.json", { type: "application/json" });
    const dt = new DataTransfer(); dt.items.add(f);
    const input = document.querySelector("#pick");
    input.files = dt.files;
    input.dispatchEvent(new Event("change"));
  })()`);
  await b.eval("gryceLoadPending");
  await b.eval("Promise.resolve(gryceIdle)");
  await frame();
  const s = await state();
  assert.equal(s.blocks.length, 2, "the loaded blocks replaced what was there");
  assert.equal(s.blocks[0].text, "loaded one");
  assert.equal(s.blocks[1].text, "loaded two");
  assert.equal(s.active, 1);
  assert.equal(s.blocks[0].fontDeg, 0.5, "the old per-block font is ignored; the one size holds");
});

// --- Neovim's command line and file IO ------------------------------------

// The sandbox dir Neovim's cwd is rooted at, for reading back what :e/:w wrote
const SANDBOX = process.env.GRYCE_SANDBOX || "";

test("a bare ':' is Neovim's; C-b : is not a gryce command", async () => {
  await reset();
  await b.key("Escape"); // insert -> normal, where ":" means command mode
  await frame();
  // C-b : was gryce's own command line; it is retired because Neovim owns ":".
  await b.gryce(":");
  await frame();
  let s = await state();
  assert.equal(s.mode, "normal", "C-b : did not open a command line");
  assert.equal(s.nvimMode, "n", "and did not reach Neovim");
  assert.ok(!(await b.eval('document.querySelector("#cmdline").hasAttribute("data-show")')), "the line stays hidden");
  // a bare ":" is Neovim's
  await b.key(":");
  await frame();
  s = await state();
  assert.equal(s.nvimMode, "c", "Neovim is on its command line");
  await b.key("Escape");
  await frame();
});

test("Neovim's ':' line is shown along the bottom, and streams what you type", async () => {
  // The complaint this fixes: Esc : left you on Neovim's command line with
  // nothing on screen. gryce now draws Neovim's own line as chrome, live.
  await reset();
  await b.key("Escape"); // insert -> normal
  await frame();
  await b.key(":");
  await frame();
  // the line is a real DOM element, along the bottom-left, and in command mode
  assert.equal((await state()).mode, "command", "command mode");
  const shown = await b.eval(
    `(() => { const el = document.querySelector("#cmdline");
       const r = el.getBoundingClientRect();
       return { show: el.hasAttribute("data-show"), left: Math.round(r.left), bottom: Math.round(r.bottom), h: Math.round(r.height) }; })()`,
  );
  assert.ok(shown.show, "the line is visible");
  assert.ok(shown.left < 40, `along the left (left=${shown.left})`);
  assert.ok(shown.h > 0, "and has height");
  // it streams the typed text, and mirrors Neovim exactly
  await b.type("w out.txt");
  await frame();
  const s = await state();
  assert.equal(s.cmdline.nvim.line, "w out.txt", "the line holds what was typed");
  assert.equal(s.cmdline.nvim.type, ":", "a : command line");
  assert.equal(s.cmdline.nvim.pos, 10, "the caret is at the end");
  assert.match(await b.eval('document.querySelector("#cmdline").textContent'), /w out\.txt/);
  // Escape aborts and hides the line
  await b.key("Escape");
  await frame();
  assert.equal((await state()).mode, "normal", "back to normal");
  assert.ok(!(await b.eval('document.querySelector("#cmdline").hasAttribute("data-show")')), "the line hides");
});

test("a typed space echoes and advances the caret on Neovim's command line", async () => {
  await reset();
  await b.key("Escape");
  await frame();
  await b.key(":");
  await b.type("e ");
  await frame();
  const s = await state();
  assert.equal(s.cmdline.nvim.line, "e ", "the space reached Neovim's command line");
  const shown = await b.eval('document.querySelector("#cmdline").textContent');
  // prompt ':' + 'e' + the typed space + the caret block
  assert.ok(shown.startsWith(":e  "), `typed space is shown before the caret (${JSON.stringify(shown)})`);
  await b.key("Escape");
  await frame();
});

test("Neovim's '/' search line shows too, and the caret tracks the position", async () => {
  await reset();
  await b.key("Escape");
  await frame();
  await b.key("/");
  await frame();
  await b.type("wo");
  await frame();
  const s = await state();
  assert.equal(s.cmdline.nvim.type, "/", "a search line, not a : command");
  assert.equal(s.cmdline.nvim.line, "wo");
  assert.equal(s.mode, "command", "still 'command' mode while the line is up");
  // move the caret left twice: pos is 1-based on the line
  await b.key("ArrowLeft");
  await b.key("ArrowLeft");
  await frame();
  assert.equal((await state()).cmdline.nvim.pos, 1, "caret moved to the line start");
  await b.key("Escape");
  await frame();
});

// The bug the user hit: a BARE ":" line is Neovim's own, and Neovim's own :e on
// a modified buffer opens a NEW buffer. With a stale handle the block would
// later re-focus the abandoned buffer (the text appeared to revert), and a
// scratch block buffer refused :w with E382. Both must not happen.
test("a bare-: :e then :w keeps the block's text and writes (no revert, no E382)", async () => {
  await reset();
  assert.ok(SANDBOX, "the runner provided a sandbox dir");
  const name = "revert-me.txt";
  const fs = await import("node:fs");
  fs.writeFileSync(`${SANDBOX}/${name}`, "FILE B body");
  await b.key("Escape"); // bare ":" is Neovim's, so be in normal mode
  await frame();
  // edit the original block first, so its buffer is modified -- the state that
  // makes Neovim's :e open a NEW buffer
  await b.key("i");
  await b.type("original ");
  await b.key("Escape");
  await frame();
  // :e the file through Neovim's own line
  await b.key(":");
  await b.type(`e ${name}`);
  await b.key("Enter");
  const afterE = await state();
  assert.equal(afterE.blocks[0].text, "FILE B body", "the file's text is in the block");
  assert.equal(afterE.mode, "normal", "running a command leaves command mode");
  // write it back with a bare :w -- this is where E382 used to fire
  await b.key(":");
  await b.type("w");
  await b.key("Enter");
  const afterW = await state();
  assert.equal(afterW.blocks[0].dirty, false, "the write cleared 'modified' (no E382)");
  assert.equal(afterW.blocks[0].text, "FILE B body", "and the text did NOT revert");
  // Neovim's :w writes a trailing newline (as vim does), so compare the body
  assert.equal(fs.readFileSync(`${SANDBOX}/${name}`, "utf8").trimEnd(), "FILE B body", "the file holds the block's text");
});

// A typed "<" must reach the buffer; it used to be swallowed (nvim_input("<<")
// inserts nothing -- the key name, not the character).
test("a typed '<' reaches the buffer", async () => {
  await reset();
  await b.type("a");
  await b.type("<");
  await b.type("b");
  assert.equal((await state()).text, "a<b", "the literal '<' is in the buffer");
});

// --- the keymap refactor: prefix, Neovim by default, Electron menu ----------

test("a plain key goes to Neovim (the bridge is the editor)", async () => {
  await reset(); // leaves us in insert mode
  await b.type("hi");
  const s = await state();
  assert.equal(s.text, "hi", "Neovim received the keys");
  assert.equal(s.mode, "insert", "and is in insert mode");
});

test("phedit contract: bare keys/pointer are Neovim/surface; documented chords are intercepted", async () => {
  await reset();
  await b.type("ok");
  assert.equal((await state()).text, "ok", "bare keys go to Neovim, not to gryce");
  await b.gryce("g"); // C-b g: documented meta command
  const after = await state();
  assert.equal(after.text, "ok", "the prefix command did not leak into the buffer");
  assert.equal(after.view.grid, false, "and it ran the gryce command (grid off)");
  const before = await state();
  await b.wheel(150); // bare wheel is the surface gesture
  const turned = await state();
  assert.equal(turned.view.camZoom, before.view.camZoom, "the bare wheel does not zoom");
  assert.ok(turned.view.lat0 < before.view.lat0, "it turns the sheet");
  const log = await b.eval("gryceInputLog()");
  assert.match(log, /key .* route=nvim/, "bare keys are logged as Neovim's");
  assert.match(log, /route=prefix:toggleGrid/, "prefix commands are logged as gryce's");
});

test("alt+wheel scrolls the active sheet while the camera and other sheets stay fixed", async () => {
  await reset();
  await b.type("first");
  await newBlockOnEmptySheet();
  await b.type("second");
  const before = await state();
  const camBefore = { ...before.view };
  const origin0 = { ...before.blocks[0].origin };
  const origin1 = { ...before.blocks[1].origin };
  await b.wheel(+300, { alt: true }); // scroll down: active sheet moves up, camera fixed
  const after = await state();
  assert.equal(after.view.lon0, camBefore.lon0, "camera longitude fixed");
  assert.equal(after.view.lat0, camBefore.lat0, "camera latitude fixed");
  assert.equal(after.view.camZoom, camBefore.camZoom, "camera zoom fixed");
  assert.deepEqual(after.blocks[0].origin, origin0, "the other sheet did not move");
  assert.ok(after.blocks[1].origin.lat > origin1.lat, "active sheet moved up on scroll down");
  assert.equal(after.blocks[1].origin.lon, origin1.lon, "only vertical movement");
  await b.wheel(-300, { alt: true });
  const back = await state();
  assert.ok(Math.abs(back.blocks[1].origin.lat - origin1.lat) < 1e-12, "scroll up restores it");
});

test("alt+arrows move focus from sheet to sheet", async () => {
  await reset();
  await b.type("one");
  const s0 = await state();
  const m = s0.metrics;
  await b.key("ArrowRight", { alt: true });
  await settle();
  let s = await state();
  assert.equal(s.blocks.length, 2, "an empty sheet to the right got a block");
  assert.equal(s.active, 1, "and is focused");
  assert.ok(near(s.blocks[1].origin.lon - s.blocks[0].origin.lon, s.sheet.cols * m.advance, 1e-9), "one sheet to the right");
  assert.ok(near(s.blocks[1].origin.lat, s.blocks[0].origin.lat, 1e-9), "same row");
  assert.equal(s.blocks[0].text, "one", "Neovim got no alt+arrow");
  await b.type("two");
  await b.key("ArrowLeft", { alt: true });
  await settle();
  s = await state();
  assert.equal(s.active, 0, "alt+left focuses the left sheet's block");
  assert.equal(s.blocks.length, 2, "nothing new created");
  assert.equal(s.blocks[0].caret, 0, "caret at its (0,0)");
  await b.key("ArrowRight", { alt: true });
  await settle();
  s = await state();
  assert.equal(s.active, 1, "alt+right focuses the right sheet again");
  assert.equal(s.blocks[1].caret, 0, "caret at its (0,0)");
  await b.key("ArrowDown", { alt: true });
  await settle();
  s = await state();
  assert.equal(s.blocks.length, 3, "alt+down creates the sheet below");
  assert.equal(s.active, 2);
  assert.ok(near(s.blocks[2].origin.lon, s.blocks[1].origin.lon, 1e-9), "same column");
  assert.ok(near(s.blocks[1].origin.lat - s.blocks[2].origin.lat, s.sheet.lines * m.lineH, 1e-9), "one sheet down");
  await b.key("ArrowUp", { alt: true });
  await settle();
  s = await state();
  assert.equal(s.active, 1, "alt+up focuses the sheet above");
});

test("the prefix creates and deletes blocks without touching Neovim's text", async () => {
  await reset();
  await b.type("keep me");
  await newBlockOnEmptySheet(); // a new, empty block on an empty sheet
  let s = await state();
  assert.equal(s.blocks.length, 2, "a second block");
  assert.equal(s.active, 1, "and it is active");
  assert.equal(s.blocks[1].text, "", "starting empty");
  await b.gryce("d"); // take it back
  s = await state();
  assert.equal(s.blocks.length, 1, "the empty block is gone");
  assert.equal(s.blocks[0].text, "keep me", "the first block is untouched");
});

test("the prefix does not leak into Neovim (C-b c, not a typed c)", async () => {
  await reset();
  for (let i = 0; i < 4; i++) await b.gryce("ArrowRight"); // view centre onto an empty sheet
  await b.gryce("c"); // C-b then c: a sheet, not the character c
  const s = await state();
  assert.equal(s.blocks.length, 2, "a block was made");
  assert.equal(s.blocks[1].text, "", "and nothing was typed into it");
});

test("C-b c creates a sheet only on an empty cell", async () => {
  await reset();
  await b.type("keep");
  await b.gryce("c"); // view centre is still the occupied home sheet
  let s = await state();
  assert.equal(s.blocks.length, 1, "occupied cell: no new sheet");
  assert.equal(s.blocks[0].text, "keep", "text untouched");
  for (let i = 0; i < 4; i++) await b.gryce("ArrowRight"); // view centre onto empty sheet (1,0)
  await b.gryce("c");
  s = await state();
  assert.equal(s.blocks.length, 2, "empty cell: one new sheet");
  assert.equal(s.blocks[1].text, "", "starts empty");
  assert.equal(s.active, 1, "and is active");
  assert.ok(s.sheet.occupied.length >= 2, "its paper sheet exists before typing");
  const framed = await sheetFrame(1);
  assert.ok(Math.abs(framed.width - 0.8 * framed.vw) < 2, `new sheet is ~80% of viewport width (${framed.width.toFixed(1)} vs ${(0.8 * framed.vw).toFixed(1)})`);
  assert.ok(Math.abs(framed.top) < 2, `top edge snapped to the viewport top (${framed.top.toFixed(1)})`);
  // Typing must not re-aim the camera and shove the page halfway down; Enter
  // another line while still in view must not scroll it either.
  if ((await state()).mode !== "insert") await b.key("i");
  const beforeLat = (await state()).view.lat0;
  await b.type("first sentence");
  await b.key("Enter");
  await b.type("second line");
  const typed = await sheetFrame(1);
  assert.ok(Math.abs(typed.top) < 2, `typing keeps the sheet snapped to the top (${typed.top.toFixed(1)})`);
  assert.ok(Math.abs(typed.width - 0.8 * typed.vw) < 2, "and keeps the 80% width framing");
  const after = await state();
  assert.ok(Math.abs(after.view.lat0 - beforeLat) < 1e-9, "Entering a line in view does not scroll the camera");
  assert.equal(after.view.pageFramed, true, "still page-framed");
  const caretY = after.h / 2 - (after.caretAt.lat - after.view.lat0) * after.radiusPx;
  assert.ok(caretY >= 0 && caretY <= after.h, `caret stays inside the viewport (y=${caretY.toFixed(1)})`);
});

test("shift+drag selects in Neovim instead of rotating the balloon", async () => {
  await reset();
  await b.type("hello world");
  await settle();
  const before = await state();
  // a point near the block's start, and a drag to the right along the line
  const at = await projectPoint(before.blocks[0].origin.lon, before.blocks[0].origin.lat);
  // shift gates the drag to Neovim: a visual selection, and the balloon must
  // not rotate.
  await b.drag(Math.round(at.x), Math.round(at.y), Math.round(at.x) + 14, Math.round(at.y), 5, { shift: true });
  await frame();
  const after = await state();
  assert.equal(after.nvimMode, "v", "Neovim is in visual mode");
  assert.equal(after.view.lon0, before.view.lon0, "the balloon did not rotate");
});

test("shift+click on another block focuses it, then Neovim sets the caret", async () => {
  await reset();
  await b.type("left");
  await settle();
  await newBlockOnEmptySheet();
  await b.type("right");
  await settle();
  await b.gryce("p"); // focus block 0 again so the click must switch
  await settle();
  assert.equal((await state()).active, 0, "block 0 is active before the click");
  const s = await state();
  const o1 = s.blocks[1].origin;
  const target = { lon: o1.lon + 3 * fontRad(s.blocks[1]), lat: o1.lat - 0.5 * s.metrics.lineH };
  const at = await zoomUntilVisible(target.lon, target.lat);
  await b.click(Math.round(at.x), Math.round(at.y), { shift: true });
  await frame();
  const after = await state();
  assert.equal(after.active, 1, "the block under the pointer became active");
  assert.ok(after.blocks[1].caret >= 2 && after.blocks[1].caret <= 5,
    `Neovim placed the caret at the click (got ${after.blocks[1].caret})`);
  assert.equal(after.blocks[0].text, "left", "the other block is untouched");
});

test("shift+double-click word-selects in Neovim", async () => {
  await reset();
  await b.type("alpha beta");
  await settle();
  const before = await state();
  const at = await projectPoint(before.blocks[0].origin.lon, before.blocks[0].origin.lat);
  await b.dblclick(Math.round(at.x), Math.round(at.y), { shift: true });
  await frame();
  assert.equal((await state()).nvimMode, "v", "Neovim is in visual mode over the word");
});

// count pixels bright enough to be text. The overlay chrome is DOM text, not
// the sheet -- the hud and toast, the key helper, the ":" line (which shows
// Neovim's "-- INSERT --" from the grid) and the completion list -- and its
// bright pixels would be counted as drawn glyphs. So hide it for the capture and
// put it back afterwards: #cmdline is bright green along the bottom edge, where
// it survives a sheet panned away (the "beyond the limb" case), but it is also
// asserted visible by another test, so the hide must not leak.
async function brightPixels(minGreen = 140) {
  const ids = "['hud','toast','cheat','cmdline','complete']";
  await b.eval(`for (const id of ${ids}) { const el = document.querySelector('#' + id); if (el) el.style.display = 'none'; }`);
  const p = await b.pixels();
  await b.eval(`for (const id of ${ids}) { const el = document.querySelector('#' + id); if (el) el.style.display = ''; }`);
  let n = 0;
  for (let i = 0; i < p.data.length; i += 4) if (p.data[i + 1] > minGreen) n++;
  return n;
}

// --- the input log: what gryce received, and where it sent it ---------------
// A "nothing happened" bug is invisible in gryceState (which shows the result,
// not the input), so the renderer records every key and pointer event and
// routes each one. These tests read that record back through the app.

test("the session publishes an id and the file it logs to", async () => {
  const s = await state();
  assert.ok(s.session, "gryceState carries a session");
  assert.ok(s.session.sessionId, "the session has an id");
  assert.equal(typeof s.session.file, "string", "and a log file path");
  assert.match(s.session.file, /gryce-input-.*\.log$/, "named for the session");
});

test("a key is recorded with its routing", async () => {
  await reset();
  await b.key("i"); // a plain key: goes to Neovim
  await frame();
  const log = await b.eval("gryceInputLog()");
  const line = log.split("\n").findLast((l) => l.includes("key   i"));
  assert.ok(line, "the key is in the log");
  assert.match(line, /route=nvim/, "and it went to Neovim");
});

test("the prefix key is recorded as arming the prefix, and never reaches Neovim", async () => {
  await reset();
  await b.key("b", { ctrl: true }); // C-b arms the prefix
  await frame();
  const log = await b.eval("gryceInputLog()");
  const line = log.split("\n").findLast((l) => l.includes("C-") && l.includes("key"));
  assert.match(line, /route=prefix-armed/, "the prefix key armed the prefix");
});

test("a gryce command after the prefix records the command it ran", async () => {
  await reset();
  await b.gryce("g"); // C-b g toggles the grid
  await frame();
  const log = await b.eval("gryceInputLog()");
  const line = log.split("\n").findLast((l) => l.includes("route=prefix:"));
  assert.match(line, /route=prefix:toggleGrid/, "the command is named in the log");
});

test("a click is recorded with where it went", async () => {
  await reset();
  await b.type("hello");
  await settle();
  const st = await state();
  const at = await projectPoint(st.blocks[0].origin.lon, st.blocks[0].origin.lat);
  await b.click(Math.round(at.x), Math.round(at.y));
  await frame();
  const log = await b.eval("gryceInputLog()");
  // a bare click is a surface gesture: pick the nearest block and place the caret.
  const line = log.split("\n").findLast((l) => l.includes("mouse up"));
  assert.match(line, /route=click:select/, "a plain click selects a block");
});

test("a shift+drag is recorded as going to Neovim", async () => {
  await reset();
  await b.type("hello world");
  await settle();
  const st = await state();
  const at = await projectPoint(st.blocks[0].origin.lon, st.blocks[0].origin.lat);
  await b.drag(Math.round(at.x), Math.round(at.y), Math.round(at.x) + 14, Math.round(at.y), 3, { shift: true });
  await frame();
  const log = await b.eval("gryceInputLog()");
  const down = log.split("\n").findLast((l) => l.includes("mouse down") && l.includes("->nvim"));
  assert.ok(down, "the shift press is logged as going to Neovim");
});

test("a wheel turn is recorded with its delta", async () => {
  await reset();
  await b.wheel(120);
  await frame();
  const log = await b.eval("gryceInputLog()");
  const line = log.split("\n").findLast((l) => l.includes("wheel"));
  assert.match(line, /wheel dy= +120/, "the wheel delta is in the log");
});

test("an un-flushed tail can be drained on demand", async () => {
  // The renderer batches its flushes on a timer, so on quit the main process
  // calls gryceInputDrain() to pull the last events out before the process dies.
  // It must return plain, formatted lines for whatever has not been written yet.
  await reset();
  await b.type("q");
  const drained = await b.eval("gryceInputDrain()");
  assert.ok(Array.isArray(drained), "the drain returns an array of lines");
  assert.ok(drained.some((l) => l.includes("key   q")), "the just-typed key is in the tail");
  // and it only hands back the un-written tail, so a second call is empty
  assert.deepEqual(await b.eval("gryceInputDrain()"), [], "a second drain has nothing left");
  // The drain marks the tail as taken, so the caller owns it -- exactly as the
  // main process does on quit. Write it, so this test does not punch a hole in
  // the session file the disk test reads.
  await b.eval(`gryceLog.append(${JSON.stringify(drained)})`);
});

test("the log is flushed to the session file on disk", async () => {
  await reset();
  await b.type("xyz");
  // Flush deterministically instead of waiting out the renderer's 150ms batch.
  await b.eval("gryceFlushLog()");
  const s = await state();
  // The test runs in Node, so it reads the real file the main process wrote --
  // the whole path under test: renderer records -> IPC -> main appends to disk.
  assert.ok(existsSync(s.session.file), `the session file is on disk: ${s.session.file}`);
  const text = readFileSync(s.session.file, "utf8");
  assert.match(text, /# gryce input log {2}session=/, "it has the session header");
  const line = text.split("\n").findLast((l) => l.includes("key   x"));
  assert.ok(line, "a typed key is in the file");
  assert.match(line, /route=nvim/, "with its routing");
});

// --- one Neovim buffer per block (G5) ----------------------------------------
// The bug this fixes: switching blocks replaced one shared buffer's text, which
// destroyed the previous block's undo history. Each block now owns a buffer, so
// switching is a switch (nvim_set_current_buf) and undo survives it.
test("each block owns its own Neovim buffer, and undo survives a switch (G5)", async () => {
  await reset();
  // block A: two edits on two lines, so undo has a step to peel
  await b.type("ALPHA");
  await b.key("Escape");
  await b.key("o");
  await b.type("LINE2");
  await b.key("Escape");
  const started = await state();
  assert.equal(started.text, "ALPHA\nLINE2", "A is edited");

  // A new block. gryceState is published per frame, and the buffer ids are set
  // when the focus job runs, so poll for both to settle rather than trust one
  // frame (the two can land in either order).
  await newBlockOnEmptySheet();
  const withB = await state();
  assert.equal(withB.blocks.length, 2, "two blocks");
  assert.equal(withB.blocks[0].text, "ALPHA\nLINE2", "A keeps its text -- no bleed into B");
  assert.equal(withB.blocks[1].text, "", "B starts empty");
  assert.ok(withB.nvBufs[0] != null && withB.nvBufs[1] != null, "both blocks have a buffer");
  assert.notEqual(withB.nvBufs[0], withB.nvBufs[1], "the buffers are distinct");

  // edit B (we are in normal mode after the Escape above, so enter insert first),
  // then come back to A and undo
  await b.key("i");
  await b.type("BETA");
  await b.key("Escape");
  await b.gryce("p"); // previous block -> A
  await frame();
  assert.equal((await state()).text, "ALPHA\nLINE2", "A's text survived B's edit");
  await b.key("u"); // undo, on A
  await frame();
  const after = await state();
  assert.equal(after.blocks[0].text, "ALPHA", "A's undo reached A's own edit");
  assert.equal(after.blocks[1].text, "BETA", "B is untouched by A's undo");
});

// --- alt+drag: move a block, snapping it to a sheet ---------------------------
//
// The app exposes the lattice seams so these tests aim with the app's OWN
// projection and lattice maths (gryceScreenPoint, gryceSheetAt, gryceCornerOf),
// never a re-derivation that can drift. A block's starting sheet is wherever the
// shared page left it -- origins persist across tests -- so nothing here assumes
// sheet (0,0).

// Is a block's origin EXACTLY the corner of the sheet it falls in (the snap's
// contract)? Uses the app's own lattice maths, so it cannot drift.
async function snappedExactly(blockIndex) {
  return b.eval(`(() => {
    const b = gryceState.blocks[${blockIndex}];
    const c = globalThis.gryceCornerOf(b.origin.lon, b.origin.lat);
    return Math.abs(c.lon - b.origin.lon) < 1e-12 && Math.abs(c.lat - b.origin.lat) < 1e-12;
  })()`);
}
// An on-screen CSS point on a DIFFERENT sheet from `avoid`, well clear of the
// window edges (the HUD chrome and the limb live near the border).
async function pointOnAnotherSheet(avoidKey) {
  const css = await b.eval("({ w: innerWidth, h: innerHeight })");
  for (let y = 80; y < css.h - 100; y += 16) {
    for (let x = 20; x < css.w - 20; x += 16) {
      const sh = await b.eval(`globalThis.gryceSheetAt(${x}, ${y})`);
      if (sh && `${sh.i},${sh.j}` !== avoidKey) return { x, y, sheet: `${sh.i},${sh.j}` };
    }
  }
  return null;
}

test("alt+drag moves a block; on release it snaps onto the sheet under the pointer", async () => {
  await reset();
  await b.type("movable");
  await settle();
  const before = await state();
  const o0 = before.blocks[0].origin;
  assert.ok(await snappedExactly(0), "the block starts exactly on a lattice corner");
  const startSheet = await b.eval(`(() => { const s = globalThis.gryceSheetAt(
    globalThis.gryceScreenPoint(${o0.lon}, ${o0.lat}).x, globalThis.gryceScreenPoint(${o0.lon}, ${o0.lat}).y);
    return s.i + ',' + s.j; })()`);

  // grab a point on the block, drop it on another sheet that is on screen
  const from = await projectPoint(o0.lon + 0.02, o0.lat - 0.004);
  const dest = await pointOnAnotherSheet(startSheet);
  assert.ok(dest, "an on-screen sheet other than the block's own exists");
  await b.drag(Math.round(from.x), Math.round(from.y), dest.x, dest.y, 8, { alt: true });
  await settle();

  const after = await state();
  assert.equal(after.blocks.length, 1, "the move does not create a block");
  assert.equal(after.blocks[0].text, "movable", "the text is carried, not copied");
  assert.equal(after.active, 0, "the moved block stays active");
  assert.notDeepEqual(after.blocks[0].origin, o0, "it actually moved");
  assert.ok(await snappedExactly(0), "the landed origin is exactly a lattice corner");
  // and it is the corner of the sheet the pointer was dropped over
  const landedSheet = await b.eval(`(() => {
    const o = gryceState.blocks[0].origin;
    const p = globalThis.gryceScreenPoint(o.lon, o.lat);
    const s = globalThis.gryceSheetAt(p.x, p.y);
    return s.i + ',' + s.j;
  })()`);
  assert.equal(landedSheet, dest.sheet, "it snapped to the sheet under the pointer");
});

test("alt+click (no movement) hands Neovim to the block it selects", async () => {
  await reset();
  // Two blocks, SEPARATED: ctrl+click starts block 1 on an empty sheet; type
  // distinct text so a Neovim buffer bleed is visible; then move block 1 away
  // again so block 0 is not covered.
  await b.type("AAAA");
  await settle();
  await b.key("Escape");
  await newBlockOnEmptySheet(); // a second, empty block on an empty sheet
  await settle();
  await b.key("i");
  await b.type("BBBB");
  await settle();

  const start = await state();
  assert.equal(start.active, 1, "the fresh block is active");
  // Nudge block 1 to another sheet: grab it, drag down a couple of sheets, drop.
  const grab = await projectPoint(start.blocks[1].origin.lon + 0.02, start.blocks[1].origin.lat - 0.004);
  const elsewhere = await pointOnAnotherSheet(
    await b.eval(`(() => { const o = gryceState.blocks[1].origin;
      const p = globalThis.gryceScreenPoint(o.lon, o.lat);
      const s = globalThis.gryceSheetAt(p.x, p.y); return s.i + ',' + s.j; })()`),
  );
  assert.ok(elsewhere, "there is an on-screen sheet other than block 1's own");
  await b.drag(Math.round(grab.x), Math.round(grab.y), elsewhere.x, elsewhere.y, 8, { alt: true });
  await settle();
  const apart = await state();
  assert.notDeepEqual(apart.blocks[1].origin, apart.blocks[0].origin, "the two blocks no longer overlap");
  assert.equal(apart.active, 1, "block 1 is still active after the move");

  // The camera settled on block 1's sheet; zoom out until block 0 is on screen.
  const css = await b.eval("({ w: innerWidth, h: innerHeight })");
  let at0 = await projectPoint(apart.blocks[0].origin.lon + 0.01, apart.blocks[0].origin.lat - 0.004);
  for (let i = 0; i < 10 && !(at0.x > 20 && at0.x < css.w - 20 && at0.y > 20 && at0.y < css.h - 20); i++) {
    await b.wheel(300, { ctrl: true });
    await frame();
    at0 = await projectPoint(apart.blocks[0].origin.lon + 0.01, apart.blocks[0].origin.lat - 0.004);
  }
  assert.ok(at0.x > 20 && at0.x < css.w - 20 && at0.y > 20 && at0.y < css.h - 20, "block 0 is on screen");

  // A bare alt+click ON block 0: press and release, no pointermove in between, so
  // the drag never "moves". The press selects block 0 (that is what a grab does);
  // the drop must then make Neovim follow it. Before the fix, focusActiveBlock ran
  // only inside `if (drag.moved)`, so Neovim stayed on block 1's buffer while
  // gryce drew block 0 active -- and the next keystroke synced block 1's text
  // into block 0 (the G5 race). Assert the switch happened AND the texts stay put
  // after a following edit.
  await b.click(Math.round(at0.x), Math.round(at0.y), { alt: true });
  await settle();
  assert.equal((await state()).active, 0, "the alt+clicked block is active");

  // A following edit must land on block 0 and leave block 1 exactly as it was.
  await b.type("Z"); // insert mode: appends to the active block (block 0)
  await settle();
  const after = await state();
  // The edit went to block 0 (a grab keeps the block's caret, so it need not be
  // the end: only that block 0 changed and block 1 did not).
  assert.ok(after.blocks[0].text.includes("Z"), "the edit landed on block 0 (Neovim had followed the click)");
  assert.notEqual(after.blocks[0].text, "AAAA", "block 0 changed");
  assert.equal(after.blocks[1].text, "BBBB", "block 1 is untouched -- no bleed from the wrong buffer");
});

test("alt+drag is logged: grab, moves and drop carry their own route", async () => {
  await reset();
  await b.type("logme");
  await settle();
  const o = (await state()).blocks[0].origin;
  const from = await projectPoint(o.lon + 0.02, o.lat - 0.004);
  const to = await projectPoint(o.lon + 0.05, o.lat - 0.01);
  await b.drag(Math.round(from.x), Math.round(from.y), Math.round(to.x), Math.round(to.y), 5, { alt: true });
  await frame();
  const log = await b.eval("gryceInputLog()");
  assert.match(log, /mouse down .*route=move-block/, "the grab is a move-block press");
  assert.match(log, /mouse move .*route=move-block/, "and the drag is a move-block move");
  assert.match(log, /mouse up .*route=move-block:drop/, "the release is the drop");
});

test("alt+drag on empty space grabs nothing, so it does not move a block", async () => {
  await reset();
  await b.type("stay");
  await settle();
  const o = (await state()).blocks[0].origin;
  // a point far from the block's ink (well below and to the right)
  const from = await projectPoint(o.lon + 0.4, o.lat - 0.3);
  const to = await projectPoint(o.lon + 0.6, o.lat - 0.3);
  await b.drag(Math.round(from.x), Math.round(from.y), Math.round(to.x), Math.round(to.y), 5, { alt: true });
  const after = await state();
  assert.deepEqual(after.blocks[0].origin, o, "the block did not move");
  const log = await b.eval("gryceInputLog()");
  assert.match(log, /route=move-block:miss/, "the miss is recorded as such");
});

test("a moved block re-anchors: ctrl+click on its new sheet focuses it", async () => {
  await reset();
  await b.type("anchor");
  await settle();
  const o = (await state()).blocks[0].origin;
  const from = await projectPoint(o.lon + 0.02, o.lat - 0.004);
  const startSheet = await b.eval(`(() => { const p = globalThis.gryceScreenPoint(${o.lon}, ${o.lat});
    const s = globalThis.gryceSheetAt(p.x, p.y); return s.i + ',' + s.j; })()`);
  const dest = await pointOnAnotherSheet(startSheet);
  assert.ok(dest, "an on-screen sheet other than the block's own exists");
  await b.drag(Math.round(from.x), Math.round(from.y), dest.x, dest.y, 8, { alt: true });
  await settle();
  const moved = await state();
  assert.ok(await snappedExactly(0), "it landed exactly on a corner");
  // the sheet the block now calls home is where a ctrl+click focuses it
  const here = await projectPoint(moved.blocks[0].origin.lon + 0.02, moved.blocks[0].origin.lat - 0.005);
  await b.click(Math.round(here.x), Math.round(here.y), { ctrl: true });
  await settle();
  const after = await state();
  assert.equal(after.blocks.length, 1, "still one block -- ctrl+click focused it, did not add");
  assert.equal(after.active, 0, "and the block on that sheet is active");
});

test("the active block draws on top when two blocks share a sheet", async () => {
  await reset();
  // block 0: the heavy glyph, on whatever corner the page is at now
  await b.type("HHHHHHHH");
  await settle();
  // block 1: a fresh block on an empty sheet, the thin glyph, then alt+drag onto block 0
  await b.key("Escape");
  await newBlockOnEmptySheet();
  await settle();
  await b.key("i");
  await b.type("iiiiiiii");
  await settle();
  const two = await state();
  assert.equal(two.blocks.length, 2, "two blocks");
  const o1 = two.blocks[1].origin;
  const dest = two.blocks[0].origin;
  const from = await projectPoint(o1.lon + 0.04, o1.lat - 0.004);
  const to = await projectPoint(dest.lon + 0.04, dest.lat - 0.004);
  await b.drag(Math.round(from.x), Math.round(from.y), Math.round(to.x), Math.round(to.y), 8, { alt: true });
  await settle();
  const stacked = await state();
  assert.deepEqual(stacked.blocks[0].origin, stacked.blocks[1].origin, "both blocks now share the corner");

  // The renderer's own draw order: the active block is LAST (on top). This reads
  // the same list the render loop paints, so it cannot drift from the screen.
  let s = await state();
  for (let i = 0; i < 4 && s.active !== 1; i++) { await b.gryce("n"); await settle(); s = await state(); }
  assert.equal(s.active, 1, "the thin block is active");
  assert.deepEqual(await b.eval("gryceDrawOrder()"), [0, 1], "block 1 (active) is painted last");
  for (let i = 0; i < 4 && s.active !== 0; i++) { await b.gryce("p"); await settle(); s = await state(); }
  assert.equal(s.active, 0, "the heavy block is active");
  assert.deepEqual(await b.eval("gryceDrawOrder()"), [1, 0], "block 0 (active) is painted last");

  // And the pixels agree: the active block is the BRIGHT one. Both runs share an
  // origin, so where both draw ink the topmost wins.
  const brightInSharedBox = async () => {
    await frame(0);
    const box = await b.eval(`(() => {
      const s = gryceState, o = s.blocks[0].origin, dpr = s.w / innerWidth;
      const f = s.metrics.advance, lineH = s.metrics.lineH;
      const a = gryceScreenPoint(o.lon, o.lat);
      const c = gryceScreenPoint(o.lon + 8 * f, o.lat - 2 * lineH);
      return { x0: Math.round(Math.min(a.x, c.x) * dpr) + 1, y0: Math.round(Math.min(a.y, c.y) * dpr) + 1,
               x1: Math.round(Math.max(a.x, c.x) * dpr) - 1, y1: Math.round(Math.max(a.y, c.y) * dpr) - 1 };
    })()`);
    await b.eval("for (const id of ['hud','toast','cheat']) { const el=document.querySelector('#'+id); if (el) el.style.display='none'; }");
    const p = await b.pixels();
    let bright = 0;
    for (let y = box.y0; y < box.y1; y++) {
      for (let x = box.x0; x < box.x1; x++) {
        if (x < 0 || y < 0 || x >= p.w || y >= p.h) continue;
        if (p.data[(y * p.w + x) * 4 + 1] > 120) bright++;
      }
    }
    return bright;
  };
  for (let i = 0; i < 4 && (await state()).active !== 0; i++) { await b.key("b"); await b.key("p"); await settle(); }
  const brightHeavyTop = await brightInSharedBox();
  for (let i = 0; i < 4 && (await state()).active !== 1; i++) { await b.gryce("n"); await settle(); }
  const brightThinTop = await brightInSharedBox();
  assert.ok(brightHeavyTop > brightThinTop,
    `the active block is the bright one: heavy-active ${brightHeavyTop} > thin-active ${brightThinTop}`);

  // Leave the shared page as this test found it: two blocks that both carry text
  // cannot be collapsed by the delete command (it discards only an EMPTY block),
  // and the next suite shares this app instance.
  await reset();
});
