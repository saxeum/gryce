/* runner.mjs - run the integration suite against the real Electron app.
 *
 *   npm run test:electron
 *
 * It launches the actual app (main.js), which reads and writes real files
 * through the preload bridge, with the ":" file root pointed at a scratch temp
 * dir so the tests never touch the repo, waits for its debug port, then runs
 * app.test.mjs against it.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { classifySource } from "../../src/renderer/generation.js";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "../.."); // the repo root: package.json, src/, ...
const PORT = 9333;

// Refuse to run against the wrong surface generation. The sphere is retired
// (docs/sphere-regression-postmortem.md); it survives only in history, and a run
// against it produces ordinary-looking failures that waste an afternoon. Fail
// fast, by name, before Electron is even launched.
function assertSurfaceGeneration() {
  const SOURCES = ["src/renderer/surface.js", "src/renderer/view.js", "src/renderer/sheet.js"];
  let text = "";
  for (const rel of SOURCES) {
    try {
      text += readFileSync(resolve(ROOT, rel), "utf8");
    } catch {
      console.error(`surface generation check: cannot read ${rel}`);
      process.exit(1);
    }
  }
  const found = classifySource(text);
  if (found !== "cylinder") {
    console.error(`refusing to run: this checkout is the "${found}" surface generation, not "cylinder".`);
    console.error(found === "sphere"
      ? "  The sphere (latLimit/stepDamp) was replaced by the curved sheet. You are testing history."
      : "  Expected the curved-sheet geometry (arcX/sheetLines).");
    console.error("  See docs/sphere-regression-postmortem.md.");
    process.exit(1);
  }
}

// the electron binary, from the repo's own install (npm install)
const ELECTRON = resolve(ROOT, "node_modules/.bin/electron");

async function main() {
  assertSurfaceGeneration();
  if (!existsSync(ELECTRON)) {
    console.error(`electron not installed: run "npm install" in ${ROOT}`);
    process.exit(1);
  }
  const sandbox = mkdtempSync(resolve(tmpdir(), "gryce-electron-"));
  // The geometry tests read the live devicePixelRatio when they project a click,
  // so they hold on a HiDPI window as well as a 1x one -- no scale flag needed.
  // Keep the renderer painting even when the test window is occluded or not the
  // focused window: Chromium otherwise throttles rAF, so a camera ease stalls
  // and borderline tests time out instead of exercising the app.
  const app = spawn(ELECTRON, [
    ".",
    `--remote-debugging-port=${PORT}`,
    "--no-sandbox",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
  ], {
    cwd: ROOT,
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, GRYCE_ROOT: sandbox, GRYCE_WINDOW: "700x700" },
  });
  app.stderr.on("data", () => {}); // electron is chatty on stderr; ignore

  try {
    await waitForCdp(PORT);
  } catch (e) {
    app.kill();
    rmSync(sandbox, { recursive: true, force: true });
    throw e;
  }

  // A per-test timeout, so a future hang fails loudly instead of silently
  // wedging the run (node:test has no default timeout; a wedged RPC call once
  // produced exactly that -- no output, forever).
  // Two suites share one app instance: app.test.mjs (feature units) and
  // journey.test.mjs (timed, user-simulating journeys). Running them in one
  // process keeps the engine warm and the startup cost out of the timing.
  const suites = ["test/electron/app.test.mjs", "test/electron/journey.test.mjs"];
  // --test-concurrency=1: both suites drive the ONE app over CDP, so they must
  // run one file at a time, not interleaved, or their keystrokes collide.
  const test = spawn(process.execPath, ["--test", "--test-concurrency=1", "--test-timeout=90000", ...suites], {
    cwd: ROOT,
    stdio: "inherit",
    env: { ...process.env, GRYCE_CDP_PORT: String(PORT), GRYCE_SANDBOX: sandbox },
  });
  const code = await new Promise((r) => test.on("exit", r));

  app.kill();
  rmSync(sandbox, { recursive: true, force: true });
  process.exit(code ?? 0);
}

// electron takes a moment to open its debugging port; poll until it answers
async function waitForCdp(port) {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`electron did not open its debug port on ${port}`);
}

main();
