/* Unit tests for the file-by-name layer. No network: a fetch stand-in returns
   canned responses, so the API-vs-static logic is pinned without a server. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as f from "../files.js";

// a Response-like object with the header we key on
const res = (body, { marker = false, status = 200 } = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (h) => (h.toLowerCase() === "x-green-file" && marker ? "1" : null) },
  text: () => Promise.resolve(body),
});

test("read: the API's file API is used first and its text returned", async () => {
  let called = null;
  const fetchImpl = (url, opts) => {
    called = url;
    return Promise.resolve(res("hello", { marker: true }));
  };
  const r = await f.read("a/b.c", { fetchImpl });
  assert.deepEqual(r, { ok: true, text: "hello" });
  assert.ok(called.startsWith(`${f.API}?path=`), "asked the API");
  assert.ok(called.includes("a%2Fb.c") || called.includes("a/b.c"), "the path is in the query");
});

test("read: without an API, the plain path is fetched", async () => {
  const seen = [];
  const fetchImpl = (url) => {
    seen.push(url);
    if (url.startsWith(f.API)) return Promise.resolve(res("nope", { status: 404 })); // no marker
    return Promise.resolve(res("static body"));
  };
  const r = await f.read("dir/x.c", { fetchImpl });
  assert.deepEqual(r, { ok: true, text: "static body" });
  assert.equal(seen.length, 2, "tried the API, then the path");
  assert.equal(seen[1], "dir/x.c");
});

test("read: an API 404 is a real 'no such file', not a fallback", async () => {
  const fetchImpl = () => Promise.resolve(res("no such file: a.c", { marker: true, status: 404 }));
  const r = await f.read("a.c", { fetchImpl });
  assert.equal(r.ok, false);
  assert.match(r.error, /no such file/);
});

test("read: a total failure is reported, never thrown", async () => {
  const fetchImpl = () => Promise.reject(new Error("offline"));
  const r = await f.read("a.c", { fetchImpl });
  assert.equal(r.ok, false);
  assert.ok(r.error);
});

test("write: the API is used and success reported", async () => {
  let body = null;
  const fetchImpl = (url, opts) => {
    body = opts?.body;
    return Promise.resolve(res("ok", { marker: true }));
  };
  const r = await f.write("a.c", "text", { fetchImpl });
  assert.deepEqual(r, { ok: true });
  assert.equal(body, "text");
});

test("write: with no API, it falls back to a download", async () => {
  const got = [];
  const fetchImpl = () => Promise.resolve(res("not found", { status: 404 })); // no marker
  const download = (name, text) => got.push([name, text]);
  const r = await f.write("dir/a.c", "text", { fetchImpl, download });
  assert.deepEqual(r, { ok: true, downloaded: true });
  assert.deepEqual(got, [["dir/a.c", "text"]]);
});

test("write: with no API and no download sink, it is an honest error", async () => {
  const fetchImpl = () => Promise.reject(new Error("offline"));
  const r = await f.write("a.c", "x", { fetchImpl });
  assert.equal(r.ok, false);
  assert.match(r.error, /no file API/);
});

test("encodePath escapes each segment but keeps the separators", () => {
  assert.equal(f.encodePath("a b/c.d"), "a%20b/c.d");
  assert.equal(f.encodePath("plain.c"), "plain.c");
});

test("basename is the last segment", () => {
  assert.equal(f.basename("a/b/c.c"), "c.c");
  assert.equal(f.basename("c.c"), "c.c");
  assert.equal(f.basename("/x/"), "x");
});
