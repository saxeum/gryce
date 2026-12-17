-- gryce.lua - the small amount of config the embedded Neovim needs to act as a
-- LONG-LIVED editor inside a host app, rather than as a terminal editor that
-- owns the process.
--
-- Loaded with `-u NONE -c "luafile gryce.lua"`, so nothing here depends on a
-- user config; it is part of gryce's contract with its engine. Four jobs:
--
--   1. SURVIVE :q. A terminal Neovim treats `:q` / `:q!` / `ZZ` / `:wq` as
--      "quit the process" -- correct for vim, fatal for an embed: every later
--      keystroke would no-op. Keep a spare window open at all times, re-armed
--      whenever one closes, so a quit closes a *window* and the process lives.
--      (`:qa!` still exits, by design: that is "quit everything", and the host
--      restarts the engine and re-reads the blocks.)
--   2. No swap/backup files and no shada: an embedded editor must not litter
--      the user's tree, and must not restore stale state across a restart.
--   3. COLOUR. `-u NONE` turns off filetype detection and syntax, so every cell
--      arrives at the renderer as hl id 0 and gryce paints the whole buffer one
--      flat colour. Turn both back on and load a real colourscheme, so the grid
--      carries per-token highlight and the renderer has something to resolve
--      (renderer/gridcolour.js). Without this, treesitter/`synID` extraction and
--      the per-glyph colour attribute have nothing to read.
--   4. Keep behaviour stock otherwise -- stock keys, stock semantics -- so the
--      tests are reproducible.

-- 2. No side files, no persistent state.
vim.opt.swapfile = false
vim.opt.backup = false
vim.opt.writebackup = false
vim.opt.shadafile = "NONE"
vim.opt.shortmess:append("I") -- no intro screen

-- 3. Colour.
--
-- `-u NONE` skips the $VIMRUNTIME defaults that normally enable filetype
-- detection, `syntax on` and termguicolors; without them a buffer's `filetype`
-- stays empty, no syntax rules attach, and every cell keeps hl id 0. (Terminal
-- Neovim does this from its defaults.vim; an embed must ask explicitly.)
--
-- The vendored colourscheme rides on the same flag: `-u NONE` still honours the
-- default `pack/*/start/*` directories on `runtimepath`, so pointing
-- runtimepath at the tree next to this file makes `colorscheme tokyonight-storm`
-- resolvable while the buffer's filetype resolves against the stock runtime.
--
-- A buffer is named (via `nvim_buf_set_name`) AFTER its lines are set, on a
-- buffer that started life unnamed, so Neovim never runs detection for it.
-- Catch that in BufFilePost: infer the filetype from the new name, once, only if
-- it is still unset. Detection is idempotent and cheap, so a named buffer that
-- already has a filetype (a real `:e`) is left untouched.
local here = vim.fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":p:h")
local scheme = here .. "/vendor/tokyonight.nvim"
if vim.uv.fs_stat(scheme) then
  vim.opt.runtimepath:prepend(scheme)
end

vim.cmd("filetype plugin indent on")
vim.cmd("syntax on")
vim.opt.termguicolors = true

local ok_scheme = pcall(vim.cmd.colorscheme, "tokyonight-storm")
if not ok_scheme then
  -- No vendored scheme (a stripped tree): still want a real highlight palette
  -- rather than the plain 16-colour default, so colour is not silently absent.
  pcall(vim.cmd.colorscheme, "habamax")
end

vim.api.nvim_create_autocmd("BufFilePost", {
  callback = function(args)
    if vim.bo[args.buf].filetype == "" then
      pcall(vim.cmd, "filetype detect")
    end
  end,
})

-- 1. Always keep two windows, so a `:q` closes one and the engine lives.
local function keep_spare_window()
  vim.schedule(function()
    -- count wins; if a quit reduced us to one, open a spare below-right.
    local ok, wins = pcall(vim.api.nvim_list_wins)
    if ok and #wins < 2 then
      pcall(vim.cmd, "belowright vsplit")
      -- leave focus where it was: `vsplit` focuses the new window's buffer,
      -- and the caller's buffer must stay the one being edited.
      pcall(vim.cmd, "wincmd p")
    end
  end)
end
vim.api.nvim_create_autocmd({ "WinClosed", "VimResume", "VimEnter" }, { callback = keep_spare_window })
keep_spare_window()

-- Expose whether the spare is armed, for the tests.
vim.g.gryce_ready = true
