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
