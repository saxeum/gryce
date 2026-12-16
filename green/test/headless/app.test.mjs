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
  for (let i = 0; i < 200; i++) {
    const s = await state();
    if (!s.text) break;
    await b.key("Backspace");
  }
  await b.key("r");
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
  assert.equal(after.view.ratio, before.view.ratio, "ratio untouched");
  assert.ok(after.radiusPx > before.radiusPx, "the balloon grew on screen");
});

test("ctrl +/- changes the ratio but not the camera zoom", async () => {
  await reset();
  const before = await state();
  await b.key("+", { ctrl: true });
  const after = await state();
  assert.ok(after.view.ratio > before.view.ratio, "ratio grew");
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

test("r resets the view", async () => {
  await b.type("wow");
  await b.key("ArrowRight", { ctrl: true });
  await b.wheel(-300, { ctrl: true });
  await b.key("+", { ctrl: true });
  await b.key("r");
  const s = await state();
  assert.equal(s.view.camZoom, 1, "camera reset");
  assert.equal(s.view.ratio, 0.045, "ratio reset");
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
