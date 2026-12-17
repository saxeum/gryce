/* gridsession.js - attach a UI to the embedded Neovim and keep a live grid.
 *
 * This is G2 of docs/grid-mode.md: the bridge from "Neovim is a process we poll"
 * to "Neovim pushes its screen". One UI is attached per client (Neovim refuses a
 * second attach on the same channel: "UI already attached"), so the session owns
 * the single attach and the single grid.
 *
 *   attach()          nvim_ui_attach(ext_linegrid, rgb) + strip chrome; idempotent
 *   fit(lines)        size the grid to a whole buffer (nvim_ui_try_resize)
 *   cells()           the grid as rows of { ch, hl, ... } for the renderer
 *
 * The old bridge (`bridge.sync`) keeps working alongside: attaching a UI does not
 * disturb nvim_input / nvim_buf_get_lines. The grid is the *presentation*; the
 * bridge is the *model*. G3 moves the renderer onto the grid; until then both
 * exist, and a test asserts they agree on the text.
 *
 * Chrome is stripped because it would otherwise be painted into grid rows we
 * treat as data: the statusline and ruler are what a default attach shows. The
 * one row we DO keep is the last -- Neovim's message/cmdline line -- which G4
 * reads for ":" and "/".
 */
import { createGrid, fitGrid } from "./grid.js";

// The options that must be off for the grid to be the buffer. Sent once at
// attach. `wrap=false` is the load-bearing one (docs/grid-mode.md §3): without
// it a long line folds and the (row,col) mapping breaks.
const CHROME_OFF = [
  ["wrap", false],
  ["laststatus", 0], // no statusline row
  ["showcmd", false],
  ["ruler", false],
];

export function createGridSession(client) {
  const grid = createGrid();
  let attached = false;
  client.onNotify("redraw", (events) => grid.applyRedraw(events));

  async function attach() {
    if (attached) return { ok: true, already: true };
    await client.request("nvim_ui_attach", 80, 24, { ext_linegrid: true, rgb: true });
    for (const [name, value] of CHROME_OFF) {
      await client.request("nvim_set_option_value", name, value, {});
    }
    attached = true;
    return { ok: true };
  }

  // Resize the grid to hold `lines` entirely. Returns the size Neovim settled on
  // (it may round a narrow request up -- there is a minimum width).
  async function fit(lines) {
    const { cols, rows } = fitGrid(lines);
    await client.request("nvim_ui_try_resize", cols, rows);
    return { cols, rows };
  }

  return {
    attach,
    fit,
    grid,
    cells: () => grid.cells(),
    text: () => grid.text(),
    cursor: () => grid.cursor,
    mode: () => grid.mode,
    size: () => grid.size,
    viewport: () => grid.viewport,
  };
}
