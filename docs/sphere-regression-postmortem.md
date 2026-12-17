# Spike: why the sphere kept getting tested, and the guard that stops it

Status: done. The diagnosis is structural; the fix is a generation marker plus a
preflight that both test entry points run. Nothing in the geometry changed.

## What happened

Three times in one session I ran the integration suite against a checkout that
still had the **retired sphere** surface, read its failures, and started
investigating them as if they were live bugs. Each time the work was worthless:
the surface those failures exercised had been deleted from the branch.

Concretely: a scratch worktree at `/tmp/gryce-tip` was checked out at `a7c8a56`
-- "nvim: turn syntax and a colourscheme back on", the *last sphere commit* --
while its name said "tip". The real branch tip was 5+ commits further on.

## Why it was so easy to do (the real cause)

It is not carelessness in the moment; the branch's shape sets the trap.

`feat/cylinder-canvas` is 28 commits ahead of `master`, and it was built as a
**stack of generations in one branch**:

- `master` .. `a7c8a56` -- 21 commits, all **sphere**
- `01f8890` .. `54409cd` -- 4 commits, the **surface flip** (font, page lattice)
- `08e14eb` .. `89b7bdf` -- 3 commits, **canvas camera** (my work)

So for the first ~75% of the branch's history the tree is geometry that the last
25% replaced. The generation boundary is a *single commit* (`01f8890`), and on
the "before" side nothing in the tree announces that the geometry is obsolete.
A checkout at `a7c8a56` is byte-for-byte a working sphere app; it runs, it draws,
its tests run -- and the failures they produce look exactly like ordinary
failures. There is no signal that you are testing history.

Three failure modes compound it, all structural:

1. **Long branch, late pivot.** 21 of 28 commits are pre-canvas, so any "check
   an earlier commit" move lands you on the sphere by default.
2. **The retro-base is the *parent* of the pivot, not a canvas commit.** When you
   want "the tree before my edit" you reach one commit back from the work -- but
   one commit back from the *first* canvas commit is the last sphere commit. Easy
   to grab `a7c8a56` thinking it is a near-tip baseline.
3. **A misleading name.** `/tmp/gryce-tip` held a sphere commit, not the tip.
   Scratch paths become load-bearing and then lie.

The failures themselves made it worse: they are real-looking (`:e refuses to
discard unsaved changes`, `the zoom step is finer...`), so each one *invites*
investigation rather than looking obviously out of scope.

## What the investigation actually established

For the record, so the diagnosis is not thrown away (all verified against the
**branch**, not the sphere):

- **`:e` / `:q` (2 failures) -- a genuine branch regression.** Block buffers are
  created with `nvim_create_buf(false, true)` -- Neovim *scratch* buffers,
  `buftype=nofile`. Neovim's own docs (`:help 'modified'`): *"nofile and nowrite
  buffers... the buffer is never considered to be 'modified'."* So `&modified` is
  permanently false, `b.dirty` is always false, and every unsaved-changes guard
  is dead. Introduced by `8df15be` (G5, part 1 -- one buffer per block). Bisected:
  passes at `8df15be^`, fails at `8df15be`.
- **zoom step (1) -- the test has never passed.** 25 notches of `-300` saturate
  `camMax` (40) by notch ~11, so the final measured notch is a clamped no-op and
  `fracZoomed > 1` fails. True in the test's own birth commit, `01f8890`.
- **"beyond the limb" (1) -- test-hygiene bug.** The bright pixels are `#cmdline`
  rendering Neovim's `-- INSERT --` (via the G4 grid); `brightPixels()` hides
  `hud`/`toast` but not `#cmdline`.
- **journey terminal (1) -- a branch regression of some kind.** The shell echoes
  the marker but the buffer shows `<Y_TERM_OK` (a mangled fragment). Passed at its
  birth commit `70fef8b` (65/65); fails at the tip. Not yet bisected to a commit.

None of these were the question the sphere detour was pretending to answer.

## The guard

The fix is to make a checkout able to **name its generation**, so a run against
the wrong one fails by name before it runs.

- `src/renderer/generation.js` -- `SURFACE_GENERATION = "cylinder"`, and
  `classifySource(text)` -> `"cylinder" | "sphere" | "mixed" | "unknown"`. The
  markers are source identifiers, not comments: the sphere had a pole to clamp
  (`latLimit`) and damped size steps (`stepDamp`); the sheet has `arcX`/`arcZ`
  and `sheetLines`. Derived from the source, so it stays honest.
- `test/spike/preflight.mjs` -- reads a checkout (default: this one) and prints
  one line: `gryce surface generation: <gen> @ <sha>`. Exits non-zero, with a
  pointed message, on anything but `cylinder`. Run it by hand on a suspicious
  path: `node test/spike/preflight.mjs /some/checkout`.
- Wired in so it cannot be skipped: `test/electron/runner.mjs` calls the check
  before launching Electron, and `npm run test:electron` / `make test-electron`
  gate on it (`make preflight`, `npm run preflight`).
- `test/generation.test.js` -- six unit tests, including that the live sources
  classify as `cylinder`.
- `test/spike/bisect-run.sh` -- a `git bisect run` wrapper. **A raw `git bisect`
  bypasses the runner**, and a bisect range that crosses the pivot checks out
  sphere trees on its own -- which is how the trap was re-entered a fourth time.
  The wrapper greps the tree directly (so it works on commits older than the
  generation module) and exits 125, telling git bisect to skip any non-sheet
  commit. Usage:

      git bisect run test/spike/bisect-run.sh npm run test:electron

  Rule of thumb: **never let `git bisect` cross the pivot.** A bisect over
  canvas-against-canvas (`<canvas-commit>..feat/cylinder-canvas`) is fine and
  needs no wrapper; a range that includes pre-pivot commits must go through it.

Verified: the preflight exits 0 on the branch (`89b7bdf`, cylinder) and exits 1
on both trap trees (`/tmp/gryce-tip` at `a7c8a56` and `master` at `446e8c1`),
each naming the sphere and pointing at this document.

## What would have caught it sooner

The marker alone is most of it. The rest is habits worth recording:

- **Name scratch checkouts for the commit's meaning, not "tip".** `gryce-sphere-
  a7c8a56` cannot lie; `gryce-tip` did.
- **When a baseline is wanted, take it from the LAST commit of the work you are
  comparing against** -- and verify its fingerprint -- not "one before the first
  commit of my unit". For canvas work the baseline is a canvas commit
  (`54409cd`), never its sphere parent.
- **A surprising test failure on a long, generation-spanning branch is a
  fingerprint question first.** Run `npm run preflight` before investigating.
