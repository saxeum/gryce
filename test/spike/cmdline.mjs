/* Spike #4 probe: how does the `:` line reach gryce?
 *
 * The plan says `ext_cmdline`, a UI option -- but Neovim's docs (api-ui-events,
 * ui-startup) say a UI needs nvim_ui_attach, which the plan contradicts by
 * spawning `--embed --headless` with no UI. Resolve it: Path A (cmdline autocmds
 * + rpcnotify from a -u NONE Lua file) vs Path B (full ui_attach + ext_cmdline).
 *
 * Run: node test/spike/cmdline.mjs
 */
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "./rpc-client.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => { cond ? pass++ : fail++; console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? "  — " + extra : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A -u NONE session that loads only our Lua: enough to register autocmds that
// rpcnotify the embedder. This is the "Path A" side.
const dir = mkdtempSync(join(tmpdir(), "gryce-cmdline-"));
const lua = join(dir, "cmdline.lua");
writeFileSync(lua, `
local function push(ev)
  vim.rpcnotify(1, "gryce_cmdline", ev)
end
vim.api.nvim_create_autocmd("CmdlineEnter", { callback = function() push({ kind = "enter", type = vim.fn.getcmdtype() }) end })
vim.api.nvim_create_autocmd("CmdlineChanged", { callback = function() push({ kind = "changed", type = vim.fn.getcmdtype(), line = vim.fn.getcmdline(), pos = vim.fn.getcmdpos() }) end })
vim.api.nvim_create_autocmd("CmdlineLeave", { callback = function()
  push({ kind = "leave", type = vim.fn.getcmdtype(), line = vim.fn.getcmdline(), abort = vim.v.event.abort or false })
end })
`);

// ---- Path A -----------------------------------------------------------------
console.log("# Path A: cmdline autocmds + rpcnotify (no UI attach)\n");
{
  const nv = connect({ args: ["--embed", "--headless", "-u", "NONE", "-c", `luafile ${lua}`] });
  const events = [];
  nv.onNotify("gryce_cmdline", (params) => events.push(params[0])); // params is the arg list
  await nv.request("nvim_get_api_info");

  ok("Path A boots from --headless with no UI attach", true);

  await nv.request("nvim_input", ":");  await sleep(40);
  ok("CmdlineEnter fires on `:`", events.some((e) => e.kind === "enter"), JSON.stringify(events[0]));

  await nv.request("nvim_input", "e"); await sleep(40);
  await nv.request("nvim_input", "d"); await sleep(40);
  const changed = events.filter((e) => e.kind === "changed");
  ok("CmdlineChanged streams the typed line live", changed.length >= 2, JSON.stringify(changed.map((c) => c.line)));
  ok("getcmdline() gives the partial line", changed.at(-1)?.line === "ed", JSON.stringify(changed.at(-1)));
  ok("getcmdpos() gives the caret column", typeof changed.at(-1)?.pos === "number", `pos=${changed.at(-1)?.pos}`);

  // execute vs abort: CmdlineLeave carries vim.v.event.abort
  events.length = 0;
  await nv.request("nvim_input", "<CR>"); await sleep(50); // execute "ed" -> error, but leaves
  const execLeave = events.find((e) => e.kind === "leave");
  ok("executing with <CR> leaves with abort=false", execLeave && execLeave.abort === false, JSON.stringify(execLeave));

  events.length = 0;
  await nv.request("nvim_input", ":"); await sleep(30);
  await nv.request("nvim_input", "let g:probe=1"); await sleep(30);
  await nv.request("nvim_input", "<Esc>"); await sleep(50);
  const abortLeave = events.find((e) => e.kind === "leave");
  ok("aborting with <Esc> leaves with abort=true", abortLeave && abortLeave.abort === true, JSON.stringify(abortLeave));
  ok("...and the aborted command did NOT run", (await nv.request("nvim_eval", "exists('g:probe')")) === 0);
  ok("...and the mode is back to normal", (await nv.request("nvim_get_mode")).mode === "n");

  // `/` search uses the same channel, distinguished by getcmdtype()
  events.length = 0;
  await nv.request("nvim_input", "/"); await sleep(40);
  await nv.request("nvim_input", "foo"); await sleep(40);
  ok("`/` search streams on the same channel", events.some((e) => e.kind === "changed" && e.type === "/"), JSON.stringify(events.map((e) => e.type)));
  await nv.request("nvim_input", "<Esc>"); await sleep(40);

  // `:!` shell line: getcmdtype() is "!" (or ":" then transformed) -- check what we get
  events.length = 0;
  await nv.request("nvim_input", ":!"); await sleep(40);
  await nv.request("nvim_input", "echo hi"); await sleep(40);
  ok("`:` command streams (type ':')", events.some((e) => e.kind === "changed" && e.type === ":"), JSON.stringify(events.map((e) => ({ t: e.type, l: e.line }))));
  await nv.request("nvim_input", "<Esc>"); await sleep(40);

  await nv.close();
}

// ---- Path B -----------------------------------------------------------------
console.log("\n# Path B: nvim_ui_attach + ext_cmdline\n");
{
  const nv = connect({ args: ["--embed", "--headless", "-u", "NONE"] });
  const events = [];
  // A UI must answer these; for the probe we just log them.
  nv.onNotify("redraw", (params) => events.push(...params)); // params = [event, ...]
  await nv.request("nvim_get_api_info");

  // ext_cmdline only works if the UI advertises it at attach time.
  let attached = null, attachErr = null;
  try {
    await nv.request("nvim_ui_attach", 80, 24, { ext_cmdline: true, ext_linegrid: true });
    attached = true;
  } catch (e) { attachErr = e.message; }
  ok("ui_attach with ext_cmdline is accepted", attached === true, attachErr || "");

  await sleep(60);
  const kinds = new Set(events.map(([name]) => name).filter((n) => n.startsWith("cmdline") || n === "grid_line" || n === "hl_attr_define"));
  ok("ui_attach immediately floods screen events (grid_line/hl_attr_define)", events.some(([n]) => n === "grid_line" || n === "hl_attr_define"), `names: ${[...kinds].join(",")}`);

  events.length = 0;
  await nv.request("nvim_input", ":"); await sleep(60);
  await nv.request("nvim_input", "q"); await sleep(60);
  const cmdlineShows = events.filter(([n]) => n === "cmdline_show");
  ok("ext_cmdline delivers cmdline_show chunks", cmdlineShows.length >= 1, `${cmdlineShows.length} cmdline_show`);
  // rpcnotify sends the event's args as one payload array at s[1]:
  // payload = [content, pos, firstc, prompt, indent, level]; content = [[attr,text],...]
  const shapes = cmdlineShows.map(([, payload]) => payload);
  ok("cmdline_show payload has content/pos/firstc (a screen-consumer format)",
     shapes.length > 0 && Array.isArray(shapes[0][0]) && typeof shapes[0][1] === "number" && typeof shapes[0][2] === "string",
     JSON.stringify(shapes[0])?.slice(0, 140));

  await nv.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
