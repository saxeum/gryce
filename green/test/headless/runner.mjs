/* runner.mjs - serve the tree, then run the headless integration tests against
 * the real app in chromium. All dependencies are Node built-ins plus the
 * chromium already on PATH.
 *
 *   node test/headless/runner.mjs
 *   GREEN_URL=... node test/headless/runner.mjs    (use an already-running server)
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "../.."); // the green/ directory
const PORT = 8199;

async function main() {
  let server = null;
  if (!process.env.GREEN_URL) {
    server = spawn("python3", ["-m", "http.server", String(PORT), "--bind", "127.0.0.1"], {
      cwd: ROOT,
      stdio: "ignore",
    });
    await waitFor(`http://127.0.0.1:${PORT}/green.html`);
  }
  const url = process.env.GREEN_URL || `http://127.0.0.1:${PORT}/green.html`;

  const test = spawn(process.execPath, ["--test", "test/headless/app.test.mjs"], {
    cwd: ROOT,
    stdio: "inherit",
    env: { ...process.env, GREEN_URL: url },
  });
  const code = await new Promise((r) => test.on("exit", r));
  server?.kill();
  process.exit(code ?? 0);
}

async function waitFor(url) {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server did not come up at ${url}`);
}

main();
