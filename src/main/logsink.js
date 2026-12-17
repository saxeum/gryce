/* logsink.js - append the renderer's per-session input log to a file.
 *
 * The renderer is sandboxed and has no Node, so it cannot write a log itself;
 * it records events in memory (src/renderer/inputlog.js) and hands the formatted
 * lines here over IPC. This module is the writing half: it names one file per
 * session, creates the directory once, and appends the lines in the order they
 * arrive.
 *
 * Ordering matters and IPC does not promise it: two `append` calls can race, and
 * an append that lands before its directory exists would fail. So every write
 * goes through one promise chain -- each append waits for the previous -- which
 * makes the file a faithful, ordered transcript without the caller thinking
 * about it.
 *
 * One file per session, named for the session id, so two runs never interleave
 * and a bug is reproducible from the one file it names.
 */
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Where the session files go. GRYCE_LOG_DIR names it; the default is a stable
// directory in the temp area, so a run always leaves its log somewhere findable.
export function logDir(env = process.env) {
  return env.GRYCE_LOG_DIR || join(tmpdir(), "gryce-logs");
}

// The file one session writes to: named for the session, so it is unambiguous.
export function sessionFile(dir, sessionId) {
  return join(dir, `gryce-input-${sessionId}.log`);
}

// A fresh, sortable session id. crypto.randomUUID where available (Electron and
// Node both have it); a time+random fallback so this never throws for want of it.
export function newSessionId() {
  try {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  } catch {}
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// A sink for one session. `append` takes an array of already-formatted lines and
// writes them under a single header (the first append writes the header too).
export function createSink({ dir = logDir(), sessionId = newSessionId(), startedAt = new Date() } = {}) {
  const file = sessionFile(dir, sessionId);
  let chain = Promise.resolve();
  let headerWritten = false;

  // Everything funnels through `chain`, so the file is ordered and the mkdir
  // happens exactly once, before any line.
  function append(lines) {
    const list = Array.isArray(lines) ? lines : [lines];
    if (!list.length) return chain;
    chain = chain.then(async () => {
      await mkdir(dir, { recursive: true });
      const parts = [];
      if (!headerWritten) {
        headerWritten = true;
        // A header names the session and when it opened, so the body needs no
        // date on every line (formatEntry prints only the time of day).
        parts.push(`# gryce input log  session=${sessionId}  started=${startedAt.toISOString()}`);
      }
      parts.push(...list);
      await appendFile(file, parts.join("\n") + "\n", "utf8");
    }).catch(() => {}); // a full disk or a bad dir must not break the app
    return chain;
  }

  return { sessionId, dir, file, append };
}
