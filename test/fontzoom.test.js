/* Unit tests for the font step's camera compensation (keymap-proposal §4a): a
 * font step keeps the text's on-screen size, i.e. ratio * camZoom is invariant. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as v from "../src/renderer/view.js";
import * as t from "../src/renderer/text.js";

const size = (ratio, camZoom) => ratio * camZoom; // on-screen apparent size

test("a font step holds the apparent size (proportional)", () => {
  const r0 = t.RATIO.default;
  const z0 = v.comfortZoom(r0);
  // grow then shrink via the pure stepRatio, compensating each time
  const r1 = t.stepRatio(r0, +1);
  const z1 = v.compensateFont(z0, r0, r1);
  assert.ok(Math.abs(size(r0, z0) - size(r1, z1)) < 1e-12, "size held when growing");

  const r2 = t.stepRatio(r1, -1);
  const z2 = v.compensateFont(z1, r1, r2);
  assert.ok(Math.abs(size(r1, z1) - size(r2, z2)) < 1e-12, "size held when shrinking");
});

test("compensation is reversible: + then - returns the zoom", () => {
  const z0 = 3.7; // a hand-zoomed view, not the comfort zoom
  const r0 = t.RATIO.default;
  const r1 = t.stepRatio(r0, +1);
  const r2 = t.stepRatio(r1, -1);
  const z1 = v.compensateFont(z0, r0, r1);
  const z2 = v.compensateFont(z1, r1, r2);
  assert.ok(Math.abs(z2 - z0) < 1e-12, `zoom returned (${z2} vs ${z0})`);
  assert.ok(Math.abs(r2 - r0) < 1e-12, "and the font too");
});

test("compensation keeps a manual zoom: it is not the comfort zoom", () => {
  const r0 = t.RATIO.default;
  const hand = v.comfortZoom(r0) * 2; // zoomed in by hand
  const r1 = t.stepRatio(r0, +1);
  const z1 = v.compensateFont(hand, r0, r1);
  assert.notEqual(z1, v.comfortZoom(r1), "did not snap to comfort");
  assert.ok(Math.abs(z1 / hand - r0 / r1) < 1e-12, "scaled by the inverse font ratio");
});

test("compensation clamps at the camera limits", () => {
  const r0 = t.RATIO.min;
  const z0 = v.LIMITS.camMax;
  const r1 = t.stepRatio(r0, -1); // smaller font wants a larger zoom than the max
  const z1 = v.compensateFont(z0, r0, r1);
  assert.equal(z1, v.LIMITS.camMax, "held at the camera maximum");
});

test("a zero ratio is a no-op, not a divide by zero", () => {
  assert.equal(v.compensateFont(2, 0, 0.1), 2);
  assert.equal(v.compensateFont(2, 0.1, 0), 2);
});

// The zoom compensation alone is not enough: it holds the text's SIZE but the
// camera still has to move, because the field centre (fieldAim.lon) moves with
// the ratio. scaleViewAbout does that, instantly and about the block origin.
// Screen offset of a glyph, in the linear regime (angular offset * camera zoom).
const screenOffset = (col, line, ratio, camZoom, lon0, lat0, origin) => ({
  x: (origin.lon + col * ratio - lon0) * camZoom,
  y: (origin.lat - line * ratio - lat0) * camZoom,
});

test("scaleViewAbout holds every glyph's screen position across a font step", () => {
  const origin = t.ORIGIN;
  const r0 = t.RATIO.default;
  const r1 = t.stepRatio(r0, +1);
  const z0 = v.comfortZoom(r0);
  const z1 = v.compensateFont(z0, r0, r1);
  // a view that is NOT the field centre: the user has panned away
  const start = { lon0: origin.lon + 40 * r0 - 0.6, lat0: origin.lat - 2 * r0 + 0.15 };
  const moved = { ...start };
  v.scaleViewAbout(moved, origin, r1 / r0);
  for (let col = 0; col < 80; col++) {
    for (let line = 0; line < 10; line++) {
      const a = screenOffset(col, line, r0, z0, start.lon0, start.lat0, origin);
      const b = screenOffset(col, line, r1, z1, moved.lon0, moved.lat0, origin);
      assert.ok(Math.abs(a.x - b.x) < 1e-12, `col ${col} line ${line} held x`);
      assert.ok(Math.abs(a.y - b.y) < 1e-12, `col ${col} line ${line} held y`);
    }
  }
});

test("scaleViewAbout preserves a manual pan (does not recentre)", () => {
  const origin = t.ORIGIN;
  const r0 = t.RATIO.default;
  const r1 = t.stepRatio(r0, +1);
  const lon0 = origin.lon + 40 * r0 - 0.6; // panned off the field centre
  const view = { lon0, lat0: origin.lat, aimLon: lon0, aimLat: origin.lat };
  v.scaleViewAbout(view, origin, r1 / r0);
  const panBefore = lon0 - (origin.lon + 40 * r0);
  const panAfter = view.lon0 - (origin.lon + 40 * r1);
  // the pan is scaled, not zeroed: it keeps its sign and rough size
  assert.ok(Math.abs(panAfter) > 0.1, "still panned");
  assert.ok(Math.sign(panAfter) === Math.sign(panBefore), "same side");
});

test("scaleViewAbout lands on fieldAim when the view was centred", () => {
  const origin = t.ORIGIN;
  const r0 = t.RATIO.default;
  const r1 = t.stepRatio(r0, +1);
  const view = { lon0: origin.lon + 40 * r0, lat0: origin.lat, aimLon: origin.lon + 40 * r0, aimLat: origin.lat };
  v.scaleViewAbout(view, origin, r1 / r0);
  // agrees with the plain re-aim (§4a's settled case)
  assert.ok(Math.abs(view.lon0 - (origin.lon + 40 * r1)) < 1e-12, "on the new field centre");
});

test("scaleViewAbout scales an in-progress aim so the ease continues in frame", () => {
  const origin = t.ORIGIN;
  const view = { lon0: origin.lon + 0.2, lat0: origin.lat, aimLon: origin.lon + 0.4, aimLat: origin.lat };
  v.scaleViewAbout(view, origin, 2);
  assert.ok(Math.abs(view.aimLon - (origin.lon + 0.8)) < 1e-12, "aim scaled too");
  assert.ok(Math.abs(view.lon0 - (origin.lon + 0.4)) < 1e-12, "position scaled");
});
