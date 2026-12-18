# Design: sheets, gutters, and what ctrl+click does

Status: BUILT (see the change set in §6). Three changes to the pointer and the
prefix helper, plus the sheet/gutter model they imply. This revision records the
decisions taken where the doc previously asked for them.

Terminology first, because the words are easy to mix up and this document leans
on all of them.

## 1. Terminology (as the code uses it today)

The surface has a small, deliberately distinct vocabulary. The one trap: **a
"pane" is a sheet** -- there is no pane object in gryce.

- **surface** -- the continuous curved sheet of `surface.js`: a very large
  virtual screen that bends by `curv`. Coordinates are `(u, v)` (also called
  `(lon, lat)`): `u` is arc across, `v` is height. Unbounded, no pole, no seam.
- **sheet** -- one page of the **lattice**: a fixed `W x P` cell block
  (`sheet.js`). Today `W = 80` columns (`text.FIELD_COLUMNS`) and `P = 75` lines
  (A4 portrait, `PAGE_ASPECT = 297/210`, `lineRatio = 1.5`). Sheets tile at
  exactly that pitch, edge to edge, on the continuous surface.
- **slot** -- a sheet position in the lattice that holds no text: drawn as a
  faint outline ("where you could create a sheet").
- **paper** -- a sheet a block has typed into: drawn with a fill and a firmer
  border, so the page you are writing on reads as a physical sheet.
- **block** -- the unit of text (`buffers.js`): a string, a caret, and an
  `origin` in `(u, v)`, plus the Neovim buffer it owns.
- **lattice** -- the tiling of sheets: `sheetIndex`, `sheetOrigin`,
  `sheetsInView`, all pure functions of pitch `W x P`.
- **grid** -- **not** the lattice. It is Neovim's visual grid (`grid-mode.md`),
  the cell stream the embedded editor draws with. Unrelated to sheets.
- **gutter** -- not modelled yet, and the subject of §4. On paper it is the
  margin between a sheet's edge and where its ink may start.

The two zoom constants, since the doc below refers to them:

- **comfort zoom** (`view.COMFORT_ZOOM`) -- a whole sheet's **width** (`W`
  columns) spans the short side of the frame.
- **sheet zoom** (`view.sheetZoom`) -- a whole sheet (`W` **and** `P`) fits
  inside the frame, borders and all.

## 2. What is true today (the baseline the changes sit on)

**Text has an arbitrary origin.** A block is anchored wherever it was created:
`ctrl+click` calls `buffers.addBlock(bufs, ll)` with `ll` the raw world point
under the pointer (`screenToLonLat`), so a block can begin at any `(u, v)` -- the
middle of a sheet, across a boundary, anywhere.

**`ctrl+click` = new block.** In `pointerup`, a non-drag `ctrl`/`meta` click
drops a new, empty block at the click point and focuses it. A plain click instead
picks the nearest block and places its caret (`buffers.nearest` + `select`).

**The prefix helper fades on a timer.** Arming the prefix (`C-b`) calls
`showCheat(false)`: the panel appears, then hides itself after **1800 ms** unless
`C-b ?` made it sticky, in which case the next key dismisses it.

**A sheet edge does not interrupt text.** A line longer than `W` runs on into the
sheet to the right; a block taller than `P` runs on into the sheet below. There
is **no gutter**: sheets butt edge to edge, so the run is seamless.

## 3. The three changes

### 3a. The prefix helper stays up until you type

Today it disappears after 1800 ms, which is too short to read a map you just
summoned. New rule: arming the prefix shows the panel and it **stays** until the
next key, whatever that key is -- the same dismissal `C-b ?` already has, now the
only dismissal. No timer.

Implementation: drop the `setTimeout` fade in `showCheat`; the existing
top-of-keydown dismissal (`if (cheatSticky) hideCheat()`) becomes the single
path. The panel is a hint, not a mode: it never takes the keyboard, and the key
that lowers it is also the key that acts.

### 3b. `ctrl+click` activates the enclosing sheet, caret to its (0,0)

Today `ctrl+click` *creates* a block. Instead it becomes a **focus gesture**,
like clicking a window in a tiling window manager:

1. Project the click to a world point, then take its **sheet**: `sheetIndex(lon,
   lat)` gives the lattice index `(i, j)`.
2. If the sheet is not the active one, **activate** it (see §4 for what that
   means for the block that owns it, and for an empty sheet).
3. Put the caret at the sheet's **(0,0)** -- the top-left cell -- rather than the
   cell that happens to be under the pointer.

So `ctrl+click` no longer means "make a block here"; it means "make this sheet
current, cursor at its home". Creating a block moves to `C-b c` (already "new
block", `keymap-proposal.md` §2) and the empty-sheet case in §4.

### 3c. All text starts at (0,0) of the top-left sheet

The origin of the *text* becomes the origin of the *lattice*: cell `(0,0)` of the
**home sheet** `(0,0)`, the top-left page. Not "wherever the click was". Every
block's coordinates are then lattice-relative, and a block's own top-left always
sits on a sheet corner.

This is what gives extension sheets different gutters, in §4.

## 4. The gutter model (the part that needs a decision)

A **gutter** is where a sheet's ink is allowed to begin, as an inset from the
sheet's frame. The proposal follows from 3c: the gutter belongs to the **text's
anchor**, not to every sheet independently. Text begins once, at the home sheet's
corner; extension sheets receive text that is already running, so they must not
re-apply a starting gutter.

Sheet index `(i, j)`: `i` grows right, `j` grows down. `(0,0)` is home.

```
          i=0            i=1            i=2
       +------------+ +------------+ +------------+
  j=0  | HOME (0,0) | | right (1,0)| | right (2,0)|
       |  text ->   | |  <- runs   | |  <- runs   |
       |  starts    | |     on     | |     on     |
       +------------+ +------------+ +------------+
  j=1  | down (0,1) | | both (1,1) | | both (2,1) |
       |  lines     | |  runs on   | |  runs on   |
       |  flow v    | |  both ways | |  both ways |
       +------------+ +------------+ +------------+
  j=2  | (0,2)      | | (1,2)      | | (2,2)      |
       |            | |            | |            |
       +------------+ +------------+ +------------+

  text enters home at its (0,0) corner, flows right across i
  and down across j; every edge the text CROSSES is flush.
```

Proposed gutter inset `(top, left)` per sheet, with the flowing edge flush:

```
  sheet            top  left   why
  ---------------  ---  ----   ------------------------------------------------
  home  (0,0)        0     0   text is anchored at this corner -- zero by
                               definition ("starts at the 0,0 position")
  right (i,0)        0     0   a line runs in at the left edge; rows must line
                               up with home, so no top offset either
  down  (0,j)        0     0   lines run in at the top edge; columns must line
                               up with home, so no left offset either
  both  (i,j)        0     0   continuation on both axes
```

That table is deliberately all-zero for the *interior*: if text is anchored to
the home corner, continuity forces the flowing edges to have no inset. The
"different gutter properties" the request names are then the **outer** edges --
the ones facing away from home and off the text. Two coherent readings; pick one:

- **Reading A -- gutter is the anchor's, applied once.** The home sheet sets a
  margin `(gT, gL)`; every sheet *shares* it through the anchor. Extension sheets
  inherit the same margin, so the text block keeps one continuous left margin
  across all sheets to the right, and one top margin down the column. Gutter is a
  property of the text, not the sheet.
- **Reading B -- outer-only gutter, per sheet.** Ink starts at the home corner
  with no inset, and only the sheet's *outer* edges (right of the last column,
  bottom of the last row) carry a margin, so a finished run of sheets has a
  symmetric border of white. Interior edges stay flush for continuity.

They differ only in what the margin is *of*. A is simpler (one pair of numbers on
the block); B makes a *set* of sheets look like one bordered page.

**Decision taken: Reading A with `gT = 0, gL = 0`.** The gutter is a property
of the text anchor (`sheet.GUTTER`), applied once; the home sheet takes it, and a
sheet the text enters from the left or top is forced flush on that edge
(`sheet.sheetGutter`). At the default inset the gutter is zero -- exactly the
edge-to-edge tiling of before, now *stated* rather than implicit. Raising
`GUTTER` gives the text a leading margin without opening a gap mid-line; the
per-sheet inset is a pure function and is unit-tested for all four region cases.

## 5. Consequences to settle before building

- **Activating an empty sheet (3b).** Built as **(b)**: a `ctrl+click` on a slot
  creates a block anchored at that sheet's `(0,0)` -- one gesture for "start
  writing here", with the lattice `(0,0)` as the anchor. (`C-b c` does the same
  for the sheet under the view centre.)
- **Activating an extension sheet (3b).** Built as proposed: the sheet's owner is
  found (`buffers.blockForSheet`), and the caret goes to where the text enters
  that sheet (`buffers.caretAtSheet`) -- home sheet -> cell (0,0); extension
  sheet -> the entry cell, not the sheet's literal corner.
- **Multiple blocks per sheet.** Left as-is for now: a sheet's owner is the block
  *anchored* there, else the block whose text spills into it. Two blocks *can*
  still share a sheet, but the first in block order owns it on a `ctrl+click`
  (`buffers.blockForSheet`), so focus resolves predictably. Making the sheet the
  hard unit of layout is a larger change, not taken here.
- **Migration.** Not done: load still restores whatever origin a file carries, so
  an old document with a mid-sheet origin still opens where it was. Only *new*
  blocks are anchored to a sheet corner. Snapping on load is a follow-up if the
  old placements prove confusing.
- **Moving a block, and the sheets it lands on (built).** `alt`+drag moves the
  block under the pointer; on release its origin SNAPS to the `(0,0)` corner of
  the sheet the pointer was over, so a moved block is back on the lattice and its
  home sheet is that cell (`buffers.moveBlockToSheet`). The grab takes the block
  the pointer is actually on -- the active one wins where two overlap, since it is
  drawn on top -- and a drag on empty space does nothing rather than teleporting an
  unrelated block. The move re-anchors only: text, caret (an index, not a place),
  file path and Neovim buffer all survive, so undo history is kept.
- **Two blocks on one sheet: the active sheet renders on top (built).** Nothing
  stops a moved block from landing on a sheet another block already occupies
  (§5, multiple blocks per sheet). The renderer already paints back-to-front, so
  the active block is drawn LAST -- its paper and then its text over every other
  block -- and the one you are editing is the one you can read. `buffers.blockAt`
  matches that order, so a later grab takes the block on top.

## 6. Summary of the change set

| area | today | proposed |
|------|-------|----------|
| prefix helper | faded after 1800 ms | stays until the next key (built) |
| `ctrl+click` | new block at the click point | focus the enclosing sheet, caret to its (0,0) (built) |
| new block | `ctrl+click` | `C-b c`, or `ctrl+click` on an empty slot (built) |
| text origin | any `(u, v)` on the surface | a sheet corner, cell `(0,0)` of the home sheet (built) |
| gutter | not modelled; sheets butt edge to edge | a margin of the text anchor (Reading A), default 0 (built, `sheet.GUTTER`) |
