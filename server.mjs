/* server.mjs - a static server for the tree, plus the small file API that
 * green's ":" commands need (":e hello.c", ":w hello.c"). Node built-ins only.
 *
 *   node server.mjs [--port 8000] [--root .] [--dir <dir>]
 *
 * Static: everything under the root, as any static server would.
 * API:    GET  /_file?path=<p>   reads  <dir>/<p>
 *         POST /_file?path=<p>   writes <dir>/<p> with the request body
 *
 * The API only reaches inside `dir` (the default is the served root -- see
 * --dir): a path that escapes it with "..", or is absolute, is refused. That is
 * the whole point of a ":" line that takes a name: names must not be able to
 * walk out of the sandbox.
 */
import { createServer } from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve, dirname, extname, join } from "node:path";
import { safePath } from "./servePath.js";

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const PORT = Number(arg("--port", process.env.PORT || 8000));
const HOST = arg("--host", process.env.HOST || "127.0.0.1");
const ROOT = resolve(arg("--root", process.cwd()));
// the directory ":" paths resolve against: the served root by default
const DIR = resolve(arg("--dir", ROOT));

const MARKER = "x-green-file";
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".vert": "text/plain; charset=utf-8",
  ".frag": "text/plain; charset=utf-8",
};

const send = (res, status, body, headers = {}) => {
  res.writeHead(status, { "cache-control": "no-store", ...headers });
  res.end(body);
};

// The path guard lives in servePath.js (pure, and tested): static files resolve
// against ROOT, ":" paths against DIR -- two roots, one guard.
const apiPath = (p) => safePath(p, DIR);
const staticPath = (p) => safePath(p, ROOT);

function readBody(req, limit = 16 * 1024 * 1024) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let n = 0;
    req.on("data", (c) => {
      n += c.length;
      if (n > limit) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolvePromise(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const server = createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  } catch {
    return send(res, 400, "bad request");
  }
  const path = url.pathname;

  if (path === "/_file") {
    const target = apiPath(url.searchParams.get("path"));
    // everything from the API carries the marker, so the client can tell the
    // API from a static server's 404 and fall back accordingly
    if (!target) return send(res, 400, "bad or missing path", { [MARKER]: "1" });
    if (req.method === "GET") {
      try {
        const buf = await readFile(target);
        return send(res, 200, buf, { [MARKER]: "1", "content-type": "text/plain; charset=utf-8" });
      } catch (e) {
        const missing = e.code === "ENOENT";
        return send(res, missing ? 404 : 500, missing ? `no such file: ${url.searchParams.get("path")}` : String(e.message), { [MARKER]: "1" });
      }
    }
    if (req.method === "POST" || req.method === "PUT") {
      let body;
      try {
        body = await readBody(req);
      } catch (e) {
        return send(res, 413, String(e.message), { [MARKER]: "1" });
      }
      try {
        await mkdir(dirname(target), { recursive: true }); // a ":" write may make a dir
        await writeFile(target, body, "utf8");
        return send(res, 200, "ok", { [MARKER]: "1" });
      } catch (e) {
        return send(res, 500, `cannot write: ${e.message}`, { [MARKER]: "1" });
      }
    }
    return send(res, 405, "method not allowed", { [MARKER]: "1" });
  }

  // static, as any static server would serve it: against the served root,
  // separate from the ":" file API's directory
  const rel = decodeURIComponent(path).replace(/^\/+/, "");
  const full = path === "/" ? join(ROOT, "index.html") : staticPath(rel) || join(ROOT, "index.html");
  try {
    const buf = await readFile(full);
    return send(res, 200, buf, { "content-type": TYPES[extname(full)] || "application/octet-stream" });
  } catch {
    return send(res, 404, "not found");
  }
});

server.listen(PORT, HOST, () => {
  console.log(`serving ${ROOT} on http://${HOST}:${PORT}/`);
  console.log(`":" file API rooted at ${DIR}`);
});
