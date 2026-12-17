/* nvimkeys.js - translate a DOM key event into Neovim's key notation, the string
 * nvim_input takes. Pure: given a key + modifiers, return the notation or null.
 *
 * Neovim reads "<Esc>", "<CR>", "<C-w>", "<A-x>" as special keys, and a bare
 * character as itself -- except that a literal "<" must be sent as "<<" or it
 * opens a key name. gryce intercepts its own gestures (camera chords, Tab, the
 * ":" line) before this; everything here is meant for Neovim.
 *
 * Returning null means "not a key we forward" (the browser can have it).
 */

// DOM key -> Neovim special-key name
const NAMED = {
  ArrowLeft: "Left",
  ArrowRight: "Right",
  ArrowUp: "Up",
  ArrowDown: "Down",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  Enter: "CR",
  Backspace: "BS",
  Delete: "Del",
  Escape: "Esc",
  Tab: "Tab",
};

// modifier-name -> Neovim's one-letter form for <C-..> / <A-..>
export function encodeKey(key, { ctrl = false, alt = false, shift = false } = {}) {
  if (!key) return null;

  // A ctrl or alt chord: Neovim wants a named key like <C-w> or <A-x>. A ctrl
  // chord with a named key (ctrl+Left) becomes <C-Left>.
  if (ctrl || alt) {
    let inner;
    if (NAMED[key]) inner = NAMED[key];
    else if (key.length === 1) inner = key;
    else return null; // a modifier on a key we do not name
    // Match Neovim's case convention: a single letter is typed lower-case.
    if (inner.length === 1) inner = inner.toLowerCase();
    const prefix = (ctrl ? "C-" : "") + (alt ? "A-" : "");
    return `<${prefix}${inner}>`;
  }

  // A special/named key on its own
  if (NAMED[key]) return `<${NAMED[key]}>`;
  if (key === " ") return "<Space>";

  // A printable single character: send it as-is, but escape a literal "<".
  if (key.length === 1) return key === "<" ? "<<" : key;

  return null;
}
