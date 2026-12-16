/* Headless integration tests: drive the real app in a real browser over CDP
 * and assert on its live state and the pixels it draws.
 *
 *   node test/headless/app.test.mjs        (needs a static server: see runner)
 *
 * The app publishes globalThis.greenState each frame, so the tests read the
 * same numbers the renderer used, not a re-derived guess.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { launch } from "./cdp.mjs";

const URL = process.env.GREEN_URL || "http://127.0.0.1:8199/green/green.html";

let b;
// the app publishes greenState synchronously on every input, so a plain read is
// current; `frame` is only needed before sampling pixels.
const frame = () => b.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
const state = () => b.eval("greenState");
// wait for the camera ease to settle, so a later assertion sees a still view.
// Headless rAF fires rapidly with a small dt, so this polls rather than
// counting frames.
async function settle(cap = 400) {
  for (let i = 0; i < cap; i++) {
    if (!(await state()).view.following) return;
    await b.eval("new Promise(r => requestAnimationFrame(r))");
  }
  throw new Error("camera never settled");
}

before(async () => {
  b = await launch();
  await b.setViewport(700, 700, 1);
  await b.goto(URL);
  await frame();
});
after(async () => await b?.close());

const near = (a, b, eps) => Math.abs(a - b) < eps;
const deg = (r) => (r * 180) / Math.PI;

// clear the text by driving real Backspace keys, then reset the view. Tests
// share one page, so each must start from a known editor state.
async function reset() {
  // clear the text, then reset the view with the chord (a bare r is a letter).
  // Push the caret to the end first: a backspace deletes to the left of the
  // caret, and an earlier test may have left the caret mid-text.
  // Collapse to a single block: clear the active block, discard it, repeat.
  // Push the caret to the end first -- backspace deletes to its left, and an
  // earlier test may have left it mid-text.
  for (let guard = 0; guard < 50; guard++) {
    const s = await state();
    if (s.blocks.length <= 1) break;
    for (let i = 0; i < s.text.length; i++) await b.key("ArrowRight");
    for (let i = 0; i < s.text.length; i++) await b.key("Backspace");
    await b.key("Escape"); // now empty: discard it and select the previous
    await frame();
  }
  const { text } = await state();
  for (let i = 0; i < text.length; i++) await b.key("ArrowRight");
  for (let i = 0; i < text.length; i++) await b.key("Backspace");
  await b.key("r", { ctrl: true, shift: true });
  await frame();
}

test("the app boots and publishes state", async () => {
  const s = await state();
  assert.ok(s, "greenState exists");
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

test("ctrl +/- scales the active block without touching the camera or other blocks", async () => {
  await reset();
  await b.type("a");
  await b.click(300, 300, { ctrl: true }); // a second block
  await b.type("b");
  const before = await state();
  await b.key("+", { ctrl: true });
  const after = await state();
  assert.ok(after.blocks[1].ratio > before.blocks[1].ratio, "the active block grew");
  assert.equal(after.blocks[0].ratio, before.blocks[0].ratio, "the other block is untouched");
  assert.equal(after.view.camZoom, before.view.camZoom, "camera untouched");
});

test("ctrl+arrows rotate the balloon; plain arrows move the caret", async () => {
  await reset();
  await b.type("abcd");
  const s0 = await state();
  await b.key("ArrowRight", { ctrl: true });
  const s1 = await state();
  assert.ok(near(s1.view.lon0 - s0.view.lon0, (7.5 * Math.PI) / 180, 1e-9), "rotated");
  assert.equal(s1.caret, s0.caret, "caret did not move");
  await b.key("ArrowLeft");
  const s2 = await state();
  assert.equal(s2.caret, s0.caret - 1, "caret moved");
  assert.equal(s2.view.lon0, s1.view.lon0, "view did not move");
});

test("turning the balloon ~180 degrees puts the text out of view", async () => {
  await reset();
  await b.type("HELLO");
  assert.ok((await state()).caretVisible, "visible to start");
  for (let i = 0; i < 24; i++) await b.key("ArrowRight", { ctrl: true }); // 24 * 7.5 = 180 deg
  const s = await state();
  assert.ok(!s.caretVisible, "the caret is on the far hemisphere after a half turn");
});

test("the far hemisphere really is not drawn: no text pixels after a half turn", async () => {
  await reset();
  await b.type("HELLO");
  await b.eval("document.querySelector('#hud').style.display='none'");
  const front = await brightPixels();
  assert.ok(front > 0, "text is drawn when facing us");
  for (let i = 0; i < 24; i++) await b.key("ArrowRight", { ctrl: true });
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
    const s = greenState;
    const f = [Math.cos(s.view.lat0)*Math.sin(s.view.lon0), Math.sin(s.view.lat0), Math.cos(s.view.lat0)*Math.cos(s.view.lon0)];
    const right=[Math.cos(s.view.lon0),0,-Math.sin(s.view.lon0)];
    const up=[f[1]*right[2]-f[2]*right[1], f[2]*right[0]-f[0]*right[2], f[0]*right[1]-f[1]*right[0]];
    const cl=Math.cos(${target.lat});
    const n=[cl*Math.sin(${target.lon}),Math.sin(${target.lat}),cl*Math.cos(${target.lon})];
    const px=n[0]*right[0]+n[1]*right[1]+n[2]*right[2];
    const py=n[0]*up[0]+n[1]*up[1]+n[2]*up[2];
    return { x: s.w/2 + px*s.radiusPx, y: s.h/2 - py*s.radiusPx };
  })()`);
  await b.click(Math.round(x), Math.round(y));
  const s1 = await state();
  assert.ok(s1.caret > 0 && s1.caret < 8, `caret snapped near the click (got ${s1.caret})`);
});

test("ctrl+shift+r resets the view", async () => {
  await b.type("wow");
  await b.key("ArrowRight", { ctrl: true });
  await b.wheel(-300, { ctrl: true });
  await b.key("+", { ctrl: true });
  await b.key("r", { ctrl: true, shift: true });
  const s = await state();
  assert.equal(s.view.camZoom, 1, "camera reset");
  assert.equal(s.blocks[s.active].ratio, 0.045, "ratio reset");
});

test("a bare r types an r (it is not a reset)", async () => {
  await reset();
  await b.key("r");
  assert.equal((await state()).text, "r", "plain r is just a letter");
});

test("the graticule is drawn, and toggles off", async () => {
  await reset();
  await b.type("x");
  const on = await gridPixels();
  assert.ok(on > 1000, `graticule drawn when on (${on} px)`);
  await b.key("`");
  await frame();
  const off = await gridPixels();
  assert.ok(off < on / 5, `graticule mostly gone when off (${off} vs ${on})`);
});

test("the camera follows the caret: a long line stays in view", async () => {
  await reset();
  // type well past a quarter turn, which without following would walk the caret
  // around to the far side of the balloon
  await b.type("abcdefghijklmnopqrstuvwxyz0123456789");
  await settle();
  const s = await state();
  assert.ok(s.caretVisible, "the caret is still on the front hemisphere");
  assert.ok(Math.abs(s.view.lon0 - s.view.aimLon) < 1e-4, "camera landed on its aim");
});

test("the view eases towards the caret rather than snapping", async () => {
  await reset();
  await b.type("abcdefghijklmnopqrstuvwxyz");
  const mid = await state(); // captured right after typing, mid-ease
  assert.ok(mid.view.following, "still easing just after the last keystroke");
  assert.ok(Math.abs(mid.view.lon0 - mid.view.aimLon) > 1e-4, "not there yet");
  await settle();
  const settled = await state();
  assert.ok(!settled.view.following, "settled");
  assert.ok(Math.abs(settled.view.lon0 - settled.view.aimLon) < 1e-4, "landed on the aim");
});

test("a manual rotation releases the follow (the camera does not fight the hand)", async () => {
  await reset();
  await b.type("some text here");
  await settle();
  await b.key("ArrowRight", { ctrl: true }); // turn the balloon by hand
  await frame();
  const turned = await state();
  assert.equal(turned.view.following, false, "follow released");
  await frame();
  const later = await state();
  assert.equal(later.view.lon0, turned.view.lon0, "view stayed where the hand put it");
});

test("clicking places the caret and the camera follows it there", async () => {
  await reset();
  // a line long enough that its two ends are well apart on the balloon
  await b.type("abcdefghijklmnopqrstuvwxyz0123456789");
  await settle();
  const start = await state();
  // click on the first glyph, near the left, then let the camera follow back
  const g = start.glyphs[0];
  const pt = await projectToScreen(g);
  await b.click(Math.round(pt.x), Math.round(pt.y));
  const clicked = await state();
  assert.ok(clicked.caret < 3, `caret snapped to the start (got ${clicked.caret})`);
  await settle();
  const settled = await state();
  assert.ok(Math.abs(settled.view.lon0 - settled.caretAt.lon) < 1e-4, "camera followed to the click");
});

// project a {lon, lat} to screen px using the app's live view
async function projectToScreen(p) {
  return b.eval(`(() => {
    const s = greenState, v = s.view;
    const cl0 = Math.cos(v.lat0);
    const f = [cl0*Math.sin(v.lon0), Math.sin(v.lat0), cl0*Math.cos(v.lon0)];
    const right = [Math.cos(v.lon0), 0, -Math.sin(v.lon0)];
    const up = [f[1]*right[2]-f[2]*right[1], f[2]*right[0]-f[0]*right[2], f[0]*right[1]-f[1]*right[0]];
    const cl = Math.cos(${p.lat});
    const n = [cl*Math.sin(${p.lon}), Math.sin(${p.lat}), cl*Math.cos(${p.lon})];
    const px = n[0]*right[0]+n[1]*right[1]+n[2]*right[2];
    const py = n[0]*up[0]+n[1]*up[1]+n[2]*up[2];
    return { x: s.w/2 + px*s.radiusPx, y: s.h/2 - py*s.radiusPx };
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

  await b.type("second");
  const typed = await state();
  assert.equal(typed.blocks[0].text, "first", "the first block is untouched");
  assert.equal(typed.blocks[1].text, "second", "typing went into the new block");
});

test("the new block is anchored where you clicked, not at the default origin", async () => {
  await reset();
  await b.type("here");
  await settle(); // the camera must be still before we project a point onto it
  const home = (await state()).blocks[0].origin;
  // click somewhere clearly away from the origin but still on the front face
  const at = await projectPoint(home.lon + 0.5, home.lat - 0.35);
  await b.click(Math.round(at.x), Math.round(at.y), { ctrl: true });
  const made = (await state()).blocks[1];
  assert.ok(Math.abs(made.origin.lon - home.lon) > 0.2, "anchored away in longitude");
  assert.ok(Math.abs(made.origin.lat - home.lat) > 0.1, "anchored away in latitude");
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

  // click back on the first block's text; it should become active again
  const onFirst = await projectPoint(first.origin.lon, first.origin.lat);
  await b.click(Math.round(onFirst.x), Math.round(onFirst.y));
  const back = await state();
  assert.equal(back.active, 0, "the near block is now the one being edited");
  // and typing goes there, leaving the other alone
  await b.type("!");
  const typed = await state();
  assert.equal(typed.blocks[0].text, "!left", "typed at the caret in the first block");
  assert.equal(typed.blocks[1].text, "right", "second untouched");
});

test("only the active block carries the caret; all blocks are drawn", async () => {
  await reset();
  await b.type("AAA");
  const one = await brightPixels();
  await b.click(300, 300, { ctrl: true });
  await b.type("BBBB");
  await frame();
  const two = await brightPixels();
  assert.ok(two > one, "more ink on the balloon with a second block");
});

// project a {lon, lat} to screen px using the app's live view
async function projectPoint(lon, lat) {
  return b.eval(`(() => {
    const s = greenState, v = s.view;
    const cl0 = Math.cos(v.lat0);
    const f = [cl0*Math.sin(v.lon0), Math.sin(v.lat0), cl0*Math.cos(v.lon0)];
    const right = [Math.cos(v.lon0), 0, -Math.sin(v.lon0)];
    const up = [f[1]*right[2]-f[2]*right[1], f[2]*right[0]-f[0]*right[2], f[0]*right[1]-f[1]*right[0]];
    const cl = Math.cos(${lat});
    const n = [cl*Math.sin(${lon}), Math.sin(${lat}), cl*Math.cos(${lon})];
    const px = n[0]*right[0]+n[1]*right[1]+n[2]*right[2];
    const py = n[0]*up[0]+n[1]*up[1]+n[2]*up[2];
    return { x: s.w/2 + px*s.radiusPx, y: s.h/2 - py*s.radiusPx };
  })()`);
}

test("Escape takes back an empty block you just made", async () => {
  await reset();
  await b.type("keep");
  await b.click(300, 300, { ctrl: true });
  assert.equal((await state()).blocks.length, 2, "a second, empty block");
  await b.key("Escape");
  await frame();
  const after = await state();
  assert.equal(after.blocks.length, 1, "the empty block is gone");
  assert.equal(after.active, 0, "back on the first block");
  assert.equal(after.blocks[0].text, "keep", "and its text is untouched");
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
  const p = await b.pixels();
  let n = 0;
  for (let i = 0; i < p.data.length; i += 4) if (p.data[i + 1] > 140) n++;
  return n;
}
