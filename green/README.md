# green

A text box painted on a balloon.

Text is written in (longitude, latitude) on a sphere. The view is orthographic
down the axis through the point you are looking at, so the visible surface is
the front hemisphere and the silhouette is a circle; the far hemisphere is
discarded in the fragment shader, so nothing wraps around or shows through. A
faint graticule every 15 degrees makes the curl of the surface legible.

![green](preview.png)

## Run

`green.html` fetches `green.vert` and `green.frag` at startup, so it has to be
served over HTTP (`file://` is blocked by the same-origin rules):

```
make dev        # from the repo root, or any static server over this directory
```

## Controls

The editing keys are **modal**, as helix's are. The canvas opens in *insert*
mode, so you type straight away; `Escape` drops to *normal* mode, where the
motions and operators live. `i` (and friends) return to insert.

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
| `serialize.js` | the save/load format: the block set <-> a plain object. Pure. |
| `polarClip.js` | the clipboard laid out around the north pole. Pure. |
| `buffers.js` | the set of text blocks: which is active, which is nearest. Pure. |
| `view.js` | the camera and every control, as pure state transitions. |
| `geometry.js` | model -> vertex buffers (glyph quads, graticule). Pure. |
| `atlas.js` | the glyph atlas; cell uv layout is pure, upload touches GL. |
| `green.js` | the glue: wires the modules to WebGL2, the keyboard, the pointer. |

## Tests

```
npm test              # 115 unit tests of the pure modules; no browser
npm run test:headless # 33 integration tests driving the real app in chromium
npm run test:all
```

The unit tests need nothing but Node. The headless tests drive chromium over
the DevTools protocol, using only Node built-ins (no puppeteer/playwright), via
`test/headless/cdp.mjs`; `test/headless/runner.mjs` starts a static server and
runs them. The app publishes `globalThis.greenState` on every input, so the
tests read the same numbers the renderer used, and they sample the real
composited pixels (`Page.captureScreenshot`) to check what actually reaches the
screen. Headless chromium refuses the real clipboard API, so copy/paste are
driven through the same `navigator.clipboard` calls with a controllable
stand-in behind them (`stubClipboard`); a real browser needs no such trick.
