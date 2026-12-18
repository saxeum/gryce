# gryce

A text editor painted on a curved sheet.

gryce embeds a real **Neovim** as the editing engine and paints the text on a
WebGL2 surface: a large virtual sheet that bends gently horizontally (`curv`,
0 flat to 1 a unit cylinder) and extends forever vertically. Text lives at
`(u, v)` = `(lon, lat)` on that surface. The view is a camera at `(lon0, lat0)`
with a camera zoom; the far side past the limb is discarded in the fragment
shader.

Over the continuous surface lies a **sheet lattice**: A4 pages 100 columns wide
by 94 lines tall (`sheet.js`). Empty slots show a faint outline; a sheet with a
block becomes paper. Text wraps at 100 columns, never spilling into a sheet to
the right. There is one font size for the whole surface (0.5°/glyph,
`text.FONT`); **camera zoom is the only text-size control**.

![gryce](preview.png)

## Run

gryce is an Electron app:

```
npm install     # once: fetches Electron
npm start       # or: make gryce
```

The renderer is a plain WebGL2 canvas (`src/renderer/index.html` + `gryce.js`),
with no Electron API in it. Electron adds two things a sandboxed page cannot do:

- **the editing engine and its file IO.** One long-lived `nvim --embed
  --headless -u NONE` owns buffers, modes, undo, registers, search, `:` and
  files. `:e hello.c` and `:w` are Neovim's own commands, resolved against
  Neovim's cwd (`GRYCE_ROOT`, the launch cwd by default). Neovim's own file IO
  is **confined to `GRYCE_ROOT`** by bubblewrap: the engine runs in a mount
  namespace where only the root is writable and nothing outside it exists, so
  `:e ../../etc/passwd` and `:r /etc/passwd` fail at the kernel (E484) rather
  than through a gryce-side filter. If `bwrap` is missing (or the platform is
  not Linux) gryce runs with the engine unconfined and logs that it did.
  There is no parallel gryce file API.
- **serving the app.** Shaders are fetched by relative URL and a `file://` page
  cannot fetch its neighbours under Chromium's rules, so an `app://` scheme
  serves `src/renderer/` from disk. No Node in the renderer, no remote content,
  one local directory.

### Why Electron and not a native GL shell

The GPU work is a handful of `drawArrays` per frame and already waits on vsync,
so a JS↔GPU boundary costs nothing measurable. WebGL2 in Electron *is* OpenGL
ES 3.0 (Chromium/ANGLE underneath). A native shell would buy microseconds at
the price of a window, input loop, clipboard, file dialogs, DPI, and — the real
cost — a font rasteriser, since `atlas.js` uses the Canvas2D text API for
shaping and sizing. That trade is not worth it here.

## Controls

Every **editing key is Neovim's own**: `h/j/k/l`, `i/a/o`, `w/b/e`,
`d`/`c`/`y`, registers, `u`/`Ctrl-r`, visual mode, `.`, macros, `/` search and
`:` ex commands behave as Neovim ships them. gryce keeps the **surface**: the
curved sheet, the camera, the sheets/blocks, and the grid presentation.

gryce's own commands live behind a tmux-style **prefix**, `Ctrl-b`: arm it, then
the next key is a gryce command. Neovim sees neither the prefix nor the command
key. Pressing `Ctrl-b` twice sends a literal `Ctrl-b` to Neovim.

### The prefix (`Ctrl-b`, then:)

| key | action |
| --- | --- |
| `n` / `p` | next / previous block, settled on its sheet |
| `c` | new block at the view centre if its sheet is empty; otherwise focus that sheet's block |
| `d` | delete / take back the active block |
| `s` / `o` | save / open the gryce document (JSON) |
| `+` / `-` | zoom the camera in / out (the only text-size control) |
| `=` | comfort zoom: the whole sheet fits the frame |
| `g` | toggle the graticule |
| `v` | toggle the sheet grid (page lattice) |
| `,` / `.` | sheet curvature flatter / rounder |
| `ctrl+b` | send a literal `Ctrl-b` to Neovim |
| `?` / `h` | the cheat sheet (stays up until the next key) |
| `t` | leave Terminal-JOB mode for a `:terminal` |
| `q` | quit |

Direct (unprefixed) chords:

- `Ctrl-c` / `Ctrl-x` / `Ctrl-v` are Neovim's own (`<C-c>` interrupt, `<C-x>`
  decrement, `<C-v>` blockwise-visual); gryce does not intercept them. Copy and
  cut are Neovim's registers (`y`/`d`, or `"+y` for the OS clipboard); **paste is
  a browser event**: the DOM `paste` reaches Neovim's `nvim_paste`, so multiline
  text, CRLF and the current mode are Neovim's business.
- `Alt`+arrow keys move focus to the adjacent sheet (the keyboard twin of
  `Ctrl`+click), creating a block if the sheet is empty.
- `Ctrl`+wheel (or `Ctrl-b +` / `-`) zooms the camera; wheel over a pointer
  keeps the sheet point under the cursor fixed.
- `Alt`+wheel scrolls only the active sheet vertically while the camera and
  other sheets stay fixed.

### The pointer

The rule mirrors the keyboard: **bare pointer is gryce's surface; `Shift` gates
the pointer to Neovim**. Only meta gestures with no Neovim equivalent use other
modifiers.

| gesture | owner | behaviour |
| --- | --- | --- |
| click | gryce | pick the nearest block, place the caret, re-aim |
| drag | gryce | rotate the sheet (camera) |
| wheel | gryce | scroll the canvas: turn the sheet north/south |
| double-click | gryce | frame the clicked sheet: ~80% width, top-aligned |
| `Ctrl`+double-click | gryce | frame the clicked sheet + nearest active sheet left/right (or a blank neighbour), two sheets wide, top-aligned; noop on a black cell |
| `Ctrl`+click | gryce | activate the sheet, caret at its (0,0) (new sheet if empty) |
| `Alt`+drag | gryce | move the block under the pointer; snap to a sheet on release |
| `Ctrl`+wheel | gryce | zoom the camera about the pointer |
| `Alt`+wheel | gryce | scroll the active sheet vertically (camera fixed) |
| **`Shift`+click** | **Neovim** | focus the block under the pointer, set Neovim's cursor |
| **`Shift`+drag** | **Neovim** | visual selection |
| **`Shift`+double-click** | **Neovim** | select the word |
| **`Shift`+wheel** | **Neovim** | scroll the buffer |

### Sheets, blocks, camera, font

There can be more than one block on the sheet. Each block owns a Neovim buffer,
so switching blocks is `nvim_set_current_buf` — focus, not a rewrite; undo,
marks and registers survive. Blocks are anchored to sheet corners. `Ctrl-b c`
or `Ctrl`+click on an empty sheet starts one; `Alt`+drag re-anchors a block to
the sheet under the pointer on release. `Ctrl-b n` / `Ctrl-b p` cycle blocks and
`Ctrl-b d` takes back an empty one.

The **active block is drawn from Neovim's grid** (`ext_multigrid`): cells with
Neovim's own colours, selection, number gutter, `~` filler rows, `-- INSERT --`
messages and the command line. Inactive blocks are drawn dimmed from their
text, because Neovim only shows the active buffer.

Text wraps at the sheet width (100 columns), like Neovim's default `wrap`;
text never extends a sheet to the right. The camera settles on the middle of
the active block's field (column 50) and holds longitude there as you type;
latitude follows the insertion line so tall blocks scroll. A manual camera move
(drag, wheel, camera arrows) releases the automatic follow, but the caret is
kept in view when the edge is reached. An explicit re-frame (a click, `Ctrl-b =`,
double-click, block switch) takes the camera back.

The zoom steps (`Ctrl`+wheel, `Ctrl-b +`/`-`) are damped once zoomed in past the
comfort zoom (`view.zoomDamp`). `Ctrl-b =` (and double-click) frame a whole
sheet at the zoom where it fits the frame (`view.sheetZoom`); a new sheet or the
startup view frames at ~80% of the viewport width with its top edge at the top
(`view.pageZoom`), and `Ctrl`+double-click frames two sheets across the full
width (`view.spreadZoom`). `Ctrl-b ,` / `.` step the horizontal curvature of the
surface.

### Files

`:e hello.c` and `:w` are **Neovim's own commands**: the block's text is a real
file, and the buffer's name is the block's path (a bare `:w` writes back to the
file you `:e`'d). While you type a file name, candidates are listed above the
command line — the wildmenu a terminal Neovim would paint. Paths resolve against
Neovim's cwd (`GRYCE_ROOT`); Neovim's own IO is confined to that root by
bubblewrap, as noted under Run.

The **gryce document** (every block's text, caret, origin and which is active,
as JSON) is separate and stays gryce's: `Ctrl-b s` downloads it, `Ctrl-b o`
opens one back. The format is in `serialize.js` and load is forgiving.

### A terminal

`:terminal` opens a shell in a Neovim terminal buffer. Because gryce hosts the
engine, `:q` closes a window while the engine stays alive: the next `:e`/`:w`
keeps working (`src/main/nvim/gryce.lua` keeps a spare window, and the main
process restarts the engine if it genuinely exits). `Ctrl-b t` leaves
Terminal-JOB mode.

## The input log

"The session felt stuck" is the bug gryce is worst at explaining: `gryceState`
shows the *result* of an input, never the input itself, so a swallowed key or a
click that hit the wrong block leaves no trace. gryce records every key, pointer
press/move/release, double-click and wheel event it receives, plus how each was
routed — armed the prefix, ran a command, went to Neovim as `<C-w>`, selected a
block, rotated the camera — to **one file per session**:

- `$GRYCE_LOG_DIR/gryce-input-<session-id>.log`, or
- `$TMPDIR/gryce-logs/gryce-input-<session-id>.log` by default.

The app publishes the path in `gryceState.session`. A transcript looks like:

```
# gryce input log  session=08322dc1-...  started=2026-12-17T03:06:54.705Z
13:06:54.751 note  app ready (log: /tmp/gryce-logs/gryce-input-08322dc1-....log)
13:06:54.755 note  nvim started
13:06:54.939 note  renderer ready
13:06:56.088 key   b                 C-       route=prefix-armed
13:06:56.089 key   +                          route=prefix:zoomIn
13:06:56.156 key   b                 C-       route=prefix-armed
13:06:56.157 key   d                          route=prefix:deleteBlock
13:06:56.084 mouse down     ( 300, 300) btn=0 mods=C- route=drag
13:06:56.085 mouse up       ( 300, 300) btn=0 mods=C- route=click:sheet
13:06:56.401 key   ArrowLeft ArrowLeft         route=nvim nvim="<C-Left>"
```

The record is taken **before** any branch decides what to do with the event, and
the route is filled in as the event is handled. It is kept in memory (bounded,
oldest dropped) and flushed in small batches to the main process, which owns the
disk — the renderer is sandboxed. `renderer/inputlog.js` is pure (the caller
injects the clock), and `main/logsink.js` serialises every append through one
promise chain so the file is ordered.

Two details the transcript depends on:

- **A key is escaped onto one line.** Enter arrives in `e.key` as a raw newline;
  the key column names it (`Enter`, `Tab`, `CR`) and shows other control
  characters as `\xNN`.
- **The tail is drained on quit.** `before-quit` asks the renderer for its
  un-written tail (`gryceInputDrain`), writes it, and only then lets the app go;
  SIGTERM/SIGINT are routed to a graceful quit for the same reason.

## Layout

The code sits under `src/`, split the way Electron splits a process:

```
src/
  main/       main.js        Electron shell: window, app:// scheme, IPC, Neovim lifecycle
              bridge.js      Neovim RPC wrapper: text/caret/mode/buffer per block/mouse
              gridsession.js attach the Neovim UI (ext_multigrid), fit/read grid + messages
              grid.js        pure grid decoder for Neovim redraw events
              logsink.js     append the per-session input log to disk
              restart.js     pure Neovim restart backoff policy
              servePath.js   resolve an app:// path against the renderer dir, or refuse it. Pure.
              nvim/gryce.lua engine config (spare window so :q keeps the engine alive)
  preload/    preload.cjs    the renderer's only doors to Neovim, grid and input log
  renderer/   index.html     the page and DOM chrome (cmdline, completion, HUD, cheat sheet)
              gryce.js       glue: WebGL2, keyboard, pointer, grid draw, camera
              gryce.vert / gryce.frag
              surface.js     curved-sheet projection. Pure; the shader mirrors it.
              sheet.js       page lattice: sheet index/origin/corners, occupied sheets. Pure.
              text.js        text, wrapping, caret index and glyph positions. Pure.
              buffers.js     set of text blocks: active, nearest, sheet anchors. Pure.
              view.js        camera state and controls. Pure.
              geometry.js    model -> vertex buffers (glyph quads, lattice, graticule). Pure.
              atlas.js       glyph atlas; cell uv layout is pure, upload touches GL.
              gridcolour.js  Neovim hl id -> rgba. Pure.
              messageline.js message grid (cmdline/messages/:echo) -> coloured runs. Pure.
              serialize.js   save/load format: block set <-> plain object. Pure.
              commands.js    prefix chord and command table. Pure.
              nvimkeys.js    DOM key -> Neovim key notation. Pure.
              inputlog.js    per-session input record. Pure.
```

The route a keystroke takes: the page (renderer) → `gryce.js` → Neovim over the
bridge (`preload.cjs` → `main.js` → `bridge.js`), then state back to `gryce.js`
→ WebGL2. Neovim owns editing and file IO; gryce keeps only the surface.

The grid presentation travels on its own UI channel: `main/gridsession.js`
attaches Neovim as a UI (`ext_linegrid`, `ext_multigrid`, `rgb`), receives
`redraw` events decoded by `main/grid.js`, and sizes the active window's grid to
the sheet.

## Tests

```
npm test              # unit tests of the pure modules and the real-nvim bridge; no Electron
npm run test:electron # integration suite against the real app (real files, real Neovim)
npm run test:all
```

The unit tests need only Node (and `nvim` for the bridge suite, skipped cleanly
if absent). `nvim-lib` (the msgpack-RPC client) is pinned to commit `059ff66` as
an immutable HTTPS tarball and owns its own protocol/lifecycle tests;
`test/nvim.test.js` keeps only the bridge behaviour gryce layers on top of it. The integration suite drives the real Electron app over the
DevTools protocol using only Node built-ins (no puppeteer/playwright), via
`test/electron/cdp.mjs`. `test/electron/runner.mjs` launches the app with
`GRYCE_ROOT` pointed at a scratch temp dir, so tests read and write real files
through Neovim and never touch the repo. `test/electron/journey.test.mjs` times
end-to-end tasks and prints a step table.

The app publishes `globalThis.gryceState` on input and exposes deterministic
test seams (`gryceReset`, `gryceRenderOnce`, `gryceSettle`,
`gryceFlushPendingCtrl`, `gryceResync`, `gryceFlushLog`) so the suite does not
depend on rAF timing or fixed sleeps. The click-geometry tests read the live
`devicePixelRatio`, and pixel tests sample the real composited screenshot. Copy
and paste are driven through the same `navigator.clipboard` calls the app makes,
with a controllable stand-in behind them, so tests never touch the OS clipboard.

## Licence

Proprietary, all rights reserved. Copyright (c) 2026 George Treacy; see
[LICENSE](LICENSE).
