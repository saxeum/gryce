/* commands.js - gryce's own command layer, and the tmux-style prefix that
 * reaches it.
 *
 * By default every keystroke is Neovim's (the bridge in gryce.js forwards it).
 * gryce's commands -- block, document, camera, zoom -- live behind a prefix,
 * exactly as tmux's do: the prefix is armed, the next key is looked up here, and
 * Neovim never sees either. This module is pure: a key in, a command name out,
 * plus the table. gryce.js maps the names to actions.
 *
 * See docs/keymap-proposal.md.
 */

// The default prefix chord: ctrl+b, spelled the way the DOM event reports it.
// Configurable; gryce.js reads the override and passes it in. It is expressed
// as the key plus the modifiers that must be held, so a test can drive it.
export const PREFIX = { key: "b", ctrl: true, shift: false, alt: false };

// Is this event the prefix chord? (`e` is anything with the DOM fields; we do
// not need the whole KeyboardEvent.)
export function isPrefix(e, prefix = PREFIX) {
  return (
    !!e &&
    e.key?.toLowerCase() === prefix.key &&
    (e.ctrlKey || e.metaKey) === prefix.ctrl &&
    !!e.shiftKey === prefix.shift &&
    !!e.altKey === prefix.alt
  );
}

// The command table: the key you press *after* the prefix, to a command name.
// Keys are DOM `e.key` values; a shift-sensitive one is spelled with its shifted
// character (so "+" not "=", "[" not "{").
export const COMMANDS = {
  n: "nextBlock",
  p: "prevBlock",
  c: "newBlock",
  d: "deleteBlock",
  s: "saveDocument",
  o: "openDocument",
  // There is one font size for the whole surface, so there is no font to step:
  // "+/-" now zoom the camera (grow/shrink the text by moving closer), which is
  // the only way to change apparent size.
  "+": "zoomIn",
  "-": "zoomOut",
  // "=" is the comfort zoom: a whole sheet across the frame.
  "=": "comfortZoom",
  g: "toggleGrid",
  // show / hide the other sheets: "v" (visible) leaves the active sheet floating
  // alone in space, the rest of the lattice gone.
  v: "toggleSheets",
  // the curvature of the sheet: "," flatter, "." rounder (0 = flat plane,
  // 1 = a unit cylinder, like a curved monitor)
  ",": "curveFlatter",
  ".": "curveRounder",
  "]": "capGrow",
  "[": "capShrink",
  // the camera by keyboard: rotate the balloon (the pointer is the primary way,
  // but a key step is handy and keeps the camera testable without a drag)
  ArrowLeft: "camLeft",
  ArrowRight: "camRight",
  ArrowUp: "camUp",
  ArrowDown: "camDown",
  ":": "commandLine",
  "?": "help",
  h: "help",
  // leave Terminal-JOB mode (gryce's terminal): the stock <C-\><C-n> is not
  // reachable over nvim_input, so this is the surface's exit affordance.
  t: "exitTerminal",
  q: "quit",
};

// A literal prefix: pressing the prefix twice sends the prefix chord itself on
// to Neovim (tmux's `C-b C-b`). Returns the command name or null.
export function commandFor(e) {
  if (e.key?.toLowerCase() === PREFIX.key && (e.ctrlKey || e.metaKey)) return "literalPrefix";
  const name = COMMANDS[e.key];
  return name || null;
}
