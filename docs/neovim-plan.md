# Plan: drive gryce's editing with stock Neovim

Status: proposal. Target: replace gryce's hand-rolled modal editor (helix-ish
keymap, caret, word motions, undo, clipboard, `:` commands) with an embedded
**stock Neovim** as the editing engine, keeping gryce's own renderer -- the text
box painted on the balloon -- exactly as it is.

The goal is behaviour, not just keymap: **stock Neovim keybinds and stock Neovim
semantics.** `h/j/k/l`, `i/a/o`, `w/b/e`, `d`/`c`/`y`, registers, `u`/`ctrl+r`,
visual mode, `.`, macros, `/` search, `:` ex commands, tree-sitter highlighting
-- all of it, as Neovim ships it, with no gryce reimplementation and no helix
translation layer. gryce stops being *an* editor and becomes a **surface** that a
real Neovim edits.

---

## 1. Why this is the right shape

gryce already made the decision that makes this cheap: the renderer is a plain
WebGL2 canvas and the app logic sits in pure modules, while everything a
sandboxed page cannot do goes through one IPC seam. The `:` commands already
prove the pattern -- the renderer has no filesystem, so `main.js` owns the disk
and `preload.cjs` exposes exactly `read`/`write`. Neovim slots into the same
shape: the renderer has no editor, so `main.js` owns a Neovim process and the
preload exposes exactly the calls the surface needs.

A Neovim process is also the *only* one of the candidates that ships an API built
for "embed me as a kernel" rather than "paint my screen": msgpack-RPC over stdio
(`nvim --embed`), with typed, versioned, introspectable calls
(`nvim_get_api_info`) for text, cursor, mode, registers, marks, extmarks,
highlight, and change notifications. That is the opposite of scraping a TUI.

We measured the alternative in a spike (Appendix A). Kakoune's `-ui json` is a
*screen* protocol -- it hands you cells to paint and expects you to drive it as a
frontend, its buffer readback is a `%sh` hack, and its wrapping fights gryce's
no-wrap long-line model. Neovim hands over exact structured state. For a surface
that owns its own model, Neovim is not just nicer, it is the right layer.

## 2. Architecture

```
┌─ Electron main  (main.js) ──────────────────────────────────┐
│ spawns one long-lived: nvim --embed --headless -u NONE       │
│ speaks msgpack-RPC on nvim's stdio; owns GRYCE_ROOT          │
│ exposes over IPC (preload.cjs) -- nothing else crosses:      │
│     nv:input(keys)   keystrokes -> nvim_input                │
│     nv:sync(id)      read back lines, cursor, mode           │
│     nv:open(id,src)  attach a block to a buffer              │
│     nv:redraw(id)    push changes (buf_attach events)        │
└──────────────────────────────────────────────────────────────┘
        │ msgpack-RPC              ▲ change events              
        ▼                          │                            
┌─ nvim --embed   (the editing engine) ───────────────────────┐
│ owns the buffer text, cursor, registers, undo tree           │
│ tree-sitter highlighting, :ex commands, stock keys           │
│ no plugins; behaviour is whatever Neovim ships               │
└──────────────────────────────────────────────────────────────┘
        │ state, read on change                                 
        ▼                                                       
┌─ Renderer  (gryce.js, sandboxed) ───────────────────────────┐
│ KEEPS  sphere, view, atlas, geometry, serialize, blocks      │
│ DROPS  keymap.js, motion/operator logic, excmd.js            │
│ NEW    per-glyph colour, cursor -> selection range           │
└──────────────────────────────────────────────────────────────┘
```

The renderer keeps everything that makes gryce gryce: the sphere and `view.js`,
`atlas.js`, `geometry.js`, `sphere.js`, `polarClip.js`, `serialize.js`, the block
set (`buffers.js`). It loses the editor: `keymap.js` and the caret/motion/operator
half of `text.js` stop being the source of truth. Its job becomes

1. forward keystrokes to Neovim,
2. read back buffer + cursor + selection + mode,
3. draw the buffer's text and cursor as glyphs on the balloon, tinted by
   Neovim's highlight.

## 3. The mapping (balloon ↔ Neovim)

This is the heart of it: Neovim thinks in `(line, col)` over a rectangular grid;
gryce paints `(longitude, latitude)` on a sphere with **no wrapping** -- a long
line runs on in longitude.

| gryce concept | Neovim concept | rule |
| --- | --- | --- |
| buffer text | `nvim_buf_get_lines(0,0,-1)` | exact bytes, logical lines -- never the wrapped screen |
| block origin | (renderer only) | unchanged: `text.js` maps `(line,col)` to `(lon,lat)` |
| caret `(line,col)` | `nvim_win_get_cursor` / a selection | same grid, so 1:1 onto `caretLonLat` |
| selection | visual marks `<`/`>` or extmarks | a set of ranges, not one caret (see §4) |
| glyph colour | tree-sitter capture at `(line,col)` | maps to `(lon,lat)` for the same cell |
| mode (normal/insert/visual/cmd) | `nvim_get_mode` | drives gryce's status/HUD and cursor style |
| `:` command line | Neovim's own `:` + cmdline events | gryce shows the prompt it is streamed |
| block file path | the buffer's file | `:e`/`:w` become Neovim buffer name + `:w` |

**No wrapping is the crux.** gryce's design says a line runs on in longitude; the
field (80 cols) is only where the *camera* settles, not a wrap width. Neovim's
API returns logical lines, so `line`/`col` are the buffer's own -- exactly what
`text.js` already consumes.

> **Superseded in part by `docs/grid-mode.md`.** This section first said the
> renderer must never read the visual grid (`grid_line`) for position, only for
> colour. The grid-mode work changed that, safely: with `ext_multigrid` a grid is
> sized to the whole buffer with `nowrap` (`nvim_ui_try_resize_grid`), so
> `(row,col)` in the grid IS `(line,col)` in the buffer -- a long line stays on one
> row. So the surface now draws the active block from the grid, colour and all,
> while the bridge (`nvim_buf_get_lines` + `win_get_cursor`) stays the MODEL that
> text, caret and G5's per-block buffers read. The two are asserted to agree. The
> warning still holds for single-grid mode, which is why gryce does not use it.

## 4. One buffer or many; one cursor or many

Two forks, decided up front.

**Buffers.** gryce has *blocks* (several text boxes on the balloon); Neovim has
*buffers* (several files in one editor). Two options:

- **A -- one Neovim buffer per block.** Each block is a Neovim buffer; the block's
  `(lon,lat)` origin stays a renderer concept. Blocks behave like gryce today;
  each has its own Neovim buffer, so `:e` on one does not disturb another.
  Cost: cursor/mode are per-buffer, so we track which buffer is active.
- **B -- one buffer, many blocks as views.** More Neovim-shaped, but forces one
  file across several screen positions, which is not what blocks are for.

Recommend **A**: it preserves gryce's model with the least contortion. The active
block's buffer index is the one whose state we render bright.

**Cursors.** gryce has one caret; Neovim (stock, no plugins) has one cursor plus a
*visual selection*. Map:
- cursor → the caret,
- visual range (`'<`..`'>`, or the modern extmark) → a highlighted span on the
  balloon,
- `gv`, `o`, etc. → just another sync.

So the renderer's caret becomes `{ pos, anchor? }`. This is a small change to
`serialize.js` (persist the range) and the cursor draw, not a rewrite.
(Multi-cursor is a plugin -- `vim-visual-multi` -- and is explicitly out of scope
for "stock Neovim".)

## 5. Highlighting: colour inside the glyphs

gryce today draws every glyph in one colour per block (`uColor`), via a white
atlas cell and a tint. To colour individual glyphs we need one change to the
render pipeline:

- add a **per-instance colour attribute** (a `vec4` or a packed index) to the
  glyph vertex layout (`geometry.js` / the VAO in `gryce.js`), and multiply
  `uColor` by it in `gryce.frag`. The atlas stays a white mask; colour rides in
  the instance data.

The colour itself comes from Neovim. Two channels, in order of preference:

1. **tree-sitter captures** -- for the active buffer, iterate captures with the
   bundled parser (`vim.treesitter.query.parse` + `iter_captures`, as verified in
   the spike: `c` yields `id 0:4-0:8`, `num 1:9-1:11`, `cmt 1:13-1:21`), map each
   capture name to a highlight group, resolve the group to an RGB via
   `nvim_get_hl`. Ask for this per visible buffer, only when the buffer or view
   changes. This is the modern path and matches Neovim's own colours.
2. **legacy `syntax` + `synID`** -- if a language has no parser (only `c`, `lua`,
   `query`, `vim`, `markdown`, `vimdoc` ship bundled; others need
   `nvim-treesitter`), fall back to `synID(row,col,1)` + `synIDattr` + `nvim_get_hl`,
   which the spike confirmed works (`pythonStatement`, `pythonFunction`).

A capture resolves to `(row, col..col)`; the renderer applies it to the glyph at
that grid slot, which is the same slot `text.js` places at `(lon,lat)`. Caching:
keep a per-buffer `Map<row, [ {col0,col1,rgb} ]>`, invalidate on
`nvim_buf_attach` change events.

Note the dependency: extra parsers are `nvim-treesitter`'s job. Ship with the
tree-sitter `c`/`lua`/etc. that come with Neovim, and document that more languages
need the plugin (or a `--config` that installs parsers). Legacy `syntax` covers
the rest with regex groups.

## 6. The keyboard, the camera, and the split of keys

Every keystroke that is **editing** goes to Neovim. Keys that are gryce
**camera/UI** stay in gryce. The rule:

- **Editing keys → Neovim**: all printable keys, `Enter`, `Esc`, `Backspace`,
  `Tab`, arrows, `Home/End/PageUp/Down`, and every `ctrl` chord Neovim wants.
  They are forwarded as `nvim_input` (which takes raw key notation, so `<C-r>`,
  `<Esc>` survive). gryce's `keymap.js`, and the `insertKey`/`normalKey`
  translation, are retired.
- **gryce chords → gryce**: the camera and document layer, chosen so they do not
  collide. Today these are `ctrl+arrows`, `ctrl+wheel`, `ctrl +/-`, `ctrl+shift+r`,
  `` ` ``, `ctrl+s`/`ctrl+o` (document save/open in gryce's JSON format -- this is
  *not* Neovim's `:w`, see §7), `ctrl+shift+p`/`[`/`]` (polar cap), click,
  ctrl+click, double click, Tab-to-cycle-blocks.
  `ctrl +/-` and `ctrl+arrows` are, note, ordinary Neovim chords; they will be
  **intercepted at the Electron main/preload boundary** before reaching
  `nvim_input`, and the interception documented, so the collision is explicit
  rather than a surprise.

So the boundary is: **gryce owns the surface's own gestures; Neovim owns
everything that edits text.** This is the whole point -- no reimplementation.

## 7. Files: `:e` / `:w` and gryce's document format

There are two file layers, and they must stay distinct:

- **Neovim's files** -- a block's text is a real file Neovim reads and writes.
  `:e hello.c` / `:w` are Neovim's own commands now; the surface just names the
  buffer. `main.js` hands Neovim a working directory inside `GRYCE_ROOT` and the
  same `servePath.js` guard decides what paths are allowed, so the confinement
  gryce already has is preserved -- Neovim is simply the thing doing the IO.
- **gryce's document** -- the save/load of *the whole scene* (every block, its
  origin, which is active) as JSON (`serialize.js`). This stays gryce's,
  on `ctrl+s`/`ctrl+o`. It is not a file of text and Neovim should not see it;
  Neovim never learns about `(lon,lat)` or blocks.
- **`excmd.js`** retires. `:` commands are Neovim's now (its own `:` line,
  `:w`, `:q`, `:e`, `:%s`, `:g`, etc.). gryce shows the cmdline Neovim streams
  (`ext_cmdline`) rather than parsing one of its own.

## 8. Change flow (per keystroke, per frame)

```
keydown ──► main ──► nvim_input("...")   (gryce camera keys never leave gryce)
   |
   v
nvim edits the buffer; buf_attach fires "lines" / "detached"
   |
   v
debounce, then read back from nvim:
     nvim_buf_get_lines    the block's text, exact logical lines
     nvim_win_get_cursor   the caret (line, col)
     nvim_get_mode         normal / insert / visual / command
     selection marks       the range; captures give glyph colours
   |
   v
IPC push ──► update the block text ──► rebuild glyphs (existing dirty/carryKey)
             colour from the capture cache
             settle the view (the camera rules from section 6)
```

Reading state on a **change notification** (`nvim_buf_attach`), not a poll, keeps
it live and cheap. Debounce coalesces a burst of typing into one readback.

## 9. Changes to gryce, file by file

| file | change |
| --- | --- |
| `keymap.js` | **retired.** |
| `excmd.js` | **retired** (Neovim's `:`). |
| `text.js` | keep the pure `(line,col)↔(lon,lat)` mapping, `insert/del`, word motions *for layout*; the *editing* ops move to Neovim. `moveCaret`/`wordForward` etc. become unused by input but may stay for layout tests. |
| `buffers.js` | a block gains a **neovim buffer id**; `text`/`caret` become a *cache* of Neovim's state. |
| `serialize.js` | persist blocks + origins as today (there is one font size, so no per-block ratio); no longer needs to persist caret semantics beyond restoring, plus a selection range. |
| `geometry.js` / `gryce.js` VAO | add the **per-glyph colour** attribute. |
| `gryce.frag` | multiply by the instance colour. |
| `gryce.js` | replace the keymap block with a Neovim bridge: forward keys, subscribe to changes, render Neovim's text/cursor/colour; keep sphere/view/click/Tab. |
| `main.js` | **spawn `nvim --embed`**, own the msgpack-RPC (**add a msgpack dependency** -- the spike used one; this is the one new runtime dep), forward IPC, enforce `GRYCE_ROOT` for Neovim's cwd. |
| `preload.cjs` | expose the Neovim calls next to `read`/`write`. |
| `files.js` | stays for the **gryce document** and any host read/write; the block's *file* IO moves to Neovim. |
| `README.md` | controls table becomes "stock Neovim, plus gryce's camera gestures". |
| `test/` | keymap/excmd unit tests retire; add bridge tests (a fake nvim peer over a pipe) and headless tests driving real Neovim. |

## 10. Risks and mitigations

- **msgpack dependency.** Neovim's protocol is msgpack; we add one small library
  in the *main* process (never the renderer). Acceptable, and unavoidable for any
  Neovim embedding.
- **Colour channel cost.** Extracting captures per frame is wasteful; do it on
  buffer/scroll change only, cache by buffer, invalidate on change events. Cache
  `hl_group → rgb` separately (groups change rarely).
- **Parser availability.** Only some languages ship a tree-sitter parser; other
  languages fall back to legacy `syntax`/`synID` (verified working). Document the
  gap; `nvim-treesitter` is the fix if a user wants more.
- **Key collisions** between gryce gestures and Neovim chords (`ctrl +/-`,
  `ctrl+arrows`). Intercept explicitly at the boundary, document the list.
- **Startup/lifetime.** One long-lived `nvim --embed` for the app, not per
  keystroke; reap it on quit; restart on crash and re-read blocks from their
  files (blocks with unsaved text should warn).
- **Determinism in tests.** `-u NONE` (or a pinned small config) keeps Neovim's
  behaviour reproducible so the headless tests are stable.
- **Two sources of truth during the transition.** The `text`/`caret` on a block
  must become a *read-only cache* of Neovim, or they will drift. Make one of them
  authoritative (Neovim) and derive the other.

## 11. Milestones

1. **Bridge, no UI change.** `main.js` spawns `nvim --embed`; preload exposes
   `input`/`sync`; gryce forwards keys and renders Neovim's `get_lines` +
   `win_get_cursor` as today's glyphs, one colour. Text edits through stock
   Neovim; camera/click/Tab still gryce's. *Proves the mapping.*
2. **Modes and selection.** `nvim_get_mode` drives the HUD and cursor style;
   visual range renders as a highlighted span; `serialize` persists it.
3. **Colour.** Per-glyph colour attribute + tree-sitter capture extraction (legacy
   `synID` fallback). Text lights up like Neovim.
4. **Files and `:`.** Block file IO through Neovim; `ext_cmdline` surfaces the
   `:` line; `excmd.js` retired.
5. **Multi-block.** One Neovim buffer per block (fork A); Tab/click switch which
   buffer is rendered bright.
6. **Polish.** Registers/`u`/`ctrl+r`/`.`/`/`search all already work through
   Neovim; wire any that need a surface affordance; clipboard via Neovim's
   registers; retire dead modules and tests; rewrite the README controls table.

## 12. What is explicitly out of scope

- Multi-cursor editing (needs `vim-visual-multi`, not stock).
- Reimplementing any Neovim behaviour in gryce. If Neovim does it, Neovim does it.
- A helix keymap or any translation layer. Stock Neovim keys, full stop.
- Running Neovim's own TUI. We never paint its screen; we only read state (and,
  for colour, its highlights).

---

## Appendix A -- the spike that justifies the choice

Both editors were driven headless against the same file.

**Neovim 0.13 (`nvim --embed`, msgpack-RPC):**

- `nvim_buf_get_lines(0,0,-1)` → the exact logical lines, no wrapping.
- `nvim_win_get_cursor(0)` → `[line,col]`; `nvim_get_mode()` → `{'mode': …}`.
- `nvim_buf_attach(0,false,{})` → **push** change notifications (no polling).
- tree-sitter is bundled for `c/lua/query/vim/markdown/vimdoc`; capture iteration
  returns exact `row:col` ranges per capture; legacy `synID`/`synIDattr` +
  `nvim_get_hl` resolve a group to RGB when there is no parser.
- UI attach (`nvim_ui_attach`) streams `grid_line` cells carrying an hl id, with
  `hl_attr_define` mapping id→attrs -- available if we ever want the screen path.

**Kakoune 2026.05 (`kak -ui json`):**

- Sends the *visible grid* (`draw` rows of `{face,contents}`), cursor, and a
  `draw_status` mode line; accepts `keys`.
- Exact text/selections come only from an in-editor `%sh` dump
  (`$kak_selection_desc`, `$kak_buffile`) -- a hack, not an API.
- It **wraps**: the grid is visual, so a long line becomes several rows unless you
  lie about the size (`resize [200,4000]`). That breaks gryce's no-wrap model.
- Its protocol is internal and unversioned (the changelog reworked
  `draw_status`), so it is a pin-and-audit dependency.

Conclusion: Neovim gives structured state and the embed-as-kernel shape gryce
already has; Kakoune gives a screen and a wrapping grid. Use Neovim.
