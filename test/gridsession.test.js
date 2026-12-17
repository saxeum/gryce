/* Integration tests for the grid session (src/main/gridsession.js), driving a
 * REAL nvim --embed --headless with a UI attached. Skipped cleanly if nvim is
 * absent. Complements test/grid.test.js (the pure decoder): these prove the
 * attach/size path against the real redraw stream.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createClient } from "../src/main/nvim.js";
import { createBridge } from "../src/main/bridge.js";
import { createGridSession } from "../src/main/gridsession.js";

const haveNvim = spawnSync("nvim", ["--version"], { encoding: "utf8" }).status === 0;
const suite = haveNvim ? test : test.skip;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const trimmed = (rows) => rows.map((s) => s.replace(/\s+$/, ""));

async function fresh() {
  const c = createClient();
  await c.request("nvim_get_api_info");
  const buf = await c.request("nvim_create_buf", true, true);
  await c.request("nvim_set_current_buf", buf);
  return c;
}

suite("attach once, and it is idempotent", async () => {
  const c = await fresh();
  const s = createGridSession(c);
  assert.deepEqual(await s.attach(), { ok: true });
  assert.deepEqual(await s.attach(), { ok: true, already: true });
  await c.close();
});

suite("the grid shows the buffer text, and does not wrap", async () => {
  const c = await fresh();
  const s = createGridSession(c);
  await s.attach();
  await c.request("nvim_buf_set_lines", 0, 0, -1, false, ["hello world", "second"]);
  await s.fit(["hello world", "second"]);
  await c.request("nvim_command", "redraw!");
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
  await c.request("nvim_buf_set_lines", 0, 0, -1, false, [long, "short"]);
  await s.fit([long, "short"]);
  await c.request("nvim_command", "redraw!");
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
  await c.request("nvim_buf_set_lines", 0, 0, -1, false, ["alpha", "beta"]);
  await s.fit(["alpha", "beta"]);
  await c.request("nvim_command", "redraw!");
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
  await c.request("nvim_buf_set_lines", 0, 0, -1, false, [""]);
  await bridge.input("iabc<Esc>");
  await s.fit(["abc"]);
  await c.request("nvim_command", "redraw!");
  await sleep(300);
  assert.equal(trimmed(s.text())[0], "abc", "the grid reflects a bridge edit");
  await c.close();
});

suite("the message row is the last row, and fit reserves it", async () => {
  const c = await fresh();
  const s = createGridSession(c);
  await s.attach();
  // 2 buffer lines need 3 grid rows: the last is the message/cmdline row.
  await c.request("nvim_buf_set_lines", 0, 0, -1, false, ["one", "two"]);
  const { rows } = await s.fit(["one", "two"]);
  assert.equal(rows, 3);
  await c.request("nvim_command", "redraw!");
  await sleep(300);
  assert.equal(s.size().height, 3);
  assert.deepEqual(trimmed(s.text()).slice(0, 2), ["one", "two"]);
  await c.close();
});
