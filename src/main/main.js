/* main.js - the Electron shell for gryce. It owns the window and the app://
 * scheme; the renderer it loads (src/renderer/index.html + gryce.js) is a plain
 * WebGL2 app with no Electron in it.
 *
 * Two jobs, both things a sandboxed renderer cannot do itself:
 *
 *   1. the editing engine. One long-lived `nvim --embed --headless` owns the
 *      buffer text, cursor, modes, file IO and undo. The renderer forwards keys
 *      and pointer events and reads state back over the bridge (gryce:nv:*),
 *      so gryce becomes a surface a real Neovim edits rather than an editor of
 *      its own. Neovim's own `:e`/`:w`/`:r` are confined to the file root by
 *      bubblewrap (src/main/confine.js): the engine is spawned in a mount
 *      namespace where only the root exists, so an out-of-root path fails at the
 *      kernel rather than through a gryce-side filter.
 *
 *   2. serving the app. The shaders are fetched by relative URL, and a bare
 *      file:// page cannot fetch its neighbours under Chromium's rules, so a
 *      custom "app://" scheme serves src/renderer/ from disk. Ordinary protocol
 *      work, not a security hole: no Node in the renderer, no remote content,
 *      one local directory.
 */
import { app, BrowserWindow, ipcMain, protocol, net, Menu } from "electron";
import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { safePath } from "./servePath.js";
import { createSink, newSessionId, logDir } from "./logsink.js";
import { note as logEntry, formatEntry } from "../renderer/inputlog.js";
import { createClient } from "nvim-lib";
import { createBridge } from "./bridge.js";
import { createGridSession } from "./gridsession.js";
import { createRestartPolicy } from "./restart.js";
import { detectBwrap, sandboxArgs, SANDBOX_WORK, SANDBOX_NVIM } from "./confine.js";

// This file's directory: src/main/. The renderer it serves lives in a sibling,
// src/renderer/.
const HERE = dirname(fileURLToPath(import.meta.url));
const RENDERER = resolve(HERE, "../renderer");
// The ":" file commands resolve inside this directory. Default: the working
// directory the app was launched from. Resolved through realpath because Neovim
// reports buffer names as REAL paths: on macOS /tmp is a symlink to /private/tmp,
// so a root of /tmp never prefix-matches a buffer named /private/tmp/x.c and
// toBlockPath would hand the document an absolute path instead of a block name.
function realOrSelf(p) {
  try { return realpathSync(p); } catch { return p; } // a root that does not exist yet
}
const FILE_ROOT = realOrSelf(resolve(process.env.GRYCE_ROOT || process.cwd()));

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
    layout: gridsession.layout(),
    // The message grid: cmdline, messages and :echo output. In multigrid it is
    // not the window grid, so it travels separately (docs/grid-mode.md, G4).
    message: gridsession.message(),
  };
}

// The active window's cursor in GRID CELLS: a SCREEN position, where a tab is up
// to `tabstop` cells, the number gutter is already counted and wrapping is
// Neovim's. Every reply that carries buffer state carries this too, because the
// renderer places the active block's caret in the same cells it DRAWS the block
// in (gridBuffer). A code-unit caret index cannot stand in for it: a tab is one
// code unit but 8 cells, so reading the caret from the text drew it seven cells
// left of the real insertion point after a single tab in hello.c.
//
// It has to ride along with the state reply rather than only with the cells:
// a pure motion (h/j/k/l, arrows) deliberately SKIPS the grid re-read in the
// renderer (gryce.js applyNvimState), and the cursor is the one thing that moved.
// Evaluated after the bridge call in each handler, so it is the cursor as of the
// redraws Neovim sent before answering -- the same ordering the caret relies on.
const gridCursor = () => (gridsession ? gridsession.cursor() : null);

// --- the editing bridge: input / sync / caret / attach -----------------------
// The renderer is sandboxed; these are the only calls that reach Neovim. Each
// returns a small plain result object (never a thrown error across the bridge).
ipcMain.handle("gryce:nv:input", async (_e, keys) => {
  try {
    // press() owns the whole round-trip: send, wait for the edit, read back --
    // and skip the read while a prefix key has the editor operator-pending,
    // where those calls would defer forever (bridge.js editorMode).
    const st = await bridge.press(String(keys));
    return { ok: true, generation: engineGeneration, ...st, gridCursor: gridCursor() };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

// A bracketed paste from the DOM `paste` event: hand the text to Neovim's
// nvim_paste and read the resulting state back, so the caller sees the insert.
ipcMain.handle("gryce:nv:paste", async (_e, text) => {
  try {
    const st = await bridge.paste(String(text ?? ""));
    return { ok: true, generation: engineGeneration, ...st, gridCursor: gridCursor() };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("gryce:nv:sync", async () => {
  try {
    const st = await bridge.sync();
    return { ok: true, generation: engineGeneration, ...st, gridCursor: gridCursor() };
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
    return { ok: true, generation: engineGeneration, bufferId: id };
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
    const st = r && r.blocking ? r : await bridge.sync();
    return { ok: true, generation: engineGeneration, ...st, gridCursor: gridCursor() };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("gryce:nv:useBuffer", async (_e, id) => {
  try {
    const st = await bridge.useBuffer(id === null ? null : Number(id));
    return { ok: true, generation: engineGeneration, ...st, gridCursor: gridCursor() };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("gryce:nv:deleteBuffer", async (_e, id) => {
  try {
    return { ok: true, generation: engineGeneration, ...(await bridge.deleteBuffer(id === null ? null : Number(id))) };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("gryce:nv:caret", async (_e, line, col) => {
  try {
    return { ok: true, generation: engineGeneration, ...(await bridge.caret(Number(line), Number(col))) };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("gryce:nv:mouse", async (_e, action, line, col, button, mod) => {
  try {
    const st = await bridge.mouse(String(action), Number(line), Number(col), {
      button: String(button || "left"), mod: String(mod || ""),
    });
    return { ok: true, generation: engineGeneration, ...st, gridCursor: gridCursor() };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("gryce:nv:name", async (_e, name) => {
  try {
    return { ok: true, generation: engineGeneration, ...(await bridge.setName(String(name ?? ""))) };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("gryce:nv:complete", async (_e, arg) => {
  try {
    return { ok: true, generation: engineGeneration, matches: await bridge.complete(String(arg ?? "")) };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("gryce:nv:exitTerm", async () => {
  try {
    const st = await bridge.exitTerminal();
    return { ok: true, generation: engineGeneration, ...st, gridCursor: gridCursor() };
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
    const st = await bridge.sync();
    return { ok: true, generation: engineGeneration, ...st, gridCursor: gridCursor() };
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
// Whether Neovim runs confined is decided once, at startup, because it changes
// both the spawn and the root the bridge resolves block paths against. bwrap
// absent (a non-Linux box, or a hardened kernel) is not fatal: gryce runs with
// the engine unconfined and says so, rather than failing to start.
const CONFINE = detectBwrap();
function startNeovim() {
  engineGeneration += 1;
  // Spawn Neovim inside a mount namespace where the file root is the only
  // writable path and nothing outside it exists (src/main/confine.js), so its
  // own `:e`/`:w`/`:r` cannot reach out. The engine's cwd is the root either
  // way, so a bare ":e name" lands there in both cases.
  //
  // When confined, the root is bound at SANDBOX_WORK and gryce.lua at
  // SANDBOX_NVIM; the engine reports those sandbox paths, so the bridge is told
  // the same root -- otherwise a buffer named "/work/hello.c" would not read
  // back as the block-relative "hello.c".
  const luaInside = `${SANDBOX_NVIM}/gryce.lua`;
  let client, root;
  if (CONFINE) {
    root = SANDBOX_WORK;
    client = createClient({
      nvim: "bwrap",
      args: sandboxArgs({
        root: FILE_ROOT,
        nvimDir: dirname(GRYCE_LUA),
        nvimArgs: ["--embed", "--headless", "-u", "NONE", "-c", `luafile ${luaInside}`],
      }),
    });
  } else {
    root = FILE_ROOT;
    client = createClient({ cwd: FILE_ROOT, args: ["--embed", "--headless", "-u", "NONE", "-c", `luafile ${GRYCE_LUA}`] });
    logNote("nvim unconfined: bubblewrap (bwrap) not available");
  }
  nvim = client;
  bridge = createBridge(nvim, { root });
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
    setTimeout(() => { try { startNeovim(); } catch (e) { console.error("gryce: nvim restart failed", e); } }, verdict.delay);
  });
  return bridge;
}
let quitting = false;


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
