/* Spike #6 probe: a minimal "bridge" over one nvim --embed, exercising the two
 * directions the plan left implicit:
 *   - read  (sync):  buffer text + caret out of Neovim, and change events in
 *   - write (caret): a screen-derived (line, col) pushed back with set_cursor
 *
 * Built on @msgpack/msgpack (the library spike #3 settled on). This is a probe,
 * not app code -- but the byte<->code-unit conversion it contains is the thing
 * the Bridge milestone must not get wrong, so it is written out in full here.
 */
import { spawn } from "node:child_process";
import * as mpm from "@msgpack/msgpack";

// Decode as many whole msgpack values as `buf` holds; report how many bytes they
// used. A trailing partial message leaves `consumed` short of the buffer, and we
// keep the remainder for the next chunk. (Integers are not canonical, but we only
// decode here, never compare bytes.)
function decodePrefix(buf) {
  const values = [];
  let consumed = 0;
  const d = new mpm.Decoder();
  const it = d.decodeMulti(buf);
  for (;;) {
    let step;
    try { step = it.next(); } catch { break; } // RangeError: trailing partial
    if (step.done) break;
    values.push(step.value);
    consumed = d.pos ?? buf.length;
  }
  if (values.length > 0 && consumed === 0) consumed = buf.length;
  return { values, consumed };
}

// ---- RPC client ------------------------------------------------------------
export function connect({ nvim = "nvim", args = ["--embed", "--headless", "-u", "NONE"] } = {}) {
  const proc = spawn(nvim, args, { stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  const notifs = new Map();
  let id = 1, tail = Buffer.alloc(0), exited = false;
  const onExitCbs = [];

  proc.stdout.on("data", (chunk) => {
    tail = Buffer.concat([tail, chunk]);
    for (;;) {
      const { values, consumed } = decodePrefix(tail);
      for (const m of values) dispatch(m);
      if (consumed === 0) break;
      tail = tail.subarray(consumed);
      if (tail.length === 0) break;
    }
  });
  proc.on("exit", () => { exited = true; for (const p of pending.values()) p.reject(new Error("nvim exited")); pending.clear(); for (const cb of onExitCbs) cb(); });
  proc.stderr.on("data", () => {});

  function dispatch(m) {
    if (!Array.isArray(m)) return;
    if (m[0] === 1) { const p = pending.get(m[1]); if (p) { pending.delete(m[1]); m[2] ? p.reject(new Error(JSON.stringify(m[2]))) : p.resolve(m[3]); } }
    else if (m[0] === 2) { for (const fn of notifs.get(m[1]) || []) fn(m[2]); }
    else if (m[0] === 0) { proc.stdin.write(Buffer.from(mpm.encode([1, m[1], "unknown method", null]))); }
  }
  const write = (o) => proc.stdin.write(Buffer.from(mpm.encode(o)));
  return {
    request: (method, ...params) => { const i = id++; return new Promise((res, rej) => { pending.set(i, { resolve: res, reject: rej }); write([0, i, method, params]); }); },
    onNotify: (m, fn) => { if (!notifs.has(m)) notifs.set(m, []); notifs.get(m).push(fn); },
    onExit: (fn) => onExitCbs.push(fn),
    writeBuf: (b) => proc.stdin.write(b),
    close: () => proc.kill(),
    get exited() { return exited; },
  };
}

// ---- the bridge ------------------------------------------------------------
// nvim speaks bytes; gryce's text.js speaks JS strings (UTF-16 code units). These
// two conversions are the whole point: get them wrong and the caret drifts by one
// for every multibyte glyph to its left.
const enc = new TextEncoder();

// UTF-16 code-unit index within `line` -> nvim byte column
export function codeUnitToByte(line, cu) {
  return enc.encode(line.slice(0, cu)).length;
}
// nvim byte column -> UTF-16 code-unit index within `line`
export function byteToCodeUnit(line, byte) {
  // walk code points until the byte budget is spent
  let b = 0, cu = 0;
  for (const cp of line) {
    const n = enc.encode(cp).length;
    if (b + n > byte) break;
    b += n; cu += cp.length; // cp.length is 1 (BMP) or 2 (surrogate pair)
  }
  return cu;
}

export function bridge(nvim, buf = 0) {
  let onChanged = null;
  nvim.onNotify("nvim_buf_lines_event", () => { if (onChanged) onChanged(); });
  return {
    attach: async () => { await nvim.request("nvim_buf_attach", buf, false, {}); },
    onChange: (cb) => { onChanged = cb; },
    // READ: Neovim -> gryce. Returns { text, caret } in gryce's own units.
    sync: async () => {
      const lines = await nvim.request("nvim_buf_get_lines", buf, 0, -1, false);
      const [row, col] = await nvim.request("nvim_win_get_cursor", 0);
      const text = lines.join("\n");
      // row is 1-based; col is a byte offset into that line
      const line = lines[row - 1] ?? "";
      let cu = byteToCodeUnit(line, col);
      const mode = (await nvim.request("nvim_get_mode")).mode;
      // Finding: nvim's cursor column is the same insertion point in normal and
      // insert mode (cursor "on" char 3 == insertion point before char 3), so no
      // per-mode shift is needed -- caret() and sync() are symmetrical as-is.
      const caret = lines.slice(0, row - 1).reduce((a, l) => a + l.length + 1, 0) + cu;
      return { text, caret, row, byteCol: col, mode };
    },
    // WRITE: gryce -> Neovim. (line, codeUnitCol) -> set_cursor in bytes.
    caret: async (line0, cuCol) => {
      const line = (await nvim.request("nvim_buf_get_lines", buf, line0, line0 + 1, false))[0] ?? "";
      const col = codeUnitToByte(line, cuCol);
      await nvim.request("nvim_win_set_cursor", 0, [line0 + 1, col]);
      return { line: line0 + 1, byteCol: col };
    },
    changedtick: () => nvim.request("nvim_buf_get_changedtick", buf),
    setLines: (arr) => nvim.request("nvim_buf_set_lines", buf, 0, -1, false, arr),
    // The real input path: nvim_input queues keys, the eventloop processes them
    // asynchronously. Wait for the buffer to settle (a lines event, or a couple
    // of ticks) before returning, so callers can sync() immediately after.
    input: async (keys) => {
      const before = await nvim.request("nvim_buf_get_changedtick", buf);
      await nvim.request("nvim_input", keys);
      for (let i = 0; i < 50; i++) {
        await new Promise((r) => setTimeout(r, 5));
        const tick = await nvim.request("nvim_buf_get_changedtick", buf);
        // a motion with no edit leaves the tick unchanged; 25ms is plenty for that
        if (tick !== before || i >= 5) break;
      }
    },
    feed: (keys) => nvim.request("nvim_feedkeys", keys, "x", false),
    getBufferId: () => nvim.request("nvim_get_current_buf"),
  };
}
