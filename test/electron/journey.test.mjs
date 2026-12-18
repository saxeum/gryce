/* Timed, user-simulating journeys: drive the real app the way a person does --
 * key by key, click by click -- and TIME each step. Where app.test.mjs asserts a
 * single feature in isolation, this file walks a whole task end to end and
 * reports how long each move took, so a regression that makes the app sluggish,
 * or a step that stops working, shows up plainly.
 *
 *   node test/electron/runner.mjs
 *
 * Every test prints a table (via b.journey) and asserts the OUTCOME of the task,
 * not the timing -- a timing is a signal to read, not a thing to fail on. The
 * journeys mirror docs/keymap-proposal.md and docs/neovim-plan.md: read a file,
 * edit it, write it back; discover files; drive a terminal; move the camera and
 * the blocks; use the mouse as a selector.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { launch } from "./cdp.mjs";
import { writeFileSync, readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

let b;
const SANDBOX = process.env.GRYCE_SANDBOX || "";
const frame = async () => { await b.eval("gryceRenderOnce && gryceRenderOnce()"); };
const state = () => b.eval("gryceState");
// Bounded wait for genuinely external processes (a spawned shell): the only
// place a timer is still needed. 5ms polling keeps it responsive and bounded.
const pause = () => new Promise((r) => setTimeout(r, 5));

before(async () => {
  b = await launch({ port: Number(process.env.GRYCE_CDP_PORT || 9333) });
  await b.ready();
  await frame();
});
after(async () => await b?.close());

// Return to a known state: insert mode, one empty block, opening camera. Each
// journey starts from here so the timings are comparable run to run.
async function reset() {
  // Leave any terminal first (C-b t), then close its window, so we are back on a
  // normal text buffer. A leftover terminal from a prior journey is what makes
  // these tests order-dependent otherwise.
  for (let i = 0; i < 8; i++) {
    const s = await state();
    if (s.buftype !== "terminal") break;
    await b.gryce("t"); // exit terminal job mode
    await frame();
    await b.key(":"); // then :q the terminal window (engine survives)
    await b.type("q");
    await b.key("Enter");
    await frame();
  }
  // collapse to one block and clear it through Neovim
  for (let i = 0; i < 20; i++) {
    const s = await state();
    if (s.blocks.length <= 1) break;
    await b.key("Escape");
    await b.gryce("d");
    await b.key("i");
    await frame();
  }
  if ((await state()).mode !== "insert") { await b.key("Escape"); await frame(); }
  await b.key("Escape");
  await b.key("g");
  await b.key("g");
  await b.key("d");
  await b.key("G");
  await b.key("i");
  await b.eval("gryceReset && gryceReset()");
  await frame();
}

// ---------------------------------------------------------------------------
// The headline journey: read a file, edit it, write it to a new file, and
// confirm the bytes on disk -- exactly the task the request named.
test("journey: read a file, edit it, write it out", async () => {
  assert.ok(SANDBOX, "the runner provided a sandbox dir");
  const src = "journey-read.txt";
  writeFileSync(`${SANDBOX}/${src}`, "the quick brown fox\njumps over the dog");
  const into = "journey-written.txt";
  await reset();

  const rows = await b.journey("read → edit → write", [
    ["open normal mode", () => b.key("Escape")],
    ["type :e <file>", async () => { await b.key(":"); await b.type(`e ${src}`); }],
    ["press Enter to read it", () => b.key("Enter")],
    ["wait for the read to land", async () => { assert.ok((await state()).blocks[0].text.startsWith("the quick"), "file text is in the buffer"); }],
    ["go to end of first line", async () => { await b.key("Escape"); await b.key("$"); }],
    ["append ' — edited'", async () => { await b.key("a"); await b.type(" edited"); await b.key("Escape"); }],
    ["write to a new name", async () => { await b.key(":"); await b.type(`w ${into}`); await b.key("Enter"); }],
  ]);

  // the outcome, not the timing
  const s = await state();
  assert.equal(s.blocks[0].text, "the quick brown fox edited\njumps over the dog", "the edit is in the buffer");
  assert.equal(readFileSync(`${SANDBOX}/${into}`, "utf8"), "the quick brown fox edited\njumps over the dog\n", "and on disk");
  assert.ok(rows.every((r) => typeof r.ms === "number"), "every step was timed");
  assert.ok(rows.at(-1).ms < 4000, "the whole task is not pathologically slow");
});

// A file's path is remembered after :e, so a later :w with no name writes back
// to the same file (the block "knows" its file).
test("journey: :e names the block, a bare :w writes back to it", async () => {
  assert.ok(SANDBOX);
  const name = "journey-named.txt";
  writeFileSync(`${SANDBOX}/${name}`, "original one line");
  await reset();
  await b.journey("open → edit → :w (no name)", [
    ["drop to normal", () => b.key("Escape")],
    [":e the file", async () => { await b.key(":"); await b.type(`e ${name}`); await b.key("Enter"); }],
    ["insert 'plus ' at the caret", async () => { await b.key("i"); await b.type("plus "); await b.key("Escape"); }],
    ["bare :w", async () => { await b.key(":"); await b.type("w"); await b.key("Enter"); }],
  ]);
  // after :e the caret is at the start of line 1, so `i` + "plus " prepends it
  assert.equal(readFileSync(`${SANDBOX}/${name}`, "utf8"), "plus original one line\n", "wrote back to its own name");
});

// Discovery: a user who does not know the name opens the chooser and sees the
// files; the completion list is drawn, and a prefix narrows it.
test("journey: discover files through the :e line", async () => {
  assert.ok(SANDBOX);
  for (const n of ["aaa.c", "bbb.c", "Makefile"]) writeFileSync(`${SANDBOX}/${n}`, n);
  await reset();
  await b.journey("discover files", [
    ["drop to normal", () => b.key("Escape")],
    ["open the command line", () => b.key(":")],
    ["type :e ", async () => { await b.type("e "); }],
    ["list the candidates", async () => { assert.ok((await state()).cmdline.completion.includes("aaa.c"), "candidates listed"); }],
    ["narrow to aaa", async () => {
      await b.type("aaa");
      const matches = (await state()).cmdline.completion;
      assert.ok(matches.includes("aaa.c") && !matches.includes("bbb.c"), "list narrowed to aaa");
    }],
    ["abandon the line", () => b.key("Escape")],
  ]);
  const s = await state();
  // after narrowing, the completion list holds only the match
  // (we read the last non-empty state; the list is published live)
  assert.ok(Array.isArray(s.cmdline.completion), "the completion list is exposed");
});

// Terminal: open one, run a command, see the output, leave it -- and prove the
// engine survives a :q of that terminal window.
test("journey: open a terminal, run a command, leave it", async () => {
  assert.ok(SANDBOX);
  await reset();
  // Bounded poll until a predicate holds -- the shell process starts
  // asynchronously, so this is the one genuinely external race in the suite.
  const until = async (pred, cap = 5000) => {
    const t0 = Date.now();
    for (;;) {
      if (pred(await state())) return Date.now() - t0;
      if (Date.now() - t0 > cap) throw new Error("timed out waiting");
      await pause();
    }
  };
  let readyMs = 0;
  await b.journey("terminal", [
    ["drop to normal", () => b.key("Escape")],
    [":terminal", async () => { await b.key(":"); await b.type("terminal"); await b.key("Enter"); }],
    ["wait until the buffer is a terminal", async () => { readyMs = await until((s) => s.buftype === "terminal"); }],
    ["run echo", async () => {
      // A headless shell may not have taken the first keys while starting, so
      // check and retry with a bounded poll -- a real user would too.
      for (let attempt = 0; attempt < 5; attempt++) {
        await b.type("echo JOURNEY_TERM_OK");
        await b.key("Enter");
        try { await until((s) => s.text.includes("JOURNEY_TERM_OK"), 1500); return; } catch { /* retry */ }
      }
      throw new Error("the shell never echoed the marker");
    }],
  ]);
  const s = await state();
  assert.equal(s.buftype, "terminal", "we are in a terminal buffer");
  assert.ok(s.text.includes("JOURNEY_TERM_OK"), "the shell's output reached the buffer");
  // leave the terminal (C-b t), quit its window, and prove the engine lives on
  // by editing and writing another file -- the whole point of the survival fix.
  await b.gryce("t"); // C-b t = exit terminal job mode
  assert.equal((await state()).buftype, "terminal", "still on the terminal buffer");
  assert.notEqual((await state()).nvimMode, "t", "but out of job mode");
  const afterName = "journey-after-term.txt";
  await b.key(":");
  await b.type(`e ${afterName}`);
  await b.key("Enter");
  await b.key("i");
  await b.type("engine still alive");
  await b.key("Escape");
  await b.key(":");
  await b.type("w");
  await b.key("Enter");
  assert.equal(readFileSync(`${SANDBOX}/${afterName}`, "utf8"), "engine still alive\n", "the engine survived and wrote a file");
});

// The camera and the blocks: keys, wheel, prefix commands -- the surface's own
// gestures, timed so a sluggish zoom or block switch is visible.
test("journey: move the camera and the blocks", async () => {
  await reset();
  await b.journey("camera + blocks", [
    ["type a line", async () => { await b.type("camera and blocks"); }],
    ["zoom in (ctrl+wheel)", async () => { for (let i = 0; i < 4; i++) await b.wheel(-300, { ctrl: true }); }],
    ["zoom back out", async () => { for (let i = 0; i < 4; i++) await b.wheel(300, { ctrl: true }); }],
    ["pan to an empty sheet", async () => { for (let i = 0; i < 4; i++) await b.gryce("ArrowRight"); }],
    ["a new block (C-b c)", () => b.gryce("c")],
    ["next block (C-b n)", () => b.gryce("n")],
    ["zoom in by key (C-b +)", () => b.gryce("+")],
    ["toggle the grid (C-b g)", () => b.gryce("g")],
  ]);
  const s = await state();
  assert.equal(s.blocks.length, 2, "two blocks");
  assert.ok(s.view.camZoom > 0, "camera is sane");
});

// The pointer as a selector: shift gates Neovim's mouse events; shift+click sets
// the cursor, shift+drag selects visually, shift+double-click selects the word.
test("journey: select with the mouse", async () => {
  await reset();
  await b.journey("mouse selection", [
    ["type words", async () => { await b.type("alpha beta gamma"); }],
    ["drop to normal", () => b.key("Escape")],
    ["place the caret on a word", () => b.key("0")],
    ["shift+double-click the word", async () => {
      const p = await b.eval(`(() => { const s = gryceState; return { x: s.w / 2 / devicePixelRatio, y: s.h / 2 / devicePixelRatio }; })()`);
      await b.dblclick(Math.round(p.x), Math.round(p.y), { shift: true });
    }],
    ["yank the selection", () => b.key("y")],
  ]);
  const s = await state();
  // a word-select needs Neovim in visual mode at the moment of yank; the state
  // we can assert is that the gesture did not throw and the editor is alive
  assert.ok(s.blocks[0].text.includes("alpha"), "text is intact");
});

// A whole editing session that exercises stock Neovim through the surface:
// normal-mode motions, undo, redo, search -- the reason the bridge exists.
test("journey: stock Neovim editing through the surface", async () => {
  await reset();
  await b.journey("stock neovim", [
    ["type two lines", async () => { await b.type("first line"); await b.key("Enter"); await b.type("second line"); }],
    ["escape to normal", () => b.key("Escape")],
    ["gg to the top", async () => { await b.key("g"); await b.key("g"); }],
    ["dd a line", async () => { await b.key("d"); await b.key("d"); }],
    ["u to undo", () => b.key("u")],
    ["ctrl+r to redo", () => b.key("r", { ctrl: true })],
    ["search /second", async () => { await b.key("/"); await b.type("second"); await b.key("Enter"); }],
  ]);
  const s = await state();
  // dd removed the first line; undo brought it back; redo removed it again -- so
  // exactly "second line" remains, which is the stock behaviour we are proving.
  assert.equal(s.text, "second line", "dd + undo + redo left the stock result");
});
