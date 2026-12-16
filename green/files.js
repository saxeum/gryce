/* files.js - reading and writing a file *by name*, which is what ":" commands
 * like ":e hello.c" and ":w hello.c" take for granted.
 *
 * green runs as an Electron app, so a block's file can be the real file on disk:
 * the renderer has no filesystem, but the main process does, and a preload
 * bridge exposes just read and write over IPC. That is the backend that matters;
 * it is installed with useBackend() at startup (see green.js).
 *
 * The fetch backend below is the web fallback, kept so the app still runs
 * straight from a browser tab (and so the pure tests can drive it). There:
 *
 *   1. the file API. A dev server (server.mjs) answers
 *      GET  /_file?path=<p>   -> the file's text
 *      POST /_file?path=<p>   -> writes the request body to the file
 *      with a marker header so we can tell the API apart from a static 404.
 *   2. a plain static server. Reading still works -- the file is served at its
 *      own path -- but writing cannot, so we fall back to a download.
 *
 * The API is detected by a response header, not by the status code, so a real
 * "file not found" (404) is not mistaken for "this server has no API".
 *
 * A backend is just { read(path) -> {ok, text|error}, write(path, text) ->
 * {ok, downloaded?|error} }. Nothing above this module knows which one is live.
 */

export const API = "/_file";
const MARKER = "x-green-file";

// the live backend. Set once at startup with useBackend(); until then the fetch
// backend (below) is used, so importing this module in Node works for tests.
let backend = null;
export const useBackend = (b) => {
  backend = b;
  return backend;
};

// did this response come from the file API (rather than a static file/404)?
const isApi = (res) => res.headers.get(MARKER) === "1";

// encode a path as a URL: each segment escaped, the "/" separators kept
export const encodePath = (path) => String(path).split("/").map(encodeURIComponent).join("/");

async function errorFrom(res, fallback) {
  try {
    const t = (await res.text()).trim();
    if (t) return t;
  } catch {}
  return fallback;
}

// Read a file by name. Returns { ok: true, text } or { ok: false, error }.
// Goes to the installed backend; the fetch backend takes the options.
export function read(path, opts = {}) {
  return (opts.backend || backend || fetchBackend(opts)).read(path, opts);
}

// Write text to a file by name. Returns { ok: true } or { ok: true, downloaded:
// true } or { ok: false, error }.
export function write(path, text, opts = {}) {
  return (opts.backend || backend || fetchBackend(opts)).write(path, text, opts);
}

async function fetchRead(path, { fetchImpl = fetch } = {}) {
  const name = String(path);
  try {
    const res = await fetchImpl(`${API}?path=${encodeURIComponent(name)}`);
    if (isApi(res)) {
      if (res.ok) return { ok: true, text: await res.text() };
      return { ok: false, error: await errorFrom(res, `no such file: ${name}`) };
    }
  } catch {
    // no API reachable: fall through to the static path
  }
  try {
    const res = await fetchImpl(encodePath(name));
    if (res.ok) return { ok: true, text: await res.text() };
    return { ok: false, error: `no such file: ${name}` };
  } catch {
    return { ok: false, error: `cannot read ${name}` };
  }
}

// Write text to a file by name. Returns { ok: true } (saved to disk) or
// { ok: true, downloaded: true } (handed to the user, no API), or { ok: false,
// error }. `download` is the last-resort sink; inject it so this stays pure.
async function fetchWrite(path, text, { fetchImpl = fetch, download = null } = {}) {
  const name = String(path);
  try {
    const res = await fetchImpl(`${API}?path=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "content-type": "text/plain; charset=utf-8" },
      body: String(text),
    });
    if (isApi(res)) {
      if (res.ok) return { ok: true };
      return { ok: false, error: await errorFrom(res, `cannot write ${name}`) };
    }
  } catch {
    // no API: the browser cannot write by name, so fall back to a download
  }
  if (!download) return { ok: false, error: `cannot write ${name}: no file API` };
  download(name, String(text));
  return { ok: true, downloaded: true };
}

// The base name of a path, for messages and default download names.
export const basename = (path) => String(path).split("/").filter(Boolean).pop() || String(path);

// The web fallback: the /_file API if the server has one, the file's own URL if
// not, and a download for writes with no API. Wrapped as a backend so the app
// does not care which is live.
export function fetchBackend(opts = {}) {
  return {
    read: (path) => fetchRead(path, opts),
    write: (path, text) => fetchWrite(path, text, opts),
  };
}
