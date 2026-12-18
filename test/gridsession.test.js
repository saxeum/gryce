/* Integration tests for the grid session (src/main/gridsession.js), driving a
 * REAL nvim --embed --headless with a UI attached. Skipped cleanly if nvim is
 * absent. Complements test/grid.test.js (the pure decoder): these prove the
 * attach/size path against the real redraw stream.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createClient } from "nvim-lib";
import { createBridge } from "../src/main/bridge.js";
import { createGridSession } from "../src/main/gridsession.js";

const haveNvim = spawnSync("nvim", ["--version"], { encoding: "utf8" }).status === 0;
const suite = haveNvim ? test : test.skip;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const trimmed = (rows) => rows.map((s) => s.replace(/\s+$/, ""));

async function fresh() {
  const c = createClient();
  await c.request("nvim_get_api_info");
  const buf = await c.request("nvim_create_buf", [true, true]);
  await c.request("nvim_set_current_buf", [buf]);
  return c;
}

suite("attach once, and it is idempotent", async () => {
  const c = await fresh();
  const s = createGridSession(c);
  assert.deepEqual(await s.attach(), { ok: true });
  assert.deepEqual(await s.attach(), { ok: true, already: true });
  await c.close();
});

suite("multigrid: the active window's grid is its buffer, with no split bleed", async () => {
  const c = await fresh();
  const s = createGridSession(c);
  await s.attach();
  // a spare split, as gryce's engine keeps for :q -- in multigrid it gets its own
  // grid and must NOT leak into the active window's
  await c.request("nvim_command", ["belowright split"]);
  await c.request("nvim_command", ["wincmd p"]);
  await c.request("nvim_buf_set_lines", [0, 0, -1, false, ["clean buffer", "second"]]);
  await s.fit(["clean buffer", "second"]);
  await c.request("nvim_command", ["redraw!"]);
  await sleep(300);
  const rows = trimmed(s.text());
  assert.deepEqual(rows.slice(0, 2), ["clean buffer", "second"], "no divider or filler leaked in");
  assert.ok(!rows.some((r) => r.includes("│")), "no vertical split divider in the active grid");
  await c.close();
});

suite("multigrid: a grid wider than the window still shows the whole line", async () => {
  const c = await fresh();
  const s = createGridSession(c);
  await s.attach();
  const long = "Z".repeat(90);
  await c.request("nvim_buf_set_lines", [0, 0, -1, false, [long]]);
  await s.fit([long]);
  await c.request("nvim_command", ["redraw!"]);
  await sleep(300);
  const row0 = s.text()[0];
  assert.equal(row0.length, 90, "the grid holds all 90 columns regardless of window width");
  assert.equal(row0, long);
  await c.close();
});

suite("the grid shows the buffer text, and does not wrap", async () => {
  const c = await fresh();
  const s = createGridSession(c);
  await s.attach();
  await c.request("nvim_buf_set_lines", [0, 0, -1, false, ["hello world", "second"]]);
  await s.fit(["hello world", "second"]);
  await c.request("nvim_command", ["redraw!"]);
  await sleep(300);
  const rows = trimmed(s.text());
  assert.deepEqual(rows.slice(0, 2), ["hello world", "second"]);
  await c.close();
});

suite("fit sizes wide enough that a long line stays on one row", async () => {
  const c = await fresh();
  const s = createGridSession(c);
  await s.attach();
  const long = "Z".repeat(120);
  await c.request("nvim_buf_set_lines", [0, 0, -1, false, [long, "short"]]);
  await s.fit([long, "short"]);
  await c.request("nvim_command", ["redraw!"]);
  await sleep(300);
  const row0 = s.text()[0];
  assert.equal(row0.length, 120, "the whole 120-char line is painted, not clipped");
  assert.equal(row0, long, "and it is not folded onto the next row");
  assert.equal(trimmed(s.text())[1], "short", "line 2 is still its own row");
  await c.close();
});

suite("the grid and the bridge agree on the text", async () => {
  const c = await fresh();
  const s = createGridSession(c);
  const bridge = createBridge(c, { root: "/tmp" });
  await bridge.attach();
  await s.attach();
  await c.request("nvim_buf_set_lines", [0, 0, -1, false, ["alpha", "beta"]]);
  await s.fit(["alpha", "beta"]);
  await c.request("nvim_command", ["redraw!"]);
  await sleep(300);
  const sync = await bridge.sync();
  const bufLines = sync.text.split("\n");
  assert.deepEqual(trimmed(s.text()).slice(0, bufLines.length), bufLines,
    "grid rows match nvim_buf_get_lines -- the two views must not diverge");
  await c.close();
});

suite("editing through the bridge shows up in the grid", async () => {
  const c = await fresh();
  const s = createGridSession(c);
  const bridge = createBridge(c, { root: "/tmp" });
  await bridge.attach();
  await s.attach();
  await c.request("nvim_buf_set_lines", [0, 0, -1, false, [""]]);
  await bridge.input("iabc<Esc>");
  await s.fit(["abc"]);
  await c.request("nvim_command", ["redraw!"]);
  await sleep(300);
  assert.equal(trimmed(s.text())[0], "abc", "the grid reflects a bridge edit");
  await c.close();
});

suite("in multigrid the window grid is pure data: N lines, N rows, no filler", async () => {
  const c = await fresh();
  const s = createGridSession(c);
  await s.attach();
  // Multigrid puts the message/cmdline on its own grid, so the window grid needs
  // exactly the line count -- one extra row would paint a "~" filler.
  await c.request("nvim_buf_set_lines", [0, 0, -1, false, ["one", "two"]]);
  const { rows } = await s.fit(["one", "two"]);
  assert.equal(rows, 2);
  await c.request("nvim_command", ["redraw!"]);
  await sleep(300);
  assert.equal(s.size().height, 2);
  assert.deepEqual(trimmed(s.text()), ["one", "two"], "no filler row below the buffer");
  await c.close();
});
