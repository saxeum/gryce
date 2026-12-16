/* servePath.js - resolve a client-supplied path against a base directory, or
 * refuse it. Pure: no filesystem, no server. This is the one check that keeps a
 * ":" path (":e ../../etc/passwd") from walking out of the directory the file
 * API is rooted at, so it is worth its own module and its own tests.
 *
 * The rules: a path must be a non-empty string, must not be absolute, and after
 * resolution must still sit inside the base. An escape is the parent entry
 * itself ("..") or a path leading with it ("../x") -- not a name that merely
 * starts with two dots ("..a/x"), which is a perfectly good file name.
 */
import { resolve, normalize, relative, isAbsolute, sep } from "node:path";

export function safePath(p, base) {
  if (typeof p !== "string" || !p) return null;
  if (isAbsolute(p)) return null;
  const full = resolve(base, normalize(p));
  const rel = relative(base, full);
  if (rel === "" || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return null;
  return full;
}
