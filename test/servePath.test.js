/* Unit tests for servePath.js -- the one guard that keeps a ":" path from
   escaping the directory the file API is rooted at. Pure: no filesystem. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { safePath } from "../src/main/servePath.js";

const BASE = resolve("/srv/root");

test("a plain relative path resolves inside the base", () => {
  assert.equal(safePath("a/b.c", BASE), resolve(BASE, "a/b.c"));
  assert.equal(safePath("hello.c", BASE), resolve(BASE, "hello.c"));
});

test("a named directory is allowed (only the escape matters)", () => {
  assert.equal(safePath("sub/", BASE), resolve(BASE, "sub"));
});

test("an absolute path is refused", () => {
  assert.equal(safePath("/etc/passwd", BASE), null);
});

test("parent traversal is refused, at the top or partway down", () => {
  assert.equal(safePath("..", BASE), null);
  assert.equal(safePath("../x", BASE), null);
  assert.equal(safePath("a/../../x", BASE), null);
  assert.equal(safePath("a/../..", BASE), null);
});

test("a name that merely starts with dots is fine, not an escape", () => {
  // "..a/x" is a perfectly good file name; only a leading ".." *segment* escapes
  assert.equal(safePath("..a/x", BASE), resolve(BASE, "..a/x"));
  assert.equal(safePath(".../y", BASE), resolve(BASE, ".../y"));
  assert.equal(safePath("a..b", BASE), resolve(BASE, "a..b"));
});

test("a path that normalises back to the base itself is refused", () => {
  // "." and "a/.." collapse to the base, which is not a file to read/write
  assert.equal(safePath(".", BASE), null);
  assert.equal(safePath("a/..", BASE), null);
  assert.equal(safePath("./", BASE), null);
});

test("empty and non-string inputs are refused, not thrown", () => {
  assert.equal(safePath("", BASE), null);
  assert.equal(safePath(null, BASE), null);
  assert.equal(safePath(undefined, BASE), null);
  assert.equal(safePath(42, BASE), null);
});

test("an interior .. that stays inside the base is allowed", () => {
  assert.equal(safePath("a/b/../c", BASE), resolve(BASE, "a/c"));
});
