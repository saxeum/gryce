/* Spike #6 probe: does the state round-trip hold in BOTH directions?
 *
 * Run: node test/spike/sync.mjs
 * Depends on @msgpack/msgpack (spike devDependency) and a local `nvim`.
 */
import { connect, bridge, codeUnitToByte, byteToCodeUnit } from "./bridge.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => { cond ? pass++ : fail++; console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? "  — " + extra : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- 0. the byte <-> code-unit conversion (the drift risk) -------------------
{
  const line = "héllo☃wörld"; // é/ö are 2 bytes, ☃ is 3
  ok("codeUnitToByte: ASCII head", codeUnitToByte(line, 0) === 0);
  ok("codeUnitToByte: past the é", codeUnitToByte(line, 2) === 3, `3 -> ${codeUnitToByte(line, 2)}`);
  const cols = Array.from({ length: line.length + 1 }, (_, cu) => cu);
  ok("byte<->code-unit round-trips every column", cols.every((cu) => byteToCodeUnit(line, codeUnitToByte(line, cu)) === cu));
  ok("byteToCodeUnit never splits a glyph", [0, 1, 2, 3, 4, 5, 6, 7, 8].every((by) => codeUnitToByte(line, byteToCodeUnit(line, by)) <= by));
}

// --- 1. read direction: text + caret out of Neovim --------------------------
const nvim = connect();
await nvim.request("nvim_get_api_info");
const b = bridge(nvim);
await b.attach();
{
  await b.setLines(["hello world"]);
  const s = await b.sync();
  ok("sync reads text back", s.text === "hello world", JSON.stringify(s.text));
  await b.input("A!"); // the real input path: preserves mode, fires the change event
  const s2 = await b.sync();
  ok("sync sees an edit; caret at the end (insert)", s2.text === "hello world!" && s2.caret === 12, JSON.stringify({ text: s2.text, caret: s2.caret }));
  ok("sync reports insert mode", s2.mode === "i", s2.mode);
}

// --- 2. write direction: caret pushed back ----------------------------------
{
  await b.input("<Esc>");
  await b.setLines(["alpha", "bravo", "charlie"]);
  const r = await b.caret(1, 3); // line index 1, col 3 code units
  ok("caret(): set_cursor converts to bytes", r.line === 2 && r.byteCol === 3, JSON.stringify(r));
  const s = await b.sync();
  ok("caret write survives the next sync (no fight)", s.caret === "alpha\nbra".length, `caret=${s.caret}`);
}

// --- 3. multibyte caret write, and the normal-mode clamp --------------------
{
  await b.setLines(["héllo☃"]); // 6 code units, 9 bytes
  await b.input("i"); // end-of-line placement needs insert mode (see the clamp below)
  const r = await b.caret(0, 6); // caret after 'o', before the ☃
  ok("multibyte caret write uses the byte offset", r.byteCol === 9, `byteCol=${r.byteCol} (expected 9)`);
  const s = await b.sync();
  ok("multibyte caret round-trips to the same code unit", s.caret === 6, `caret=${s.caret}`);

  // Finding: in NORMAL mode set_cursor clamps to the last character, so the
  // insertion point *after* the final glyph (col == line bytes) is not
  // expressible. Insert mode accepts it. The bridge must know which mode it
  // is placing the caret for.
  await b.input("<Esc>");
  await nvim.request("nvim_win_set_cursor", 0, [1, 9]);
  const nrm = await nvim.request("nvim_win_get_cursor", 0);
  await b.input("i");
  await nvim.request("nvim_win_set_cursor", 0, [1, 9]);
  const ins = await nvim.request("nvim_win_get_cursor", 0);
  ok("normal-mode set_cursor clamps past the last glyph; insert does not", nrm[1] === 6 && ins[1] === 9, `normal=${nrm[1]} insert=${ins[1]}`);
  await b.input("<Esc>");
}

// --- 4. change events pushed in (buf_attach) --------------------------------
{
  let fired = 0;
  b.onChange(() => fired++);
  await b.setLines(["one"]);
  fired = 0;
  await b.input("A!");
  ok("buf_attach pushes a change event", fired > 0, `${fired} events`);
  const s = await b.sync();
  ok("handler-visible state is current", s.text === "one!", JSON.stringify(s.text));
}

// --- 5. changedtick: detect our own writes ----------------------------------
{
  await b.input("<Esc>");
  await b.setLines(["tick"]);
  const t1 = await b.changedtick();
  await b.input("A.");
  const t2 = await b.changedtick();
  ok("changedtick advances on an edit", t2 > t1, `${t1} -> ${t2}`);
  await b.setLines(["reset"]);
  const t3 = await b.changedtick();
  ok("a programmatic set_lines also advances the tick", t3 > t2, `${t2} -> ${t3}`);
  ok("changedtick reads are cheap and stable", (await b.changedtick()) === t3);
}

// --- 6. mode read -----------------------------------------------------------
{
  await b.input("<Esc>");
  ok("mode: normal", (await b.sync()).mode === "n");
  await b.input("i");
  ok("mode: insert", (await b.sync()).mode === "i");
  await b.input("<Esc>v");
  const vm = await b.sync();
  ok("mode: visual", vm.mode.startsWith("v"), vm.mode);
  await b.input("<Esc>");
}

// --- 7. visual range read separately from mode ------------------------------
{
  await b.setLines(["abcdef"]);
  await b.input("<Esc>");
  await nvim.request("nvim_win_set_cursor", 0, [1, 2]); // start on 'c'
  await b.input("vll"); // select three, anchor stays on 'c'
  const vm = await b.sync();
  ok("get_mode gives the mode but not the range", vm.mode.startsWith("v"));

  // Finding: '< and '> are only set when visual mode is LEFT. To paint the
  // selection *live*, read the anchor from getpos('v') and the moving end from
  // getpos('.') -- both available during visual mode.
  const liveAnchor = await nvim.request("nvim_eval", "getpos('v')");
  const liveEnd = await nvim.request("nvim_eval", "getpos('.')");
  // N.B. getpos() columns are 1-based BYTE positions; nvim_buf_get_mark is
  // 0-based. So anchor byte 2 reads as col 3 here.
  ok("live anchor via getpos('v') during visual mode", liveAnchor[1] === 1 && liveAnchor[2] === 3, JSON.stringify(liveAnchor));
  ok("live end via getpos('.')", liveEnd[1] === 1 && liveEnd[2] === 5, JSON.stringify(liveEnd));

  await b.input("<Esc>"); // leaving sets the marks
  const sc = await nvim.request("nvim_buf_get_mark", 0, "<"); // [row, col], 0-based
  const ec = await nvim.request("nvim_buf_get_mark", 0, ">");
  ok("after leaving, '< / '> carry the range (0-based)", sc[0] === 1 && sc[1] === 2 && ec[1] === 4, `< = ${JSON.stringify(sc)} > = ${JSON.stringify(ec)}`);
}

// --- 8. no wrap: a very long line stays one logical line --------------------
{
  const long = "x".repeat(5000);
  await b.setLines(["start", long]);
  const s = await b.sync();
  ok("long line is one logical line", s.text.split("\n").length === 2 && s.text.split("\n")[1].length === 5000);
  await b.caret(1, 4999);
  const s2 = await b.sync();
  ok("caret at the far end of a long line round-trips (no wrapping)", s2.caret === 6 + 4999, `caret=${s2.caret}`);
}

// --- 9. caret restore after a "load" (serialize.fromDoc analogue) -----------
{
  await b.setLines(["doc line 1", "doc line 2", "doc line 3"]);
  const idx = await b.caret(2, 4); // restore: line index 2, col 4
  const s = await b.sync();
  const expected = "doc line 1".length + 1 + "doc line 2".length + 1 + 4;
  ok("caret restore (load) round-trips", s.caret === expected, `caret=${s.caret} expected=${expected} (set line ${idx.line})`);
}

// --- 10. the mode-dependent column semantic (a real drift trap) -------------
{
  await b.setLines(["abcdef"]);
  await b.input("<Esc>");
  await nvim.request("nvim_win_set_cursor", 0, [1, 3]); // normal mode: on 'd'
  const nrm = await b.sync();
  await b.input("i"); // now insert, same screen spot
  const ins = await b.sync();
  ok("normal vs insert report the same caret mid-line", nrm.caret === ins.caret, `normal=${nrm.caret} insert=${ins.caret}`);
  ok("caret write is idempotent across a sync", (await b.sync()).caret === ins.caret);
  await b.input("<Esc>");
}

nvim.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
