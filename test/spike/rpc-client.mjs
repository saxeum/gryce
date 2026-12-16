/* A minimal msgpack-RPC client for nvim --embed, on top of the hand-rolled codec.
 * This is the throwaway probe for spike #3: framing, ids, notification demux,
 * process lifetime.
 */
import { spawn } from "node:child_process";
import { encode, makeDecoder } from "./msgpack.mjs";

export function connect({ nvim = "nvim", args = ["--embed", "--headless", "-u", "NONE"], env = {} } = {}) {
  const proc = spawn(nvim, args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
  const dec = makeDecoder();
  let nextId = 1;
  const pending = new Map();      // id -> {resolve, reject}
  const notifHandlers = new Map(); // method -> [fn]
  const reqHandlers = new Map();   // method -> fn (Neovim calling us)
  let exited = false;
  const exitWaiters = [];

  proc.stderr.on("data", (d) => process.stderr.write(d));
  proc.stdout.on("data", (chunk) => {
    dec.push(chunk);
    for (;;) {
      let msg;
      try { msg = dec.read(); } catch (e) { console.error("decode error:", e.message); proc.kill(); return; }
      if (msg === null) break;
      dispatch(msg);
    }
  });
  proc.on("exit", (code, sig) => {
    exited = true;
    for (const { reject } of pending.values()) reject(new Error(`nvim exited (code ${code} sig ${sig})`));
    pending.clear();
    for (const w of exitWaiters) w({ code, sig });
  });

  function dispatch(msg) {
    if (Array.isArray(msg) && msg[0] === 1) {
      // response: [1, msgid, error, result]
      const [, id, err, result] = msg;
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      if (err) p.reject(new Error(JSON.stringify(err)));
      else p.resolve(result);
    } else if (Array.isArray(msg) && msg[0] === 2) {
      // notification: [2, method, params]
      const [, method, params] = msg;
      for (const fn of notifHandlers.get(method) || []) fn(params);
    } else if (Array.isArray(msg) && msg[0] === 0) {
      // request from Neovim: [0, msgid, method, params]
      const [, id, method, params] = msg;
      const fn = reqHandlers.get(method);
      if (fn) {
        try { const r = fn(params); write([1, id, null, r]); }
        catch (e) { write([1, id, String(e), null]); }
      } else {
        write([1, id, "unknown method: " + method, null]);
      }
    }
  }

  function write(obj) { proc.stdin.write(Buffer.from(encode(obj))); }

  function request(method, ...params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      write([0, id, method, params]);
    });
  }

  function notify(method, ...params) { write([2, method, params]); }
  function onNotify(method, fn) {
    if (!notifHandlers.has(method)) notifHandlers.set(method, []);
    notifHandlers.get(method).push(fn);
  }
  function onRequest(method, fn) { reqHandlers.set(method, fn); }

  async function close() {
    if (exited) return;
    proc.stdin.end();
    try { proc.kill("SIGTERM"); } catch {}
    await Promise.race([new Promise((r) => exitWaiters.push(r)), new Promise((r) => setTimeout(r, 800))]);
    if (!exited) proc.kill("SIGKILL");
  }

  return { request, notify, onNotify, onRequest, close, get pid() { return proc.pid; }, get exited() { return exited; } };
}
