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

suite("the grid is a fixed 100 columns", async () => {
  const c = await fresh();
  const s = createGridSession(c);
  await s.attach();
  const long = "Z".repeat(100);
  await c.request("nvim_buf_set_lines", [0, 0, -1, false, [long]]);
  await s.fit([long]);
  await c.request("nvim_command", ["redraw!"]);
  await sleep(300);
  const row0 = trimmed(s.text())[0];
  assert.equal(row0, long, "a 100-column line fits the fixed grid");
  assert.equal(s.size().width, 100, "the grid width is the sheet width");
  await c.close();
});

suite("the grid shows the buffer text, and wraps long lines at 100 columns", async () => {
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

suite("a long line wraps into continuation rows inside the 100-column grid", async () => {
  const c = await fresh();
  const s = createGridSession(c);
  await s.attach();
  const long = "Z".repeat(130);
  await c.request("nvim_buf_set_lines", [0, 0, -1, false, [long, "short"]]);
  const { rows } = await s.fit([long, "short"]);
  assert.equal(rows, 94, "a page-tall grid holds the wrapped rows");
  await c.request("nvim_command", ["redraw!"]);
  await sleep(300);
  const painted = trimmed(s.text());
  assert.equal(painted[0], "Z".repeat(100), "first 100 columns on row 0");
  assert.equal(painted[1], "Z".repeat(30), "the overflow wraps to row 1");
  assert.equal(painted[2], "short", "the next buffer line follows after the wrapped rows");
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

suite("the grid is at least a page tall, so Neovim paints ~ filler rows", async () => {
  const c = await fresh();
  const s = createGridSession(c);
  await s.attach();
  await c.request("nvim_buf_set_lines", [0, 0, -1, false, ["one", "two"]]);
  const { rows } = await s.fit(["one", "two"]);
  assert.equal(rows, 94, "a short buffer still gets a page-tall window");
  await c.request("nvim_command", ["redraw!"]);
  await sleep(300);
  assert.equal(s.size().height, 94);
  const cells = trimmed(s.text());
  assert.deepEqual(cells.slice(0, 2), ["one", "two"], "buffer lines at the top");
  assert.equal(cells[2], "~", "filler rows below the buffer");
  await c.close();
});

suite("the number gutter comes out of the 100 columns, leaving room for an 80-col file", async () => {
  const c = await fresh();
  const s = createGridSession(c);
  await s.attach();
  const line = "a".repeat(80);
  await c.request("nvim_buf_set_lines", [0, 0, -1, false, [line]]);
  await c.request("nvim_set_option_value", ["number", true, {}]);
  const { cols, layout } = await s.fit([line]);
  assert.equal(cols, 100, "grid width stays 100");
  assert.ok(layout.gutter >= 4, "number gutter reserved");
  assert.ok(layout.textCols >= 80, `80 text columns still fit (${layout.textCols})`);
  // the tab width travels with the layout: the renderer expands tabs in the text
  // path (an inactive block) so its columns match the grid the active one uses
  assert.equal(layout.tabstop, 8, "the engine's default tabstop is reported");
  await c.request("nvim_command", ["redraw!"]);
  await sleep(300);
  assert.match(trimmed(s.text())[0], /^\s*1 a{80}$/, "line number + full 80-char line are painted");
  await c.close();
});

suite("changing the number option refits the grid and shows/hides the gutter", async () => {
  const c = await fresh();
  const s = createGridSession(c);
  await s.attach();
  const line = "a".repeat(30);
  await c.request("nvim_buf_set_lines", [0, 0, -1, false, [line]]);
  await s.fit([line]);
  await c.request("nvim_command", ["redraw!"]);
  await sleep(200);
  assert.equal(trimmed(s.text())[0], line, "no number by default");
  await c.request("nvim_set_option_value", ["number", true, {}]);
  await s.fit([line]);
  await c.request("nvim_command", ["redraw!"]);
  await sleep(300);
  assert.match(trimmed(s.text())[0], /^\s*1 a{30}$/, "number on: gutter + line");
  await c.close();
});

suite("fit un-scrolls a window Neovim scrolled vertically (the first line must stay visible)", async () => {
  const c = await fresh();
  const s = createGridSession(c);
  await s.attach();
  // One line fitted, then the buffer grows WITHOUT a fit -- the race an Enter
  // creates: Neovim handles Enter against the 1-row grid and scrolls vertically
  // to keep the cursor on the new line.
  await c.request("nvim_buf_set_lines", [0, 0, -1, false, ["first"]]);
  await s.fit(["first"]);
  // Grow past the 94-row page so the cursor leaves the grid and Neovim scrolls.
  const many = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
  await c.request("nvim_buf_set_lines", [0, 0, -1, false, many]);
  await c.request("nvim_win_set_cursor", [0, [100, 6]]);
  await c.request("nvim_command", ["redraw!"]);
  await sleep(250);
  const scrolled = await c.request("nvim_call_function", ["winsaveview", []]);
  assert.ok(scrolled.topline > 1, "precondition: the window really did scroll vertically");

  // The fit that follows the Enter must reset topline so the grid is painted
  // from the first line again, not from the cursor's line.
  await s.fit(many);
  await c.request("nvim_command", ["redraw!"]);
  await sleep(250);
  const rows = trimmed(s.text());
  assert.deepEqual(rows.slice(0, 2), ["line 1", "line 2"], "rows are drawn from the FIRST line");
  await c.close();
});
