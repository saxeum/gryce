/* inputlog.js - a per-session record of the mouse and keyboard events gryce
 * receives, and how each one was routed.
 *
 * Why it exists: the interesting bugs in gryce are "I pressed X and nothing
 * happened" ones -- a key swallowed by the prefix, a chord eaten before Neovim
 * saw it, a click that landed on the wrong block, a session that feels stuck.
 * `gryceState` shows the RESULT of an input but not the input itself, so there
 * is no way to see what actually arrived. This module keeps that record: one
 * entry per key, pointer press/move/release, double-click and wheel, each
 * stamped with a sequence number and a wall-clock time, plus the routing that
 * followed ("this key armed the prefix", "this key went to Neovim as <C-w>").
 *
 * It is PURE -- no DOM, no clocks of its own, no I/O. The callers pass a small
 * plain object per event (the helpers in `keyEvent` / `mouseEvent` read a DOM
 * event, but a test can pass any object with those fields). That keeps the log
 * unit-testable without a display and lets the renderer (which has the events)
 * stay the only place that touches the DOM.
 *
 * A log is PER SESSION: it carries a session id and a start time, so records
 * from different runs never get confused once they are written to disk. The
 * in-memory list is bounded (`limit`), dropping the oldest entries, so a long
 * session of mouse moves cannot grow without bound; everything dropped has
 * already been flushed to the session file by the time it goes.
 */

// A default session id: a random-ish, sortable token. crypto.randomUUID is
// present in Electron's renderer and in Node; fall back to time+random for any
// environment without it, so the module never throws for want of a UUID.
function defaultId() {
  try {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  } catch {}
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// The modifier keys as one compact, stable string ("C-S-A-"): what a log line
// shows and what a test can assert on, rather than four loose booleans.
export function modString({ ctrl = false, alt = false, shift = false, meta = false } = {}) {
  return `${ctrl ? "C-" : ""}${alt ? "A-" : ""}${shift ? "S-" : ""}${meta ? "M-" : ""}`;
}

// A key event's record fields, read from a DOM KeyboardEvent (or anything with
// the same shape). `seq` and `t` are added by record(); the caller fills in
// `route` (and `nvim`, when the key was forwarded) once it knows them.
export function keyEvent(e, extra = {}) {
  return {
    kind: "key",
    key: e.key,
    code: e.code ?? "",
    repeat: !!e.repeat,
    ctrl: !!e.ctrlKey,
    alt: !!e.altKey,
    shift: !!e.shiftKey,
    meta: !!e.metaKey,
    ...extra,
  };
}

// A pointer event's record fields. `action` names what happened ("down",
// "move", "up", "dblclick", "wheel"); the caller adds context it owns, such as
// whether the event went to Neovim (`nvim: true`) instead of the camera.
export function mouseEvent(action, e, extra = {}) {
  return {
    kind: "mouse",
    action,
    x: Math.round(e.offsetX ?? e.clientX ?? 0),
    y: Math.round(e.offsetY ?? e.clientY ?? 0),
    button: e.button ?? 0,
    ctrl: !!e.ctrlKey,
    alt: !!e.altKey,
    shift: !!e.shiftKey,
    meta: !!e.metaKey,
    ...extra,
  };
}

// A wheel event's record fields; `dy`/`dx` are the deltas.
export function wheelEvent(e, extra = {}) {
  return {
    kind: "mouse",
    action: "wheel",
    x: Math.round(e.offsetX ?? e.clientX ?? 0),
    y: Math.round(e.offsetY ?? e.clientY ?? 0),
    dx: e.deltaX ?? 0,
    dy: e.deltaY ?? 0,
    ctrl: !!e.ctrlKey,
    alt: !!e.altKey,
    shift: !!e.shiftKey,
    meta: !!e.metaKey,
    ...extra,
  };
}

// A lifecycle note: something that is not an input but belongs in the session
// transcript, so a "the session felt stuck" report can be read against what the
// app itself did (started, nvim restarted, the window closed). Same record
// shape, a free-text `text` instead of a key or a pointer.
export function note(text, extra = {}) {
  return { kind: "note", text: String(text), ...extra };
}

// One record as a single, greppable line. Stable and column-aligned enough to
// scan by eye: time, kind, the event, then how it was routed.
export function formatEntry(r) {
  const t = timestamp(r.t);
  if (r.kind === "note") {
    return `${t} note  ${r.text}`;
  }
  if (r.kind === "key") {
    const mods = modString(r);
    const key = displayKey(r.key);
    const route = r.route ? ` route=${r.route}` : "";
    const nvim = r.nvim != null ? ` nvim=${JSON.stringify(r.nvim)}` : "";
    return `${t} key   ${key.padEnd(8)} ${(r.code || "").padEnd(8)} ${mods.padEnd(8)}${route}${nvim}`;
  }
  if (r.action === "wheel") {
    const mods = modString(r);
    return `${t} wheel dy=${String(r.dy).padStart(5)} dx=${String(r.dx).padStart(4)} mods=${mods} at (${r.x},${r.y})`;
  }
  const mods = modString(r);
  const btn = r.button != null ? ` btn=${r.button}` : "";
  const to = r.nvim ? " ->nvim" : "";
  const route = r.route ? ` route=${r.route}` : "";
  return `${t} mouse ${String(r.action).padEnd(8)} (${String(r.x).padStart(4)},${String(r.y).padStart(4)})${btn} mods=${mods}${to}${route}`;
}

// A key name safe to print on ONE line. A printable key is itself (a space
// shown as "Space"); a control character or anything non-printing is escaped,
// because a raw newline in `e.key` (Enter, and Control-J) would otherwise split
// the record across two lines. Named keys ("Enter", "Escape", "ArrowLeft") pass
// through untouched.
function displayKey(key) {
  const k = String(key ?? "");
  if (k === " ") return "Space";
  if (k === "\n") return "Enter";
  if (k === "\t") return "Tab";
  if (k === "\r") return "CR";
  // Any other control char (e.g. <C-j> delivers "\n" too, but a raw 0x01 can
  // arrive for Control-A): show it as \xNN so the line survives intact.
  let out = "";
  for (const ch of k) {
    const c = ch.codePointAt(0);
    out += c < 0x20 || c === 0x7f ? `\\x${c.toString(16).padStart(2, "0")}` : ch;
  }
  return out;
}

// epoch ms -> HH:MM:SS.mmm, local time. Only the time of day: the session file
// names the day, and a per-session log is read within one sitting.
function timestamp(ms) {
  const d = new Date(ms);
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

// A per-session log. `entries()` is the live, bounded list; `record()` stamps
// and appends; `takePending()` drains what has not been handed to the writer
// yet (so the caller can flush to disk without re-sending old lines).
export function createLog({ sessionId, now = () => Date.now(), limit = 20000 } = {}) {
  const startedAt = now();
  const entries = [];
  let seq = 0;
  let flushed = 0; // how many entries have been taken by takePending()
  const id = sessionId || defaultId();

  return {
    sessionId: id,
    startedAt,
    // Append one event. The fields are taken as-is, so the caller may keep a
    // reference and fill in `route` after it learns where the event went.
    record(fields) {
      const r = { seq: ++seq, t: now(), ...fields };
      entries.push(r);
      if (entries.length > limit) entries.splice(0, entries.length - limit);
      return r;
    },
    entries() {
      return entries;
    },
    // The entries recorded since the last call, so the caller can flush just
    // the new ones to disk. Keyed on each entry's own `seq`, so a bounded head
    // that has already been dropped never replays and never re-sends: the
    // watermark is the seq of the newest entry, not an index into the ring.
    takePending() {
      const fresh = entries.filter((r) => r.seq > flushed);
      if (entries.length) flushed = entries[entries.length - 1].seq;
      return fresh;
    },
    text() {
      return entries.map(formatEntry).join("\n");
    },
    formatEntry,
    size: () => entries.length,
  };
}
