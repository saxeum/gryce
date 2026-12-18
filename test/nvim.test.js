/* Tests for the embedded Neovim bridge (src/main/bridge.js), driving a REAL
 * `nvim --embed --headless`. nvim-lib (pinned to commit 059ff66) owns its own
 * framing, dispatch and lifecycle tests; these are the bridge behaviours gryce
 * layers on top. Skipped cleanly if nvim is absent.
 *
 * Run: npm test   (part of the default suite)
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { createClient } from "nvim-lib";
import { createBridge } from "../src/main/bridge.js";

const haveNvim = spawnSync("nvim", ["--version"], { encoding: "utf8" }).status === 0;
const suite = haveNvim ? test : test.skip;

// Every client this file starts, so a test that THROWS before its own close()
// cannot hang the run: the abandoned nvim child keeps its stdio pipes open and
// pins the event loop, and node:test then waits out the file instead of failing
// (a 9ms assertion failure became a 60s hang). Closing the stragglers here makes
// a failing test fail immediately.
const live = new Set();
after(async () => {
  for (const c of live) await c.close();
  live.clear();
});

function connect(opts) {
  const c = createClient(opts);
  live.add(c);
  return c;
}

// Each test drives its OWN client on a fresh buffer, so a mode left over from
// one test (insert still active, a stray key) can never change another's result.
async function fresh() {
  const c = connect();
  await c.request("nvim_get_api_info");
  const buf = await c.request("nvim_create_buf", [true, true]);
  await c.request("nvim_set_current_buf", [buf]);
  return c;
}

suite("the input path is nvim_input, and sync() sees the edit and mode", async () => {
  const c = await fresh();
  const br = createBridge(c);
  await br.attach();
  await br.setLines(["abc"]);
  // start insert, type; nvim_input must process it (guards the feedkeys 'x' trap).
  // sync() reads immediately with NO sleep/poll: Neovim processes queued input
  // before answering the next non-fast RPC, which is what press() relies on.
  await br.input("i");
  await br.input("XY");
  const s = await br.sync();
  assert.equal(s.text, "XYabc", "sync immediately sees the nvim_input edit");
  assert.ok(s.mode.startsWith("i"), `mode is insert (${s.mode})`);
  await br.input("<Esc>");
  const n = await br.sync();
  assert.equal(n.mode, "n", "Esc returns to normal");
  await c.close();
});

suite("undo comes from Neovim", async () => {
  const c = await fresh();
  const br = createBridge(c);
  await br.attach();
  await br.setLines(["keep"]);
  await br.input("A!"); // append -> "keep!"
  await br.input("<Esc>");
  await br.input("u"); // undo
  const s = await br.sync();
  assert.equal(s.text, "keep", "u undoes through Neovim's undo tree");
  await c.close();
});

suite("byte<->code-unit: the cursor column converts to the right glyph index", async () => {
  const c = await fresh();
  const br = createBridge(c);
  await br.attach();
  const line = "héllo☃"; // 9 bytes / 6 code units
  await br.setLines([line]);
  // put the cursor at the byte end (9) in insert; sync's caret is a code unit
  await br.input("A");
  const s = await br.sync();
  assert.equal(s.byteCol, 9, "nvim reports a byte column");
  assert.equal(s.caret, 6, "the bridge maps it to 6 code units");
  await br.input("<Esc>");
  await c.close();
});

suite("caret write direction: a code-unit column pushes the right byte column", async () => {
  const c = await fresh();
  const br = createBridge(c);
  await br.attach();
  await br.setLines(["héllo☃ wörld"]);
  // place a caret after the first 6 code units (the multibyte prefix)
  const { byteCol } = await br.caret(0, 6);
  assert.equal(byteCol, 9, "6 code units -> 9 bytes");
  const [row, col] = await c.request("nvim_win_get_cursor", [0]);
  assert.deepEqual([row, col], [1, 9], "Neovim's cursor sits at the byte column");
  await c.close();
});

suite("caret clamp: normal vs insert set_cursor at end-of-line", async () => {
  const c = await fresh();
  const br = createBridge(c);
  await br.attach();
  await br.setLines(["héllo☃"]); // 9 bytes, 6 glyphs
  // normal mode clamps the cursor to the last glyph (byte 8), insert keeps 9
  await br.input("<Esc>");
  await br.sync(); // same-channel RPC ordering: Esc has been processed
  await br.caret(0, 6);
  const [rN, cN] = await c.request("nvim_win_get_cursor", [0]);
  // "héllo☃": the last glyph (☃) starts at byte 6, so normal mode clamps 9 -> 6
  assert.equal(cN, 6, "normal mode clamps to the last glyph");
  await br.input("A");
  await br.sync();
  await br.caret(0, 6);
  const [rI, cI] = await c.request("nvim_win_get_cursor", [0]);
  assert.equal(cI, 9, "insert mode keeps the end-of-line column");
  await br.input("<Esc>");
  await c.close();
});

suite("a prefix key (operator-pending) does not wedge the bridge", async () => {
  // A normal-mode prefix (`g`, `f`, `"`, `[`, ...) leaves Neovim blocking:
  // nvim_get_mode answers, but every other method is DEFERRED until the command
  // completes. A naive read-right-after-input hangs forever on that call. press()
  // must ask the mode first, return a mode-only result, and stay live.
  const c = await fresh();
  const br = createBridge(c);
  await br.attach();
  await br.setLines(["abcdef"]);
  const g = await br.press("g"); // start a `g` chord: operator-pending
  assert.equal(g.blocking, true, "press() reports the blocking mode, not a hang");
  assert.equal(g.mode, "n", "and the mode string");
  // the bridge is still usable: the second g completes `gg` and settles
  const gg = await br.press("g");
  assert.equal(gg.blocking, false, "the chord completed and unblocked");
  assert.equal(gg.caret, 0, "gg put the caret at the start");
  // and only an input call defers, never a nvim_get_mode: a direct sync now works
  const s = await br.sync();
  assert.equal(s.text, "abcdef", "the text is intact after the chord");
  await c.close();
});

// --- the path and completion seam (added with file IO through Neovim) --------
// toBlockPath is pure: Neovim's absolute buffer name -> gryce's relative path.
import { toBlockPath } from "../src/main/bridge.js";

test("toBlockPath: an absolute name under the root becomes relative", () => {
  assert.equal(toBlockPath("/work/src/main.c", "/work"), "src/main.c");
  assert.equal(toBlockPath("/work/a.txt", "/work"), "a.txt");
  assert.equal(toBlockPath("/work/a.txt", "/work/"), "a.txt", "a trailing slash on the root is fine");
});

test("toBlockPath: an unnamed buffer is null, a foreign path is left alone", () => {
  assert.equal(toBlockPath("", "/work"), null, "empty name -> no file");
  assert.equal(toBlockPath(null, "/work"), null);
  assert.equal(toBlockPath("/elsewhere/x.c", "/work"), "/elsewhere/x.c", "outside the root: keep it, do not fake it");
  assert.equal(toBlockPath("/work/a.txt"), "/work/a.txt", "no root: return as-is");
});

suite("sync() reports the buffer's file, so :e names the block", async () => {
  const c = await fresh();
  // Neovim reports a buffer's name as a REAL path (it resolves symlinks), so the
  // root must be real too -- on macOS /tmp is a symlink to /private/tmp, and a
  // root of /tmp would never prefix-match /private/tmp/hello.c (main.js
  // realpaths FILE_ROOT for exactly this reason).
  const root = realpathSync("/tmp");
  const br = createBridge(c, { root });
  await c.request("nvim_buf_set_lines", [0, 0, -1, false, ["hi"]]);
  let st = await br.sync();
  assert.equal(st.path, null, "an unnamed buffer has no path");
  assert.equal(typeof st.modified, "boolean", "the modified flag is reported");
  await c.request("nvim_buf_set_name", [0, `${root}/hello.c`]);
  st = await br.sync();
  assert.equal(st.path, "hello.c", "the named buffer reports a relative path");
  await c.close();
});

suite("complete() returns the file completions Neovim would offer", async () => {
  // getcompletion resolves against Neovim's cwd, so give the client a scratch
  // dir with known files -- not the repo.
  const fs = await import("node:fs");
  const dir = fs.mkdtempSync("/tmp/gryce-comp-");
  fs.writeFileSync(`${dir}/alpha.c`, "a");
  fs.writeFileSync(`${dir}/beta.c`, "b");
  const c = connect({ cwd: dir });
  await c.request("nvim_get_api_info");
  const br = createBridge(c, { root: dir });
  const m = await br.complete("");
  assert.ok(Array.isArray(m), "a list");
  assert.ok(m.includes("alpha.c") && m.includes("beta.c"), `both matches (${JSON.stringify(m)})`);
  const ab = await br.complete("a");
  assert.ok(ab.includes("alpha.c") && !ab.includes("beta.c"), `a prefix narrows (${JSON.stringify(ab)})`);
  const none = await br.complete("zzz-no-such-prefix-");
  assert.deepEqual(none, [], "no matches for a prefix that cannot match");
  await c.close();
});

// --- one Neovim buffer per block (G5) ----------------------------------------
// The property that fixes the undo-loss bug: a block keeps its OWN undo history
// because switching blocks is a buffer switch, not a rewrite of one shared
// buffer. These drive the bridge primitives the renderer uses.
suite("one buffer per block: a switch keeps each block's undo history (G5)", async () => {
  const c = await fresh();
  const br = createBridge(c);
  // block A's buffer, edited
  const aId = await br.newBuffer([""]);
  await br.useBuffer(aId);
  await br.press("i");
  await br.press("alpha");
  await br.press("<Esc>");
  assert.equal((await br.sync()).text, "alpha");
  // block B's buffer, edited differently
  const bId = await br.newBuffer([""]);
  await br.useBuffer(bId);
  await br.press("i");
  await br.press("beta");
  await br.press("<Esc>");
  assert.equal((await br.sync()).text, "beta");
  assert.notEqual(aId, bId, "two blocks have two buffers");
  // back to A: its text is intact and its OWN undo still walks its own edit
  await br.useBuffer(aId);
  assert.equal((await br.sync()).text, "alpha", "A's text survived B's edit");
  await br.press("u");
  assert.equal((await br.sync()).text, "", "A's undo reaches A's edit");
  assert.equal((await br.useBuffer(bId)).text, "beta", "B is untouched by A's undo");
  await c.close();
});

suite("deleteBuffer drops a block's buffer without disturbing the others", async () => {
  const c = await fresh();
  const br = createBridge(c);
  const aId = await br.newBuffer(["keep me"]);
  const bId = await br.newBuffer(["drop me"]);
  await br.deleteBuffer(bId);
  await br.useBuffer(aId);
  assert.equal((await br.sync()).text, "keep me", "the surviving buffer is fine");
  const bufs = await c.request("nvim_list_bufs");
  assert.ok(!bufs.includes(bId), "the deleted buffer is gone");
  await c.close();
});

suite("setLines replaces the CURRENT buffer's lines (the block's own)", async () => {
  const c = await fresh();
  const br = createBridge(c);
  const aId = await br.newBuffer(["original"]);
  const bId = await br.newBuffer(["other"]);
  await br.useBuffer(aId);
  await br.setLines(["rewritten", "second"]);
  assert.equal((await br.sync()).text, "rewritten\nsecond", "the current buffer was replaced");
  assert.equal((await br.useBuffer(bId)).text, "other", "the other buffer was NOT touched");
  await c.close();
});

// The "<" fix, pinned against a REAL engine: "<<" is swallowed, "<LT>" inserts
// the character. nvimkeys.encodeKey("<") must therefore return "<LT>" -- this is
// the end-to-end proof that a typed "<" reaches the buffer.
suite("a typed '<' reaches the buffer (the <LT> encoding)", async () => {
  const c = await fresh();
  const br = createBridge(c);
  // what the renderer forwards for a "<" keypress
  let id = await br.newBuffer([""]);
  await br.useBuffer(id);
  await br.press("i"); // insert mode, so a character key is text, not a command
  await br.press("<LT>");
  assert.equal((await br.sync()).text, "<", "a literal '<' is inserted");
  // and the form the code USED to send really is swallowed -- so the test fails
  // loudly if someone 'simplifies' <LT> back to <<
  await br.press("<Esc>"); // newBuffer keeps the mode; drop to normal first
  id = await br.newBuffer([""]);
  await br.useBuffer(id);
  await br.press("i");
  await br.press("<<");
  const ssText = (await br.sync()).text;
  assert.equal(ssText, "", `'<<' inserts nothing (the old bug) -- got ${JSON.stringify(ssText)}`);
  await c.close();
});

// A block's buffer must be WRITABLE: scratch buffers are buftype=nofile, and
// Neovim refuses to write one (E382). A block is a file's text, so it must save.
suite("a block's buffer is writable (not a nofile scratch)", async () => {
  const c = await fresh();
  const br = createBridge(c);
  const id = await br.newBuffer(["hello file"]);
  await br.useBuffer(id);
  assert.equal(await c.request("nvim_buf_get_option", [id, "buftype"]), "", "no buftype is set");
  assert.equal(await c.request("nvim_buf_get_option", [id, "modifiable"]), true, "modifiable");
  // a real write must succeed (this is what earned E382 before)
  const dir = await c.request("nvim_call_function", ["tempname", []]);
  await br.setName(`${dir}.txt`);
  await c.request("nvim_exec2", ["write", {}]); // throws if E382
  assert.ok(true, "write did not raise E382");
  await c.close();
});

// sync() reports the buffer Neovim is actually on, so a buffer Neovim's own :e
// opened can be adopted -- otherwise the block's handle goes stale and a later
// switch re-focuses the abandoned buffer (the text appears to revert).
suite("sync reports the current buffer id, so a Neovim :e can be adopted", async () => {
  const c = await fresh();
  const br = createBridge(c);
  const id = await br.newBuffer(["block text"]);
  await br.useBuffer(id);
  assert.equal((await br.sync()).bufferId, id, "the block's own buffer is reported");
  // Neovim opens a different buffer (as its own :e on a modified buffer would)
  const other = await c.request("nvim_create_buf", [false, false]);
  await c.request("nvim_buf_set_lines", [other, 0, -1, false, ["other file"]]);
  await c.request("nvim_set_current_buf", [other]);
  const st = await br.sync();
  assert.equal(st.bufferId, other, "the NEW current buffer is reported, not the stale handle");
  assert.equal(st.text, "other file", "and its text is what sync reads");
  await c.close();
});

// The adoption guard's precondition: a terminal ALSO makes a new buffer current,
// and sync reports it with buftype "terminal". The renderer must adopt only a
// plain buffer (buftype ""), or a block would be bound to the shell.
suite("sync reports buftype, so a terminal buffer is distinguishable from a file", async () => {
  const c = await fresh();
  const br = createBridge(c);
  const id = await br.newBuffer(["block text"]);
  await br.useBuffer(id);
  const st = await br.sync();
  assert.equal(st.buftype, "", "a block's own buffer has no buftype");
  assert.equal(st.bufferId, id, "and it is the current buffer");
  // a terminal buffer is a different buffer, and its buftype says so
  await br.press(":terminal");
  await br.press("<CR>");
  // A terminal's process starts asynchronously; poll with a short bounded wait
  // (the only remaining external-process race in this file).
  for (let i = 0; i < 200; i++) {
    if ((await br.sync()).buftype === "terminal") break;
    await new Promise((r) => setTimeout(r, 1));
  }
  const t = await br.sync();
  assert.equal(t.buftype, "terminal", "the terminal buffer reports its type");
  assert.notEqual(t.bufferId, id, "and it is not the block's buffer");
  await c.close();
});
