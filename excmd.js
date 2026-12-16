/* excmd.js - the command line, as vim and helix have it: you press ":" in
 * normal mode, type a command, and it runs on Enter. Pure: a line of text in,
 * a parsed command out. No file access -- the app does the reading and writing
 * (see gryce.js).
 *
 * The grammar is deliberately small. A line is
 *
 *   :<name> [path] [!]
 *
 * where the name is one of e / edit, w / write, wq (or wqall), q / quit, the
 * path is the rest of the line verbatim (so it may contain spaces), and a
 * trailing "!" means "do it anyway" -- clobber a buffer with unsaved changes,
 * or overwrite without asking. Unknown commands are an error, not a silent
 * no-op.
 */

// the command names we know, and the canonical form of each
// `wqall` is accepted as a spelling of `wq`: gryce has one buffer at a time, so
// there is nothing for an "all" to reach that the active block does not already.
const NAMES = {
  e: "edit",
  edit: "edit",
  w: "write",
  write: "write",
  wq: "writeQuit",
  wqall: "writeQuit",
  q: "quit",
  quit: "quit",
};

// parse one command line, *without* the leading ":". Returns
//   { name, path, force }    a command to run
//   { error: "<message>" }   something we will not run
export function parse(line) {
  const s = String(line ?? "").trim();
  if (!s) return { error: "empty command" };

  const force = /!$/.test(s);
  const body = (force ? s.slice(0, -1) : s).trim();
  const m = body.match(/^(\S+)(?:\s+([\s\S]*))?$/); // name, then the rest as-is
  if (!m) return { error: "empty command" };

  const name = NAMES[m[1]];
  if (!name) return { error: `not a command: ${m[1]}` };

  const path = (m[2] ?? "").trim() || null;
  // a command that has to name a file, and does not
  if (name === "edit" && !path) return { error: "e: no file name" };

  return { name, path, force };
}

// Does this command read from a file? (used to decide the reader path)
export const reads = (c) => c.name === "edit";
// Does it write the active buffer? (write and write-quit both do)
export const writes = (c) => c.name === "write" || c.name === "writeQuit";

// The file to act on: the one named on the line, or the buffer's own if not.
export const target = (c, bufferPath) => c.path || bufferPath || null;
