/* main.js - the Electron shell for gryce. It owns the window, the filesystem,
 * and the app:// scheme; the renderer it loads (src/renderer/index.html +
 * gryce.js) is a plain WebGL2 app with no Electron in it.
 *
 * Two jobs, both things a sandboxed renderer cannot do itself:
 *
 *   1. the file API. ":e hello.c" / ":w hello.c" name a file on disk. The
 *      renderer cannot touch the disk, so it asks over IPC and this process does
 *      the read/write, confined to a root directory (gryce:read / gryce:write,
 *      guarded by servePath.js).
 *
 *   2. the editing engine. One long-lived `nvim --embed --headless` owns the
 *      buffer text, cursor, modes and undo. The renderer forwards keys and reads
 *      state back over the bridge (gryce:nv:*), so gryce becomes a surface a
 *      real Neovim edits rather than an editor of its own.
 *
 *   3. serving the app. The shaders are fetched by relative URL, and a bare
 *      file:// page cannot fetch its neighbours under Chromium's rules, so a
 *      custom "app://" scheme serves src/renderer/ from disk. Ordinary protocol
 *      work, not a security hole: no Node in the renderer, no remote content,
 *      one local directory.
 */
import { app, BrowserWindow, ipcMain, protocol, net, Menu } from "electron";
import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { safePath } from "./servePath.js";
import { createSink, newSessionId, logDir } from "./logsink.js";
import { note as logEntry, formatEntry } from "../renderer/inputlog.js";
import { createClient } from "nvim-lib";
import { createBridge } from "./bridge.js";
import { createGridSession } from "./gridsession.js";
import { createRestartPolicy } from "./restart.js";

// This file's directory: src/main/. The renderer it serves lives in a sibling,
// src/renderer/.
const HERE = dirname(fileURLToPath(import.meta.url));
const RENDERER = resolve(HERE, "../renderer");
// The ":" file commands resolve inside this directory. Default: the working
// directory the app was launched from.
const FILE_ROOT = resolve(process.env.GRYCE_ROOT || process.cwd());

// A private scheme the page loads from. "standard" so relative URLs and fetch
// behave normally; "secure" so it is treated like https, not file://.
protocol.registerSchemesAsPrivileged([
  { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

function registerAppProtocol() {
  protocol.handle("app", (req) => {
    const url = new URL(req.url);
    // app://gryce/ -> src/renderer/index.html. The scheme's first component
    // ("gryce") lands in the host and is just a scheme label, not a directory,
    // so only the path names the file; guarded so it cannot climb out of the
    // renderer directory (the same safePath rule as the file API).
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    const full = safePath(rel || "index.html", RENDERER);
    if (!full) return new Response("forbidden", { status: 403 });
    return net.fetch(pathToFileURL(full).toString());
  });
}

// --- the file API: read / write a named file, inside FILE_ROOT ---------------
ipcMain.handle("gryce:read", async (_e, path) => {
  const full = safePath(path, FILE_ROOT);
  if (!full) return { ok: false, error: `refused: ${path} is outside the file root` };
  try {
    return { ok: true, text: await readFile(full, "utf8") };
  } catch (err) {
    return { ok: false, error: err.code === "ENOENT" ? `no such file: ${path}` : String(err.message) };
  }
});

ipcMain.handle("gryce:write", async (_e, path, text) => {
  const full = safePath(path, FILE_ROOT);
  if (!full) return { ok: false, error: `refused: ${path} is outside the file root` };
  try {
    await mkdir(dirname(full), { recursive: true }); // a ":" write may make a dir
    await writeFile(full, text, "utf8");
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `cannot write: ${err.message}` };
  }
});

// The grid session's state as a plain object for the renderer: the cells (each
// { ch, hl, ...hl attrs }) plus where the cursor and the default colours are.
// Straight JSON -- the renderer resolves colours with geometry.rgbaFromInt.
async function gridPayload() {
  return {
    cells: gridsession.cells(),
    cursor: gridsession.cursor(),
    mode: gridsession.mode(),
    viewport: gridsession.viewport(),
    defaultColors: gridsession.defaults(),
    // The message grid: cmdline, messages and :echo output. In multigrid it is
    // not the window grid, so it travels separately (docs/grid-mode.md, G4).
    message: gridsession.message(),
  };
}

// --- the editing bridge: input / sync / caret / attach -----------------------
// The renderer is sandboxed; these are the only calls that reach Neovim. Each
// returns a small plain result object (never a thrown error across the bridge).
ipcMain.handle("gryce:nv:attach", async () => {
  try {
    await bridge.attach();
    return { ok: true, bufferId: bridge.bufferId };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("gryce:nv:input", async (_e, keys) => {
  try {
    // press() owns the whole round-trip: send, wait for the edit, read back --
    // and skip the read while a prefix key has the editor operator-pending,
    // where those calls would defer forever (bridge.js editorMode).
    return { ok: true, ...(await bridge.press(String(keys))) };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("gryce:nv:engine", async () => {
  // The engine generation: the renderer compares it across calls and forgets
  // per-block buffer ids when it changes (a restart).
  return { ok: true, generation: engineGeneration };
});

ipcMain.handle("gryce:nv:sync", async () => {
  try {
    return { ok: true, generation: engineGeneration, ...(await bridge.sync()) };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

// --- one Neovim buffer per block (G5, plan §4 fork A) ------------------------
// Each block owns a buffer so its undo history survives a switch; switching is
// `useBuffer` (set_current_buf), not a rewrite. The rest of the bridge targets
// buffer 0 = "current buffer", so it follows the switch with no other change.
ipcMain.handle("gryce:nv:newBuffer", async (_e, lines) => {
  try {
    const id = await bridge.newBuffer(Array.isArray(lines) ? lines.map(String) : [""]);
    return { ok: true, bufferId: id };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

// Replace the CURRENT buffer's lines (the block's own buffer, made current by
// useBuffer). Used by ":e" to load a file into a block without rewriting any
// other block's buffer.
ipcMain.handle("gryce:nv:setLines", async (_e, lines) => {
  try {
    const r = await bridge.setLines(Array.isArray(lines) ? lines.map(String) : []);
    if (r && r.blocking) return { ok: true, ...r };
    return { ok: true, ...(await bridge.sync()) };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("gryce:nv:useBuffer", async (_e, id) => {
  try {
    return { ok: true, ...(await bridge.useBuffer(id === null ? null : Number(id))) };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("gryce:nv:deleteBuffer", async (_e, id) => {
  try {
    return { ok: true, ...(await bridge.deleteBuffer(id === null ? null : Number(id))) };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("gryce:nv:caret", async (_e, line, col) => {
  try {
    return { ok: true, ...(await bridge.caret(Number(line), Number(col))) };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("gryce:nv:mouse", async (_e, action, line, col) => {
  try {
    return { ok: true, ...(await bridge.mouse(String(action), Number(line), Number(col))) };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("gryce:nv:name", async (_e, name) => {
  try {
    return { ok: true, ...(await bridge.setName(String(name ?? ""))) };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("gryce:nv:complete", async (_e, arg) => {
  try {
    return { ok: true, matches: await bridge.complete(String(arg ?? "")) };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("gryce:nv:exitTerm", async () => {
  try {
    return { ok: true, ...(await bridge.exitTerminal()) };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

// List the files a user could :e, relative to GRYCE_ROOT, so gryce can show a
// chooser. One level (with a trailing "/" marking directories) -- deep enough to
// discover what is here, cheap, and bounded. `dir` is a relative subdir.
ipcMain.handle("gryce:list", async (_e, dir) => {
  try {
    const full = safePath(dir || ".", FILE_ROOT);
    if (!full) return { ok: false, error: "refused: outside the file root" };
    const entries = await readdir(full, { withFileTypes: true });
    const files = entries
      .filter((e) => !e.name.startsWith("."))
      .map((e) => ({ name: e.name, dir: e.isDirectory() }))
      .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
    return { ok: true, files };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

// --- the grid: attach a UI, size it, read the screen -------------------------
// G2 of docs/grid-mode.md. The grid is the *presentation* (cells Neovim pushes,
// with per-cell highlights); the bridge above stays the *model*. Both read the
// same Neovim, so they cannot diverge -- attaching a UI does not disturb
// nvim_input / nvim_buf_get_lines (a test asserts the two agree on the text).
ipcMain.handle("gryce:grid:attach", async () => {
  try {
    if (!gridsession) return { ok: false, error: "no engine" };
    return { ok: true, ...(await gridsession.attach()) };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

// Size the grid to a buffer (an array of lines), so every cell is painted and
// the window never scrolls. Redraws and returns the cells, so one round-trip
// both tells Neovim the size and reads the result.
ipcMain.handle("gryce:grid:fit", async (_e, lines) => {
  try {
    if (!gridsession) return { ok: false, error: "no engine" };
    await gridsession.attach();
    const size = await gridsession.fit(Array.isArray(lines) ? lines.map(String) : []);
    await nvim.request("nvim_command", ["redraw!"]); // a flushed, whole screen
    return { ok: true, size, ...(await gridPayload()) };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("gryce:grid:read", async () => {
  try {
    if (!gridsession) return { ok: false, error: "no engine" };
    await nvim.request("nvim_command", ["redraw!"]);
    return { ok: true, ...(await gridPayload()) };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("gryce:nv:open", async (_e, lines) => {
  try {
    await bridge.attach();
    await bridge.setLines(Array.isArray(lines) ? lines.map(String) : []);
    return { ok: true, ...(await bridge.sync()) };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

// --- the input log: one file per session -------------------------------------
// The renderer (sandboxed, no Node) records what keys and pointers it receives
// and hands the formatted lines here; this process owns the disk, so it is the
// one that writes them. One file per session, named for the session id, in
// GRYCE_LOG_DIR (default: a gryce-logs dir under the temp area). The renderer is
// told the path when it asks to start a session, so a bug report can name the
// exact file to read.
const sessionId = newSessionId();
const sink = createSink({ dir: logDir(), sessionId });
ipcMain.handle("gryce:log:start", () => {
  return { ok: true, sessionId: sink.sessionId, file: sink.file, dir: sink.dir };
});
ipcMain.handle("gryce:log:append", async (_e, lines) => {
  try {
    await sink.append(Array.isArray(lines) ? lines.map(String) : [String(lines ?? "")]);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});
// A lifecycle note (session opened, nvim exited, ...), stamped by the main
// process so the transcript brackets the renderer's own lines. Formatted by the
// same pure helper the renderer uses, so note lines look exactly like theirs.
function logNote(text) {
  return sink.append([formatEntry({ seq: 0, t: Date.now(), ...logEntry(text) })]);
}

function createWindow() {
  // GRYCE_WINDOW lets a test runner pin the window size (e.g. "700x700"), so the
  // geometry tests get a known viewport without relying on CDP device-metrics
  // emulation, which does not fully apply to an Electron window.
  const m = /^(\d+)x(\d+)$/.exec(process.env.GRYCE_WINDOW || "");
  const width = m ? Number(m[1]) : 1280;
  const height = m ? Number(m[2]) : 800;
  const win = new BrowserWindow({
    width,
    height,
    useContentSize: true, // the numbers are the page area, matching the browser run
    backgroundColor: "#050805",
    title: "gryce",
    webPreferences: {
      preload: join(HERE, "../preload/preload.cjs"),
      sandbox: true, // no Node in the renderer; the bridge is the only door
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadURL("app://gryce/");
  return win;
}

// --- the editing engine: one long-lived Neovim -------------------------------
// Spawned once and shared by every window. The engine is the KERNEL of the
// editor, not the application: gryce owns the process, so the engine must not be
// able to exit itself out from under a running session. Two things keep it alive
// (see src/main/nvim/gryce.lua for the first):
//   - a spare window, re-armed whenever one closes, so `:q` / `:q!` / `ZZ` /
//     `:wq` close a window and leave the engine running (those are Neovim's own
//     commands now, so they must be safe);
//   - auto-restart: `:qa!` genuinely quits, and a crash is possible, so if the
//     process exits while gryce is running we start it again. The renderer
//     re-reads its blocks from Neovim on the next sync, so a restart is visible
//     but not fatal (plan §10: "restart on crash and re-read blocks").
let nvim = null;
let bridge = null;
let gridsession = null; // the UI-attached screen grid (docs/grid-mode.md, G2)
const restartPolicy = createRestartPolicy();
const GRYCE_LUA = resolve(HERE, "nvim/gryce.lua");
// Which engine process this is. Bumped every start, so the renderer can tell a
// restart from the same engine: a block's Neovim buffer id (G5) is meaningless
// after a restart -- worse, ids are small integers and the new engine reuses them,
// so a stale id could point at the WRONG buffer. The renderer drops every block
// handle when this number changes.
let engineGeneration = 0;
function startNeovim() {
  engineGeneration += 1;
  // Hand Neovim a cwd inside the file root, so a bare ":e name" lands there.
  // (This is NOT confinement -- see the confinement spike; bwrap is the real
  // guard and lands in the Files milestone.)
  nvim = createClient({ cwd: FILE_ROOT, args: ["--embed", "--headless", "-u", "NONE", "-c", `luafile ${GRYCE_LUA}`] });
  bridge = createBridge(nvim, { root: FILE_ROOT });
  gridsession = createGridSession(nvim);
  restartPolicy.started();
  logNote("nvim started");
  nvim.onExit((info) => {
    // `quitting` means we asked for this: close() sends SIGTERM, Neovim catches
    // it and reports `code 1, signal null`. That is the ordinary shutdown, not a
    // fault, so it is only a log note -- printing it to stderr made every normal
    // quit look like a crash. A real fault (a crash, :qa!, a failed spawn) still
    // goes to stderr, where a bug report will find it.
    const note = info?.error
      ? `nvim failed to start (${info.error.code || info.error.message})`
      : `nvim exited code=${info?.code ?? "?"}`;
    logNote(quitting ? "nvim stopped" : note);
    if (quitting) return;
    console.error(`gryce: ${note}`);
    // A spawn that never became a process cannot be retried into existence, and
    // a doomed engine that dies the instant it starts (a bad binary, a missing
    // interpreter) would otherwise be restarted forever. The policy counts rapid
    // failures and stops; gryce runs without an engine (a plain browser run has
    // no bridge either), so the app stays usable and says so once.
    const verdict = restartPolicy.exited();
    if (!verdict.restart) {
      logNote(`no engine: Neovim failed ${verdict.failures} times; running without it`);
      return;
    }
    // Restart: a crash or a `:qa!` lands here. Backed off, so a flapping engine
    // does not spin. The renderer re-reads its blocks from Neovim on the next
    // sync, so a restart is visible but not fatal.
    setTimeout(() => { try { startNeovim(); if (onRestart) onRestart(); } catch (e) { console.error("gryce: nvim restart failed", e); } }, verdict.delay);
  });
  return bridge;
}
let quitting = false;
let onRestart = null; // set by the window: re-attach and resync the renderer


app.whenReady().then(() => {
  // No application menu. gryce is a canvas with no menu bar, and Electron's
  // default menu binds accelerators that swallow keys BEFORE the page sees them
  // -- ctrl+w and ctrl+q closed the window, ctrl+r reloaded it (keymap-proposal
  // §6). Those are Neovim's keys now (`<C-w>` is a window prefix, `<C-r>` is
  // redo); with the menu gone they reach the renderer and the bridge. `C-b q`
  // is gryce's own quit.
  Menu.setApplicationMenu(null);
  registerAppProtocol();
  logNote(`app ready (log: ${sink.file})`);
  startNeovim();
  createWindow();
  logNote("window created");
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// Reap the Neovim child on the way out, whatever ends the app -- and, first,
// pull the last of the input log out of the renderer. The renderer batches its
// flushes on a short timer, so quitting right after a keystroke would otherwise
// lose exactly the input a report is about. The quit is held (preventDefault)
// until the renderer's un-flushed tail is written, then let through once.
let logDrained = false;
app.on("before-quit", (e) => {
  quitting = true;
  if (logDrained || !sink) { nvim?.close(); return; } // the drain already noted the quit
  e.preventDefault();
  const wins = BrowserWindow.getAllWindows();
  Promise.all(
    wins.map((w) =>
      w.webContents
        .executeJavaScript("typeof gryceInputDrain === 'function' ? gryceInputDrain() : []")
        .catch(() => []),
    ),
  )
    .then((lists) => sink.append(lists.flat()))
    .catch(() => {})
    // Note the quit on the SAME chain as the drained lines, and do not let the
    // process go until that write has resolved -- otherwise app.quit() races the
    // final append and the transcript loses its closing line.
    .then(() => sink.append([formatEntry({ seq: 0, t: Date.now(), ...logEntry("app quitting") })]))
    .catch(() => {})
    .then(() => {
      logDrained = true;
      nvim?.close();
      app.quit();
    });
});

// A signal (SIGTERM/SIGINT, e.g. from a supervisor or a test runner) skips
// before-quit unless we route it there, so turn it into a graceful quit -- which
// is what runs the input-log drain above.
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => app.quit());
}

// A note for whoever is on Linux/Wayland: if Chromium logs a Vulkan/ozone
// warning on your compositor (it does on some), launch with an explicit
// platform, e.g.  ELECTRON_OZONE_PLATFORM_HINT=x11 npm start
