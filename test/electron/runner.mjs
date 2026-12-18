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
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "../.."); // the repo root: package.json, src/, ...
const PORT = 9333;

// the electron binary, from the repo's own install (npm install)
const ELECTRON = resolve(ROOT, "node_modules/.bin/electron");

async function main() {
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
  for (let i = 0; i < 1000; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 5)); // bounded startup poll
  }
  throw new Error(`electron did not open its debug port on ${port}`);
}

main();
