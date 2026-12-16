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

| input | action |
| --- | --- |
| type | insert at the caret; Enter starts a new line |
| arrows | move the caret (up/down by line) |
| ctrl + arrows | rotate the balloon |
| drag | rotate the balloon |
| wheel | turn the balloon |
| ctrl + wheel | camera zoom |
| ctrl + `+` / `-` | font size relative to the balloon radius |
| click | edit the nearest text block, caret where you clicked |
| ctrl + click | start a new text block anchored there |
| Tab / shift+Tab | cycle text blocks |
| Escape | take back an empty block, or move to the previous |
| ctrl + shift + `r` | reset the view |
| `` ` `` | toggle the graticule |

Two sizes are independent. `ratio` is the glyph's angular size -- font size
relative to the balloon radius, in radians per advance -- and `camZoom` is how
large the balloon is drawn. Camera zoom leaves `ratio` alone, so the text keeps
its proportions on the surface as you zoom; only ctrl +/- changes the ratio.

There is no word wrapping by design: a line runs on in longitude. The camera
follows the insertion point -- typing past the edge of the view eases the
balloon round so the caret stays in view, rather than walking off the far side.
Any manual rotation (drag, ctrl+arrows, wheel) releases the follow, so the
camera never fights your hand; the next edit resumes it.

There can be more than one text block on the balloon. ctrl+click drops a new
one anchored wherever you clicked; a plain click edits the block nearest the
point, with the caret placed there. The block being edited is bright and carries
the caret; the rest are dimmed. Tab cycles them, and Escape takes back an empty
block you just made.

## Layout

| file | what it is |
| --- | --- |
| `sphere.js` | lon/lat <-> screen geometry. Pure. The shader mirrors `project`. |
| `text.js` | a block's string, its caret, and where each glyph lands. Pure. |
| `buffers.js` | the set of text blocks: which is active, which is nearest. Pure. |
| `view.js` | the camera and every control, as pure state transitions. |
| `geometry.js` | model -> vertex buffers (glyph quads, graticule). Pure. |
| `atlas.js` | the glyph atlas; cell uv layout is pure, upload touches GL. |
| `green.js` | the glue: wires the modules to WebGL2, the keyboard, the pointer. |

## Tests

```
npm test              # 61 unit tests of the pure modules; no browser
npm run test:headless # 22 integration tests driving the real app in chromium
npm run test:all
```

The unit tests need nothing but Node. The headless tests drive chromium over
the DevTools protocol, using only Node built-ins (no puppeteer/playwright), via
`test/headless/cdp.mjs`; `test/headless/runner.mjs` starts a static server and
runs them. The app publishes `globalThis.greenState` on every input, so the
tests read the same numbers the renderer used, and they sample the real
composited pixels (`Page.captureScreenshot`) to check what actually reaches the
screen.
