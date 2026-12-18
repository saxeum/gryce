# The gryce keymap and pointer: a prefix model

Status: **implemented**; this is the current contract. The README carries the
user-facing tables; this document records the design decisions and boundaries.

## 1. The rule: every key is Neovim's unless it is deliberately gryce's

By default every keystroke is forwarded to the embedded Neovim, so insert,
normal and visual modes, motions, operators, registers, undo/redo, macros,
search and `:` behave exactly as stock Neovim ships them. gryce's own commands
live behind a tmux-style **prefix**, `Ctrl-b`: arm it, then the next key is a
gryce command; Neovim sees neither the prefix nor the command key.

The split is deliberately narrow:

- the prefix chord itself (`C-b`) is intercepted, and `C-b C-b` passes a literal
  `C-b` through to Neovim;
- while the prefix is armed, the next key is looked up in the command table
  (`src/renderer/commands.js`) and never reaches Neovim;
- a small set of documented direct chords with no Neovim equivalent (`Alt`+arrows
  focus, meta-wheel camera gestures) is handled by gryce;
- everything else — including `Esc`, `Tab`, arrows, `Ctrl-w`, `Ctrl-r`,
  printable keys and `:` — is Neovim's.

## 2. Prefix commands

`C-b`, then:

| key | gryce command |
| --- | --- |
| `n` / `p` | next / previous block, settled on its sheet |
| `c` | new block at the view centre if its sheet is empty; otherwise focus that sheet's block |
| `d` | delete / take back the active block |
| `s` / `o` | save / open the gryce document (JSON) |
| `+` / `-` | zoom the camera in / out |
| `=` | comfort zoom: the whole sheet fits the frame |
| `g` | toggle the graticule |
| `v` | toggle the sheet grid (page lattice) |
| `,` / `.` | sheet curvature flatter / rounder |
| `?` / `h` | the cheat sheet (stays up until the next key) |
| `t` | leave Terminal-JOB mode |
| `C-b` | send a literal `C-b` to Neovim |
| `q` | quit |

An unbound key after the prefix disarms it, flashes "no gryce command" and does
not reach Neovim. The armed map is drawn by the on-screen helper; it is a hint,
not a mode, and the next key both dismisses it and acts.

## 3. Keys that are not Neovim's

- **`Esc` is Neovim's**, always. Taking back an empty block is `C-b d`.
- **Clipboard is Neovim's.** `Ctrl-c` / `Ctrl-x` / `Ctrl-v` are not intercepted:
  they are Neovim's `<C-c>` (interrupt), `<C-x>` (decrement) and `<C-v>`
  (blockwise-visual). Copy/cut are Neovim's registers; paste arrives as the
  browser's `paste` event and is handed to `nvim_paste`, so multiline text, CRLF
  and the mode are the engine's business (not a gryce clipboard).
- **`Alt`+arrows** move focus to the adjacent sheet (the keyboard twin of
  `Ctrl`+click), creating a block if the sheet is empty.
- **Zoom** is the camera zoom, not a per-block font step (there is one font).

## 4. The pointer: gryce surface by default, Neovim on `Shift`

The rule mirrors the keyboard: **bare pointer is gryce's surface; `Shift` gates
the pointer to Neovim**. Only meta gestures with no Neovim equivalent use other
modifiers.

| gesture | owner | behaviour |
| --- | --- | --- |
| click | gryce | pick the nearest block, place its caret (re-aims camera) |
| drag | gryce | rotate the sheet |
| wheel | gryce | scroll the canvas north/south |
| double-click | gryce | frame the clicked sheet (~80% width, top-aligned) |
| `Ctrl`+double-click | gryce | frame the clicked sheet + nearest active neighbour (or blank), two sheets wide, top-aligned; noop on a black cell |
| `Ctrl`+click | gryce | activate the sheet, caret at its (0,0) (new sheet if empty) |
| `Alt`+drag | gryce | move the block under the pointer; snap to a sheet on release |
| `Ctrl`+wheel | gryce | zoom the camera about the pointer |
| `Alt`+wheel | gryce | scroll the active sheet vertically (camera fixed) |
| **`Shift`+click** | **Neovim** | focus the block under the pointer, set Neovim's cursor |
| **`Shift`+drag** | **Neovim** | visual selection (`nvim_input_mouse`) |
| **`Shift`+double-click** | **Neovim** | select the word |
| **`Shift`+wheel** | **Neovim** | scroll the buffer |

For a Neovim mouse event the renderer only routes block focus: if the pointer is
over another block it activates and switches Neovim to that block's buffer, then
projects the point onto the active block's grid cell and calls
`nvim_input_mouse` (grid row/col). Caret and selection after that are Neovim's;
the renderer reads them back from state/grid rather than maintaining its own.

## 5. One font size; text size is camera zoom

There is one font for the whole surface (`text.FONT`, 0.5°/glyph). Apparent text
size is the camera zoom and nothing else; `C-b +/-` and `Ctrl`+wheel drive the
same zoom control. Zoom steps are damped near the comfort zoom
(`view.zoomDamp`), and clamped at the camera limits.

A sheet is 100 columns (`text.FIELD_COLUMNS`) wide and 94 lines tall (A4
portrait at the default line ratio); because the font is fixed, the column
count never changes and zooming never reflows the lattice. `C-b v` toggles the
sheet grid independently of `C-b g` (the graticule). `view.sheetZoom` fits a
whole sheet in the frame; `view.pageZoom` frames one sheet at ~80% width;
`view.spreadZoom` frames two sheets across the full width.

## 6. Electron must not eat keys

`Menu.setApplicationMenu(null)` removes Electron's default menu, which otherwise
swallows accelerators before the page sees them (`Ctrl-w`, `Ctrl-q`, `Ctrl-r`).
Those keys therefore reach Neovim (or the page) as intended. A
`webContents.on("before-input-event")` hook remains the escape hatch if a key
ever needs intercepting before the page.

## 7. Tests

The Electron suite drives the same prefix and pointer contract through CDP:
`b.gryce("n")` is `C-b` then `n`; `shift`-modified pointer helpers drive
Neovim mouse events; a contract test asserts bare keys reach Neovim while the
prefix and documented meta gestures are intercepted. See `test/electron/`.
