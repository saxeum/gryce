/* files.js - reading and writing a file *by name*, which is what ":" commands
 * like ":e hello.c" and ":w hello.c" take for granted.
 *
 * gryce runs as an Electron app. The renderer is sandboxed and has no Node, so
 * it cannot touch the disk; the main process can, and preload.cjs exposes it as
 * window.gryceFiles -- two calls, read and write. gryce.js installs that as the
 * backend at startup (useBackend), and everything here goes through it.
 *
 * A backend is just:
 *   read(path)        -> { ok: true, text } | { ok: false, error }
 *   write(path, text) -> { ok: true }       | { ok: false, error }
 *
 * Keeping the seam means this module holds no Electron of its own: a test drops
 * in a plain object, and down the road a different shell (a native host, say)
 * could install its own without touching a line of the app.
 */

// the live backend, set once at startup with useBackend(). Until then every call
// fails honestly rather than throwing on a missing method.
let backend = null;
export const useBackend = (b) => {
  backend = b;
  return backend;
};

// the backend to use for a call: an explicitly passed one (tests), else the
// installed one. Returns null if none is available yet.
const forCall = (opts) => opts.backend || backend;

// Read a file by name. Returns { ok: true, text } or { ok: false, error }.
export function read(path, opts = {}) {
  const b = forCall(opts);
  if (!b) return Promise.resolve({ ok: false, error: "no file backend installed" });
  return b.read(path);
}

// Write text to a file by name. Returns { ok: true } or { ok: false, error }.
export function write(path, text, opts = {}) {
  const b = forCall(opts);
  if (!b) return Promise.resolve({ ok: false, error: "no file backend installed" });
  return b.write(path, text);
}

// List the files a user could open, relative to the file root. Returns
// { ok: true, files: [{ name, dir }] } or { ok: false, error }. Used by the
// file chooser (C-b o / :e discovery).
export function list(dir = "", opts = {}) {
  const b = forCall(opts);
  if (!b) return Promise.resolve({ ok: false, error: "no file backend installed" });
  if (!b.list) return Promise.resolve({ ok: false, error: "this backend cannot list files" });
  return b.list(dir);
}

// The base name of a path, for messages and to suggest a save name.
export const basename = (path) => String(path).split("/").filter(Boolean).pop() || String(path);
