# Plan: drive gryce's surface from Neovim's grid

Status: proposed, and ready to start. Supersedes the "never read the visual
grid" rule in `neovim-plan.md` §3, which this plan reverses. Keeps everything
else in that plan: stock Neovim as the engine, gryce as the surface.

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
  refused ("UI already attached to channel"). Several grids need either
  `ext_multigrid` (see below) or one channel per UI.
- **`ext_multigrid` gives one grid per window.** With it on, a 3-way split
  produced grids 2/4/5, each sized by `win_pos` (`[grid, win, row, col, w, h]`)
  and painted independently -- the natural home for gryce's blocks (§5).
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

**Resolution: make the grid the logical buffer.** Size the grid to the buffer
(`maxLineLen` columns by `lineCount` rows) and `set nowrap`. Then:

- every cell of every line is painted (measured: a 300-char line fits a 300-col
  grid entirely);
- the window never scrolls, because the cursor is never outside the grid;
- grid `(row, col)` maps 1:1 onto gryce's existing `(line, col)` -> `(lon, lat)`
  in `text.js`, which is already the mapping the renderer consumes.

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
│ DECODES the redraw stream into a live grid:                 │
│   grid_line (with repeats), grid_clear, grid_scroll,        │
│   hl_attr_define, grid_cursor_goto, mode_info_set,          │
│   win_viewport, flush                                       │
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
│ NEW    glyph colour from the cell's hl id; selection from   │
│        the hl split; cmdline from the grid's bottom row     │
└─────────────────────────────────────────────────────────────┘
```

Two attach modes, one code path in the renderer:

- **single grid** (G1-G4): one `nvim_ui_attach`, sized to the active buffer.
- **multigrid** (G5): `ext_multigrid: true`; each window is a grid, each grid is
  a block. `win_pos` places the block on the balloon (its own origin), so the
  renderer learns block geometry from Neovim rather than carrying it.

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

**Multigrid resolves it**: one window per block, each window a stable grid over
its own buffer. Switching blocks stops being "rewrite the buffer" and becomes
"which window is focused", so undo, marks and registers survive. The plan's
fork A is the right model; multigrid is how it is spelled in grid mode.

## 6. Milestones

1. **G1 -- decode the grid.** Attach with `ext_linegrid:true, rgb:true`; decode
   `redraw` into a live grid (repeats, scroll applied not cleared, hl attrs,
   cursor, mode). Unit-test the decoder against captured payloads. No renderer
   change yet.
2. **G2 -- grid sizing.** `nvim_ui_try_resize(maxCols, maxRows)` on buffer
   change (debounced), `wrap=false`, chrome off. Cap at `MAX_COLS`.
3. **G3 -- render from the grid.** The renderer draws glyphs + per-cell colour
   from the grid; caret from `grid_cursor_goto`; selection from the hl split.
   Retire the `get_lines` geometry path.
4. **G4 -- cmdline from the grid.** Show the bottom row's `:` / `/` line;
   retire `excmd.js`.
5. **G5 -- multigrid, one window per block.** `ext_multigrid:true`; `win_pos` ->
   block origin; focus = window; blocks stop sharing a buffer.
6. **G6 -- retire the dead half.** Delete `keymap.js`, `excmd.js`, the
   line-based sync, and their tests; update the README controls table; update
   `neovim-plan.md` §3 to point here.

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
