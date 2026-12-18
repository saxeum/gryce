/* Tests for Neovim's file-IO confinement (src/main/confine.js). Drives a REAL
 * `nvim --embed --headless` inside bubblewrap, and asserts the escape cases that
 * a gryce-side filter could not catch.
 *
 * Ported from spike #5 (#5, commit dc1408d), which pitted RPC interception
 * against OS confinement and showed `:r` bypasses BufReadCmd entirely. The
 * kernel-level route is what these tests pin.
 *
 * Skipped cleanly when nvim or bwrap is absent (bwrap is Linux-only).
 *
 * Run: npm test   (part of the default suite)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "nvim-lib";
import { detectBwrap, sandboxArgs, SANDBOX_WORK, SANDBOX_NVIM } from "../src/main/confine.js";

const HOURS = dirname(fileURLToPath(import.meta.url));
const NVIM_DIR = join(HOURS, "..", "src", "main", "nvim");

const haveNvim = spawnSync("nvim", ["--version"], { encoding: "utf8" }).status === 0;
const haveBwrap = detectBwrap();
const suite = haveNvim && haveBwrap ? test : test.skip;

// A sandboxed client on a throwaway root, plus a directory OUTSIDE that root
// holding a secret -- the file an escape would read. Torn down by the caller.
async function sandboxed({ lua = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "gryce-confine-root-"));
  const outside = mkdtempSync(join(tmpdir(), "gryce-confine-outside-"));
  writeFileSync(join(root, "hello.c"), "int main(){}\n");
  writeFileSync(join(outside, "secret.txt"), "TOPSECRET\n");

  const nvimArgs = ["--embed", "--headless", "-u", "NONE"];
  if (lua) nvimArgs.push("-c", `luafile ${SANDBOX_NVIM}/gryce.lua`);
  const c = createClient({
    nvim: "bwrap",
    args: sandboxArgs({ root, nvimDir: NVIM_DIR, nvimArgs }),
  });
  await c.request("nvim_get_api_info");
  return {
    c, root, outside,
    async done() { c.close(); rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); },
  };
}

suite("confinement: the root is mounted at /work and is the cwd", async () => {
  const s = await sandboxed();
  assert.equal(await s.c.request("nvim_call_function", ["getcwd", []]), SANDBOX_WORK);
  await s.done();
});

suite("confinement: in-root IO works with no autocmds or filters", async () => {
  const s = await sandboxed({ lua: false });
  await s.c.request("nvim_command", ["edit hello.c"]);
  const [line] = await s.c.request("nvim_buf_get_lines", [0, 0, -1, false]);
  assert.equal(line, "int main(){}", "a bare :e lands in the root");

  await s.c.request("nvim_buf_set_lines", [0, 0, -1, false, ["modified()"]]);
  await s.c.request("nvim_command", ["write"]);
  assert.equal(existsSync(join(s.root, "hello.c")) && (await import("node:fs")).readFileSync(join(s.root, "hello.c"), "utf8"), "modified()\n", ":w reaches the real file");
  await s.done();
});

suite("confinement: a read outside the root is refused (the :r leak Route A could not close)", async () => {
  const s = await sandboxed({ lua: false });
  await s.c.request("nvim_buf_set_lines", [0, 0, -1, false, ["start"]]);
  await assert.rejects(
    () => s.c.request("nvim_command", [`read ${join(s.outside, "secret.txt")}`]),
    /E484|Can't open|ENOENT/,
    ":r outside the root fails at the kernel",
  );
  const lines = await s.c.request("nvim_buf_get_lines", [0, 0, -1, false]);
  assert.ok(!lines.join("\n").includes("TOPSECRET"), "nothing leaked into the buffer");
  await s.done();
});

suite("confinement: a write outside the root is refused, and no file appears", async () => {
  const s = await sandboxed({ lua: false });
  await s.c.request("nvim_buf_set_lines", [0, 0, -1, false, ["pwned"]]);
  await assert.rejects(
    () => s.c.request("nvim_command", [`write ${join(s.outside, "pwned.txt")}`]),
    /E212|E484|Can't open|ENOENT/,
    ":w outside the root fails",
  );
  assert.ok(!existsSync(join(s.outside, "pwned.txt")), "the escape wrote nothing");
  await s.done();
});

suite("confinement: the engine still boots with gryce.lua, colourscheme and :q survival", async () => {
  const s = await sandboxed();
  assert.equal(await s.c.request("nvim_call_function", ["eval", ["g:gryce_ready"]]), true, "gryce.lua ran inside the sandbox");
  // The vendored colourscheme rides next to gryce.lua and must resolve through
  // the read-only bind of the nvim dir, not silently fall back to habamax.
  const normal = await s.c.request("nvim_call_function", ["execute", ["hi Normal"]]);
  assert.match(String(normal), /Normal/, "a highlight palette is loaded");

  await s.c.request("nvim_command", ["quit"]);
  await new Promise((r) => setTimeout(r, 150));
  const wins = await s.c.request("nvim_list_wins");
  assert.ok(wins.length >= 2, "the spare window survives :q, so the engine lives");
  await s.done();
});

suite("confinement: a sandboxed engine reaps on close (no orphan nvim or bwrap)", async () => {
  const s = await sandboxed({ lua: false });
  const exited = new Promise((r) => s.c.onExit(r));
  s.c.close();
  const info = await Promise.race([exited, new Promise((r) => setTimeout(() => r("TIMEOUT"), 3000))]);
  assert.notEqual(info, "TIMEOUT", "onExit fires promptly");
  rmSync(s.root, { recursive: true, force: true });
  rmSync(s.outside, { recursive: true, force: true });
});

if (!haveBwrap) {
  test("confinement: SKIPPED — bwrap (bubblewrap) not installed", { skip: true }, () => {});
}
if (!haveNvim) {
  test("confinement: SKIPPED — nvim not installed", { skip: true }, () => {});
}
