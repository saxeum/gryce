# gryce

A text box painted on a balloon.

Text is written in (longitude, latitude) on a sphere. The view is orthographic
down the axis through the point you are looking at, so the visible surface is
the front hemisphere and the silhouette is a circle; the far hemisphere is
discarded in the fragment shader, so nothing wraps around or shows through. A
faint graticule every 15 degrees makes the curl of the surface legible.

![gryce](preview.png)

## Run

gryce is an Electron app:

```
npm install     # once: fetches electron
npm start       # or: make gryce
```

The renderer is a plain WebGL2 canvas: `src/renderer/index.html` + `gryce.js`, nothing
Electron-specific in it, so the app logic stays in plain, testable modules.
What Electron adds is the two things a sandboxed page cannot do, both in
`main.js`:

- **the filesystem.** The `:` commands (`:e hello.c`, `:w hello.c`) name real
  files. The renderer has no Node (on purpose), so it asks over IPC and the main
  process does the read and write, confined to a root directory (`GRYCE_ROOT`,
  the launch cwd by default; a path that escapes it is refused, by
  `servePath.js`). The bridge is `preload.cjs` -- exactly two calls, read and
  write, nothing else crosses.
- **serving the app.** The shaders are fetched by relative URL, and a `file://`
  page cannot fetch its neighbours under Chromium's rules, so an `app://` scheme
  serves the app directory from disk. Ordinary protocol work: no Node in the
  renderer, no remote content, one local directory.

### Why Electron and not a native GL shell

The GPU work is one or two `drawArrays` per frame (a text block, plus the
graticule) -- nowhere near where a JS↔GPU-process boundary costs anything, and
it runs at vsync under WebGL either way. WebGL2 in Electron *is* OpenGL ES 3.0:
the same Chromium path, ANGLE translating underneath. A native shell would buy
microseconds on a frame already waiting on vsync, at the price of a window,
input loop, clipboard, file dialogs, DPI, and -- the real cost -- a font
rasteriser, since `atlas.js` leans on the Canvas2D text API for shaping and
sizing. That trade is not worth it for this renderer; if it ever is, the GPU
calls are the easy part to move.

## Controls

The editor is a **real, stock Neovim** (embedded, `--embed --headless`): every
editing key is Neovim's own, so `h/j/k/l`, `i/a/o`, `w/b/e`, `d`/`c`/`y`,
registers, `u`/`ctrl+r`, visual mode, `.`, macros, `/` search and `:` ex commands
all behave exactly as Neovim ships them. gryce keeps only the **surface**: the
sphere, the camera, the blocks, the font.

gryce's own commands live behind a tmux-style **prefix**, `ctrl+b`: arm it, then
the next key is a gryce command. Neovim never sees the prefix or the key after
it. (See `docs/keymap-proposal.md`.)

### The prefix (`ctrl+b`, then:)

| key | action |
| --- | --- |
| `n` / `p` | next / previous block |
| `c` | new block at the view centre |
| `d` | delete (take back) the active block |
| `s` / `o` | save / open the gryce document (JSON) |
| `+` / `-` | grow / shrink the font (compensating the camera, see below) |
| `=` | comfort zoom: the block's field across the frame |
| `g` | toggle the graticule |
| `[` / `]` | polar cap smaller / larger |
| `t` | leave terminal job mode (a terminal you opened with `:terminal`) |
| `:` | gryce's small command line (block list, etc.) |
| `?` / `h` | the cheat-sheet |
| `ctrl+b` | send a literal `ctrl+b` to Neovim |
| `q` | quit |

### The pointer

The rule mirrors the keyboard: **bare pointer is the surface, `shift` hands the
pointer to Neovim.**

| gesture | owner | behaviour |
| --- | --- | --- |
| drag | gryce | rotate the balloon |
| wheel | gryce | turn the balloon north/south |
| `ctrl`+wheel | gryce | zoom the camera |
| `alt`+wheel | gryce | font step (the wheel twin of `ctrl+b +` / `-`) |
| click | gryce | pick the nearest block, place the caret, re-aim |
| `ctrl`+click | gryce | new block where you clicked |
| double-click | gryce | pick the block, set the caret, comfort-zoom it |
| **`shift`+drag** | **Neovim** | visual selection |
| **`shift`+click** | **Neovim** | set Neovim's cursor |
| **`shift`+double-click** | **Neovim** | select the word |
| **`shift`+wheel** | **Neovim** | scroll the buffer |

### Files

`:e hello.c` and `:w` are **Neovim's own commands** now: the block's text is a
real file, and the buffer's name is the block's path (a bare `:w` writes back to
the file you `:e`'d). While you type a file name, the candidates are listed above
the command line -- the wildmenu a terminal Neovim would paint, which the embed
would otherwise lose. A path resolves inside `GRYCE_ROOT`; one that escapes it is
refused.

The **gryce document** (every block, its origin, ratio and which is active, as
JSON) is separate and stays gryce's, on `ctrl+b s` / `ctrl+b o`.

### A terminal

`:terminal` opens a shell in a window you can drive like any Neovim terminal.
Because gryce *hosts* the editor, quitting a window (`:q`) never kills the
engine: the next `:e`/`:w` keeps working. `ctrl+b t` leaves terminal job mode.

Both size steps get finer once you are zoomed in past the standard reading zoom
(`view.stepDamp`): above it a wheel notch or a `ctrl +/-` press moves the picture
by a smaller fraction, where a full step would be a jump across the screen. Below
it the step is what it always was.

A document saves as JSON: every block's text, caret, font scale and anchor,
plus which block is active. `ctrl+s` downloads it, `ctrl+o` opens one back;
the format is in `serialize.js` and load is forgiving, so a hand-edited file
still opens.

Two sizes are independent. `ratio` is the glyph's angular size -- font size
relative to the balloon radius, in radians per advance -- and `camZoom` is how
large the balloon is drawn. Camera zoom leaves `ratio` alone, so the text keeps
its proportions on the surface as you zoom; only ctrl +/- changes the ratio, and
it changes it for the active block only: each block carries its own font scale.
The hud reports `ratio` in degrees per glyph, and latitude and longitude as
degrees, minutes and seconds.

The standard scale is 0.5 deg/glyph (`GLYPH_DEG`): a block is a small label on
the planet, and you grow it with ctrl + if you want it large. The app opens at
that scale, and the camera opens zoomed to match (`START_ZOOM`), so the startup
text is the same apparent size it would be at any other ratio, not tiny. A
ctrl+click block starts at the same standard scale, so a fresh block and a fresh
session look alike.

That unit is the block's *field* -- an assumed 80 columns (`FIELD_COLUMNS`) --
and it is what the comfort zoom holds: `comfortZoom(ratio)` is the zoom at which
one field spans the short side of the frame, `1/(FIELD_COLUMNS*ratio*
BASE_FRACTION)`, clamped to the camera range. The `min(w,h)` in the balloon
radius cancels, so the zoom depends only on the block's font scale. `START_ZOOM`
is the comfort zoom of the standard scale; double click and Tab settle on the
comfort zoom of whatever block they land on, so a whole buffer is on screen at a
size you can read, whichever block you get to.

The ratio floor is deliberately low (0.029 deg/glyph): on-screen size is
`ratio * radiusPx`, and `radiusPx` grows with `camZoom`, so a ratio too small to
read at zoom 1 is legible once you zoom in. What the floor really caps is how
many glyphs fit round the balloon -- about 12,500 -- and the physical limit is
smearing, when the on-screen advance falls below a pixel; the floor sits well
above it, still drawing a few px per glyph at max zoom.

There is no word wrapping by design: a line runs on in longitude. The camera is
pinned to the block rather than to the caret: it settles on the middle of the
block's field -- an assumed 80 columns, so column 40 -- and holds there as you
type, so the text does not drag sideways under a pinned caret. Latitude still
follows the line you are on, so a tall block scrolls. Any manual rotation (drag,
ctrl+arrows, wheel) releases the follow, so the camera never fights your hand;
the next edit resumes it.

There can be more than one text block on the balloon. ctrl+click drops a new
one anchored wherever you clicked, at the standard scale; a plain click edits the
block nearest the point, with the caret placed there; a double click puts the
caret where you clicked and settles the view on the block's field at the comfort
zoom. The block being edited is bright and carries the caret; the rest are
dimmed. Tab cycles them -- landing on each block at its own comfort zoom, since
the blocks carry separate font scales -- and Escape (in normal mode) takes back
an empty block you just made.

`ctrl+shift+p` shows the clipboard wound around the north pole, scaled down:
each line of the yanked text becomes a parallel of latitude, and the cap shrinks
toward the pole so a long clipboard stays a small patch. It is laid out in
`polarClip.js` and drawn through the same glyph path as text, so it is hidden
round the back of the balloon like everything else. `ctrl+shift+[` / `]` change
its scale.

## The input log

"The session felt stuck" is the bug gryce is worst at explaining: `gryceState`
shows the *result* of an input, never the input itself, so a swallowed key or a
click that hit the wrong block leaves no trace. gryce therefore records every
key, pointer press/move/release, double-click and wheel event it receives, plus
how each one was routed -- armed the prefix, ran a command, went to Neovim as
`<C-w>`, selected a block, rotated the balloon -- and writes them to **one file
per session**.

Where the file lands:

- `$GRYCE_LOG_DIR/gryce-input-<session-id>.log`, or
- `$TMPDIR/gryce-logs/gryce-input-<session-id>.log` by default.

The app publishes its session id and that path in `gryceState.session`, so a
report can name the exact file. A transcript looks like this (times are local,
the header carries the session and the UTC start):

```
# gryce input log  session=08322dc1-...  started=2026-12-17T03:06:54.705Z
13:06:54.751 note  app ready (log: /tmp/gryce-logs/gryce-input-08322dc1-....log)
13:06:54.755 note  nvim started
13:06:54.939 note  renderer ready
13:06:56.088 key   b                 C-       route=prefix-armed
13:06:56.089 key   +                          route=prefix:fontGrow
13:06:56.156 key   b                 C-       route=prefix-armed
13:06:56.157 key   d                          route=prefix:deleteBlock
13:06:56.084 mouse down     ( 300, 300) btn=0 mods=C- route=drag
13:06:56.085 mouse up       ( 300, 300) btn=0 mods=C- route=click:new-block
13:06:56.401 key   ArrowLeft ArrowLeft         route=nvim nvim="<C-Left>"
```

The record is taken **before** any branch decides what to do with the event, so
nothing is missing, and the route is filled in as the event is handled. It is
kept in memory (bounded, oldest dropped) and flushed in small batches to the
main process, which owns the disk -- the renderer is sandboxed and cannot write a
file itself. `renderer/inputlog.js` is pure (the caller injects the clock), and
`main/logsink.js` serialises every append through one promise chain, so the file
is an ordered transcript even though IPC is not ordered.

Two details the transcript depends on:

- **A key is escaped onto one line.** Enter arrives in `e.key` as a raw newline;
  printed plainly it would split the record across two lines and every parser
  (human or test) would mis-count. So the key column names it (`Enter`, `Tab`,
  `CR`) and shows any other control character as `\xNN`.
- **The tail is drained on quit.** Flushes are batched on a short timer, so a
  session that quits right after a keystroke would lose exactly the input a
  report is about. `before-quit` asks the renderer for its un-written tail
  (`gryceInputDrain`), writes it, and only then lets the app go -- a SIGTERM is
  routed to a graceful quit for the same reason.

The file is a record of what the app *received*, which is not always what was
sent: a pointer event outside the window (a click at a negative coordinate, say)
is never delivered by the browser, so it is rightly absent.

## Layout

The code sits under `src/`, split the way Electron splits a process:

```
src/
  main/       main.js      the main process: window, file IPC, app:// scheme
              servePath.js resolve a ":" path against a base dir, or refuse it. Pure.
  preload/    preload.cjs  the renderer's only door to the filesystem: read/write
  renderer/   index.html   the page
              gryce.js     the glue: wires the modules to WebGL2, keyboard, pointer
              gryce.vert / gryce.frag
              atlas.js buffers.js excmd.js files.js geometry.js gridcolour.js
              messageline.js polarClip.js serialize.js sphere.js text.js
              view.js                                              (the pure core)
test/         the unit suite, and test/electron/ for the integration suite
```

The route a keystroke takes: the page (renderer) → `gryce.js` → a pure module
(`text`, `view`, …) → WebGL2. A `:` file command leaves the renderer only through
`preload.cjs`, into `main.js`, which does the `fs` work inside `GRYCE_ROOT`
(guarded by `servePath.js`).

| file | what it is |
| --- | --- |
| `renderer/sphere.js` | lon/lat <-> screen geometry. Pure. The shader mirrors `project`. |
| `renderer/text.js` | a block's string, its caret, word motions, and where each glyph lands. Pure. |
| `renderer/excmd.js` | gryce's own ":" line (C-b :): a line of text -> a parsed command. Pure. |
| `renderer/gridcolour.js` | a Neovim grid cell's hl id -> an rgba. Pure. |
| `renderer/messageline.js` | the message grid (cmdline/messages/:echo) -> coloured runs. Pure. |
| `renderer/serialize.js` | the save/load format: the block set <-> a plain object. Pure. |
| `renderer/polarClip.js` | the clipboard laid out around the north pole. Pure. |
| `renderer/buffers.js` | the set of text blocks: which is active, which is nearest. Pure. |
| `renderer/view.js` | the camera and every control, as pure state transitions. |
| `renderer/geometry.js` | model -> vertex buffers (glyph quads, graticule). Pure. |
| `renderer/atlas.js` | the glyph atlas; cell uv layout is pure, upload touches GL. |
| `renderer/files.js` | reading and writing a file by name, over the installed backend. |
| `renderer/gryce.js` | the glue: wires the modules to WebGL2, the keyboard, the pointer. |
| `renderer/inputlog.js` | the per-session keyboard/mouse record: event -> a log line. Pure. |
| `main/servePath.js` | resolve a ":" path against a base dir, or refuse it. Pure. |
| `main/logsink.js` | append the renderer's input log to one file per session. |
| `main/main.js` | the Electron main process: the window, the file IPC, the app:// scheme. |
| `preload/preload.cjs` | the renderer's only door to the filesystem: read and write, nothing more. |

## Tests

```
npm test              # unit tests of the pure modules; no Electron
npm run test:electron # the integration suite against the real app (real files)
npm run test:all
```

The unit tests need nothing but Node. The integration suite drives the real
Electron app over the DevTools protocol, using only Node built-ins (no
puppeteer/playwright), via `test/electron/cdp.mjs`. `test/electron/runner.mjs`
launches the app with `GRYCE_ROOT` pointed at a scratch temp dir and attaches to
it, so the file tests read and write real files on disk through the preload
bridge and never touch the repo.

The click-geometry tests read `devicePixelRatio` when projecting a point, so
they hold whether the window is 1x or HiDPI. The app publishes
`globalThis.gryceState` on every input, so the tests read the same numbers the
renderer used, and they sample the real composited pixels
(`Page.captureScreenshot`) to check what actually reaches the screen. Copy/paste
are driven through the same `navigator.clipboard` calls the app makes, with a
controllable stand-in behind them (`stubClipboard`), so the tests do not touch
the OS clipboard.

## Licence

Proprietary, all rights reserved. Copyright (c) 2026 George Treacy; see
[LICENSE](LICENSE).
