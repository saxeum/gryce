/* Unit tests for the file-by-name layer. No Electron: a backend is just an
   object with read/write, so a stand-in stands in. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as f from "../src/renderer/files.js";

test("read: goes to the backend and returns its result unchanged", async () => {
  const backend = { read: (p) => Promise.resolve({ ok: true, text: `${p}!` }) };
  const r = await f.read("a/b.c", { backend });
  assert.deepEqual(r, { ok: true, text: "a/b.c!" });
});

test("write: goes to the backend with the text", async () => {
  let got = null;
  const backend = { write: (p, t) => { got = [p, t]; return Promise.resolve({ ok: true }); } };
  const r = await f.write("a.c", "text", { backend });
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(got, ["a.c", "text"]);
});

test("a backend's failure is passed back, never thrown", async () => {
  const backend = { read: () => Promise.resolve({ ok: false, error: "no such file: a.c" }) };
  const r = await f.read("a.c", { backend });
  assert.equal(r.ok, false);
  assert.match(r.error, /no such file/);
});

test("no backend installed: an honest error, not a crash", async () => {
  const r = await f.read("a.c", { backend: null });
  assert.equal(r.ok, false);
  assert.match(r.error, /no file backend/);
});

test("useBackend installs the backend the app then uses", async () => {
  const prev = f.useBackend({ read: () => Promise.resolve({ ok: true, text: "live" }) });
  try {
    assert.deepEqual(await f.read("x"), { ok: true, text: "live" });
  } finally {
    f.useBackend(prev); // put it back so other tests are unaffected
  }
});

test("basename is the last segment", () => {
  assert.equal(f.basename("a/b/c.c"), "c.c");
  assert.equal(f.basename("c.c"), "c.c");
  assert.equal(f.basename("/x/"), "x");
});
