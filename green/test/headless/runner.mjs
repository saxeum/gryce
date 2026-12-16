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
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "../.."); // the green/ directory
const REPO = resolve(ROOT, ".."); // the repo root, which server.mjs serves
const PORT = 8199;

async function main() {
  let server = null;
  let sandbox = null;
  if (!process.env.GREEN_URL) {
    // a scratch dir the ":" file API is rooted at, so the file tests read and
    // write here and never touch the repo
    sandbox = mkdtempSync(resolve(tmpdir(), "green-files-"));
    // the repo's own server, so the ":" file API (":e" / ":w") is present. A
    // plain static server would leave the write tests downloading instead.
    server = spawn(process.execPath, [resolve(REPO, "server.mjs"), "--port", String(PORT), "--root", REPO, "--dir", sandbox], {
      cwd: REPO,
      stdio: "ignore",
    });
    await waitFor(`http://127.0.0.1:${PORT}/green/green.html`);
  }
  const url = process.env.GREEN_URL || `http://127.0.0.1:${PORT}/green/green.html`;

  const test = spawn(process.execPath, ["--test", "test/headless/app.test.mjs"], {
    cwd: ROOT,
    stdio: "inherit",
    env: { ...process.env, GREEN_URL: url, GREEN_SANDBOX: sandbox ?? "" },
  });
  const code = await new Promise((r) => test.on("exit", r));
  server?.kill();
  if (sandbox) rmSync(sandbox, { recursive: true, force: true });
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
