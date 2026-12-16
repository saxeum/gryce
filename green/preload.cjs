/* preload.cjs - the one bridge between the renderer and the filesystem.
 *
 * The renderer is sandboxed and has no Node, on purpose: green.js is the same
 * code whether it runs under Electron or in a browser tab, and it should not be
 * able to reach the disk directly. So the main process does every read and
 * write, and this file exposes exactly two calls -- read and write a named file
 * -- under window.greenFiles. Nothing else crosses.
 *
 * It is CommonJS (not ESM): a preload runs before the page and is loaded by
 * Electron itself, where a plain .cjs is the dependable form.
 */
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("greenFiles", {
  // both return a small result object, never a thrown error across the bridge:
  // { ok: true, text } | { ok: false, error }        (read)
  // { ok: true }        | { ok: false, error }        (write)
  read: (path) => ipcRenderer.invoke("green:read", String(path)),
  write: (path, text) => ipcRenderer.invoke("green:write", String(path), String(text)),
});
