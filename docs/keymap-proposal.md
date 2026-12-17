# The gryce keymap and pointer: a prefix model

Status: agreed (prefix `C-b`, pointer modifier `shift`, `Esc`=Neovim, font steps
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
| `+` / `-` | grow / shrink the font | `ctrl +/-` |
| `=`  | comfort zoom: the block's field across the frame | `ctrl+shift+r` |
| `g` | toggle the graticule | `` ` `` |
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
- **Font size has a wheel twin.** `C-b +` / `C-b -` step the font; `alt`+wheel
  does the same with the mouse (`alt`, because bare/`ctrl` wheel are the camera
  and `shift` is Neovim). It steps by the same `stepRatio`, damped the same way,
  so the mouse and the keyboard are the same control.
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
| **`alt`+wheel** | gryce | grow / shrink the font (the wheel twin of `C-b +` / `C-b -`) |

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

## 4a. Font steps auto-compensate the camera

A block's text is drawn at an *angular* size: a glyph is `ratio` degrees, so the
whole buffer subtends `text.length * ratio` of the sphere regardless of the
camera. Change the font and the text changes its apparent size on screen at the
same camera zoom. Today `ctrl +/-` scales the ratio and leaves the camera alone,
so shrinking the font also shrinks the text and, unless you zoom, the reading
view drifts. That is the bug the addition fixes: **a font step keeps the text's
on-screen size.**

Two things move together, and they have different right answers:

- **The zoom.** To hold the field's apparent size, the camera zoom must scale by
  `oldRatio / newRatio` (a smaller font wants a larger zoom). There are two
  candidate rules, and they differ only in what they do to a *manual* zoom:

  1. **Proportional (recommended).** `camZoom *= oldRatio / newRatio`. The
     text keeps exactly the screen size it had; if you had zoomed in by hand,
     you stay zoomed in by the same factor. This is the least surprising: the
     font control changes the *font*, not your framing.
  2. **Snap to comfort.** `camZoom = comfortZoom(newRatio)`. The field always
     lands across the frame, discarding a manual zoom. This is what double-click
     and `Tab` already do, so it is consistent with "land on a block" -- but as a
     *font* step it throws away framing the user chose.

  Recommendation: **proportional**, damped by `view.stepDamp` exactly as the
  ratio step is (so a step near the comfort zoom is small), and clamped to the
  camera limits. It reduces to the comfort zoom in the common case, because the
  app opens at `comfortZoom(RATIO.default)` and nothing else moves the camera.

- **The aim (position).** The field's centre longitude is
  `origin.lon + (FIELD_COLUMNS / 2) * ratio` (`view.START_LON` for the default
  block; `text.fieldAim` returns it generally). It *moves with the ratio*, so the
  camera has to move too or the view would sit off the field centre. But the move
  must be **instantaneous and proportional, not an eased re-aim**. A font step is
  a similarity about the block origin: ratio, camera zoom and the view's offset
  from the origin all scale by the same `k = newRatio / oldRatio`, so every glyph
  keeps its exact screen position (`view.scaleViewAbout`). The zoom compensation
  lands instantly, so an *eased* re-aim would slide the text for half a second
  toward a target that had already jumped -- and it would drag a hand-panned view
  back to the field centre, which is exactly the framing a font step must not
  touch.

  So a font step is `bumpRatio` **then** `scaleViewAbout(origin, k)`, **not**
  `settleView()`. In the settled case it lands on the new `fieldAim` anyway (the
  field-centre offset, `40 * ratio`, scales to `40 * newRatio`), so it agrees with
  a re-aim there while preserving a pan away from it.

Net: `C-b +` / `C-b -` (and `alt`+wheel) = step the ratio, scale `camZoom` by
`oldRatio / newRatio`, and scale the view about the block origin by
`newRatio / oldRatio`. The ratio step stays exactly reversible (`stepRatio` is),
and the zoom compensation is reversible too because it is a ratio of ratios -- a
`+` then a `-` returns both the font and the framing.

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
   Neovim). `alt`+wheel is the font step, so `alt` is spoken for.
3. **`Esc` is Neovim's**, always; gryce's take-back moves to `C-b d`.
4. **Font steps auto-compensate the camera** (§4a), and the font has a wheel twin
   on `alt`+wheel.

**Still open:**

1. **Auto-compensation rule** (§4a): *proportional* (`camZoom *= old/new`,
   keeps a manual zoom) — recommended — vs *snap to comfort* (`camZoom =
   comfortZoom(new)`). They differ only for a hand-zoomed view.
2. **Does `prefix` + arrow = a keyboard camera?** (rotate/pan). I lean no —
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
