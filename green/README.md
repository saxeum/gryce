# green

A text box painted on a balloon.

Text is written in (longitude, latitude) on a sphere. The view is orthographic
down the axis through the point you are looking at, so the visible surface is
the front hemisphere and the silhouette is a circle; the far hemisphere is
discarded in the fragment shader, so nothing wraps around or shows through. A
faint graticule every 15 degrees makes the curl of the surface legible.

![green](preview.png)

## Run

green runs as an Electron app:

```
npm install     # once: fetches electron
make green      # or: npm start
```

The renderer is the same `green.html` + `green.js` you would open in a browser --
a WebGL2 canvas, nothing Electron-specific in it. What Electron adds is the two
things a sandboxed page cannot do, both in `main.js`:

- **the filesystem.** `:e hello.c` / `:w hello.c` name real files. The renderer
  has no Node (on purpose), so it asks over IPC and the main process does the
  read and write, confined to a root directory (`GREEN_ROOT`, the launch cwd by
  default; a path that escapes it is refused, by `servePath.js`). The bridge is
  `preload.cjs` -- exactly two calls, read and write, nothing else crosses.
- **serving the app.** The shaders are fetched by relative URL, and a `file://`
  page cannot fetch its neighbours under Chromium's rules, so an `app://` scheme
  serves `green/` from disk. Ordinary protocol work: no Node in the renderer, no
  remote content, one local directory.

A browser is still supported, for the parts that do not need the disk: `make
green-web` runs `server.mjs`, a static server plus a small `/_file` API so
`:e` / `:w` can reach a file by name too. With no such API (a bare `python3 -m
http.server`), reading a file by name still works over its own URL, and writing
falls back to a browser download. Opening `green.html` from disk (`file://`) is
blocked by the same-origin rules and always was.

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

The editing keys are **modal**, as helix's are. The canvas opens in *insert*
mode, so you type straight away; `Escape` drops to *normal* mode, where the
motions and operators live; `:` (from normal) opens *command* mode, the line
along the bottom where `:e hello.c` and `:w hello.c` read and write files by
name. `i` (and friends) return to insert.

### Insert mode

| input | action |
| --- | --- |
| type | insert at the caret |
| Enter | start a new line |
| arrows / Home / End | move the caret (up/down by line) |
| Escape | go to normal mode |
| ctrl + `s` / `o` | save / open a document |
| ctrl + `c` / `x` / `v` | copy / cut / paste |

### Normal mode (helix)

| input | action |
| --- | --- |
| `h` `j` `k` `l` | move left / down / up / right |
| `w` `b` `e` | next word / previous word / end of word |
| `0` `$` | line start / line end |
| `gg` `G` | start / end of the whole text |
| `i` `a` `I` `A` | insert before / after the caret, at line start / end |
| `o` `O` | open a line below / above and insert |
| `x` `X` | delete the character under / before the caret |
| `y` `p` | yank the block to the clipboard / paste at the caret |
| Escape | take back an empty block, or move to the previous one |

### Command mode (`:`)

In *normal* mode `:` opens a command line along the bottom, as vim and helix
have it. Type a command, `Enter` to run it, `Escape` to throw it away. Running a
command always returns you to normal mode, so a failed one reports and gets out
of the way.

| command | action |
| --- | --- |
| `:e <path>` | read the file at `<path>` into the active block |
| `:e! <path>` | the same, discarding unsaved changes |
| `:w` | write the active block to its own file |
| `:w <path>` | write it to `<path>` (and remember the name) |
| `:wq` / `:wq <path>` | write, then clear the block |
| `:q` | clear the block, refusing if it has unsaved text |
| `:q!` | the same, discarding it |

A path is the rest of the line verbatim, so it may contain spaces. A trailing
`!` means "do it anyway". There is no `:qall`/`:wqall` yet: green has blocks, not
named buffers, and `:q` clears the one you are on rather than removing it, so
there is always a block to type into. An empty block is never "unsaved": it is
disposable already (`Escape` takes it back), so `:e` and `:q` do not make you
bang `!` for it.

**Where the files are.** Under Electron these are plain files on disk, read and
written by the main process (`fs`) through the preload bridge; a path resolves
inside `GREEN_ROOT` and one that escapes it -- `..`, or absolute -- is refused.
`files.js` is the one face the app sees, over a backend it does not have to
know: the Electron bridge if it is present, else the browser fallbacks (the
`/_file` API, then a download). See **Run** above.

The block's own file name rides in the saved document (`serialize.js`), so a
block you `:e`'d and later reload opens still knows where `:w` should go.

### Both modes

| input | action |
| --- | --- |
| ctrl + arrows | rotate the balloon |
| drag | rotate the balloon |
| wheel | turn the balloon vertically -- scroll down pulls the south up, like scrolling a page (the opposite of a drag) |
| ctrl + wheel | camera zoom |
| ctrl + `+` / `-` | font scale of the active block |
| ctrl + shift + `p` | show the clipboard around the north pole |
| ctrl + shift + `[` / `]` | scale that polar cap |
| ctrl + `s` / `o` | save / open a document |
| click | edit the nearest text block, caret where you clicked |
| ctrl + click | start a new text block anchored there (standard scale) |
| double click | put the caret where you clicked, and settle the view on the block's field at its comfort zoom |
| Tab / shift+Tab | cycle text blocks, each at its own comfort zoom |
| ctrl + shift + `r` | reset the view (and every block's font scale) |
| `` ` `` | toggle the graticule |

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
zoom. The block
being edited is bright and carries
the caret; the rest are dimmed. Tab cycles them -- landing on each block at its
own comfort zoom, since the blocks carry separate font scales -- and Escape (in
normal mode) takes back an empty block you just made.

`ctrl+shift+p` shows the clipboard wound around the north pole, scaled down:
each line of the yanked text becomes a parallel of latitude, and the cap shrinks
toward the pole so a long clipboard stays a small patch. It is laid out in
`polarClip.js` and drawn through the same glyph path as text, so it is hidden
round the back of the balloon like everything else. `ctrl+shift+[` / `]` change
its scale.

## Layout

| file | what it is |
| --- | --- |
| `sphere.js` | lon/lat <-> screen geometry. Pure. The shader mirrors `project`. |
| `text.js` | a block's string, its caret, word motions, and where each glyph lands. Pure. |
| `keymap.js` | the modal keymap: mode + key -> action. Pure. |
| `excmd.js` | the ":" command line: a line of text -> a parsed command. Pure. |
| `files.js` | reading and writing a file by name, over Electron's fs or a browser fallback. |
| `serialize.js` | the save/load format: the block set <-> a plain object. Pure. |
| `polarClip.js` | the clipboard laid out around the north pole. Pure. |
| `buffers.js` | the set of text blocks: which is active, which is nearest. Pure. |
| `view.js` | the camera and every control, as pure state transitions. |
| `geometry.js` | model -> vertex buffers (glyph quads, graticule). Pure. |
| `atlas.js` | the glyph atlas; cell uv layout is pure, upload touches GL. |
| `green.js` | the glue: wires the modules to WebGL2, the keyboard, the pointer. |
| `main.js` | the Electron main process: the window, the file IPC, the app:// scheme. |
| `preload.cjs` | the renderer's only door to the filesystem: read and write, nothing more. |
| `server.mjs` | the browser fallback server: static files plus the `/_file` API. |
| `servePath.js` | resolve a ":" path against a base dir, or refuse it. Pure. |

## Tests

```
npm test              # unit tests of the pure modules; no browser
npm run test:headless # integration tests driving the app in headless chromium
npm run test:electron # the same suite against the real Electron app (real files)
npm run test:all
```

The unit tests need nothing but Node. The headless tests drive chromium over
the DevTools protocol, using only Node built-ins (no puppeteer/playwright), via
`test/headless/cdp.mjs`. There are two runners over the one suite,
`test/headless/app.test.mjs`, and only the launch differs:

- `test/headless/runner.mjs` starts `server.mjs` (so the `/_file` API is present),
  with the ":"-file directory rooted at a scratch temp dir.
- `test/electron/runner.mjs` launches the real Electron app (`main.js`) and
  attaches to it; its `GREEN_ROOT` is a scratch temp dir, so the file tests read
  and write real files on disk through the preload bridge and never touch the
  repo.

The click-geometry tests read `devicePixelRatio` when projecting a point, so they
hold whether the window is 1x or HiDPI. The app publishes `globalThis.greenState` on every input, so the
tests read the same numbers the renderer used, and they sample the real
composited pixels (`Page.captureScreenshot`) to check what actually reaches the
screen. Headless chromium refuses the real clipboard API, so copy/paste are
driven through the same `navigator.clipboard` calls with a controllable
stand-in behind them (`stubClipboard`); a real browser needs no such trick.
