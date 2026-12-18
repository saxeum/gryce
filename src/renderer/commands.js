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
  // show / hide the sheet grid (page lattice): "v" (visible) toggles the
  // sheet outlines/paper independently of the graticule ("g").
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
  "?": "help",
  h: "help",
  // leave Terminal-JOB mode (gryce's terminal): the stock <C-\><C-n> is not
  // reachable over nvim_input, so this is the surface's exit affordance.
  t: "exitTerminal",
  q: "quit",
};

// The key helper: what each prefix key does, as rows, so the on-screen cheat
// sheet and the table above cannot drift -- a key's label lives next to its
// binding. Order is the order you want to read them, not the order above.
// `key` is shown as-is; the prefix itself is shown once, as the heading.
export const HELP_ROWS = [
  { key: "n / p", what: "next / previous block" },
  { key: "c", what: "new block at the view centre" },
  { key: "d", what: "delete (take back) the active block" },
  { key: "s / o", what: "save / open the document (JSON)" },
  { key: "+ / -", what: "zoom the camera in / out" },
  { key: "=", what: "comfort zoom: a whole sheet across the frame" },
  { key: "g", what: "toggle the graticule" },
  { key: "v", what: "toggle the sheet grid (page lattice)" },
  { key: ", / .", what: "sheet flatter / rounder" },
  { key: "[ / ]", what: "polar cap smaller / larger" },
  { key: "arrows", what: "nudge the camera (the pointer is the primary way)" },
  { key: "? / h", what: "this helper" },
  { key: "C-b", what: "send a literal C-b to Neovim" },
  { key: "q", what: "quit" },
];

// The pointer's own map, shown under the keyboard rows: bare pointer is Neovim's
// (like phedit); mouse+modifier gestures are the surface meta commands.
export const HELP_POINTER = [
  { key: "click / drag", what: "pick block / rotate the balloon" },
  { key: "wheel", what: "scroll the canvas (turn the balloon)" },
  { key: "double-click", what: "frame the clicked sheet: 80% width, top-aligned" },
  { key: "ctrl+double-click", what: "frame nearest two active sheets wide (or active + blank), top-aligned" },
  { key: "ctrl+click", what: "activate the sheet, caret at its 0,0 (new sheet if empty)" },
  { key: "alt+drag", what: "move a block; it snaps to a sheet" },
  { key: "ctrl+wheel", what: "zoom the camera about the pointer" },
  { key: "alt+wheel", what: "scroll the active sheet vertically (camera fixed)" },
  { key: "shift+click/drag", what: "Neovim: set cursor / visual selection" },
  { key: "shift+double-click", what: "Neovim: select the word" },
  { key: "shift+wheel", what: "Neovim: scroll the buffer" },
];

// A literal prefix: pressing the prefix twice sends the prefix chord itself on
// to Neovim (tmux's `C-b C-b`). Returns the command name or null.
export function commandFor(e) {
  if (e.key?.toLowerCase() === PREFIX.key && (e.ctrlKey || e.metaKey)) return "literalPrefix";
  const name = COMMANDS[e.key];
  return name || null;
}
