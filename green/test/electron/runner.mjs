/* runner.mjs - run the whole integration suite against the real Electron app.
 *
 *   node test/electron/runner.mjs
 *
 * This is the test that matters for ":e" / ":w": it launches the actual app
 * (main.js), which reads and writes real files through the preload bridge, and
 * points the ":" file root at a scratch temp dir so the tests never touch the
 * repo. The suite itself is the same app.test.mjs the browser runner uses --
 * only the launch differs.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url));
const GREEN = resolve(here, "../.."); // the green/ directory
const REPO = resolve(GREEN, "..");
const PORT = 9333;

// the electron binary, from the repo's own install (npm install)
const ELECTRON = resolve(REPO, "node_modules/.bin/electron");

async function main() {
  if (!existsSync(ELECTRON)) {
    console.error(`electron not installed: run "npm install" in ${REPO}`);
    process.exit(1);
  }
  const sandbox = mkdtempSync(resolve(tmpdir(), "green-electron-"));
  // The geometry tests read the live devicePixelRatio when they project a click,
  // so they hold on a HiDPI window as well as a 1x one -- no scale flag needed.
  const app = spawn(ELECTRON, [".", `--remote-debugging-port=${PORT}`, "--no-sandbox"], {
    cwd: REPO,
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, GREEN_ROOT: sandbox, GREEN_WINDOW: "700x700" },
  });
  app.stderr.on("data", () => {}); // electron is chatty on stderr; ignore

  try {
    await waitForCdp(PORT);
  } catch (e) {
    app.kill();
    rmSync(sandbox, { recursive: true, force: true });
    throw e;
  }

  const test = spawn(process.execPath, ["--test", "test/headless/app.test.mjs"], {
    cwd: GREEN,
    stdio: "inherit",
    env: { ...process.env, GREEN_ATTACH: "1", GREEN_CDP_PORT: String(PORT), GREEN_SANDBOX: sandbox },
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
