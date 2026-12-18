/* grid.js - the live screen grid, decoded from Neovim's `redraw` stream.
 *
 * In grid mode (`nvim_ui_attach` with `ext_linegrid`) Neovim stops being asked
 * "what is in the buffer?" and starts *pushing* its screen: a stream of `redraw`
 * events, each a list of `[name, ...batches]`. The events are DELTAED -- they
 * say what changed, not the whole screen -- so a correct decoder must keep
 * running state and apply each event in order:
 *
 *   grid_line          paint a run of cells: [grid, row, colStart, cells, wrap]
 *   grid_clear         forget every cell (grid_resize also clears)
 *   grid_scroll        move a band of cells, then blank what scrolled in
 *   grid_cursor_goto   where the cursor is now
 *   hl_attr_define     map an hl id -> attributes (fg/bg, bold, ...)
 *   default_colors_set the fallback fg/bg
 *   mode_info_set /
 *   mode_change        the mode name (normal/insert/...) for the cursor/HUD
 *   win_viewport       which buffer range the window shows; MUST be the top
 *   flush              end of a batch -- the point at which the screen is whole
 *
 * Field layouts are Neovim's own (`nvim_get_api_info().ui_events`), NOT guessed
 * from a sample -- two of them are easy to misread, so they are quoted here:
 *
 *   grid_line      (grid, row, col_start, data, wrap)
 *   grid_scroll    (grid, top, bot, left, right, rows, cols)
 *   grid_cursor_goto(grid, row, col)
 *   win_viewport   (grid, win, topline, botline, curline, curcol, line_count,
 *                   scroll_delta)
 *
 * THREE THINGS ARE EASY TO GET WRONG, and all are pinned by tests:
 *
 *  1. `grid_line` cells are [text, hlId, repeat]. The repeat is a RUN LENGTH:
 *     [" ", 0, 40] is forty spaces, not one cell. Ignoring it makes every wide
 *     line look one character long.
 *
 *  2. `grid_line` cells INHERIT the last hl id seen in the same event. A cell
 *     is often just ["e"] -- same highlight, one char. Treating a missing id as
 *     0 strips the colour from the middle of every highlighted run.
 *
 *  3. `grid_scroll` MOVES cells (a scroll up reuses the rows below); it is not
 *     "clear and repaint". Applying it as a clear loses the body of a file the
 *     moment you scroll.
 *
 * gryce is a wide-logical-line editor, so it sizes the grid to the buffer and
 * keeps `wrap` off. Then the grid IS the buffer: every cell painted, no wrap,
 * and `win_viewport` sits at topline 0 -- the one place where a scrolled window
 * would mean the screen silently disagrees with the buffer.
 *
 * ONE GRID IS NOT ENOUGH (measured, and it changes the plan): gryce's engine
 * keeps a spare `vsplit` open at all times so a `:q` closes a window instead of
 * killing the process (nvim/gryce.lua). With a single grid that spare paints a
 * SPLIT into the one screen -- a "|" divider and "@@@" fillers -- so the grid is
 * not the buffer, it is the whole editor layout. `ext_multigrid` gives each
 * window its own grid, so the active window's grid IS its buffer. So gryce runs
 * multigrid, and this module decodes a SET of grids (see createGridSet), one per
 * window, picking the current window's. `createGrid` remains the single-grid
 * decoder the unit tests drive directly.
 *
 * Pure and DOM-free: `apply` takes already-decoded batches. nvim-lib owns the
 * pipe and hands them here, so this module is unit-tested against captured
 * payloads with no process to spawn.
 */

// A cell is { ch, hl }. An empty cell is null. Rows are sparse maps col->cell,
// so a wide grid a line does not reach costs nothing.
const EMPTY_ROW = () => new Map();

// How wide/tall to make a grid so it holds a whole buffer without scrolling.
// gryce sizes the grid to the buffer (docs/grid-mode.md §3): every cell painted,
// no wrap, no window scroll, so grid (row,col) is buffer (line-1,col).
//
// Two things are not obvious and are pinned by tests:
//
//  1. The grid height is the buffer's LINE COUNT, with no extra row. In MULTIGRID
//     -- which gryce uses (see the header) -- messages and the command line get
//     their own grid (`msg_set_pos` targets grid 3, not the window's), so the
//     window grid is pure data: a 2-line buffer in a 2-row grid shows exactly two
//     rows. Give it a third row and Neovim paints a "~" filler below the buffer.
//     (This was "lineCount + 1" in the first cut, from a SINGLE-grid measurement
//     where the last row really was the message line -- multigrid changed it.)
//  2. There is a MINIMUM width (12 cols on this Neovim): nvim_ui_try_resize
//     rounds a request up, so a narrow grid is wider than asked. Harmless, but
//     it means we never get a one-cell grid.
export const MAX_COLS = 2000;
export const MAX_ROWS = 500;
export const MIN_COLS = 12;

export function fitGrid(lines, { maxCols = MAX_COLS, maxRows = MAX_ROWS } = {}) {
  let widest = 0;
  for (const line of lines) {
    // count display cells, not code units: a tab is at least one cell and we do
    // not expand it (gryce is a no-wrap surface; Neovim draws the tab itself).
    const n = Array.from(String(line)).length;
    if (n > widest) widest = n;
  }
  // One column PAST the widest line. In insert mode the cursor sits at the end
  // of the line -- its column equals the line's length -- so it is one cell
  // right of the last character. A grid exactly as wide as the line leaves that
  // cursor outside it, and with 'nowrap' Neovim scrolls the WINDOW sideways
  // (`leftcol` 1) to keep the cursor on screen; row 0 is then painted from the
  // line's SECOND character, so the left end walks off the sheet as you type
  // (docs/grid-mode.md §3). The extra column is blank (it paints no cells), so
  // it costs nothing and keeps `leftcol` at 0.
  const cols = Math.max(MIN_COLS, Math.min(widest + 1, maxCols));
  const rows = Math.max(1, Math.min(lines.length, maxRows));
  return { cols, rows };
}

export function createGrid() {
  const rows = new Map(); // row -> Map(col -> { ch, hl })
  const hl = new Map(); // hl id -> { fg, bg, bold, italic, ... }
  let cursor = { row: 0, col: 0 };
  let mode = "normal";
  let modeIdx = 0;
  let modeInfo = [];
  let defaultColors = { fg: null, bg: null };
  let viewport = { topline: 0, botline: 0, curline: 0, curcol: 0, lineCount: 0 };
  let width = 0;
  let height = 0;
  let flushed = false;

  const row = (r) => {
    let m = rows.get(r);
    if (!m) rows.set(r, (m = EMPTY_ROW()));
    return m;
  };

  // Paint one grid_line run, honouring the repeat length and the hl-id
  // inheritance ("If hl_id is not present the most recently seen hl_id in the
  // same call should be used").
  function paintLine(batch) {
    const [, r, colStart, cells] = batch;
    const m = row(r);
    let col = colStart;
    let lastHl = 0;
    for (const cell of cells) {
      const [ch, hlId, repeat = 1] = cell;
      if (hlId !== undefined && hlId !== null) lastHl = hlId;
      for (let k = 0; k < repeat; k++) m.set(col++, { ch, hl: lastHl });
    }
  }

  // grid_scroll: [grid, top, bot, left, right, rows, cols]. Copy a rectangle of
  // cells to a shifted position, then blank what scrolled in from outside the
  // region. `dRows`/`dCols` are deltas (negative = up/left); the spec's sign
  // convention gives `src = dst + delta`.
  function scroll(batch) {
    const [, top, bot, left, right, dRows, dCols = 0] = batch;
    if (dRows === 0 && dCols === 0) return;
    // snapshot the region first: dst and src overlap, so a naive in-place copy
    // would read already-overwritten cells.
    const snap = new Map();
    for (let r = top; r < bot; r++) {
      const src = rows.get(r);
      if (!src) continue;
      const cut = new Map();
      for (const [c, cell] of src) if (c >= left && c < right) cut.set(c, cell);
      if (cut.size) snap.set(r, cut);
    }
    for (let r = top; r < bot; r++) {
      const m = rows.get(r) || new Map();
      for (let c = left; c < right; c++) m.delete(c);
      rows.set(r, m);
    }
    for (const [sr, cut] of snap) {
      const dr = sr - dRows;
      if (dr < top || dr >= bot) continue;
      const dm = row(dr);
      for (const [sc, cell] of cut) {
        const dc = sc - dCols;
        if (dc >= left && dc < right) dm.set(dc, cell);
      }
    }
  }

  return {
    // Apply one redraw event: [name, ...batches].
    apply([name, ...batches]) {
      switch (name) {
        case "grid_resize": {
          // A resize CHANGES DIMENSIONS; it does not clear. Neovim preserves the
          // cells and sends only the deltas -- after growing a 70-wide grid it
          // repainted from column 39, assuming 0..38 were still there. Clearing
          // here (as this used to) loses that content. Where a clear really is
          // wanted Neovim sends `grid_clear` itself (it always does in
          // single-grid mode), so trusting the event is both correct and simpler.
          //
          // Cells outside the new bounds are dropped: a shrunk grid must not
          // keep painting columns/rows it no longer has.
          const [, w, h] = batches[0];
          width = w;
          height = h;
          for (const [r, m] of rows) {
            if (r >= h) { rows.delete(r); continue; }
            for (const c of m.keys()) if (c >= w) m.delete(c);
          }
          break;
        }
        case "grid_clear":
          rows.clear();
          break;
        case "grid_line":
          for (const b of batches) paintLine(b);
          break;
        case "grid_scroll":
          scroll(batches[0]);
          break;
        case "grid_cursor_goto": {
          const [, r, c] = batches[0];
          cursor = { row: r, col: c };
          break;
        }
        case "hl_attr_define":
          for (const [id, rgb] of batches) hl.set(id, rgb || {});
          break;
        case "default_colors_set": {
          const [fg, bg] = batches[0];
          defaultColors = { fg, bg };
          break;
        }
        case "mode_info_set": {
          const [, info] = batches[0];
          modeInfo = info || [];
          break;
        }
        case "mode_change": {
          const [name2, idx] = batches[0];
          mode = name2;
          modeIdx = idx;
          break;
        }
        case "win_viewport": {
          // (grid, win, topline, botline, curline, curcol, line_count,
          //  scroll_delta) -- note: no horizontal offset is reported here.
          const [, , topline, botline, curline, curcol, lineCount] = batches[0];
          viewport = { topline, botline, curline, curcol, lineCount };
          break;
        }
        case "flush":
          flushed = true; // a whole screen; the caller clears this after a sync
          break;
        default:
          break; // grid_destroy, mouse_on, busy_*, etc: nothing to draw with
      }
    },

    // Apply a whole `redraw` notification payload (a list of events).
    applyRedraw(events) {
      for (const e of events) this.apply(e);
    },

    // The viewport must not be scrolled vertically: a non-zero topline means
    // the window shows only part of the buffer, which cannot happen for a
    // size-to-fit grid. (Neovim reports no horizontal offset in win_viewport;
    // a wide grid is what keeps the view horizontal-unscrolled, so there is
    // nothing to assert on that axis here.) Exposed for a caller and a test.
    scrolled() {
      return viewport.topline !== 0;
    },

    // Read the grid as plain rows of text, for tests and for the renderer's
    // fallback. `ch` of "" (a double-width continuation) is treated as a space.
    text() {
      const out = [];
      // A sized grid has `height` rows even where nothing was painted, so a
      // caller can rely on the row count; fall back to the last painted row for
      // an unsized grid.
      const maxRow = Math.max(rows.size ? Math.max(...rows.keys()) : -1, height - 1);
      for (let r = 0; r <= maxRow; r++) {
        const m = rows.get(r);
        if (!m || m.size === 0) {
          out.push("");
          continue;
        }
        const maxCol = Math.max(...m.keys());
        let s = "";
        for (let c = 0; c <= maxCol; c++) {
          const cell = m.get(c);
          s += cell && cell.ch !== "" ? cell.ch : " ";
        }
        out.push(s);
      }
      return out;
    },

    // The cells as a renderer wants them: an array of rows, each an array of
    // { ch, hl, fg, bg, bold, ... } with the hl attributes resolved.
    cells() {
      const out = [];
      const maxRow = Math.max(rows.size ? Math.max(...rows.keys()) : -1, height - 1);
      for (let r = 0; r <= maxRow; r++) {
        const m = rows.get(r);
        if (!m || m.size === 0) {
          out.push([]);
          continue;
        }
        const maxCol = Math.max(...m.keys());
        const rowOut = [];
        for (let c = 0; c <= maxCol; c++) {
          const cell = m.get(c);
          if (!cell) {
            rowOut.push(null);
            continue;
          }
          const a = hl.get(cell.hl) || {};
          rowOut.push({ ch: cell.ch, hl: cell.hl, ...a });
        }
        out.push(rowOut);
      }
      return out;
    },

    get cursor() {
      return { ...cursor };
    },
    get mode() {
      return mode;
    },
    get modeName() {
      return modeInfo[modeIdx]?.name || mode;
    },
    get defaultColors() {
      return { ...defaultColors };
    },
    get viewport() {
      return { ...viewport };
    },
    get size() {
      return { width, height };
    },
    get flushed() {
      return flushed;
    },
    clearFlushed() {
      flushed = false;
    },
  };
}


// --- a SET of grids: one per window (ext_multigrid) -------------------------
//
// gryce runs multigrid (see the header): Neovim gives each window its own grid,
// so the current window's grid is its buffer with no split bleed. This wraps
// several `createGrid`s and routes each event to the grid it names.
//
// Routing, from Neovim's own event arities (nvim_get_api_info().ui_events):
//   - grid_line / grid_scroll / grid_resize / grid_clear / grid_cursor_goto /
//     grid_destroy name a grid as their FIRST value in each batch;
//   - win_pos(grid, win, ...) and win_viewport(grid, win, ...) tie a grid to a
//     WINDOW, which is how "which grid is the buffer" is answered;
//   - hl_attr_define, default_colors_set, mode_* are GLOBAL: they hold for every
//     grid, so they go to all of them (a per-grid copy would fork the map).
export function createGridSet() {
  const byId = new Map(); // grid id -> grid
  const winToGrid = new Map(); // window id -> grid id (from win_pos/win_viewport)
  const globalEvents = []; // hl_attr_define, default_colors_set, mode_* replayed
  // The MESSAGE grid (msg_set_pos): in multigrid the command line, messages and
  // `:echo` output are not on a window grid, they are here. `row` is where it
  // sits on the default grid (grid 1); the content is its own row 0. It is the
  // only place `E492: ...`, `:s` reports and `/`-search prompts appear, so a
  // surface that ignores it shows an editor that silently swallows errors.
  let msgGridId = null;
  let msgRow = 0;
  let msgScrolled = false;

  const at = (id) => {
    let g = byId.get(id);
    if (!g) {
      byId.set(id, (g = createGrid()));
      for (const e of globalEvents) g.apply(e); // so a new grid has the colours
    }
    return g;
  };

  const GRID_FIRST = new Set([
    "grid_line", "grid_scroll", "grid_resize", "grid_clear",
    "grid_cursor_goto", "grid_destroy",
  ]);
  const GLOBAL = new Set([
    "hl_attr_define", "default_colors_set", "mode_info_set", "mode_change",
  ]);

  return {
    apply([name, ...batches]) {
      if (GLOBAL.has(name)) {
        globalEvents.push([name, ...batches]);
        for (const g of byId.values()) g.apply([name, ...batches]);
        return;
      }
      if (name === "win_pos" || name === "win_viewport") {
        // (grid, win, ...) -- remember which grid draws which window
        for (const b of batches) {
          if (typeof b[0] === "number" && typeof b[1] === "number") {
            winToGrid.set(b[1], b[0]);
            at(b[0]).apply([name, b]);
          }
        }
        return;
      }
      if (name === "msg_set_pos") {
        // (grid, row, scrolled, sep_char, zindex, compindex): name the message
        // grid and where it sits. Its content still arrives as ordinary
        // grid_line/grid_cursor_goto batches naming that grid, so nothing else
        // is needed to paint it.
        for (const b of batches) {
          if (typeof b[0] === "number") {
            msgGridId = b[0];
            msgRow = b[1];
            msgScrolled = !!b[2];
            at(b[0]).apply([name, b]);
          }
        }
        return;
      }
      if (name === "msg_clear") {
        // No arguments: clear the message grid. (It is the one grid whose
        // content is not part of the buffer, so clearing it cannot lose data.)
        if (msgGridId !== null) at(msgGridId).apply(["grid_clear", [msgGridId]]);
        return;
      }
      if (GRID_FIRST.has(name)) {
        for (const b of batches) {
          if (typeof b[0] === "number") at(b[0]).apply([name, b]);
        }
        return;
      }
      // everything else is global-ish or unknown: apply to all, ignore if unused
      for (const g of byId.values()) g.apply([name, ...batches]);
    },

    applyRedraw(events) {
      for (const e of events) this.apply(e);
    },

    // The grid id drawing `win`, or null if it has not been announced yet.
    gridIdForWindow(win) {
      return winToGrid.has(win) ? winToGrid.get(win) : null;
    },

    // The grid for a window (creating an empty one if unseen, so a caller never
    // has to null-check mid-render).
    gridForWindow(win) {
      const id = winToGrid.get(win);
      return id === undefined ? null : at(id);
    },

    grids() {
      return byId;
    },

    // The message grid (cmdline, messages, :echo output), or null before
    // `msg_set_pos` has named it. `row` is its position on the default grid and
    // `scrolled` says whether the message area is covering other grids.
    messageGrid() {
      return msgGridId === null ? null : byId.get(msgGridId) || null;
    },
    messageRow() {
      return msgRow;
    },
    messageScrolled() {
      return msgScrolled;
    },
    messageGridId() {
      return msgGridId;
    },
  };
}
