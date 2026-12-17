/* Tests for the surface-generation classifier (src/renderer/generation.js). The
 * point: a tree can name its geometry generation, so a run against the retired
 * sphere fails by name instead of as a wall of ordinary test failures. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { classifySource, SURFACE_GENERATION } from "../src/renderer/generation.js";

test("this tree is the cylinder (sheet) generation", () => {
  assert.equal(SURFACE_GENERATION, "cylinder");
});

test("sphere markers classify as sphere", () => {
  // the two identifiers the sphere had and the sheet does not
  assert.equal(classifySource("const la = clamp(lat, -LIMITS.latLimit, LIMITS.latLimit);"), "sphere");
  assert.equal(classifySource("size steps are damped (see stepDamp)"), "sphere");
});

test("sheet markers classify as cylinder", () => {
  assert.equal(classifySource("return Math.sin(k*d)/k; // arcX"), "cylinder");
  assert.equal(classifySource("export function sheetLines(ratio, cols) {}"), "cylinder");
});

test("both generations present is 'mixed', not a silent pass", () => {
  assert.equal(classifySource("arcX(...); stepDamp(z);"), "mixed");
});

test("no markers is 'unknown', not a silent pass", () => {
  assert.equal(classifySource("// just a comment"), "unknown");
  assert.equal(classifySource(""), "unknown");
});

test("the live geometry sources classify as cylinder", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve, dirname } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  let text = "";
  for (const rel of ["src/renderer/surface.js", "src/renderer/view.js", "src/renderer/sheet.js"]) {
    text += readFileSync(resolve(root, rel), "utf8");
  }
  assert.equal(classifySource(text), "cylinder", "the working tree is the sheet generation");
});
