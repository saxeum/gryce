/* preflight.mjs - refuse to run the suite against the wrong surface generation.
 *
 *   node test/spike/preflight.mjs            # check this checkout
 *   node test/spike/preflight.mjs <dir>      # check another checkout
 *
 * Exit 0 only if the tree is the sheet generation ("cylinder") and matches what
 * generation.js asserts. Any other answer exits non-zero, loudly -- a sphere
 * checkout is history, and the failures you would get testing it are noise.
 *
 * Output is one line, machine-readable, so a runner or a person can see the
 * verdict without reading prose.
 */
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { classifySource, SURFACE_GENERATION } from "../../src/renderer/generation.js";

const here = dirname(fileURLToPath(import.meta.url));
const dir = resolve(process.argv[2] ?? resolve(here, "../.."));

// The three geometry sources carry the markers; surface.js is the projection.
const SOURCES = ["src/renderer/surface.js", "src/renderer/view.js", "src/renderer/sheet.js"];
let text = "";
const missing = [];
for (const rel of SOURCES) {
  try {
    text += readFileSync(resolve(dir, rel), "utf8");
  } catch {
    missing.push(rel);
  }
}

const found = classifySource(text);

let where = "";
try {
  const sha = execFileSync("git", ["-C", dir, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
  const ref = execFileSync("git", ["-C", dir, "describe", "--always", "--tags", "--dirty"], { encoding: "utf8" }).trim();
  where = ` @ ${sha} (${ref})`;
} catch {
  where = "";
}

const ok = found === SURFACE_GENERATION && missing.length === 0;

if (ok) {
  console.log(`gryce surface generation: ${found}${where} -- OK`);
  process.exit(0);
}

console.error(`gryce surface generation: ${found}${where}`);
if (missing.length) console.error(`  missing geometry sources: ${missing.join(", ")}`);
if (found === "sphere") {
  console.error("  this is the RETIRED sphere surface (latLimit/stepDamp). The cylinder/sheet");
  console.error("  work replaced it. You are testing history, not the branch -- check out the");
  console.error("  branch tip (the commit that introduced arcX/sheetLines), not an older one.");
} else if (found === "mixed") {
  console.error("  BOTH generations' markers are present: a half-finished migration.");
} else if (found === "unknown") {
  console.error("  no known surface markers found; is this a gryce checkout?");
} else if (found === SURFACE_GENERATION) {
  console.error("  generation is right but the tree looks incomplete (see above).");
}
console.error("  See docs/sphere-regression-postmortem.md.");
process.exit(1);
