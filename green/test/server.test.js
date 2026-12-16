/* Unit tests for the path guard the dev server uses for ":" paths. It lives in
   servePath.js precisely so this can test the real code, not a restatement. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { safePath } from "../../servePath.js";

const BASE = "/srv/root";

test("a plain name resolves inside the base", () => {
  assert.equal(safePath("hello.c", BASE), "/srv/root/hello.c");
  assert.equal(safePath("sub/dir/x.c", BASE), "/srv/root/sub/dir/x.c");
});

test("'..' cannot escape the base", () => {
  assert.equal(safePath("../etc/passwd", BASE), null);
  assert.equal(safePath("a/../../etc/passwd", BASE), null);
  assert.equal(safePath("..", BASE), null);
});

test("an absolute path is refused outright", () => {
  assert.equal(safePath("/etc/passwd", BASE), null);
});

test("an empty or non-string path is refused", () => {
  assert.equal(safePath("", BASE), null);
  assert.equal(safePath(null, BASE), null);
  assert.equal(safePath(42, BASE), null);
});

test("a name containing dots is fine; only a '..' segment escapes", () => {
  assert.equal(safePath("a..b.c", BASE), "/srv/root/a..b.c", "'..' inside a name is not a segment");
  assert.equal(safePath("..a/x.c", BASE), "/srv/root/..a/x.c");
});
