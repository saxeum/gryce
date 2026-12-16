# Spike #6 — two-way state sync with Neovim

**Question:** does the state round-trip hold in *both* directions with no drift?
The plan documented the read direction; a click into a block must write the caret
*back*, and the renderer needs change events *pushed in*. Neither was in the
plan's IPC surface.

**Answer: yes, with four seams the plan missed.** 29/29 checks pass against
Neovim 0.13.0 (`node test/spike/sync.mjs` — needs `@msgpack/msgpack`, a spike
devDependency, and a local `nvim`).

- `test/spike/bridge.mjs` — a minimal bridge over one `nvim --embed --headless`
  (RPC client + the byte↔code-unit conversion + the read/write/event paths)
- `test/spike/sync.mjs` — the probe

## The IPC surface to build (feeds Bridge #8)

```js
input(keys)                 // -> nvim_input; the real input path (see §1)
sync()   -> { text, caret, mode }   // Neovim → gryce, in gryce's own units
caret(line, col)            // gryce → Neovim via nvim_win_set_cursor (see §3)
open(path) / attach(buf)    // buffer lifetime; nvim_buf_attach for events
onChange(cb)                // event-in: relay nvim_buf_lines_event via preload.cjs
```

`sync()` returns a flat UTF-16 caret index (gryce's `text.js` unit) built from
Neovim's `(row, byte-col)`. `caret(line, col)` takes gryce's `(line, code-unit-col)`
and converts to bytes before `set_cursor`. Both conversions live in `bridge.mjs`.

## Findings

### 1. `nvim_feedkeys(…, "x")` is wrong for input — it forces insert-mode exit

The docs: with `'x'`, "when Vim ends in Insert mode it will behave as if `<Esc>`
is typed". So a test that feeds `"A!"` then reads back sees mode `n` and the caret
one column back. The bridge must use **`nvim_input`** (async; wait on the change
notification or `changedtick`) or `feedkeys` **without** `'x'`. This is the same
async/sync split spike #3 found for `nvim_input`.

### 2. `changedtick` is how the bridge detects its own writes

`nvim_buf_get_changedtick` advances on *every* change — typed or pushed via
`nvim_buf_set_lines`. A `caret()`-only call does **not** advance it (it is not an
edit), so the write direction never spuriously fires `onChange`.

### 3. Normal-mode `set_cursor` clamps at the last glyph; insert mode does not

`nvim_win_set_cursor(0, [1, <bytes>])` on `"héllo☃"`:

```
normal mode  col 9 -> clamped to 6   (the byte offset of ☃)
insert mode  col 9 -> stays 9
```

Mid-line the two modes agree (an insertion point *before* char 3 is column 3 in
both), so `caret()` needs no per-mode shift *except* at end-of-line, where placing
the caret after the final glyph requires the buffer to be in insert mode.
gryce lets the caret sit after the last character, so the bridge must account for
this — or the caret silently snaps left on the first click at the line's end.

### 4. Visual: `get_mode` gives the mode, but the range needs another call

- `nvim_get_mode` returns `v` / `V` / `<C-v>` — the *kind*, not the extent.
- `'<` and `'>` marks (`nvim_buf_get_mark`) are **only set when visual mode is
  left** — useless for painting the selection live.
- **Live extent:** `getpos('v')` (anchor) and `getpos('.')` (moving end) are both
  available *during* visual mode. Note `getpos()` columns are **1-based bytes**;
  `nvim_buf_get_mark` is **0-based**.

### 5. Byte ↔ code-unit is the mapping's only real work (and it round-trips)

Neovim speaks bytes; `src/renderer/text.js` indexes JS strings (UTF-16 code
units). `"héllo☃"` is 6 code units / 9 bytes. The conversion round-trips every
column and never splits a glyph (both asserted). This is the exact seam milestone
1 exists to prove — see Bridge #8.

### 6. No wrapping, confirmed

A 5000-char line stays one logical line; the cursor column is a logical byte
offset, never a wrapped-grid position. gryce's no-wrap crux holds.

## A note on the probe

This is throwaway spike code on a spike branch. The *checks* should survive: port
them as real main-process tests in the Bridge milestone (the repo already runs a
headless suite), and delete `test/spike/`. Reference implementation only.
