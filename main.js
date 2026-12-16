/* main.js - the Electron shell for gryce. It owns the window, the filesystem,
 * and the app:// scheme; the renderer it loads (gryce.html + gryce.js in this
 * same directory) is a plain WebGL2 app with no Electron in it.
 *
 * Two jobs, both things a sandboxed renderer cannot do itself:
 *
 *   1. the file API. ":e hello.c" / ":w hello.c" name a file on disk. The
 *      renderer cannot touch the disk, so it asks over IPC and this process does
 *      the read/write, confined to a root directory (gryce:read / gryce:write,
 *      guarded by servePath.js).
 *
 *   2. serving the app. The shaders are fetched by relative URL, and a bare
 *      file:// page cannot fetch its neighbours under Chromium's rules, so a
 *      custom "app://" scheme serves this directory from disk. Ordinary
 *      protocol work, not a security hole: no Node in the renderer, no remote
 *      content, one local directory.
 */
import { app, BrowserWindow, ipcMain, protocol, net } from "electron";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { safePath } from "./servePath.js";

const HERE = dirname(fileURLToPath(import.meta.url)); // the app directory (the repo root)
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
    // app://gryce/gryce.html -> HERE/gryce.html. The scheme's first component
    // ("gryce") lands in the host and is just a scheme label, not a directory,
    // so only the path names the file; guarded so it cannot climb out of HERE
    // (the same safePath rule as the file API).
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    const full = safePath(rel || "gryce.html", HERE);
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
      preload: join(HERE, "preload.cjs"),
      sandbox: true, // no Node in the renderer; the bridge is the only door
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadURL("app://gryce/gryce.html");
  return win;
}

app.whenReady().then(() => {
  registerAppProtocol();
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// A note for whoever is on Linux/Wayland: if Chromium logs a Vulkan/ozone
// warning on your compositor (it does on some), launch with an explicit
// platform, e.g.  ELECTRON_OZONE_PLATFORM_HINT=x11 npm start
