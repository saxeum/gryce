# Plan: drive gryce's surface from Neovim's grid

Status: BUILT (G1-G6). Supersedes the "never read the visual grid" rule in
`neovim-plan.md` §3, which this plan reverses. Keeps everything else in that
plan: stock Neovim as the engine, gryce as the surface.

## Decision (epic #27, issue #31)

The grid is the **only** presentation path for the active block. There is no
text fallback for an active block: when the grid has not arrived the active
block is simply not drawn yet. Inactive blocks stay on the text path because
Neovim only shows the active buffer. The grid's per-cell colour and selection
are the reason to keep it (phedit does the same).

Pointer input follows the same tmux-style split as the keyboard: **all
Neovim-destined mouse events are gated with `shift`** (`shift`+click/drag/
double-click/wheel -> `nvim_input_mouse`). Bare pointer gestures belong to the
surface (`click` picks a block/caret, `drag` rotates, `wheel` turns the canvas,
`double-click` frames the clicked sheet at 80% width top-aligned), and only
meta gestures with no Neovim equivalent use other modifiers (`ctrl`+click
activate sheet, `ctrl`/`alt`+wheel zoom, `alt`+drag move block).

## 1. The decision, and why the old rule is now wrong

`neovim-plan.md` §3 has one load-bearing sentence: the renderer "must therefore
**never** read Neovim's *visual* grid (`grid_line`) for position". That rule was
right for the plan's *method* -- reading `nvim_buf_get_lines` + `win_get_cursor`
-- and it is what disqualified Kakoune, whose only output *is* a visual grid.

But the rule was a proxy for the real requirement: **no wrapping**. gryce's model
is that a line runs on in longitude; a wrap would fold one logical line into
several rows and break the sphere mapping. The grid was assumed to wrap, so it
was ruled out.

A spike against Neovim 0.13 (`--embed --headless -u NONE`, `nvim_ui_attach` with
`ext_linegrid`) shows the assumption is false, and that the buf-lines method has
been costing us three things the grid carries for free:

- **Colour.** `grid_line` cells are `[char, hl_id, repeat]`. The hl id is the
  tree-sitter / syntax highlight for that cell. 28 of the defined attributes
  carried a real `foreground` in the spike; selection arrives as its own hl id
  (a distinct id across the selected cells). Today gryce reads no colour at all.
- **Selection.** Visible as an hl id split across the grid row -- no marks
  plumbing, no range reconstruction.
- **The command line.** `:echo 1` paints into the grid's bottom row. gryce still
  hand-rolls this in `excmd.js`.

And the thing that made the grid "wrong" is fixable: with `set nowrap` the grid
**does not wrap** (verified: a 300-char line stays on row 0), and a grid can be
made as wide as the longest line, so every cell of the buffer is painted.

## 2. What the spike established

Measured against Neovim 0.13.0, `--embed --headless -u NONE`, one client per
probe (`src/main/nvim.js`):

- **No wrap.** With `wrap=false`, a 300-char line painted on row 0 only. A 40-col
  grid clipped it at col 39; a 500-col grid painted all 300.
- **Cells carry a repeat count.** `["X", 0, 40]` is forty `X`s, not one. A
  naive decoder sees one cell per run -- get this wrong and every wide line
  looks one char long.
- **A cell with no hl id inherits the last one in the same event.** A highlighted
  run arrives as `[["c", 48], ["o"], ["m"]]` -- one id, then bare chars. Reading
  a missing id as 0 strips the colour from the middle of every run.
- **Event arities come from `nvim_get_api_info().ui_events`, not from a sample.**
  `grid_line(grid, row, col_start, data, wrap)` and `grid_scroll(grid, top, bot,
  left, right, rows, cols)`; `win_viewport`'s second half is `curline, curcol,
  line_count, scroll_delta` (no horizontal offset).
- **The grid is a scrolling *viewport*, not a logical view.** A 200-char line in
  a 50-col grid is clipped (row 0 stops at col 49, the tail is never painted);
  putting the cursor past the right edge scrolls the *window* horizontally and
  repaints row 0 from a later column (measured: with a 40-col grid and the
  cursor at col 70, row 0 began painting at source column 60-something).
  **This is the conflict** -- see §3.

  (Note: `win_viewport` does *not* report the horizontal offset. Its fields are
  `(grid, win, topline, botline, curline, curcol, line_count, scroll_delta)`,
  from `nvim_get_api_info().ui_events` -- `curcol` is the *cursor's* column, not
  a scroll offset, and it is easy to misread as one.)
- **Width is cheap.** A full paint at a 2000x80 grid was ~15 redraw messages,
  ~3.8k cells, ~11 KB; at 80x24, ~7 messages, ~968 cells. The cost is in the
  cells painted, not the grid size.
- **One channel, one UI.** A second `nvim_ui_attach` on the same channel is
  refused ("UI already attached to channel").
- **A single grid is the whole LAYOUT, not the buffer.** gryce's engine keeps a
  spare `vsplit` open so a `:q` closes a window instead of killing the process
  (`src/main/nvim/gryce.lua`). With one grid that spare paints a split into the
  screen -- a `|` divider and `@@@` fillers in the middle of the text. There is no
  way to point a single grid at just the active window, so "the grid is the
  buffer" is false in single-grid mode. **This reverses the plan's G1-G4-single /
  G5-multi split: multigrid is the start, not the end.**
- **`ext_multigrid` gives one grid per window**, and the active window's grid IS
  its buffer -- no split bleed. A spare split gets its own grid; `win_pos`
  (`[grid, win, row, col, w, h]`) says which is which, and `win_viewport`'s second
  field ties a grid to a window.
- **A grid can be sized independently of its window.** `nvim_ui_try_resize_grid`
  sizes one grid; measured, a 75-column grid inside a 38-column window still
  paints all 75 columns on row 0, with the cursor at column 70 and **no
  horizontal scroll**. This is the property the wide-line model needs (§3) and it
  is only available in multigrid.
- **In multigrid the message/cmdline is its own grid.** `msg_set_pos` targets a
  separate grid (grid 3 in the probe), so the window grid is pure data. gryce
  sizes it to at least one page (sheetLines = 80 rows) so Neovim paints its `~`
  filler rows below a short buffer, like a normal window; when `number` is on,
  the width grows by the line-number gutter so lines are not clipped.
- **`grid_resize` does not clear.** It changes dimensions and Neovim sends only
  the deltas -- after growing a 70-wide grid it repainted from column 39,
  assuming 0..38 survived. A decoder that clears on resize (ours did) loses that
  content, which showed up as a line silently shifting right.
- **Messages and the cmdline are on the message grid, not the window grid.**
  `msg_set_pos` names it; its content (`E492: ...`, `:echo` output, the `:`/`/`
  line) arrives as ordinary `grid_line` batches against that grid id, and
  `msg_clear` empties it. This is the only place a message appears, so a surface
  that reads only the window grid shows an editor that silently swallows errors.
  The message grid's cursor is the cmdline caret -- but it sits at (0,0) for a
  plain message, so a caret is drawn only in a `cmdline_*` mode.
- **Chrome is in the grid, and strippable.** A default attach paints the
  statusline and ruler into the bottom rows; `laststatus=0 noshowcmd noruler`
  removes them, leaving data rows plus one blank.
- **The command line is in the grid.** `:echo 1` appeared in the bottom row.
- **Colour is present under `-u NONE`.** Without `syntax on`, `nvim_get_hl`
  still resolved `Comment` (fg 10198692) and `Statement` (bold, fg 14738154),
  and 28 attributes carried a real `foreground`.

## 3. The one real conflict, and its resolution

The grid is a **viewport**: it shows a window onto the buffer and scrolls when
the cursor leaves it. gryce has no window -- a line runs on in longitude. If we
paint the grid as-is, a line longer than the grid is silently clipped and the
window scrolls under the cursor: exactly the wrap-like breakage the old rule was
dodging.

**Resolution: give each window its own grid, and size it to the buffer (at least
a page tall).** With `ext_multigrid`, `nvim_ui_try_resize_grid` sizes the active
window's grid to (`maxLineLen` + gutter columns by `max(lineCount, pageLines)`
rows) *independent of the window*, and `set nowrap`. Then:

- every cell of every line is painted (measured: a 300-char line fits a 300-col
  grid entirely);
- the window never scrolls, because the cursor is never outside the grid;
- grid `(row, col)` maps 1:1 onto gryce's existing `(line, col)` -> `(lon, lat)`
  in `text.js`, which is already the mapping the renderer consumes.

**The width must clear the end-of-line cursor, and the fit must un-scroll.** Two
things the rule above does not say, both found by typing:

- **Size the grid one column PAST the longest line.** In insert mode the cursor
  sits at the end of the line -- its column equals the line's *length* -- so it is
  one cell right of the last character. A grid exactly as wide as the line leaves
  that cursor outside the window, and Neovim scrolls sideways (`leftcol`) to show
  it. Because the grid is resized only *after* each keystroke, the key that grew
  the line was already handled against the narrower window: the scroll happened
  and the resize does not undo it (a resize changes size, not view state). Row 0
  is then painted from the line's SECOND character, and the left end of the
  sentence walks off the sheet as you type -- at 12 columns an 80-column sheet is
  mostly empty, so it bites the moment the line passes `MIN_COLS`. The extra
  column is blank (it paints no cells), so it costs nothing.
- **Reset `leftcol` on every fit.** The extra column keeps the *steady* state at
  `leftcol = 0`, but it does not clear a scroll that a keystroke already
  triggered before the resize landed. `fit` therefore calls
  `winrestview({'leftcol': 0})` after resizing: the window is un-scrolled before
  the grid is read, every time. Cheap (a view set, no redraw of its own) and the
  only place the grid is re-read.

Both are needed: with the `+1` alone the transient scroll survives, and with the
reset alone the window scrolls straight back on the next redraw. Pinned by
`test/gridsession.test.js` ("fit un-scrolls a window Neovim scrolled sideways").

The only cost is grid size, and §2 shows size is cheap (2000x80 is ~11 KB a
paint). A cap keeps a pathological line from asking for a 100k-wide grid:

- **Cap the grid at `MAX_COLS = 2000`** (and `MAX_ROWS` for very tall files).
  Beyond it, the tail is clipped -- a documented degradation, not a silent one:
  gryce can mark it (e.g. the `>` Neovim itself draws in a narrow `nowrap`
  window). Widening the grid past 2000 is a one-constant change if a real file
  ever needs it.

## 4. Architecture after the pivot

```
┌─ Electron main (main.js) ───────────────────────────────────┐
│ spawns nvim --embed --headless -u NONE                      │
│   + (grid mode) nvim_ui_attach(ext_linegrid, rgb)           │
│ owns GRYCE_ROOT; speaks msgpack-RPC on nvim's stdio         │
│ DECODES the redraw stream into a SET of grids (multigrid):  │
│   grid_line (repeats, hl inheritance), grid_clear,          │
│   grid_scroll (moves), grid_resize (keeps), hl_attr_define, │
│   grid_cursor_goto, win_pos (grid<->window), mode_*, flush  │
│ exposes over IPC (preload.cjs):                             │
│   nv:input(keys)    keystrokes -> nvim_input                │
│   nv:grid()         the current cells + cursor + mode       │
│   nv:resize(cols,rows)  nvim_ui_try_resize                  │
│   nv:name(path)     buffer name (:e / :w stay Neovim's)     │
└─────────────────────────────────────────────────────────────┘
        │ msgpack-RPC                    ▲ redraw events
        ▼                                │
┌─ nvim --embed  (the engine, with a UI attached) ────────────┐
│ owns text, cursor, registers, undo, highlights, the grid    │
└─────────────────────────────────────────────────────────────┘
        │ cells (chars + hl ids) + cursor + mode
        ▼
┌─ Renderer (gryce.js, sandboxed) ────────────────────────────┐
│ KEEPS  sphere, view, atlas, geometry, blocks, serialize     │
│ DROPS  the line-based sync path; excmd.js; keymap.js        │
│ DONE   glyph colour from the cell's hl id; selection from   │
│        the hl backgrounds                                   │
│ TODO   cmdline from the message grid; one window per block  │
└─────────────────────────────────────────────────────────────┘
```

One attach mode: **multigrid** (`ext_multigrid: true`). Each window is a grid;
the active window's grid is sized to its buffer independently of the window
(`nvim_ui_try_resize_grid`), which is what lets a wide line stay on one row.
`win_pos`/`win_viewport` tie a grid to a window, so the renderer picks the
active one. Later (G5), each block is its own window and `win_pos` also places
the block on the balloon (its own origin), so the renderer learns block geometry
from Neovim rather than carrying it.

## 5. Multi-block: this is what makes it correct

Today the bridge has **one** Neovim buffer and `focusActiveBlock()` *replaces its
text* whenever the active block changes:

```js
// Make Neovim's single buffer match the active block: replace its text, then
// push the caret.  ... Blocks that are not active are frozen -- their cached
// text is kept, not edited, until they become active again.
const r = await nv.open(b.text.split("\n"));
```

That is a data-loss bug in the making: a block's undo history, marks and
registers are destroyed every time you Tab away and back, because the buffer
that held them was overwritten. It is also the reason `neovim-plan.md` §4's
"fork A" (one buffer per block) kept coming up.

**Multigrid makes it cheap**: each block gets its own buffer, and switching is
`nvim_set_current_buf` -- focus, not a rewrite -- so undo, marks and registers
survive. The plan's fork A is the right model. (The plan first said "one window
per block"; measured, one *buffer* per block is enough -- see G5 below.)

One consequence: a buffer id is only meaningful within one engine process. A
restart reuses the small integer ids, so a stale id could name the WRONG buffer.
So every sync carries an engine generation, and the renderer drops every block's
handle when it changes.

A second, subtler one G5 exposed: a queued sync must be applied to the block it
was READ for, not to whichever block is active when it lands. With one shared
buffer the two were always the same. With one buffer per block they differ for a
moment whenever a switch is queued behind an in-flight keystroke -- bk() is the
new block, Neovim is still on the old one, and the old one's sync is on its way
back. Writing that sync to bk() moves text between blocks (measured: type, then
`C-b c` quickly, and the typed text appeared in the new, empty block). So the
renderer tracks the block whose buffer is current, and every switch goes through
one helper that updates it.

## 6. Milestones

1. **G1 -- decode the grid. DONE.** `src/main/grid.js`: a pure decoder for the
   deltaed `redraw` stream -- repeats, hl inheritance, scroll-that-moves, and (in
   multigrid) a SET of grids routed per window. `test/grid.test.js`.
2. **G2 -- attach and size. DONE.** `src/main/gridsession.js`: attach the UI
   (`ext_linegrid`, `ext_multigrid`, `rgb`), strip chrome, and size the active
   window's grid to the buffer with `nvim_ui_try_resize_grid`. A no-op resize is
   skipped, so fitting on every keystroke is cheap. `test/gridsession.test.js`.
3. **G3 -- render from the grid. DONE (active block).** Per-vertex colour
   (`geometry.STRIDE = 8`, a `aTint` attribute, `uColor * vTint` in the shader),
   `gridBuffer`/`gridBackgrounds`, and `src/renderer/gridcolour.js` mapping an hl
   id to an rgba. The active block draws from the grid when available; inactive
   blocks stay on the text path. `test/geometry.test.js`, `test/gridcolour.test.js`.
4. **G4 -- cmdline and messages from the grid. DONE.** `msg_set_pos` names the
   message grid; `msg_clear` empties it; its content arrives as ordinary
   `grid_line`/`grid_cursor_goto` batches. `src/renderer/messageline.js` turns its
   cells into coloured runs plus a caret, and `drawCmdline` shows them. This
   closes a real gap: gryce previously showed **no Neovim messages at all**
   (`E492: ...`, `:s` reports, `:echo`), because they never appear on the window
   grid. `excmd.js` still runs gryce's own `C-b :` line (retiring it is G6).
5. **G5 -- one buffer per block. DONE (the window part dropped).** The plan said
   "one window per block". Measured, that is more than the bug needs: the undo
   loss is caused by blocks SHARING a buffer, and one *buffer* per block fixes it
   with no window per block at all. Switching a block is `nvim_set_current_buf`
   (the window shows whatever buffer is current); a block's undo, marks and
   registers stay its own. Verified in the app: type in block A, make block B
   (`C-b c`), type there, come back to A, `u` -- A's edit is undone and B is
   untouched. Under the shared buffer the same `u` found nothing of A's.
   `win_pos` -> block origin is not needed either: gryce still owns each block's
   origin on the balloon (it is not Neovim's layout), so Neovim only ever has to
   show the ACTIVE block. Buttons per block would buy nothing Gryce does not
   already do with `buffers.js`.
6. **G6 -- retire the dead half. DONE, and smaller than planned.** The plan
   listed three deletions: `keymap.js`, `excmd.js`, the line-based sync. Measured
   against the code that actually shipped, only the first is dead:

   - **`keymap.js` is gone.** No module imported it -- it was superseded when
     every key started going to Neovim -- so it and `test/keymap.test.js` are
     deleted. (Its name lingers only in prose: `docs/keymap-proposal.md`.)
   - **`excmd.js` stays, on purpose.** The plan assumed `:` would be wholly
     Neovim's. It is not: bare `:` in normal mode is Neovim's (and its `:e`/`:w`
     work), but gryce's own `C-b :` line is still gryce's, and it is the one path
     whose writes go through `servePath.js` (see the confinement gap below). The
     app tests and two user journeys drive it. Deleting it would remove gryce's
     file guard and a working feature to satisfy a plan that outran the design.
   - **the line-based sync stays, as the MODEL.** G3 made the grid the render
     source, but the bridge (`nvim_buf_get_lines`, `nvim_win_get_cursor`) is
     still how gryce reads text and caret -- the grid carries rendering, the
     buffer carries truth. G5 depends on it (one buffer per block is a BRIDGE
     concern, not a grid one), and a test asserts the two views agree. The grid
     is not a replacement for the model; they are layers.

   So G6 is a one-module deletion, README refresh, and this record. Calling it
   "retire the dead half" overstated what was dead once the design settled.

   **A confinement gap this exposes.** `excmd.js`'s `:w`/`:e` go through
   `servePath.js`, which refuses a path outside `GRYCE_ROOT`. Neovim's own `:w`
   does not: measured, `:w /tmp/x` writes the file, because a plain `:` is already
   forwarded to the engine and the engine is unconfined (its cwd is `GRYCE_ROOT`
   only as a convenience -- `main.js` says as much). So retiring `excmd.js` makes
   Neovim the only writer, and `servePath.js` stops guarding writes. That is fine
   if the confinement milestone lands bwrap (as `neovim-plan.md` plans); until
   then, `:w` can leave the root. Not new to this branch -- `master` already
   forwards `:` -- but retiring `excmd.js` is when it becomes the whole story.

**Order changed by measurement.** The plan first put multigrid last (G5). The
single-grid split bleed (§2) makes single-grid mode unusable *now*, so multigrid
is in G1-G3 from the start. The later milestones are unchanged; they just no
longer include "switch to multigrid".

## 7. Risks

- **The decoder is the new correctness surface.** The redraw stream is deltaed:
  `grid_line` is sparse (by row, start col, run), `grid_scroll` moves rows and
  must be applied rather than cleared, `grid_clear` empties. A decode bug is a
  wrong screen, not an error. Mitigation: pure decoder + captured fixtures per
  event type, and a diff against `nvim_buf_get_lines` in tests (the two must
  agree on text).
- **Grid width cap.** A line past 2000 cols is clipped. Documented, changeable,
  and the rare case; a 100k-col grid is not worth the per-frame cost for a file
  nobody would read at that width.
- **Vertical scroll.** With `MAX_ROWS`, a file taller than the grid scrolls the
  window (`win_viewport.topline`). The balloon can hold more lines than a
  screen, so this needs the same treatment as width: grow the grid, or accept a
  scroll on very tall buffers. Sized in G2, revisited if a real file needs it.
- **Per-frame IPC.** Sending the whole grid on every keystroke is more bytes
  than the old sync. Mitigation: send deltas (the `flush` event is the boundary),
  or the changed rows only; measured full paints are small, so start simple and
  optimise if a profile says so.

## 8. Out of scope

- Reimplementing any Neovim behaviour in gryce (unchanged from `neovim-plan.md`).
- Painting Neovim's *TUI*; we attach as a UI, but we still read state and draw
  our own glyphs on the balloon -- the grid is cells, not a terminal image.
- Multi-cursor (still needs a plugin) and a helix keymap (still excluded).
