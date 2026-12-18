/* confine.js - keep the embedded Neovim's file IO inside the project root.
 *
 * Handing Neovim a cwd inside GRYCE_ROOT is NOT confinement: `:e ../../etc/passwd`
 * and `:r /etc/passwd` resolve against the real filesystem and succeed. Once
 * Neovim owns file IO (it does: `:e`/`:w`/`:r` are stock commands now), the only
 * guard that holds is the kernel's -- spawn it in a mount namespace where
 * nothing outside the root exists.
 *
 * Spike #5 (#5, commit dc1408d) settled the mechanism and rejected the
 * alternative. Route A (BufReadCmd/BufWriteCmd -> RPC -> servePath) leaks: `:r`
 * does not fire BufReadCmd, so `:r <outside>` reads the file with no callback,
 * and a cmdline <CR> map cannot swallow it either. Chasing that means an
 * ever-growing denylist of read-family verbs where one miss is a silent escape.
 * Route B is bubblewrap: a fresh tmpfs root, only the paths nvim needs to boot,
 * and the project root bound read-write at /work. An out-of-root path simply
 * does not exist -- E484/ENOENT, enforced by the kernel, no bypass list, no
 * autocmds in the embedder, and it confines :r/:e/:w/:!/system()/plugins/any
 * future API at once.
 *
 * Cost: bwrap is Linux-only (macOS sandbox-exec / Windows TBD). When it is not
 * present we fall back to the old unconfined spawn -- gryce still works, but the
 * guard is absent, so the caller logs that plainly rather than pretending.
 *
 * `servePath.js` is unaffected and stays: it guards gryce's OWN document IO
 * (ctrl+s/ctrl+o), which is the main process's own file access, not Neovim's.
 */
import { spawnSync } from "node:child_process";

// Where the project root is mounted inside the sandbox, and so what Neovim
// reports as cwd and as the directory of every block file. The bridge is given
// this as its root, so a buffer named `/work/hello.c` still reads back as the
// block-relative `hello.c`.
export const SANDBOX_WORK = "/work";
// Where the embedded Neovim's own config (gryce.lua and the vendored
// colourscheme) is mounted read-only. gryce.lua finds it via its own source
// path, so the vendor tree must ride along next to it.
export const SANDBOX_NVIM = "/gryce/nvim";

// Is bubblewrap usable here? `bwrap --version` is the cheapest honest probe: a
// missing binary errors, and a sandbox that cannot unshare a user namespace
// (some hardened kernels) fails on the real spawn instead. We only gate on
// presence; a spawn failure is surfaced by Neovim's own onExit path.
export function detectBwrap(run = spawnSync) {
  try {
    const r = run("bwrap", ["--version"], { encoding: "utf8" });
    return r.status === 0;
  } catch {
    return false;
  }
}

// The bwrap argv that runs `nvimBin nvimArgs` inside the sandbox.
//
// The mount set is deliberately minimal. A convenience `--ro-bind / /` would
// re-expose every read and defeat the point, so each entry is here because
// Neovim cannot boot without it (measured: libs and the ld cache, passwd/group
// for the user lookup, nsswitch, the locale archive under /usr, /proc, /dev).
// Everything is `-try` where a distro might lack it, so a stripped box still
// boots. `--tmpfs /state` gives Neovim a private HOME/XDG_STATE_HOME: a fresh
// root hides the real one, and without a writable state dir Neovim warns E886.
export function sandboxArgs({ root, nvimDir, nvimBin = "nvim", nvimArgs = [] }) {
  return [
    "--unshare-all",
    "--uid", "0",
    // If the host app dies, the sandbox goes with it -- no orphaned engine.
    "--die-with-parent",
    "--tmpfs", "/",
    // The binaries and libraries. /bin, /lib and friends are symlinks into /usr
    // on every modern distro, so recreate them rather than bind each.
    "--ro-bind", "/usr", "/usr",
    "--symlink", "usr/bin", "/bin",
    "--symlink", "usr/lib", "/lib",
    "--symlink", "usr/lib", "/lib64",
    "--symlink", "usr/bin", "/sbin",
    "--ro-bind-try", "/etc/ld.so.cache", "/etc/ld.so.cache",
    "--ro-bind-try", "/etc/ld.so.conf", "/etc/ld.so.conf",
    "--ro-bind-try", "/etc/ld.so.conf.d", "/etc/ld.so.conf.d",
    "--ro-bind-try", "/etc/nsswitch.conf", "/etc/nsswitch.conf",
    "--ro-bind-try", "/etc/passwd", "/etc/passwd",
    "--ro-bind-try", "/etc/group", "/etc/group",
    "--ro-bind-try", "/etc/localtime", "/etc/localtime",
    "--proc", "/proc",
    "--dev", "/dev",
    "--tmpfs", "/tmp",
    "--tmpfs", "/state",
    "--setenv", "HOME", "/state",
    "--setenv", "XDG_STATE_HOME", "/state",
    // The project root, read-write: this is the ONLY writable place, and the
    // only part of the host filesystem besides the read-only runtime above.
    "--bind", root, SANDBOX_WORK,
    "--chdir", SANDBOX_WORK,
    "--ro-bind", nvimDir, SANDBOX_NVIM,
    nvimBin,
    ...nvimArgs,
  ];
}
