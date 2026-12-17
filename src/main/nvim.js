/* nvim.js - the embedded Neovim process and the msgpack-RPC client that talks
 * to it. Lives in the main process (it spawns a child and owns the pipe); the
 * renderer only sees the bridge that preload.cjs exposes.
 *
 * One long-lived `nvim --embed --headless -u NONE` for the whole app. The flags
 * are load-bearing (spike #3):
 *
 *   --embed     speak msgpack-RPC on stdio instead of taking a terminal
 *   --headless  RUN THE MAIN LOOP with no UI. Without it, `--embed` pauses
 *               before the loop and `nvim_input` is queued but never processed,
 *               so edits silently no-op.
 *   -u NONE     no user config, so behaviour is reproducible for tests.
 *
 * Codec: @msgpack/msgpack (a declared runtime dependency -- it must survive
 * packaging into the main process). Neovim sends Buffer/Window/Tabpage handles
 * as msgpack ext type 0; an ExtensionCodec decodes them to plain ids, and an
 * unhandled ext would wedge the pipe.
 */
import { spawn } from "node:child_process";
import * as mpm from "@msgpack/msgpack";

// Neovim's handles arrive as msgpack ext values: type 0 = Buffer, 1 = Window,
// 2 = Tabpage, and the payload is itself a msgpack-encoded integer (so a small
// id is a fixext1, a larger one a 3-byte ext). Decode each to the bare integer
// -- a buffer/window reference is just its id -- and re-encode as the same ext
// value so a handle we send back is shaped the way Neovim expects.
const extCodec = new mpm.ExtensionCodec();
for (const type of [0, 1, 2]) {
  extCodec.register({
    type,
    encode: (v) => mpm.encode(v), // the payload is a msgpack int
    decode: (data) => mpm.decode(data),
  });
}

/* The RPC client: framing, request/response correlation, notification demux,
 * and process lifetime. Nothing Neovim-specific beyond the codec. */
export function createClient({ nvim = "nvim", args = ["--embed", "--headless", "-u", "NONE"], cwd, env } = {}) {
  const proc = spawn(nvim, args, {
    stdio: ["pipe", "pipe", "pipe"],
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
  });
  const pending = new Map(); // msgid -> { resolve, reject }
  const notifs = new Map(); // method -> [fn]
  const reqHandlers = new Map(); // method -> fn (Neovim calling us)
  const exitCbs = [];
  let nextId = 1;
  let tail = Buffer.alloc(0);
  let exited = false;
  let exitInfo = null;

  proc.stdout.on("data", (chunk) => {
    tail = Buffer.concat([tail, chunk]);
    // Decode as many whole messages as the buffer holds. The last partial
    // message throws a RangeError mid-iteration; `consumed` holds the end of
    // the last *complete* message, and the remainder stays in `tail`.
    for (;;) {
      const values = [];
      let consumed = 0;
      const dec = new mpm.Decoder({ extensionCodec: extCodec });
      try {
        for (const v of dec.decodeMulti(tail)) {
          values.push(v);
          consumed = dec.pos;
        }
      } catch {
        // a trailing partial: keep the completed prefix, rewind to `consumed`.
      }
      for (const m of values) dispatch(m);
      if (consumed === 0) break;
      tail = tail.subarray(consumed);
      if (tail.length === 0) break;
    }
  });
  proc.stderr.on("data", () => {}); // nvim is chatty; the RPC surface is the truth

  // One place to settle the client and tell everyone, whether Neovim ran and
  // died or never started at all. `exited` guards it: 'exit' fires once, and a
  // failed spawn fires 'error' then 'close' but NEVER 'exit'.
  function finish(info, err) {
    if (exited) return;
    exited = true;
    exitInfo = info;
    for (const { reject } of pending.values()) reject(err);
    pending.clear();
    for (const cb of exitCbs) cb(exitInfo);
  }

  proc.on("exit", (code, signal) => {
    finish({ code, signal }, new Error(`nvim exited (code ${code} signal ${signal})`));
  });

  // A spawn that never becomes a process -- nvim missing, not executable, no
  // interpreter -- emits 'error' and then 'close', and never 'exit'. With no
  // listener Node rethrows it as an unhandled 'error' event and takes the whole
  // main process down; and every onExit callback (the logger, the auto-restart)
  // would be skipped. Turn it into an ordinary, once-only exit carrying the
  // error, so the caller learns the engine is gone instead of losing the app.
  proc.on("error", (err) => {
    finish({ code: null, signal: null, error: err }, new Error(`nvim failed to start: ${err?.code || err?.message || err}`));
  });

  function dispatch(m) {
    if (!Array.isArray(m)) return;
    // Framing (spike #3): response is type 1, request type 0, notification 2.
    if (m[0] === 1) {
      const p = pending.get(m[1]);
      if (!p) return;
      pending.delete(m[1]);
      if (m[2]) p.reject(new Error(typeof m[2] === "string" ? m[2] : JSON.stringify(m[2])));
      else p.resolve(m[3]);
    } else if (m[0] === 2) {
      for (const fn of notifs.get(m[1]) || []) fn(m[2]);
    } else if (m[0] === 0) {
      const fn = reqHandlers.get(m[2]);
      if (fn) {
        try {
          write([1, m[1], null, fn(m[3])]);
        } catch (e) {
          write([1, m[1], String(e), null]);
        }
      } else {
        write([1, m[1], "unknown method: " + m[2], null]);
      }
    }
  }

  const write = (obj) => {
    if (exited) return;
    proc.stdin.write(Buffer.from(mpm.encode(obj)));
  };

  function request(method, ...params) {
    if (exited) return Promise.reject(new Error("nvim exited"));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      write([0, id, method, params]);
    });
  }

  // Call a Neovim function by name. Some state -- the command line -- is only
  // reachable as a VimL function (getcmdline/getcmdpos/getcmdtype), not as an
  // api method, and these are NOT deferred while a command line is open, so they
  // answer mid-edit.
  function callFunction(name, args = []) {
    return request("nvim_call_function", name, args);
  }

  return {
    request,
    callFunction,
    notify: (method, ...params) => write([2, method, params]),
    onNotify: (method, fn) => {
      if (!notifs.has(method)) notifs.set(method, []);
      notifs.get(method).push(fn);
    },
    onRequest: (method, fn) => reqHandlers.set(method, fn),
    onExit: (fn) => exitCbs.push(fn),
    get pid() { return proc.pid; },
    get exited() { return exited; },
    async close() {
      if (exited) return;
      proc.stdin.end();
      try { proc.kill("SIGTERM"); } catch { /* already gone */ }
      await new Promise((r) => {
        if (exited) return r();
        const t = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} r(); }, 800);
        exitCbs.push(() => { clearTimeout(t); r(); });
      });
    },
  };
}
