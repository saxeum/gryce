-- gryce.lua - the small amount of config the embedded Neovim needs to act as a
-- LONG-LIVED editor inside a host app, rather than as a terminal editor that
-- owns the process.
--
-- Loaded with `-u NONE -c "luafile gryce.lua"`, so nothing here depends on a
-- user config; it is part of gryce's contract with its engine. Three jobs:
--
--   1. SURVIVE :q. A terminal Neovim treats `:q` / `:q!` / `ZZ` / `:wq` as
--      "quit the process" -- correct for vim, fatal for an embed: every later
--      keystroke would no-op. Keep a spare window open at all times, re-armed
--      whenever one closes, so a quit closes a *window* and the process lives.
--      (`:qa!` still exits, by design: that is "quit everything", and the host
--      restarts the engine and re-reads the blocks.)
--   2. No swap/backup files and no shada: an embedded editor must not litter
--      the user's tree, and must not restore stale state across a restart.
--   3. Keep behaviour stock otherwise -- stock keys, stock semantics -- so the
--      tests are reproducible.

-- 2. No side files, no persistent state.
vim.opt.swapfile = false
vim.opt.backup = false
vim.opt.writebackup = false
vim.opt.shadafile = "NONE"
vim.opt.shortmess:append("I") -- no intro screen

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
