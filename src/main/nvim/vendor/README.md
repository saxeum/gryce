# Vendored colourscheme

`tokyonight.nvim/` is a trimmed copy of [folke/tokyonight.nvim][upstream],
committed here because the embed loads it by path (see `../gryce.lua`) and must
not depend on the user's plugin manager or `~/.local/share/nvim`.

- Upstream: https://github.com/folke/tokyonight.nvim
- Version: 4.14.1 (commit `590951094a8f0b422b17c45788500fd719de86aa`)
- Licence: Apache-2.0 (see `tokyonight.nvim/LICENSE`)

## What is kept, and what is trimmed

Kept: `colors/` and `lua/tokyonight/` -- the theme itself (palette, highlight
groups, `colorscheme` entry points).

Trimmed: `lua/tokyonight/extra/` (terminal-emulator exports), `docs.lua`,
`doc/`, `extras/`, tests, CI -- nothing the embedded Neovim reads when it runs
`colorscheme tokyonight-storm`. Group files for third-party plugins stay in
`lua/tokyonight/groups/`; they are inert without those plugins installed
(`plugins.all` defaults to `false` when lazy.nvim is absent) and are what a
future `:colorscheme` with plugins would need.

## Updating

Re-copy `colors/` and `lua/tokyonight/` from a fresh checkout of the desired
tag, delete `lua/tokyonight/extra/` and `lua/tokyonight/docs.lua`, and refresh
the version line above.
