/* Integration tests: drive the real Electron app over CDP and assert on its
 * live state and the pixels it draws.
 *
 *   node test/electron/runner.mjs     (launches the app, then runs this file)
 *
 * The app publishes globalThis.gryceState each frame, so the tests read the
 * same numbers the renderer used, not a re-derived guess -- and its ":" file
 * commands go to the real filesystem through the preload bridge, so the file
 * tests read and write real files on disk.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { launch } from "./cdp.mjs";
import { readFileSync, existsSync } from "node:fs";

let b;
// the app publishes gryceState synchronously on every input, so a plain read is
// current; `frame` is only needed before sampling pixels.
// Await two animation frames, so a test can read what the last published frame
// computed. rAF is throttled when the window is not actually presenting (a
// headless or occluded surface), so race it with a short wall-clock fallback: a
// missing frame must not wedge a test, only fail to advance it.
const frame = () =>
  b.eval(`Promise.race([
    new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))),
    new Promise(r => setTimeout(r, 60)),
  ])`);
const state = () => b.eval("gryceState");
// wait for the camera ease to settle, so a later assertion sees a still view.
// rAF fires rapidly with a small dt, so this polls rather than
// counting frames.
async function settle(cap = 400) {
  for (let i = 0; i < cap; i++) {
    if (!(await state()).view.following) return;
    // Race the frame with a short wall-clock fallback: rAF is throttled when the
    // window is not presenting, and a test must fail loudly rather than hang.
    await b.eval(`Promise.race([
      new Promise(r => requestAnimationFrame(r)),
      new Promise(r => setTimeout(r, 60)),
    ])`);
  }
  throw new Error("camera never settled");
}

before(async () => {
  // The runner has already launched the app (with the ":" file root pointed at
  // a scratch dir) and opened its debug port; we only attach to it.
  b = await launch({ port: Number(process.env.GRYCE_CDP_PORT || 9333) });
  await b.ready(); // gryceState and the keydown listener are both live
  await frame();
  // Drive copy/paste against a controllable stand-in, so the tests do not
  // touch the OS clipboard. The app calls navigator.clipboard the same either
  // way; only the store behind it differs.
  await b.stubClipboard();
  await frame();
});
after(async () => await b?.close());

const near = (a, b, eps) => Math.abs(a - b) < eps;
const deg = (r) => (r * 180) / Math.PI;

// A block is an 80-column field (text.FIELD_COLUMNS) and the comfort zoom makes
// that field span the short side of the frame. Assert it from the published
// width/height/radius, so the zoom's formula is not restated here.
const FIELD_COLUMNS = 80;
const fieldFillsShortSide = (s, block) =>
  near(FIELD_COLUMNS * block.ratio * s.radiusPx, Math.min(s.w, s.h), 1e-6);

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
  // and zoom, and every ratio -- to its opening state. "C-b =" is only the
  // comfort zoom (it leaves the camera rotation and the ratios alone), so the
  // full reset the old ctrl+shift+r did is a test seam now (keymap-proposal §3).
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

test("a glyph's lon/lat matches the pure model", async () => {
  await reset();
  await b.type("abc");
  const s = await state();
  // the page must use the same advance as the model in text.js
  const adv = s.metrics.advance;
  assert.ok(near(s.glyphs[1].lon - s.glyphs[0].lon, adv, 1e-6), "one advance apart");
  assert.equal(s.glyphs[0].lat, s.glyphs[2].lat, "same line, same latitude");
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

test("the bare wheel turns the balloon like a scroll: down moves the south up", async () => {
  await reset();
  await b.type("abc");
  await settle(); // let the caret follow stop, so lat0 is still to begin with
  const before = await state();
  await b.wheel(+300); // scroll down, no ctrl: turns the balloon, not the camera
  const after = await state();
  assert.ok(after.view.lat0 < before.view.lat0, "scrolling down lowers the latitude we look at");
  assert.equal(after.view.camZoom, before.view.camZoom, "the bare wheel does not zoom");
  await b.wheel(-300);
  assert.ok(near((await state()).view.lat0, before.view.lat0, 1e-9), "and scrolling up comes back");
});

test("ctrl+wheel zooms the camera but leaves the font:radius ratio alone", async () => {
  await reset();
  await b.type("abc");
  const before = await state();
  await b.wheel(-300, { ctrl: true });
  const after = await state();
  assert.ok(after.view.camZoom > before.view.camZoom, "camera zoomed in");
  assert.equal(after.blocks[after.active].ratio, before.blocks[before.active].ratio, "ratio untouched");
  assert.ok(after.radiusPx > before.radiusPx, "the balloon grew on screen");
});

test("the font step scales only the active block", async () => {
  await reset();
  await b.type("a");
  await b.click(300, 300, { ctrl: true }); // a second block
  await b.type("b");
  const before = await state();
  await b.gryce("+");
  const after = await state();
  assert.ok(after.blocks[1].ratio > before.blocks[1].ratio, "the active block grew");
  assert.equal(after.blocks[0].ratio, before.blocks[0].ratio, "the other block is untouched");
  // the camera *does* move: proportional compensation holds the text's size
  // (keymap-proposal §4a) -- this is the deliberate change from the old keymap
  assert.ok(after.view.camZoom < before.view.camZoom, "camera zoomed out to compensate");
  const size0 = before.blocks[1].ratio * before.view.camZoom;
  const size1 = after.blocks[1].ratio * after.view.camZoom;
  assert.ok(Math.abs(size0 - size1) < 1e-9, "the apparent size held");
});

test("a font step holds the text still: no jump, no recentre", async () => {
  await reset();
  await b.type("line one here\nline two here\nline three here\nline four\nline five");
  await settle();
  const before = await state();
  const origin = before.blocks[before.active].origin;
  const at0 = await projectPoint(origin.lon, origin.lat);
  assert.ok(at0.x > 0 && at0.x < before.w, "the block's start is on screen");

  // Sample the block origin's screen position EVERY frame across the font step.
  // The bug this guards: the zoom lands instantly but the re-aim was eased, so
  // the text swung ~30px and slid back over half a second. Just reading the
  // settled state misses it -- the motion has to be seen frame by frame.
  await b.eval(`(() => {
    window.__fontTrace = [];
    const t0 = performance.now();
    function proj(s, lon, lat) {
      const v = s.view, cl0 = Math.cos(v.lat0);
      const f = [cl0*Math.sin(v.lon0), Math.sin(v.lat0), cl0*Math.cos(v.lon0)];
      const right = [Math.cos(v.lon0), 0, -Math.sin(v.lon0)];
      const up = [f[1]*right[2]-f[2]*right[1], f[2]*right[0]-f[0]*right[2], f[0]*right[1]-f[1]*right[0]];
      const cl = Math.cos(lat), n = [cl*Math.sin(lon), Math.sin(lat), cl*Math.cos(lon)];
      const px = n[0]*right[0]+n[1]*right[1]+n[2]*right[2];
      const py = n[0]*up[0]+n[1]*up[1]+n[2]*up[2];
      return { x: (s.w/2 + px*s.radiusPx)/devicePixelRatio, y: (s.h/2 - py*s.radiusPx)/devicePixelRatio };
    }
    function tick() {
      const st = gryceState, o = st.blocks[st.active].origin;
      const p = proj(st, o.lon, o.lat);
      window.__fontTrace.push({ x: p.x, y: p.y, following: st.view.following });
      if (performance.now() - t0 < 700) requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  })()`);
  await b.wheel(-100, { alt: true });
  await b.eval("new Promise(r => setTimeout(r, 800))");
  const trace = await b.eval("window.__fontTrace");

  const after = await state();
  assert.ok(after.blocks[after.active].ratio > before.blocks[before.active].ratio, "the font grew");
  // no ease was started, so nothing is chasing anything
  assert.ok(!trace.some((f) => f.following), "the font step does not start an ease");
  // and the text never moved: the whole path stays within one glyph cell of the
  // start. Not a sub-pixel bound: scaling a font on a sphere is only a similarity
  // to second order, so a couple of pixels is the geometric floor -- ~24% of a
  // cell here. The bug this replaces swung the text ~33px (nearly four cells),
  // so a one-cell bound catches it and passes the fix with room to spare.
  const cell = before.blocks[before.active].ratio * before.radiusPx;
  const dx = Math.max(...trace.map((f) => Math.abs(f.x - at0.x)));
  const dy = Math.max(...trace.map((f) => Math.abs(f.y - at0.y)));
  assert.ok(dx < cell && dy < cell, `the text held still (moved ${dx.toFixed(1)}, ${dy.toFixed(1)} px; one cell is ${cell.toFixed(1)})`);
});

test("a font step keeps a manual pan rather than recentring", async () => {
  await reset();
  await b.type("some text here");
  await settle();
  // pan the balloon in longitude (a "hand on the balloon": ctrl+arrow)
  for (let i = 0; i < 5; i++) await b.gryce("ArrowLeft");
  await settle();
  const panned = await state();
  const lonPan = panned.view.lon0 - panned.fieldAt.lon;
  assert.ok(Math.abs(lonPan) > 0.2, "the view is well off the field centre");

  await b.wheel(-100, { alt: true });
  await settle();
  const after = await state();
  // the pan is scaled with the font, not zeroed: still well off centre, same side
  assert.ok(Math.abs(after.view.lon0 - after.fieldAt.lon) > 0.15, "still panned, not recentred");
  assert.equal(Math.sign(after.view.lon0 - after.fieldAt.lon), Math.sign(lonPan), "same side");
});

test("ctrl+arrows rotate the balloon; plain arrows move the caret", async () => {
  await reset();
  await b.type("abcd");
  await settle(); // the caret follow must finish, or the baseline is still moving
  const s0 = await state();
  await b.gryce("ArrowRight");
  const s1 = await state();
  assert.ok(near(s1.view.lon0 - s0.view.lon0, (7.5 * Math.PI) / 180, 1e-9), "rotated");
  assert.equal(s1.caret, s0.caret, "caret did not move");
  await b.key("ArrowLeft");
  const s2 = await state();
  assert.equal(s2.caret, s0.caret - 1, "caret moved");
  // A plain arrow must not *rotate* the view by a step. It does move the caret,
  // which re-aims the camera, so lon0 may ease a hair; what must not happen is a
  // fresh rotStep, so assert the change is far smaller than one.
  const step = (7.5 * Math.PI) / 180;
  assert.ok(Math.abs(s2.view.lon0 - s1.view.lon0) < step / 2, "no rotation step from a plain arrow");
});

test("turning the balloon ~180 degrees puts the text out of view", async () => {
  await reset();
  await b.type("HELLO");
  assert.ok((await state()).caretVisible, "visible to start");
  for (let i = 0; i < 24; i++) await b.gryce("ArrowRight"); // 24 * 7.5 = 180 deg
  const s = await state();
  assert.ok(!s.caretVisible, "the caret is on the far hemisphere after a half turn");
});

test("the far hemisphere really is not drawn: no text pixels after a half turn", async () => {
  await reset();
  await b.type("HELLO");
  // hide the overlay chrome (hud, toast): it is DOM text, not the balloon,
  // and its bright pixels would be mistaken for drawn glyphs
  await b.eval("for (const id of ['hud','toast']) document.querySelector('#'+id).style.display='none'");
  const front = await brightPixels();
  assert.ok(front > 0, "text is drawn when facing us");
  for (let i = 0; i < 24; i++) await b.gryce("ArrowRight");
  const back = await brightPixels();
  assert.equal(back, 0, "nothing bright is drawn when the text faces away");
});

test("clicking on the surface moves the caret there", async () => {
  await reset();
  await b.type("abcdefgh");
  const s0 = await state();
  // click near where the 2nd glyph is: project its lon/lat to the screen
  const target = s0.glyphs[2];
  const { x, y } = await b.eval(`(() => {
    const s = gryceState;
    const f = [Math.cos(s.view.lat0)*Math.sin(s.view.lon0), Math.sin(s.view.lat0), Math.cos(s.view.lat0)*Math.cos(s.view.lon0)];
    const right=[Math.cos(s.view.lon0),0,-Math.sin(s.view.lon0)];
    const up=[f[1]*right[2]-f[2]*right[1], f[2]*right[0]-f[0]*right[2], f[0]*right[1]-f[1]*right[0]];
    const cl=Math.cos(${target.lat});
    const n=[cl*Math.sin(${target.lon}),Math.sin(${target.lat}),cl*Math.cos(${target.lon})];
    const px=n[0]*right[0]+n[1]*right[1]+n[2]*right[2];
    const py=n[0]*up[0]+n[1]*up[1]+n[2]*up[2];
    return { x: (s.w/2 + px*s.radiusPx)/devicePixelRatio, y: (s.h/2 - py*s.radiusPx)/devicePixelRatio };
  })()`);
  await b.click(Math.round(x), Math.round(y));
  const s1 = await state();
  assert.ok(s1.caret > 0 && s1.caret < 8, `caret snapped near the click (got ${s1.caret})`);
});

test("C-b = is the comfort zoom: the field across the frame, font untouched", async () => {
  await reset();
  await b.type("wow");
  // a manual zoom and rotation, so "=" has something to undo
  await b.gryce("ArrowRight");
  await b.wheel(-300, { ctrl: true });
  const moved = await state();
  const ratio = moved.blocks[moved.active].ratio;
  await b.gryce("=");
  await frame();
  const s = await state();
  // "=" sets the zoom so the block's 80-column field spans the short side
  // (the same comfort zoom a double click or Tab gives), at the *current* ratio.
  assert.ok(fieldFillsShortSide(s, s.blocks[s.active]), "the field fills the short side");
  assert.equal(s.blocks[s.active].ratio, ratio, "the font is untouched (it is not a reset)");
});

test("a bare r types an r after the prefix refactor", async () => {
  await reset();
  await b.key("r");
  assert.equal((await state()).text, "r", "plain r is just a letter");
});

test("the graticule is drawn, and toggles off", async () => {
  await reset();
  await b.type("x");
  const on = await gridPixels();
  assert.ok(on > 1000, `graticule drawn when on (${on} px)`);
  await b.gryce("g");
  await frame();
  const off = await gridPixels();
  assert.ok(off < on / 5, `graticule mostly gone when off (${off} vs ${on})`);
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
  const halfWidth = (FIELD_COLUMNS / 2) * after.blocks[0].ratio;
  assert.ok(near(after.fieldAt.lon, after.blocks[0].origin.lon + halfWidth, 1e-12), "column 40 of the field");
  assert.ok(after.caret > 30, "the caret really did run on");
});

test("the view eases to a new line rather than snapping", async () => {
  await reset();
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

test("clicking places the caret and the view stays on the block's field", async () => {
  await reset();
  await b.type("abcdefghijklmnopqrstuvwxyz0123456789");
  await settle();
  const start = await state();
  // click on the first glyph: it is on screen because the view sits on the
  // field centre (column 40), which puts the buffer's start to the left
  const g = start.glyphs[0];
  const pt = await projectToScreen(g);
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

// project a {lon, lat} to screen px using the app's live view
async function projectToScreen(p) {
  return b.eval(`(() => {
    const s = gryceState, v = s.view;
    const cl0 = Math.cos(v.lat0);
    const f = [cl0*Math.sin(v.lon0), Math.sin(v.lat0), cl0*Math.cos(v.lon0)];
    const right = [Math.cos(v.lon0), 0, -Math.sin(v.lon0)];
    const up = [f[1]*right[2]-f[2]*right[1], f[2]*right[0]-f[0]*right[2], f[0]*right[1]-f[1]*right[0]];
    const cl = Math.cos(${p.lat});
    const n = [cl*Math.sin(${p.lon}), Math.sin(${p.lat}), cl*Math.cos(${p.lon})];
    const px = n[0]*right[0]+n[1]*right[1]+n[2]*right[2];
    const py = n[0]*up[0]+n[1]*up[1]+n[2]*up[2];
    return { x: (s.w/2 + px*s.radiusPx)/devicePixelRatio, y: (s.h/2 - py*s.radiusPx)/devicePixelRatio };
  })()`);
}

test("ctrl+click starts a new text block, and typing goes into it", async () => {
  await reset();
  await b.type("first");
  assert.equal((await state()).blocks.length, 1);

  // ctrl+click up and to the left of the text, on the surface
  const spot = { x: 300, y: 300 };
  await b.click(spot.x, spot.y, { ctrl: true });
  const after = await state();
  assert.equal(after.blocks.length, 2, "a second block exists");
  assert.equal(after.active, 1, "and it is the active one");
  assert.equal(after.blocks[1].text, "", "starting empty");
  assert.ok(after.blocks[1].caret === 0, "caret at its start");
  // a fresh block starts small: 0.5 degrees per glyph, as the hud reports
  assert.ok(Math.abs((after.blocks[1].ratio * 180) / Math.PI - 0.5) < 1e-9, "starts at 0.5 deg/glyph");

  await b.type("second");
  const typed = await state();
  assert.equal(typed.blocks[0].text, "first", "the first block is untouched");
  assert.equal(typed.blocks[1].text, "second", "typing went into the new block");
});

test("the new block is anchored where you clicked, not at the default origin", async () => {
  await reset();
  await b.type("here");
  await settle(); // the camera must be still before we project a point onto it
  const before = await state();
  const home = before.blocks[0].origin;
  assert.ok(before.view.following === false, "settled: nothing still moving");
  // click a little left of, and below, the view centre: on the front face, and
  // clearly away from the block's own origin, whatever the camera zoom is
  const at = await projectFraction(-0.18, 0.18);
  await b.click(Math.round(at.x), Math.round(at.y), { ctrl: true });
  const made = (await state()).blocks[1];
  assert.ok(Math.abs(made.origin.lon - home.lon) > 0.01, "anchored away in longitude");
  assert.ok(Math.abs(made.origin.lat - home.lat) > 0.01, "anchored away in latitude");
});

test("a plain click selects the nearest block to edit", async () => {
  await reset();
  await b.type("left");
  await settle();
  const first = (await state()).blocks[0];
  await b.click(300, 300, { ctrl: true }); // a second block, active
  await b.type("right");
  await settle();
  assert.equal((await state()).active, 1);
  // zoom out until both blocks are in shot: the view frames the active block's
  // own field at the comfort zoom, and the first block sits outside it
  for (let i = 0; i < 8; i++) await b.wheel(300, { ctrl: true });
  const before = await state();
  // click back on the first block's text; it should become active again
  const onFirst = await projectPoint(first.origin.lon, first.origin.lat);
  assert.ok(onFirst.x > 0 && onFirst.x < before.w, "the first block is on screen now");
  await b.click(Math.round(onFirst.x), Math.round(onFirst.y));
  const back = await state();
  assert.equal(back.active, 0, "the near block is now the one being edited");
  // and typing goes there, leaving the other alone
  await b.type("!");
  const typed = await state();
  assert.equal(typed.blocks[0].text, "!left", "typed at the caret in the first block");
  assert.equal(typed.blocks[1].text, "right", "second untouched");
});

test("double click picks the block, sets the caret, and takes its comfort zoom", async () => {
  await reset();
  await b.type("label");
  await settle();
  // zoom out, so the comfort zoom is a real change and the target glyph is well
  // inside the frame to click on
  for (let i = 0; i < 6; i++) await b.wheel(300, { ctrl: true });
  await frame();
  const before = await state();
  assert.ok(!fieldFillsShortSide(before, before.blocks[0]), "zoomed out, away from the comfort zoom");
  // double click the third caret slot (3 glyph widths in), not halfway between
  // two slots, so the nearest-caret snap is unambiguous
  const home = before.blocks[0].origin;
  const at = await projectPoint(home.lon + 3 * before.blocks[0].ratio, home.lat);
  assert.ok(at.x > 0 && at.x < before.w, "the target glyph is on screen");
  await b.dblclick(Math.round(at.x), Math.round(at.y));
  await settle();
  const after = await state();
  const b0 = after.blocks[0];
  assert.ok(near(after.caret, 3, 0.9), `caret landed on the click (got ${after.caret})`);
  // the comfort zoom puts the block's whole 80-column field across the short
  // side of the frame
  assert.ok(fieldFillsShortSide(after, b0), "the comfort zoom, a field across the frame");
  // and the view sits on the field's centre (column 40), not on the caret
  assert.ok(near(after.view.lon0, after.fieldAt.lon, 1e-9), "centred on the field");
  assert.ok(near(after.view.lat0, after.fieldAt.lat, 1e-4), "at the insertion point's line");
  assert.equal(after.view.following, false, "the ease finished, so nothing is still moving");
});

test("double click does not zoom out to fit a long block", async () => {
  await reset();
  // A block longer than the 80-column field, so "fit the whole text" and "the
  // comfort zoom" are genuinely different zooms: fitting every column would be
  // less than half the comfort zoom.
  await b.type("short ".repeat(30).trim());
  await settle();
  // Zoom in PAST the comfort zoom, so the double-click has to bring the zoom
  // back to the comfort zoom rather than hold where it is. Without this a
  // double-click that did nothing would leave the count already correct and the
  // test would pass while covering nothing.
  for (let i = 0; i < 5; i++) await b.wheel(-300, { ctrl: true });
  await settle();
  const before = await state();
  assert.ok(!fieldFillsShortSide(before, before.blocks[0]), "zoomed in, past the comfort zoom");

  // Double-click a point that is actually on screen. The view is pinned to the
  // field centre (column 40, text.fieldAim), so the block's ORIGIN is far off
  // the left edge of the frame; the field centre is the point under the pointer.
  // (The old version of this test aimed at origin + ratio, which lands off the
  // window -- the browser never delivered it, so the handler never ran.)
  const at = await projectPoint(before.fieldAt.lon, before.fieldAt.lat);
  assert.ok(at.x > 0 && at.x < before.w && at.y > 0 && at.y < before.h, "the target is on screen");
  await b.dblclick(Math.round(at.x), Math.round(at.y));
  await settle();

  const after = await state();
  const b0 = after.blocks[after.active];
  // It settled on the comfort zoom: the whole 80-column field across the frame.
  assert.ok(fieldFillsShortSide(after, b0), "the comfort zoom, a field across the frame");
  // and it did NOT fall to fit the whole block. The zoom that would fit every
  // glyph on screen is min(w,h) / (glyphs * ratio * radiusPx-per-unit-camZoom);
  // the block is far longer than the field, so that zoom is well below the
  // comfort zoom. Assert the actual zoom is above it -- the regression this test
  // is named for is one that framed the whole thing and zoomed right out.
  assert.ok(after.glyphs.length > FIELD_COLUMNS, "the block is longer than the field");
  const radiusPerZoom = after.radiusPx / after.view.camZoom;
  const fitAllZoom = Math.min(after.w, after.h) / (after.glyphs.length * b0.ratio * radiusPerZoom);
  assert.ok(after.view.camZoom > fitAllZoom * 1.2, `did not zoom out to fit the block (${after.view.camZoom.toFixed(2)} vs fit ${fitAllZoom.toFixed(2)})`);
  // and the view sits on the field centre, so the buffer's start is on screen
  assert.ok(near(after.view.lon0, after.fieldAt.lon, 1e-9), "on the field centre");
});

test("Tab lands on the next block at its own comfort zoom", async () => {
  await reset();
  await b.type("one");
  await b.gryce("c"); // a second block
  await b.type("two");
  // give the two blocks different font scales, so one zoom cannot suit both
  for (let i = 0; i < 15; i++) await b.gryce("+");
  await settle();
  const grown = await state();
  assert.equal(grown.active, 1);
  await b.gryce("n");
  await settle();
  const first = await state();
  assert.equal(first.active, 0, "Tab cycled to the other block");
  assert.ok(fieldFillsShortSide(first, first.blocks[0]), "its own comfort zoom");
  assert.ok(near(first.view.lon0, first.fieldAt.lon, 1e-9), "settled on its field centre");
  await b.gryce("n");
  await settle();
  const second = await state();
  assert.equal(second.active, 1, "and back again");
  assert.ok(fieldFillsShortSide(second, second.blocks[1]), "the grown block's comfort zoom");
  assert.ok(second.view.camZoom < first.view.camZoom, "which is smaller, since its font is larger");
  assert.ok(near(second.view.lon0, second.fieldAt.lon, 1e-9), "settled on its field centre");
});

test("the size steps are finer once the camera is zoomed in", async () => {
  await reset();
  await b.type("abc");
  await settle();
  const atReadingZoom = await state();
  await b.gryce("+");
  const stepAtReading = (await state()).blocks[0].ratio / atReadingZoom.blocks[0].ratio;
  // zoom in a long way, then step the font again
  for (let i = 0; i < 25; i++) await b.wheel(-300, { ctrl: true });
  const zoomed = await state();
  assert.ok(zoomed.view.camZoom > atReadingZoom.view.camZoom, "we are zoomed in");
  await b.gryce("+");
  const stepZoomed = (await state()).blocks[0].ratio / zoomed.blocks[0].ratio;
  assert.ok(stepZoomed < stepAtReading, `finer when zoomed in (${stepZoomed.toFixed(3)} < ${stepAtReading.toFixed(3)})`);
  // and the wheel itself likewise moves the zoom by a smaller fraction
  const near = (await state()).view.camZoom;
  await b.wheel(-100, { ctrl: true });
  const wheelFrac = (await state()).view.camZoom / near;
  const out = await state();
  await b.wheel(+100, { ctrl: true });
  const wheelFracOut = (await state()).view.camZoom / out.view.camZoom;
  assert.ok(wheelFracOut > 0.9, `a notch still moves the zoom (${wheelFracOut.toFixed(3)})`);
  assert.ok(wheelFrac < 1.1, `but gently (${wheelFrac.toFixed(3)})`);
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
  assert.ok(near(atRest.atlas.scale, 1, 0.2), `near 1:1 at rest (scale ${atRest.atlas.scale})`);
  const cellFor = (s) => s.atlas.cellW; // cell width in texels
  const advanceDev = (s) => s.blocks[0].ratio * s.radiusPx; // on-screen advance, device px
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

test("only the active block carries the caret; all blocks are drawn", async () => {
  await reset();
  await b.type("AAA");
  const one = await brightPixels();
  // a second block near the first: at the comfort zoom a fresh 0.5 deg/glyph
  // block reads at the same apparent size, and both sit in the one field
  await b.click(300, 300, { ctrl: true });
  await b.type("BBBB");
  await settle();
  await frame();
  const two = await brightPixels();
  assert.ok(two > one, "more ink on the balloon with a second block");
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

async function projectPoint(lon, lat) {
  return b.eval(`(() => {
    const s = gryceState, v = s.view;
    const cl0 = Math.cos(v.lat0);
    const f = [cl0*Math.sin(v.lon0), Math.sin(v.lat0), cl0*Math.cos(v.lon0)];
    const right = [Math.cos(v.lon0), 0, -Math.sin(v.lon0)];
    const up = [f[1]*right[2]-f[2]*right[1], f[2]*right[0]-f[0]*right[2], f[0]*right[1]-f[1]*right[0]];
    const cl = Math.cos(${lat});
    const n = [cl*Math.sin(${lon}), Math.sin(${lat}), cl*Math.cos(${lon})];
    const px = n[0]*right[0]+n[1]*right[1]+n[2]*right[2];
    const py = n[0]*up[0]+n[1]*up[1]+n[2]*up[2];
    return { x: (s.w/2 + px*s.radiusPx)/devicePixelRatio, y: (s.h/2 - py*s.radiusPx)/devicePixelRatio };
  })()`);
}

test("Escape is Neovim's; the prefix takes back an empty block", async () => {
  await reset();
  await b.type("keep");
  await b.gryce("c");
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

// --- clipboard ------------------------------------------------------------

test("ctrl+c copies the block, and ctrl+v inserts it at the caret", async () => {
  await reset();
  await b.type("clip me");
  await b.key("Escape");
  await b.key("c", { ctrl: true }); // gryce's copy (Neovim registers are M6)
  await b.eval("new Promise(r => setTimeout(r, 50))");
  assert.equal(await b.clipboardText(), "clip me", "ctrl+c put the block on the clipboard");
  // paste into a fresh block, so we can tell the two apart
  await b.key("i"); // back to insert
  await b.click(300, 300, { ctrl: true });
  await b.key("v", { ctrl: true });
  await b.eval("new Promise(r => setTimeout(r, 150))"); // paste is async
  await settle();
  const s = await state();
  assert.equal(s.blocks[1].text, "clip me", "the clipboard text landed in the new block");
});

test("paste goes in at the caret, not at the end", async () => {
  await reset();
  await b.type("XY");
  await b.key("Escape");
  await b.key("0"); // to the start
  await b.key("l"); // one to the right
  await b.eval("window.__clipboard.value = 'MM'");
  await b.key("i");
  await b.key("v", { ctrl: true });
  await b.eval("new Promise(r => setTimeout(r, 120))");
  assert.equal((await state()).text, "XMMY", "pasted between X and Y");
});

// --- save / load ----------------------------------------------------------

test("the published doc is the whole document, ready to save", async () => {
  await reset();
  await b.type("save me");
  await b.click(300, 300, { ctrl: true });
  await b.type("second");
  const doc = (await state()).doc;
  assert.equal(doc.gryce, 1, "versioned");
  assert.equal(doc.blocks.length, 2);
  assert.equal(doc.blocks[0].text, "save me");
  assert.equal(doc.blocks[1].text, "second");
  assert.ok(doc.blocks[0].ratio > 0, "each block records its font scale");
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
  await b.eval("new Promise(r => setTimeout(r, 80))");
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
  await b.eval("new Promise(r => setTimeout(r, 150))");
  const s = await state();
  assert.equal(s.blocks.length, 2, "the loaded blocks replaced what was there");
  assert.equal(s.blocks[0].text, "loaded one");
  assert.equal(s.blocks[1].text, "loaded two");
  assert.equal(s.active, 1);
  assert.equal(s.blocks[0].ratio, 0.06, "the loaded font scale came through");
});

// --- the ":" command line, reading and writing files by name ---------------

// Type ":" then a command, and press Enter. Mirrors how a person drives it:
// ":" only reaches the command line from *normal* mode, so drop out of insert
// first if we are in it (a person would press Escape the same way).
async function ex(line) {
  // gryce's command line is behind the prefix now (keymap-proposal §3): bare ":"
  // is Neovim's own, and "C-b :" is gryce's. Drop to Neovim's normal mode first,
  // as a person would -- the tests assert normal mode is where a command leaves
  // you, and gryce's line is local chrome that never changes Neovim's mode.
  if ((await state()).mode !== "normal") {
    await b.key("Escape");
    await frame();
  }
  await b.gryce(":");
  await b.type(line);
  await b.key("Enter");
  await frame();
}

// the sandbox dir the file API is rooted at, for reading back what ":w" wrote
const SANDBOX = process.env.GRYCE_SANDBOX || "";

test("C-b : opens gryce's command line, and Escape closes it", async () => {
  await reset();
  await b.key("Escape"); // insert -> normal
  await frame();
  assert.equal((await state()).mode, "normal");
  await b.gryce(":"); // the prefix reaches gryce's line
  await frame();
  const open = await state();
  assert.equal(open.mode, "command", "in command mode");
  assert.equal(open.cmdline.line, "", "with an empty line");
  // the line is a real DOM element, shown while in command mode
  assert.ok(await b.eval("document.querySelector('#cmdline').hasAttribute('data-show')"), "the line is visible");
  await b.key("Escape");
  await frame();
  assert.equal((await state()).mode, "normal", "Escape backs out to normal");
  assert.ok(!(await b.eval("document.querySelector('#cmdline').hasAttribute('data-show')")), "and hides the line");
});

test("a bare ':' is Neovim's, not gryce's", async () => {
  // keymap-proposal §3: ":" forwards to Neovim; gryce's own line is C-b :.
  await reset();
  await b.key("Escape"); // insert -> normal, where ":" means command mode
  await frame();
  await b.key(":");
  await frame();
  const s = await state();
  assert.equal(s.cmdline.open, false, "gryce's own line did not open");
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

test("typing on gryce's command line edits it", async () => {
  await reset();
  await b.key("Escape");
  await b.gryce(":");
  await b.type("e hello.c");
  const typed = await state();
  assert.equal(typed.cmdline.line, "e hello.c", "the line holds what was typed");
  assert.equal(typed.text, "", "and none of it went into the buffer");
  await b.key("Escape"); // leave the line as we found it, not open
  await frame();
});

test(":e reads a file by name into the active block", async () => {
  await reset();
  assert.ok(SANDBOX, "the runner provided a sandbox dir");
  const name = "read-me.txt";
  const body = "hello from a file\nsecond line";
  const fs = await import("node:fs");
  fs.writeFileSync(`${SANDBOX}/${name}`, body);
  await ex(`e ${name}`);
  // the read is async; give it a beat, then check it landed
  await b.eval("new Promise(r => setTimeout(r, 150))");
  const after = await state();
  assert.equal(after.blocks[0].text, body, "the file's text is in the buffer");
  assert.equal(after.blocks[0].path, name, "and the block remembers the name");
  assert.equal(after.blocks[0].dirty, false, "a freshly read block is not dirty");
  assert.equal(after.mode, "normal", "running a command leaves command mode");
});

test(":w writes the buffer to a file by name", async () => {
  await reset();
  const name = "written-by-gryce.txt";
  await b.type("written on the balloon");
  await b.key("Escape"); // to normal
  await b.gryce(":"); // gryce's line (bare ":" is Neovim's now)
  await b.type(`w ${name}`);
  await b.key("Enter");
  await b.eval("new Promise(r => setTimeout(r, 200))");
  const fs = await import("node:fs");
  const onDisk = fs.readFileSync(`${SANDBOX}/${name}`, "utf8");
  assert.equal(onDisk, "written on the balloon", "the file on disk has the buffer");
  const after = await state();
  assert.equal(after.blocks[0].path, name, "the block now names the file");
  assert.equal(after.blocks[0].dirty, false, "and is no longer dirty");
});

test(":w with no name writes back to the block's own file", async () => {
  await reset();
  const name = "named-once.txt";
  const fs = await import("node:fs");
  fs.writeFileSync(`${SANDBOX}/${name}`, "original");
  await ex(`e ${name}`);
  await b.eval("new Promise(r => setTimeout(r, 150))");
  await b.key("i"); // after ":" we are in normal mode; go back to insert
  await b.type("plus ");
  await b.key("Escape");
  await ex("w"); // no name: writes back to named-once.txt
  await b.eval("new Promise(r => setTimeout(r, 200))");
  assert.equal(fs.readFileSync(`${SANDBOX}/${name}`, "utf8"), "plus original", "wrote back to its own name");
});

test(":wq writes the file and clears the block", async () => {
  await reset();
  const name = "and-quit.txt";
  await b.type("write me then go");
  await ex(`wq ${name}`);
  await b.eval("new Promise(r => setTimeout(r, 200))");
  const fs = await import("node:fs");
  assert.equal(fs.readFileSync(`${SANDBOX}/${name}`, "utf8"), "write me then go", "the file was written");
  const after = await state();
  assert.equal(after.blocks[0].text, "", "and the block was cleared");
  assert.equal(after.blocks[0].path, null, "and its name forgotten");
});

test(":e of a missing file reports it and changes nothing", async () => {
  await reset();
  await b.type("keep me");
  await b.key("Escape");
  await ex("e does-not-exist.c");
  await b.eval("new Promise(r => setTimeout(r, 150))");
  const after = await state();
  assert.equal(after.blocks[0].text, "keep me", "the buffer is untouched");
  assert.ok(after.cmdline.error, "and the line shows the error");
});

test("an unknown command is reported, not run", async () => {
  await reset();
  await b.type("safe");
  await b.key("Escape");
  await ex("frobnicate");
  const after = await state();
  assert.match(after.cmdline.error, /not a command/);
  assert.equal(after.blocks[0].text, "safe", "nothing happened to the buffer");
});

test(":e refuses to discard unsaved changes unless banged", async () => {
  await reset();
  await b.type("unsaved work");
  await b.key("Escape");
  await ex("e other.c");
  await b.eval("new Promise(r => setTimeout(r, 150))");
  const refused = await state();
  assert.equal(refused.blocks[0].text, "unsaved work", "the dirty buffer is kept");
  assert.match(refused.cmdline.error, /unsaved/);
});

test(":q clears the buffer; :q! discards a dirty one", async () => {
  await reset();
  await b.type("something");
  await b.key("Escape");
  await ex("q");
  const refused = await state();
  assert.equal(refused.blocks[0].text, "something", "a dirty buffer is not quit");
  await ex("q!");
  const gone = await state();
  assert.equal(gone.blocks[0].text, "", "forced quit clears it");
  assert.equal(gone.blocks[0].path, null, "and forgets the file name");
});

// --- the keymap refactor: prefix, Neovim by default, Electron menu ----------

test("a plain key goes to Neovim (the bridge is the editor)", async () => {
  await reset(); // leaves us in insert mode
  await b.type("hi");
  const s = await state();
  assert.equal(s.text, "hi", "Neovim received the keys");
  assert.equal(s.mode, "insert", "and is in insert mode");
});

test("a font step keeps the text's on-screen size (proportional compensation)", async () => {
  await reset();
  await b.type("measure");
  await settle();
  const before = await state();
  const b0 = before.blocks[before.active];
  const size0 = b0.ratio * before.view.camZoom; // apparent size
  await b.gryce("+"); // grow the font
  const after = await state();
  const b1 = after.blocks[after.active];
  const size1 = b1.ratio * after.view.camZoom;
  assert.ok(b1.ratio > b0.ratio, "the font grew");
  assert.ok(after.view.camZoom < before.view.camZoom, "the camera zoomed out to compensate");
  assert.ok(Math.abs(size0 - size1) < 1e-9, `the apparent size held (${size0} vs ${size1})`);
  // and it is reversible
  await b.gryce("-");
  const back = await state();
  assert.ok(Math.abs(back.blocks[back.active].ratio - b0.ratio) < 1e-12, "font back");
  assert.ok(Math.abs(back.view.camZoom - before.view.camZoom) < 1e-9, "zoom back");
});

test("alt+wheel steps the font like the prefix does", async () => {
  await reset();
  await b.type("x");
  const before = await state();
  await b.wheel(-100, { alt: true }); // wheel up = grow
  const after = await state();
  assert.ok(after.blocks[after.active].ratio > before.blocks[before.active].ratio, "the font grew");
});

test("the prefix creates and deletes blocks without touching Neovim's text", async () => {
  await reset();
  await b.type("keep me");
  await b.gryce("c"); // a new, empty block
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
  await b.gryce("c"); // C-b then c: a block, not the character c
  const s = await state();
  assert.equal(s.blocks.length, 2, "a block was made");
  assert.equal(s.blocks[1].text, "", "and nothing was typed into it");
});

test("shift+drag selects in Neovim instead of rotating the balloon", async () => {
  await reset();
  await b.type("hello world");
  await settle();
  const before = await state();
  // a point near the block's start, and a drag to the right along the line
  const at = await projectPoint(before.blocks[0].origin.lon, before.blocks[0].origin.lat);
  // shift hands the drag to Neovim (keymap-proposal §4): a visual selection, and
  // the balloon must not rotate. The modifier has to travel on the mouse events.
  await b.drag(Math.round(at.x), Math.round(at.y), Math.round(at.x) + 14, Math.round(at.y), 5, { shift: true });
  await frame();
  const after = await state();
  assert.equal(after.nvimMode, "v", "Neovim is in visual mode");
  assert.equal(after.view.lon0, before.view.lon0, "the balloon did not rotate");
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

// count pixels brighter than the background but dimmer than the text: the grid
async function gridPixels() {
  const p = await b.pixels();
  let n = 0;
  for (let i = 0; i < p.data.length; i += 4) {
    const g = p.data[i + 1];
    if (g > 12 && g < 40) n++;
  }
  return n;
}

// count pixels bright enough to be text
async function brightPixels() {
  // The overlay chrome (hud, toast) is DOM text, not the balloon; its bright
  // pixels would be counted as drawn glyphs, so hide it first.
  await b.eval("for (const id of ['hud','toast']) { const el=document.querySelector('#'+id); if (el) el.style.display='none'; }");
  const p = await b.pixels();
  let n = 0;
  for (let i = 0; i < p.data.length; i += 4) if (p.data[i + 1] > 140) n++;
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
  // the press is a drag-start; the release is where gryce decides it was a
  // click and which block it hit, so the route lives on the "up" line.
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
  // wait for the batched flush (the renderer schedules it ~150ms after input)
  await b.eval("new Promise(r => setTimeout(r, 500))");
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
  await b.gryce("c");
  // gryceState is published per frame and the buffer ids are set when the focus
  // job runs, so poll until both settle (bounded in wall-clock, not frames: the
  // frame rate is not ours to rely on).
  let withB = await state();
  for (let i = 0; i < 80 && !(withB.blocks.length === 2 && withB.nvBufs[0] != null && withB.nvBufs[1] != null); i++) {
    await b.eval("new Promise(r => setTimeout(r, 25))");
    withB = await state();
  }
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
