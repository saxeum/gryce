# Spike #4 — the `:` line channel

**Question:** how does the `:` line reach gryce? The plan says `ext_cmdline`, but
that is a UI option, and Neovim's docs (`api-ui-events`, `ui-startup`) say a
UI needs `nvim_ui_attach` — which the plan's `nvim --embed --headless` spawn
does not do. Resolve the contradiction.

**Verdict: Path A — cmdline autocmds + `rpcnotify`, from `--headless`, no UI.**
15/15 checks pass against Neovim 0.13.0 (`node test/spike/cmdline.mjs`).

## Corrected spawn line

Unchanged from spike #3 — **keep `--embed --headless`**:

```
nvim --embed --headless -u NONE -c "luafile <gryce-cmdline.lua>"
```

The Lua file installs three autocmds that push the cmdline to the embedder. No
`nvim_ui_attach` is needed, so the app stays **not** a screen consumer — the
plan's thesis (§1/§12) holds.

## The channel

Three autocmds, each `rpcnotify`-ing channel `1` (the first RPC channel, i.e. the
embedder) with method `gryce_cmdline`:

```lua
local function push(ev) vim.rpcnotify(1, "gryce_cmdline", ev) end
vim.api.nvim_create_autocmd("CmdlineEnter",   { callback = function()
  push({ kind = "enter", type = vim.fn.getcmdtype() }) end })
vim.api.nvim_create_autocmd("CmdlineChanged", { callback = function()
  push({ kind = "changed", type = vim.fn.getcmdtype(),
         line = vim.fn.getcmdline(), pos = vim.fn.getcmdpos() }) end })
vim.api.nvim_create_autocmd("CmdlineLeave",   { callback = function()
  push({ kind = "leave", type = vim.fn.getcmdtype(),
         line = vim.fn.getcmdline(), abort = vim.v.event.abort or false }) end })
```

Payload shape (as received: rpcnotify delivers the event's args as one array at
`msg[1]`, so `params[0]` is the table above):

| field | meaning |
| --- | --- |
| `kind` | `enter` / `changed` / `leave` |
| `type` | `getcmdtype()`: `:` command, `/` or `?` search, `=` expr, `@` input, `!` shell-ish |
| `line` | `getcmdline()` — the partial line, streamed live on `changed` |
| `pos` | `getcmdpos()` — caret column (1-based) |
| `abort` | **leave only:** `true` if left with `<Esc>`, `false` if executed |

## Findings

1. **The contradiction is resolvable, and Path A wins.** `--headless` runs the
   main loop (spike #3), and the cmdline autocmds fire with no UI attached — so
   the app never becomes a screen consumer. Path B works too but drags in a UI:
   `ui_attach` immediately floods `grid_line` and `hl_attr_define`, and
   `ext_cmdline` delivers `cmdline_show` payloads shaped for a *screen*
   (`[[[attr,text],...], pos, firstc, prompt, indent, level]`) — exactly the
   screen-consumer model the plan set out to avoid.

2. **Esc vs execute is reported, but not where you'd look first.** `CmdlineLeave`
   carries `vim.v.event.abort` — `true` on `<Esc>`, `false` on `<CR>`. Without it
   the embedder cannot tell an aborted command from an executed one. (Asserted:
   an aborted `let` does not run.)

3. **`/` search uses the same channel**, distinguished only by `getcmdtype() ==
   "/"`. So one handler covers `:`, `/`, `?`.

4. **`:` and `!` both stream as type `:`.** A shell line is typed as `:!echo hi`
   and the *whole* thing (`!echo hi`) arrives with `type == ":"` — gryce sees the
   `!` prefix in `line`, there is no separate type for it at typing time.

5. **Live streaming works.** `CmdlineChanged` fires per keystroke; `getcmdline()`
   is the running line and `getcmdpos()` the caret, so gryce can paint the command
   line as it is typed.

## Feeds

**Files & `:` milestone (#11)** and the plan's §7. The autocmd file is the one
piece of Lua the embedder ships; everything else stays `-u NONE`.

This is throwaway spike code on a spike branch — port the checks as real tests.
