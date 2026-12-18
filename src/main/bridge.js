/* bridge.js - the Neovim-shaped API the main process exposes, on top of a raw
 * RPC client. This is where the two conversions live that the whole milestone
 * exists to prove:
 *
 *   - read  (sync): buffer text + cursor + mode out of Neovim
 *   - write (caret): a screen-derived (line, col) pushed back with set_cursor
 *   - byte <-> code unit: Neovim counts BYTES; text.js indexes UTF-16 code
 *     units. Get this wrong and the caret drifts by one for every multibyte
 *     glyph to its left ("héllo☃" is 9 bytes but 6 glyphs).
 *
 * One Neovim buffer per gryce block (plan §4, fork A). Milestone 1 uses a
 * single buffer; the id is threaded through so multi-block slots in later.
 */
const enc = new TextEncoder();

// UTF-16 code-unit index within `line` -> Neovim byte column.
export function codeUnitToByte(line, cu) {
  return enc.encode(line.slice(0, cu)).length;
}

// Neovim byte column -> UTF-16 code-unit index within `line`. Walk code points
// until the byte budget is spent, so a surrogate pair is never split.
export function byteToCodeUnit(line, byte) {
  let b = 0;
  let cu = 0;
  for (const cp of line) {
    const n = enc.encode(cp).length;
    if (b + n > byte) break;
    b += n;
    cu += cp.length; // 1 for BMP, 2 for a surrogate pair
  }
  return cu;
}

/* Wrap a raw client into the buffer-level API the IPC surface needs. `open`
 * attaches a buffer and returns a small handle; the handle's methods are what
 * preload.cjs exposes. */
// The buffer's file name as gryce wants it: relative to the file root, or null
// when the buffer has no name. Neovim returns an absolute path (or "" for an
// unnamed buffer); gryce's blocks carry a name relative to GRYCE_ROOT, which is
// what :e/:w and the document use. `root` is that directory.
export function toBlockPath(name, root) {
  if (!name) return null;
  if (!root) return name;
  const r = root.endsWith("/") ? root : root + "/";
  return name.startsWith(r) ? name.slice(r.length) : name;
}

export function createBridge(client, { buf = 0, root } = {}) {
  const listeners = new Set();
  let attached = false;

  // Drive sync from the change notification, never from the nvim_input call
  // (spike #6): input is processed asynchronously, so a read right after races
  // it. We attach for events and let callers wait on `settled()`.
  client.onNotify("nvim_buf_lines_event", () => {
    for (const fn of listeners) fn();
  });

  // The one method Neovim answers even mid-command. A normal-mode prefix key
  // (`g`, `f`, `r`, `"`, `[`, `]`, `z`, `<C-w>`, `m`, ...) leaves the editor
  // OPERATOR-PENDING: nvim_get_mode reports `blocking: true` and Neovim DEFERS
  // every other RPC method until the command finishes. Issuing a deferred call
  // then wedges the pipe -- the request is never answered, because the pending
  // command needs more input to complete (spike #6's "readback races the input"
  // was the same wall). So we always ask nvim_get_mode first and treat a
  // blocking editor as "no state read yet" rather than deadlocking on it; the
  // next keystroke completes the command and unblocks.
  async function editorMode() {
    const m = await client.request("nvim_get_mode");
    return { mode: m.mode, blocking: !!m.blocking };
  }

  // changedtick advances on any edit but not on a caret-only move; used to tell
  // "did my input change the text" without a full compare. Deferred while the
  // editor is operator-pending, so callers must gate on editorMode first.
  function changedtick() {
    return client.request("nvim_buf_get_changedtick", [buf]);
  }

  // Wait until the buffer settles: an edit raises the changedtick, a pure motion
  // (h/l, w) leaves it flat. An operator-pending prefix (`g`) blocks the editor,
  // where changedtick itself is deferred -- so ask the mode first and return at
  // once, never deadlocking on a call Neovim will not answer until more input.
  async function settled(afterTick) {
    for (let i = 0; i < 40; i++) {
      const em = await editorMode();
      if (em.blocking) return; // a prefix key is waiting for more input
      if ((await changedtick()) !== afterTick) return;
      if (i >= 3) return; // a motion with no edit: the tick stays flat
      await new Promise((r) => setTimeout(r, 1));
    }
  }

  async function attach() {
    if (attached) return;
    await client.request("nvim_buf_attach", [buf, false, {}]);
    attached = true;
  }

  // Read Neovim's command line, if it is on one. `:` and `/` put Neovim in mode
  // "c" and leave getcmdline()/getcmdpos() answerable over RPC (they are NOT
  // deferred, unlike most methods -- verified against 0.13.0), so gryce can show
  // Neovim's own line without a UI attach or an autocmd notification channel.
  // Returns null when no line is open, so callers can tell "no command line"
  // from "an empty command line".
  async function cmdlineState() {
    const type = await client.callFunction("getcmdtype", []);
    if (!type) return null; // only ":", "/", "?" etc. return a non-empty type
    const [line, pos] = await Promise.all([
      client.callFunction("getcmdline", []),
      client.callFunction("getcmdpos", []),
    ]);
    return { type, line, pos }; // pos is 1-based, on the line, not the screen
  }

  // read Neovim -> gryce, in gryce's own units (text line = "buffer text up to row").
  async function sync() {
    // Ask the mode FIRST: if a prefix key left the editor operator-pending, the
    // text/cursor calls below would never be answered. Report the mode alone and
    // let the caller keep the text it already has -- the next key completes the
    // command and the following sync reads it.
    const em = await editorMode();
    if (em.blocking) return { blocking: true, mode: em.mode, modeName: em.mode };
    const [lines, cur, name, modified, buftype, curBuf] = await Promise.all([
      client.request("nvim_buf_get_lines", [buf, 0, -1, false]),
      client.request("nvim_win_get_cursor", [0]),
      client.request("nvim_buf_get_name", [buf]),
      client.request("nvim_buf_get_option", [buf, "modified"]),
      client.request("nvim_buf_get_option", [buf, "buftype"]),
      // The buffer Neovim is actually on. Neovim's OWN :e on a modified buffer
      // opens a NEW buffer (hidden is on), so the block's nvBuf handle would go
      // stale -- a later switch would re-focus the abandoned buffer and the text
      // would appear to revert. Reporting the id lets the renderer adopt it.
      client.request("nvim_get_current_buf"),
    ]);
    const [row, col] = cur; // row 1-based, col a BYTE offset into that line
    const text = lines.join("\n");
    const line = lines[row - 1] ?? "";
    const cu = byteToCodeUnit(line, col);
    let caret = 0;
    for (let i = 0; i < row - 1; i++) caret += lines[i].length + 1;
    caret += cu;
    // The command line is only meaningful while Neovim is in mode "c"; ask for it
    // there, and skip the call otherwise (it would return "" and cost a round-trip).
    const cmdline = em.mode === "c" ? await cmdlineState() : null;
    // The buffer's file (Neovim owns :e/:w now), so the block learns its path.
    // Neovim counts one buffer per block (fork A); this is the active one.
    const path = toBlockPath(name, root);
    return { text, caret, row, byteCol: col, mode: em.mode, modeName: em.mode, cmdline, path, modified: !!modified, buftype: buftype || "", bufferId: curBuf, blocking: false };
  }

  // write gryce -> Neovim: a (line, codeUnitCol) pushed as a byte column.
  async function caret(line0, cuCol) {
    const em = await editorMode();
    if (em.blocking) return { blocking: true, mode: em.mode }; // cannot read/edit now
    const [line] = await client.request("nvim_buf_get_lines", [buf, line0, line0 + 1, false]);
    const col = codeUnitToByte(line ?? "", cuCol);
    await client.request("nvim_win_set_cursor", [0, [line0 + 1, col]]);
    return { line: line0 + 1, byteCol: col };
  }

  async function input(keys) {
    await client.request("nvim_input", [keys]);
  }

  // The whole key round-trip in one call: send the keys, wait for the edit to
  // land, and read the fresh state. This is the ONE place that talks to Neovim
  // per keystroke, and it is deliberately mode-aware -- snapshotting the tick
  // before, then bailing to a mode-only result if the key left the editor
  // operator-pending (see editorMode). Doing this in the main process means the
  // renderer never has to issue a changedtick/sync that could defer.
  async function press(keys) {
    // A tick snapshot is itself deferred while blocking, so only take one when
    // the editor is free; if it is already blocking, the mode result is enough.
    const em = await editorMode();
    const before = em.blocking ? 0 : await changedtick();
    await input(keys);
    if (!em.blocking) await settled(before);
    await enterTerminalJobMode();
    return sync();
  }

  // A terminal opened in the embed lands in Terminal-NORMAL mode ("nt"), where a
  // typed `echo hi` is parsed as normal-mode commands -- so it would run as
  // motions/operators and never reach the shell. A real `:terminal` opens in
  // Terminal-JOB mode ("t"). Restore that: when the active buffer is a terminal
  // we have not yet entered (a fresh one), send `i` to drop into job mode. We
  // only do it once per terminal buffer, so a deliberate `<C-\><C-n>` back to
  // terminal-normal mode is respected.
  const termEntered = new Set();
  async function enterTerminalJobMode() {
    const m = await editorMode();
    if (m.blocking || m.mode !== "nt") return;
    const bt = await client.request("nvim_buf_get_option", [buf, "buftype"]);
    if (bt !== "terminal") return;
    const id = await client.request("nvim_get_current_buf");
    if (termEntered.has(id)) return;
    termEntered.add(id);
    await input("i");
  }

  // Drive Neovim's pointer over the buffer: a press/drag/release in visual mode,
  // a wheel to scroll. `nvim_input_mouse` operates on the grid WITHOUT a
  // ui_attach (spike, keymap-proposal §2): grid 0 (row, col) is the buffer cell
  // 1:1, so no window/gutter offset is needed. `col` is a BYTE column; callers
  // pass a code-unit caret and we convert, so the two never disagree on a
  // multibyte line. The method is hidden (absent from nvim_get_api_info), so it
  // is called by name and pinned by a test.
  async function mouse(action, line0, cuCol, { button = "left", mod = "" } = {}) {
    const em = await editorMode();
    if (em.blocking) return { blocking: true, mode: em.mode };
    const [line] = await client.request("nvim_buf_get_lines", [buf, line0, line0 + 1, false]);
    const col = codeUnitToByte(line ?? "", cuCol);
    await client.request("nvim_input_mouse", [button, action, mod, 0, line0, col]);
    return { line: line0 + 1, byteCol: col };
  }

  // Name the buffer after a file, so Neovim owns the block's path (it resolves a
  // relative name against its cwd, GRYCE_ROOT). Used by gryce's own load path so
  // the buffer name, not a gryce-side guess, is the single source of truth.
  async function setName(name) {
    const n = String(name ?? "");
    await client.request("nvim_buf_set_name", [buf, n]);
    return sync();
  }

  // Replace the whole buffer (a load, or a fresh block's initial text).
  async function setLines(arr) {
    const em = await editorMode();
    if (em.blocking) return { blocking: true, mode: em.mode };
    await client.request("nvim_buf_set_lines", [buf, 0, -1, false, arr]);
  }

  // --- one Neovim buffer per block (plan §4 fork A, G5) ----------------------
  //
  // Every read/write above targets buffer 0, which Neovim resolves to the
  // CURRENT buffer at call time. So the whole API keeps working across a block
  // switch as long as the switch is a `set_current_buf` -- no method had to learn
  // about blocks. That is the point: switching blocks is FOCUS, not a rewrite.
  //
  // Why it matters: gryce used to load a block by replacing the ONE buffer's
  // text (`nvim_buf_set_lines`). That destroys the buffer that held the previous
  // block's undo history, marks and registers -- Tab away and back and your undo
  // is gone (measured). Giving each block its own buffer keeps each one's history
  // intact; a switch is `nvim_set_current_buf`, and undo still walks the block's
  // own edits.
  // A block's buffer is a REAL, writable buffer -- {listed:false, scratch:false}.
  // NOT scratch: a scratch buffer gets `buftype=nofile`, and Neovim refuses to
  // write one (:w -> E382 "buftype option is set"). A block is a file's text as
  // much as it is an editor buffer, so it must be writable. Listed false so a
  // block does not clutter :ls or the buffer list, matching Neovim's own
  // unlisted-file behaviour.
  async function newBuffer(lines = [""]) {
    const id = await client.request("nvim_create_buf", [false, false]);
    await client.request("nvim_buf_set_lines", [id, 0, -1, false, Array.isArray(lines) ? lines : [""]]);
    return id;
  }

  // Make a block's buffer current, so every call above reads and writes it.
  async function useBuffer(id) {
    if (id === null || id === undefined) return sync();
    await client.request("nvim_set_current_buf", [id]);
    return sync();
  }

  // Discard a block's buffer. `force` because it is usually modified (that is the
  // whole reason it is being kept) and a plain :bdelete would refuse.
  async function deleteBuffer(id) {
    if (id === null || id === undefined) return { ok: true };
    try {
      await client.request("nvim_buf_delete", [id, { force: true }]);
    } catch {
      // a buffer already gone (engine restart, :bd) is not an error to the caller
    }
    return { ok: true };
  }


  // The file completion Neovim would offer for a command line, so gryce can SHOW
  // it. A terminal Neovim paints a wildmenu when you press Tab; the embed reads
  // getcmdline() for the text but not the matches, so discovery was invisible
  // (you had to know the name). `arg` is the text after the command (e.g. after
  // ":e "); returns relative paths, directories with a trailing "/".
  async function complete(arg) {
    const pat = String(arg ?? "");
    return client.request("nvim_call_function", ["getcompletion", [pat, "file"]]);
  }

  // Leave Terminal-JOB mode ("t") for Terminal-NORMAL mode ("nt"). The stock
  // chord `<C-\><C-n>` works over nvim_input from JOB mode (it is a no-op from
  // normal mode, which is fine -- you are already out). From normal mode a plain
  // `:q` then closes the terminal window, and the spare window keeps the engine
  // alive (src/main/nvim/gryce.lua). Used by gryce's C-b prefix command.
  async function exitTerminal() {
    const bt = await client.request("nvim_buf_get_option", [buf, "buftype"]);
    if (bt !== "terminal") return sync();
    const m = await editorMode();
    if (m.mode === "t") await input("<C-\\><C-n>");
    return sync();
  }

  return {
    attach,
    setName,
    complete,
    exitTerminal,
    newBuffer,
    useBuffer,
    deleteBuffer,
    sync,
    caret,
    input,
    press,
    mouse,
    setLines,
    changedtick,
    settled,
    onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    get bufferId() { return buf; },
    client,
  };
}
