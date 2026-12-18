# The gryce keymap and pointer: a prefix model

Status: agreed (prefix `C-b`, pointer modifier `shift`, `Esc`=Neovim, zoom
auto-compensate). Supersedes the "gryce chords → gryce" list in
`neovim-plan.md` §6.

## 1. The problem

`neovim-plan.md` §6 kept gryce's existing chords (`ctrl+arrows`, `ctrl +/-`,
`ctrl+shift+r`, `` ` ``, `Tab`, `ctrl+s/o`, `ctrl+shift+p/[ ]`) and forwarded
"everything else" to Neovim. That split was written before the bridge existed.
Now that every keystroke can go to a real Neovim, that list is backwards: it
reserves a dozen chords that stock Neovim *also* wants (`<C-v>` is visual-block,
`<C-b>` is page-up, `<C-o>` is jump-back, `<C-r>` is redo/register, arrows and
`<Tab>` are navigation) and makes Neovim's behaviour depend on which chord gryce
happened to claim. It also leaves `Esc` ambiguous.

The goal is the opposite of the old split: **by default every keystroke is
Neovim's.** gryce's own commands are reached through a *prefix*, exactly as tmux
reaches its commands through `C-b`. A prefix is a mode you enter deliberately;
it cannot collide with Neovim because Neovim never sees the prefix or the key
after it.

## 2. What the spike established

Verified against Neovim `0.13.0` (`--embed --headless -u NONE`) and the running
Electron shell:

- **`nvim_input_mouse` works with no `ui_attach`.** `nvim_input_mouse("left",
  "press", "", 0, row, col)` moved the cursor to the buffer cell asked for; grid
  `(row,col)` is the buffer cell 1:1 (no window/gutter offset, because there is
  no UI attached). It is a hidden method: callable, absent from
  `nvim_get_api_info().functions`, so we call it by name and pin it with a test.
- **The whole mouse vocabulary works over it**: press/drag/release gives visual
  mode (`v`); a second press in place is a **word-select** (a following `y` put
  `beta` in register `0`); `wheel` scrolls the buffer.
- **Stock Neovim binds almost none of today's gryce chords** — but the collisions
  are real: `<C-v>` (visual-block), `<C-b>` (page-up), `<C-o>`/`<C-i>`
  (jump list), `<C-r>` (redo), `<C-w>` (window), `<Tab>`/`<S-Tab>` (i-mode
  completion), arrows/`<Home>`/`<End>`. Under `-u NONE` only `<Tab>` is a *user*
  map, but the builtins are what matter.
- **Electron's default menu swallows keys before the page.** `<C-w>` and
  `<C-q>` **closed the window**; `<C-r>` reloaded the page. These must be taken
  back (see §6) or they are unavailable to Neovim and dangerous.
- **`<C-b>` reaches the page and Electron does not bind it** — a clean prefix.

## 3. The keyboard: a tmux-style prefix

Every keydown goes to Neovim, with one exception: the **prefix chord** (default
`C-b`). While the prefix is armed, the next keystroke is a gryce command.

| key after prefix | gryce command | was |
|---|---|---|
| `n` / `p` | next / previous block | `Tab` / `S-Tab` |
| `c` | new block at the view centre | `ctrl+click` |
| `d` | delete (take back) the active block | `Esc` (normal) |
| `s` / `o` | save / open the document (JSON) | `ctrl+s` / `ctrl+o` |
| `+` / `-` | zoom the camera in / out | `ctrl +/-` |
| `=`  | comfort zoom: a whole sheet across the frame | `ctrl+shift+r` |
| `g` | toggle the graticule | `` ` `` |
| `v` | show / hide the other sheets | — |
| `[` / `]` | polar cap smaller / larger | `ctrl+shift+[ ]` |
| `:` | gryce command line (block list, etc.) | `:` in normal mode |
| `?` / `h` | a cheat-sheet overlay (like `C-b ?`) | — |
| `C-b` | send a literal `C-b` to Neovim | — |
| `q` | quit | — |

Notes:

- **`Esc` is Neovim's `Esc`, always.** gryce no longer intercepts it (today it
  takes back an empty block in normal mode). That gesture moves to `C-b d`.
  This is the user's explicit requirement, and the rule it implies is general:
  *a key Neovim owns is never intercepted; gryce commands live behind the
  prefix.*
- **`:` forwards to Neovim.** gryce's own `:` line (`excmd`) retires per
  `neovim-plan.md` §7; `C-b :` is gryce's small command line, not a `:`-for-`:`
  clone.
- **The prefix is configurable** (an env var / a `gryce.json` field). `C-b` is
  the default because it is the tmux default, it is free, and the muscle memory
  transfers.
- **Zoom has a wheel twin.** `C-b +` / `C-b -` zoom the camera; the wheel does
  it with the mouse (bare wheel turns the sheet, `ctrl`/`alt` wheel zoom, `shift`
  is Neovim). There is one font size for the whole surface, so the keyboard and
  the wheel drive the *same* single size control -- the camera zoom.
- **Camera by keyboard is deliberately thin.** Rotating a sphere is a pointer
  gesture; putting it behind the prefix (there is no `C-b` rotate) is a
  non-goal. If a keyboard camera is wanted, add `C-b` + `h/j/k/l` later — but
  the primary camera input is the mouse (§4).
- Shadowed Neovim keys are only the prefix itself (`C-b` page-up) and the keys
  in the table while armed. `C-b C-b` passes a literal through.

## 4. The pointer: gryce by default, Neovim on a modifier

The mouse has to do two jobs: drive the 3D surface, and drive Neovim as a
selector. The rule mirrors the keyboard — **bare pointer is the surface; a
modifier hands the pointer to Neovim.** `/Shift/` is the modifier (it is the
"extend/select" modifier in terminals, and it leaves `ctrl` free for the camera
chords gryce already uses).

| gesture | owner | behaviour |
|---|---|---|
| drag | gryce | rotate the balloon (the primary way to look around) |
| wheel | gryce | scroll the balloon north/south |
| `ctrl`+wheel | gryce | zoom the camera |
| click | gryce | pick the nearest block, place its caret (re-aims camera) |
| `ctrl`+click | gryce | new block anchored where you clicked |
| double-click | gryce | pick the block, set the caret, comfort-zoom it |
| **right-click** | gryce | block/command menu (Neovim has no default right-click) |
| **`shift`+drag** | **Neovim** | visual selection (`input_mouse` press/drag/release) |
| **`shift`+click** | **Neovim** | set Neovim's cursor to that cell |
| **`shift`+double-click** | **Neovim** | select the word (verified) |
| **`shift`+wheel** | **Neovim** | scroll the buffer (three lines a notch) |
| **`alt`+wheel** | gryce | zoom the camera (the wheel twin of `C-b +` / `C-b -`) |
| **`alt`+drag** | gryce | move the block under the pointer; on release it snaps to a sheet |

How a `shift` gesture becomes a Neovim cell: the screen point already maps to a
`(lon,lat)` → nearest block + caret index (the code behind plain click). For
Neovim we take the caret index in the **active** block, convert to `(line,
codeUnitCol)` (`text.lineCol`) then `(line, byteCol)` (`codeUnitToByte`), and
call `input_mouse(..., 0, line, byteCol)`. Only the active block can be
selected, which is correct: milestone 1 keeps one Neovim buffer, bound to the
active block.

Why a modifier and not a mode toggle: it keeps "Neovim is always the editor"
true even for the pointer (you never get stuck in a mode), and it is one-handed.
The alternative — an F-key that flips the pointer between "surface" and
"editor" — is offered as an open question in §7.

## 4a. One font size: text size is the camera zoom

Earlier drafts gave each block its own font size (`ratio`, glyphs per radius),
stepped by `ctrl +/-`, and a font step had to compensate the camera to hold the
text's on-screen size. That machinery is **gone**. It bought per-block font sizes
at a real cost -- a second size dial, per-block comfort zooms, camera
compensation, and a save format that carried a ratio per block -- and it fought
the sheet model, where a page is a fixed number of columns.

The model is now:

- **One font size for the whole surface** (`text.FONT`, 0.5 deg/glyph). Every
  sheet, every buffer, every block.
- **Apparent text size is the camera zoom**, and nothing else. `C-b +` / `C-b -`
  and `ctrl`/`alt`+wheel all move `camZoom`; a bare wheel turns the sheet and
  `shift` is Neovim's.
- **A sheet is always W columns wide** (`text.FIELD_COLUMNS`), which is what makes
  the page lattice a fixed column count and the grid a fixed cell size. Because
  the font never changes, the column count never changes: no reflow when you zoom.

The zoom step is damped near the comfort zoom (`view.zoomDamp`) so a notch close
in is a small move, and clamped at the camera limits. `C-b =` (and double click /
`Tab`) settle on the comfort zoom, the zoom at which one whole sheet spans the
short side of the frame. `view.reset` returns the camera to its opening state;
there is no per-block ratio to reset.

The cost, stated plainly: you can no longer give one buffer big text and another
small text at one zoom. You pan the camera instead. For a surface where every
buffer is a sheet of the same paper this is the simpler truth, and it is what
lets the grid be a fixed column lattice.

## 4b. The page lattice: where the sheets are

The surface is a continuum -- text lives at every (u, v), and a line longer than
W columns runs on into the next sheet, with no gutter to break it (the sheets
butt edge to edge, by choice). Laid over that continuum is a **lattice**: an
imaginary page W columns wide by P lines tall, tiled at exactly that pitch
(`sheet.js`). At the one font size, W = 80 (`text.FIELD_COLUMNS`) and P = 75
(A4 portrait), so a sheet is 80x75 and tiles at exactly that pitch.

- An **empty slot** draws a faint outline -- "where you could create a sheet".
- A sheet you have **typed into "becomes paper"**: a barely-there fill with a
  firmer border, so the page you are writing on reads as a physical sheet against
  the black. The fill sits under the glyphs, so text always sits *on* paper.
- `C-b v` hides the other sheets: the lattice of empty slots and the sheets other
  blocks occupy all go, and the sheet you are writing on is left **floating alone
  in space**. (`C-b v` is "visible", the inverse; `C-b g` remains the graticule.)

The column count is fixed because the font is (§4a): zooming never reflows the
lattice, which is what makes it a fixed cell lattice rather than something that
has to be recomputed when the text size changes.

## 5. One gesture, two jobs, spelled out

- **click** places the *gryce* caret and re-aims the camera; **`shift`+click**
  places the *Neovim* cursor. In practice these land on the same cell, so a
  shift-click is a click that additionally tells Neovim — which is what the
  bridge does anyway when the camera settles. The distinction matters only for
  drag (rotate vs select) and for word-select.
- **double-click** already means "focus this block, comfort zoom" in gryce;
  `shift`+double-click means Neovim's word-select. They read as the same idea
  ("operate on the word here") at two levels, which is why the modifier is the
  right seam.

## 6. Electron must stop eating keys

Before any of this is reliable, `src/main/main.js` must take back the keys the
default menu owns. Not doing this is an active bug today: **`<C-w>` and `<C-q>`
close the window**, and `<C-r>` reloads the page — all of which should reach
Neovim (well, `<C-w>` and `<C-r>`; `<C-q>` we may keep as quit).

Two options, in order of preference:

1. **`Menu.setApplicationMenu(null)`** — remove the default menu entirely. gryce
   is a canvas app with no menu bar; nothing is lost, and every accelerator the
   menu held is freed.
2. If any accelerator is wanted, keep a **minimal menu** with only those roles
   and let everything else fall through.

Either way add a `webContents.on("before-input-event")` escape hatch: it is the
one place that sees a key before both the menu and the page, so it is where the
prefix *could* be intercepted if we ever want the prefix to work while the
window is unfocused, or to defeat a menu role we chose to keep. For the prefix
itself the renderer is enough (the spike shows `C-b` reaches the page today).

## 7. Decisions and the questions that remain

**Decided:**

1. **The prefix key is `C-b`** (the tmux default, verified free, configurable).
2. **The pointer modifier is `shift`** (bare/`ctrl` = gryce surface, `shift` =
   Neovim). `alt`+wheel zooms the camera, so `alt` is spoken for.
3. **`Esc` is Neovim's**, always; gryce's take-back moves to `C-b d`.
4. **One font size** (§4a): apparent text size is the camera zoom, and nothing
   else; the wheel and `C-b +/-` drive that one control.

**Still open:**

1. **Does `prefix` + arrow = a keyboard camera?** (rotate/pan). I lean no —
   keep the camera on the pointer — but it is cheap to add.
3. **Right-click menu contents:** new/delete block, block list, save/open, help?
   Or right-click = Neovim's context (nothing by default) and put gryce's menu
   on the prefix only?

## 8. Implementation sketch (for when we proceed)

- `src/renderer/gryce.js`: replace the ad-hoc `if (ctrl && e.key...)` ladder
  with a small `keymap.js`: an ordered table of `(chord) → action`, consulted
  only when the prefix is armed, plus the prefix arm/disarm state. Everything
  else calls `nvimkeys.encodeKey` and forwards.
- New `src/renderer/pointer.js`: the pointer table above; the `shift` branch
  computes a cell and calls a new bridge method `mouse(action, row, byteCol)`
  that wraps `nvim_input_mouse`.
- `src/preload/preload.cjs` + `src/main/bridge.js`: add `mouse(...)` alongside
  `input`/`caret`/`sync`; the bridge converts code units → bytes.
- `src/main/main.js`: `Menu.setApplicationMenu(null)` and a
  `before-input-event` hook.
- A stray-key guard: when the prefix is armed and the next key is unbound, echo
  "unknown gryce command" and disarm (tmux's behaviour) rather than forwarding
  the key to Neovim.

## 9. Test implications

- The electron suite stops driving gryce chords directly and drives the prefix:
  `press(C-b); press(n)` for next block, and so on. A tiny `gryce("n")` helper in
  the test harness makes the tests read at the command level, not the chord.
- The modifier-pointer needs a `shiftDrag`/`shiftClick` helper on the CDP driver.
- The bridge gets a unit test pinning `nvim_input_mouse` grid semantics (the
  hidden method is the one thing here that could change under us).
- `test/electron` gains a case that `<C-w>` / `<C-r>` no longer close or reload
  the window (they reach Neovim / the page).
