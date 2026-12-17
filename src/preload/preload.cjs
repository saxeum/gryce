/* preload.cjs - the one bridge between the renderer and the filesystem.
 *
 * The renderer is sandboxed and has no Node, on purpose: gryce.js is the same
 * code whether it runs under Electron or in a browser tab, and it should not be
 * able to reach the disk directly. So the main process does every read and
 * write, and this file exposes exactly two calls -- read and write a named file
 * -- under window.gryceFiles. Nothing else crosses.
 *
 * It is CommonJS (not ESM): a preload runs before the page and is loaded by
 * Electron itself, where a plain .cjs is the dependable form.
 */
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("gryceFiles", {
  // both return a small result object, never a thrown error across the bridge:
  // { ok: true, text } | { ok: false, error }        (read)
  // { ok: true }        | { ok: false, error }        (write)
  read: (path) => ipcRenderer.invoke("gryce:read", String(path)),
  write: (path, text) => ipcRenderer.invoke("gryce:write", String(path), String(text)),
  // list a directory inside the root, so the file chooser can show what is here
  list: (dir) => ipcRenderer.invoke("gryce:list", String(dir || "")),
});

/* The input-log bridge: the renderer records what keys and pointers it receives
 * (src/renderer/inputlog.js) but cannot write a file, so the main process appends
 * the formatted lines to a per-session file. Two calls: start a session (get its
 * id and the file path), and append lines to it. */
contextBridge.exposeInMainWorld("gryceLog", {
  start: () => ipcRenderer.invoke("gryce:log:start"),
  append: (lines) => ipcRenderer.invoke("gryce:log:append", lines),
});

/* The editing bridge: the renderer has no editor, so the main process owns the
 * embedded Neovim and exposes exactly these calls. The list is deliberately
 * short -- the surface is the app's whole Neovim vocabulary.
 *
 * Every call returns { ok: true, ... } or { ok: false, error }.
 *
 *   attach()             attach the Neovim buffer; { bufferId }
 *   input(keys)          forward a keystroke string; resolves with fresh state
 *   sync()               read back { text, caret, row, byteCol, mode }
 *   caret(line, col)     push a (line, code-unit col); { line, byteCol }
 *   open(lines)          replace the buffer with these lines; resolves state
 */
contextBridge.exposeInMainWorld("gryceNvim", {
  attach: () => ipcRenderer.invoke("gryce:nv:attach"),
  input: (keys) => ipcRenderer.invoke("gryce:nv:input", String(keys)),
  sync: () => ipcRenderer.invoke("gryce:nv:sync"),
  caret: (line, col) => ipcRenderer.invoke("gryce:nv:caret", Number(line), Number(col)),
  open: (lines) => ipcRenderer.invoke("gryce:nv:open", lines),
  // Drive Neovim's pointer: a press/drag/release selects (visual mode), a wheel
  // scrolls. `line`/`col` are a buffer cell; the bridge converts to a byte col.
  mouse: (action, line, col) => ipcRenderer.invoke("gryce:nv:mouse", String(action), Number(line), Number(col)),
  // name the buffer after a file, so Neovim owns the block's path
  name: (name) => ipcRenderer.invoke("gryce:nv:name", String(name ?? "")),
  // the file completions Neovim would offer for a command-line argument, so the
  // surface can show them (Neovim paints a wildmenu; the embed cannot)
  complete: (arg) => ipcRenderer.invoke("gryce:nv:complete", String(arg ?? "")),
  // leave Terminal-JOB mode (the stock chord does not work over nvim_input)
  exitTerm: () => ipcRenderer.invoke("gryce:nv:exitTerm"),
  // one Neovim buffer per block: a switch is useBuffer (focus), not a rewrite, so
  // a block's undo history survives (G5). newBuffer makes one; deleteBuffer drops
  // it when the block goes.
  newBuffer: (lines) => ipcRenderer.invoke("gryce:nv:newBuffer", lines),
  engine: () => ipcRenderer.invoke("gryce:nv:engine"), // the engine generation
  useBuffer: (id) => ipcRenderer.invoke("gryce:nv:useBuffer", id),
  setLines: (lines) => ipcRenderer.invoke("gryce:nv:setLines", lines),
  deleteBuffer: (id) => ipcRenderer.invoke("gryce:nv:deleteBuffer", id),
});

/* The grid: Neovim as a UI. Instead of asking for the buffer (gryceNvim.sync),
 * the main process attaches a UI and Neovim pushes its screen -- cells carrying
 * a highlight id each (docs/grid-mode.md). The renderer draws those cells, so it
 * gets colour and selection the buffer API does not report.
 *
 *   attach()        attach the UI (ext_linegrid, rgb) and strip chrome
 *   fit(lines)      size the grid to a buffer, redraw, return the cells
 *   read()          redraw and return the current cells
 *
 * Each returns { ok: true, cells, cursor, mode, viewport, defaultColors }.
 */
contextBridge.exposeInMainWorld("gryceGrid", {
  attach: () => ipcRenderer.invoke("gryce:grid:attach"),
  fit: (lines) => ipcRenderer.invoke("gryce:grid:fit", lines),
  read: () => ipcRenderer.invoke("gryce:grid:read"),
});
