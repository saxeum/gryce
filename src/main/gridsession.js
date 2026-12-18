/* gridsession.js - attach a UI to the embedded Neovim and keep a live grid.
 *
 * G2 of docs/grid-mode.md: the bridge from "Neovim is a process we poll" to
 * "Neovim pushes its screen". One UI is attached per client (Neovim refuses a
 * second attach on the same channel: "UI already attached").
 *
 *   attach()          nvim_ui_attach(ext_linegrid, ext_multigrid, rgb); strip chrome
 *   fit(lines)        size the ACTIVE WINDOW's grid to a whole buffer
 *   cells()           the current window's grid as rows of { ch, hl, ... }
 *
 * MULTIGRID, NOT ONE GRID. The plan first said "single grid for G1-G4, multigrid
 * for G5". Measurement killed that: gryce's engine keeps a spare `vsplit` open so
 * a `:q` closes a window instead of killing the process (nvim/gryce.lua), and
 * with a single grid that spare paints a SPLIT into the one screen -- a "|"
 * divider and "@@@" fillers. There is no way to point a single grid at just the
 * active window, so the grid was never "the buffer", it was the whole layout.
 *
 * `ext_multigrid` gives each window its own grid. Two measured consequences make
 * it not just necessary but better:
 *
 *   - the active window's grid IS its buffer -- no split bleed;
 *   - `nvim_ui_try_resize_grid(grid, w, h)` sizes a grid INDEPENDENTLY of the
 *     window, so a 75-column grid fits a 38-column window and row 0 shows all 75
 *     columns with NO horizontal scroll (the window still clips a 39-wide slice,
 *     but the grid does not, which is what gryce reads). That is the property the
 *     whole wide-line model needs (docs/grid-mode.md §3).
 *
 * The old bridge (`bridge.sync`) keeps working alongside: attaching a UI does not
 * disturb nvim_input / nvim_buf_get_lines. The grid is the *presentation*; the
 * bridge is the *model*. G3 draws the active block from the grid; a test asserts
 * the two agree on the text.
 */
import { createGridSet, fitGrid, wrappedRows, MAX_ROWS } from "./grid.js";
import { sheetLines } from "../renderer/sheet.js";
import { FIELD_COLUMNS } from "../renderer/text.js";

// The options that must be off for the grid to be the buffer: a statusline and
// ruler would paint into rows we treat as data. `wrap=false` is the load-bearing
// one (docs/grid-mode.md §3) -- without it a long line folds and (row,col) breaks.
const CHROME_OFF = [
  ["wrap", true], // wrap like Neovim default; the grid is the sheet width
  ["laststatus", 0],
  ["showcmd", false],
  ["ruler", false],
];

export function createGridSession(client) {
  const set = createGridSet();
  let attached = false;
  let activeGrid = null; // the grid id for the window we last fitted
  let lastFit = null; // the size we last asked for, so a no-op fit is free
  let layout = { cols: FIELD_COLUMNS, gutter: 0, textCols: FIELD_COLUMNS };
  client.onNotify("redraw", (events) => set.applyRedraw(events));

  // The grid id for the current window, resolving it from Neovim each time: the
  // window a grid belongs to is only known from `win_pos` (a window hidden and
  // reshown, or a switch, changes it), so caching the id without the window is
  // how a UI ends up drawing a stale one.
  async function currentGridId() {
    const win = await client.request("nvim_get_current_win");
    const id = set.gridIdForWindow(win);
    return { win, id };
  }

  // Does the window's buffer hold a terminal? Asked of Neovim, not of a cached
  // buftype: at the switch into `:terminal` a cached value is one state behind,
  // and a resize landing in that window is exactly the case this guards.
  async function winIsTerminal(win) {
    try {
      const buf = await client.request("nvim_win_get_buf", [win]);
      return (await client.request("nvim_get_option_value", ["buftype", { buf }])) === "terminal";
    } catch {
      return false;
    }
  }

  async function attach() {
    if (attached) return { ok: true, already: true };
    await client.request("nvim_ui_attach", [80, 24, {
      ext_linegrid: true,
      ext_multigrid: true,
      rgb: true,
    }]);
    for (const [name, value] of CHROME_OFF) {
      await client.request("nvim_set_option_value", [name, value, {}]);
    }
    attached = true;
    return { ok: true };
  }

  // Size the ACTIVE WINDOW's grid to hold `lines` entirely. Returns the size
  // asked for (the grid is our own; Neovim honours it as long as the process has
  // space, and gryce's surface is the whole screen). The resize is skipped when
  // the wanted size has not changed, so a keystroke that does not grow the
  // buffer costs no resize -- the caller fits on every edit.
  //
  // A terminal buffer is the exception: its grid size is its pty size, so it is
  // sized to the WINDOW, not to any text (see the note in the body).
  async function fit(lines) {
    const { id, win } = await currentGridId();
    if (id === null) {
      const { cols, rows } = fitGrid(lines, { minRows: sheetLines() });
      return { cols, rows, noGrid: true };
    }
    activeGrid = id;
    let cols = FIELD_COLUMNS;
    let rows;
    let wrapped;
    // The window's tab width. The renderer lays out an INACTIVE block from its
    // text (the grid only shows the active one), and a tab there is one code unit
    // but up to `tabstop` cells, so it needs the engine's value -- and the engine
    // may have set it per filetype (`ftplugin/python.vim` uses 4). Read it here,
    // with the rest of the layout, so it travels with the cells. 'tabstop' is a
    // BUFFER-local option, so it is asked for by buffer: passing `{ win }` is
    // rejected outright ("cannot be passed for buffer-local option 'tabstop'")
    // and took the whole fit down with it.
    const winBuf = await client.request("nvim_win_get_buf", [win]);
    const tabstop = Number(await client.request("nvim_get_option_value", ["tabstop", { buf: winBuf }])) || 8;
    // A terminal is not a block of text. Its grid size IS its pty size, so size
    // it to the window (full width, full height), not to any text.
    if (await winIsTerminal(win)) {
      cols = Math.max(1, await client.request("nvim_win_get_width", [win]));
      rows = Math.max(1, await client.request("nvim_win_get_height", [win]));
      wrapped = rows;
      layout = { cols, gutter: 0, textCols: cols, tabstop };
    } else {
      // 'number' takes its gutter out of the same 90 sheet columns; text wraps
      // in the remaining textCols, leaving margin for an 80-column file.
      let gutter = 0;
      const number = await client.request("nvim_get_option_value", ["number", { win }]);
      if (number) {
        const numberwidth = await client.request("nvim_get_option_value", ["numberwidth", { win }]);
        gutter = Math.max(Number(numberwidth) || 4, String(lines.length).length + 1);
      }
      const textCols = Math.max(1, cols - gutter);
      layout = { cols, gutter, textCols, tabstop };
      wrapped = wrappedRows(lines, textCols);
      rows = fitGrid(lines, { cols, textCols, minRows: sheetLines() }).rows;
    }
    if (!lastFit || lastFit.cols !== cols || lastFit.rows !== rows || lastFit.id !== id) {
      await client.request("nvim_ui_try_resize_grid", [id, cols, rows]);
      lastFit = { id, cols, rows };
    }
    // Un-scroll the window. With 'nowrap' -- which the grid REQUIRES (docs/
    // grid-mode.md §3) -- Neovim scrolls the window HORIZONTALLY (`leftcol`) to
    // keep the cursor on screen, and in insert mode the cursor sits one cell
    // PAST the end of the line. The grid resize above grows the window a column
    // at a time, but the keystroke that grew the line was already processed
    // against the narrower window, so `leftcol` is left at 1 and row 0 is
    // painted from the line's SECOND character: the left end of the sentence
    // walks off the sheet as you type. Resizing does NOT undo it (leftcol is
    // view state, not a size), so reset it here, on every fit -- cheap, and the
    // only place the grid is re-read. `fitGrid`'s extra column is what keeps it
    // from scrolling straight back on the next redraw.
    //
    // The same race exists vertically: pressing Enter grows the line count while
    // Neovim handles the key against the previous, shorter grid, so the cursor
    // lands outside and Neovim scrolls (`topline`), hiding the first line once
    // the grid has grown. When the grid holds the whole buffer (<= MAX_ROWS),
    // reset topline to 1 too; for taller buffers the window scroll is real and
    // must stay.
    const view = wrapped <= MAX_ROWS
      ? "{'leftcol': 0, 'topline': 1}"
      : "{'leftcol': 0}";
    await client.request("nvim_command", [`noautocmd call winrestview(${view})`]);
    return { cols, rows, layout };
  }

  // The grid the caller should read: the one we last fitted (the active window's),
  // or null before any fit. `activeGrid` is the id; the grid object is looked up
  // live so a re-created grid is not stale.
  function currentGrid() {
    return activeGrid === null ? null : set.grids().get(activeGrid) || null;
  }

  // The message grid (cmdline, messages, :echo output), as plain rows of cells.
  // In multigrid this is NOT the window grid, so the surface reads it separately
  // -- it is the only place `E492: ...` and other messages appear.
  function message() {
    const g = set.messageGrid();
    if (!g) return { rows: [], cursor: { row: 0, col: 0 }, defaults: {}, row: set.messageRow(), scrolled: false };
    return {
      rows: g.cells(),
      text: g.text(),
      cursor: g.cursor,
      defaults: g.defaultColors,
      row: set.messageRow(),
      scrolled: set.messageScrolled(),
    };
  }

  return {
    attach,
    fit,
    set,
    grid: () => currentGrid(),
    cells: () => (currentGrid() ? currentGrid().cells() : []),
    text: () => (currentGrid() ? currentGrid().text() : []),
    cursor: () => (currentGrid() ? currentGrid().cursor : { row: 0, col: 0 }),
    mode: () => (currentGrid() ? currentGrid().mode : "normal"),
    size: () => (currentGrid() ? currentGrid().size : { width: 0, height: 0 }),
    viewport: () => (currentGrid() ? currentGrid().viewport : {}),
    defaults: () => (currentGrid() ? currentGrid().defaultColors : {}),
    gridId: () => activeGrid,
    layout: () => ({ ...layout }),
    message,
  };
}
