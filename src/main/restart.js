/* The policy for bringing the embedded Neovim back after it dies.
 *
 * Neovim is the editor's kernel, so gryce restarts it if it exits while the app
 * is running (a crash, or a deliberate `:qa!`). Left unbounded, that is a spin:
 * if the engine cannot stay up at all -- the binary is missing, not executable,
 * or its interpreter is gone -- it exits again immediately, the handler restarts
 * it at once, and the app burns CPU and floods the log. Measured before this
 * guard: ~150 restarts and ~150 log lines in 7 s.
 *
 * So count *rapid* failures (an exit within `rapidMs` of the start). A genuine
 * engine that had been up for a while resets the count; one that dies on the
 * spot every time does not, and after `maxFailures` we stop trying. Restarts
 * also back off, so a flapping engine does not hammer the machine.
 *
 * Pure and injectable (`now` is passed in), so the policy is unit-tested and the
 * window that runs it stays a thin caller.
 */
export function createRestartPolicy({
  rapidMs = 1000, // an exit this soon after start looks like "never came up"
  baseDelayMs = 50, // first retry, doubling each rapid failure
  maxDelayMs = 5000,
  maxFailures = 5, // give up after this many rapid failures in a row
} = {}) {
  let startedAt = 0;
  let failures = 0;
  return {
    // Record that an engine was just launched, so the next exit can be judged
    // rapid or not.
    started(now = Date.now()) {
      startedAt = now;
    },
    // Judge an exit that happened at `now`. Returns whether to restart, and the
    // delay before doing so. `restart:false` means stop and run without an
    // engine.
    exited(now = Date.now()) {
      const rapid = now - startedAt < rapidMs;
      failures = rapid ? failures + 1 : 0;
      if (failures >= maxFailures) return { restart: false, delay: 0, failures };
      const delay = Math.min(baseDelayMs * 2 ** (failures - 1), maxDelayMs);
      return { restart: true, delay, failures };
    },
    get failures() {
      return failures;
    },
  };
}
