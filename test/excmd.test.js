/* Unit tests for the ":" command parser. Pure: a line in, a command out. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as x from "../src/renderer/excmd.js";

test("':e <path>' is an edit of that file", () => {
  assert.deepEqual(x.parse("e hello.c"), { name: "edit", path: "hello.c", force: false });
  assert.deepEqual(x.parse("edit hello.c"), { name: "edit", path: "hello.c", force: false });
});

test("':w' writes the buffer, with or without a name", () => {
  assert.deepEqual(x.parse("w"), { name: "write", path: null, force: false });
  assert.deepEqual(x.parse("w out.c"), { name: "write", path: "out.c", force: false });
});

test("':wq' writes and quits", () => {
  assert.deepEqual(x.parse("wq").name, "writeQuit");
  assert.deepEqual(x.parse("wq out.c").path, "out.c");
});

test("':q' / ':quit' quit", () => {
  assert.equal(x.parse("q").name, "quit");
  assert.equal(x.parse("quit").name, "quit");
});

test("a trailing '!' is force, and does not stick to the path", () => {
  assert.deepEqual(x.parse("w!"), { name: "write", path: null, force: true });
  assert.deepEqual(x.parse("q!"), { name: "quit", path: null, force: true });
  assert.deepEqual(x.parse("e hello.c!"), { name: "edit", path: "hello.c", force: true });
  assert.deepEqual(x.parse("wq out.c!").path, "out.c");
});

test("the path is the rest of the line verbatim, spaces and all", () => {
  assert.equal(x.parse("e my file.c").path, "my file.c");
  assert.equal(x.parse("w  a  b ").path, "a  b");
});

test("':e' with no name is an error, not a silent open of nothing", () => {
  assert.ok(x.parse("e").error, "no file name");
  assert.ok(x.parse("edit").error);
});

test("an unknown command is an error", () => {
  assert.ok(x.parse("bogus").error);
  assert.ok(x.parse("qall").error, "qall is not one we know");
  assert.ok(x.parse("").error);
  assert.ok(x.parse("   ").error);
});

test("reads / writes classify a command for the app", () => {
  assert.ok(x.reads(x.parse("e a.c")));
  assert.ok(!x.reads(x.parse("w a.c")));
  assert.ok(x.writes(x.parse("w a.c")));
  assert.ok(x.writes(x.parse("wq")), "wq writes too");
  assert.ok(!x.writes(x.parse("q")));
});

test("target is the named path, else the buffer's own", () => {
  assert.equal(x.target(x.parse("w named.c"), "own.c"), "named.c");
  assert.equal(x.target(x.parse("w"), "own.c"), "own.c");
  assert.equal(x.target(x.parse("w"), null), null);
});
