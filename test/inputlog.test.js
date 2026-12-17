/* Unit tests for inputlog.js -- the per-session keyboard/mouse record. Pure:
   no DOM, no clock of its own (the caller injects `now`), no I/O. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createLog,
  keyEvent,
  mouseEvent,
  wheelEvent,
  modString,
  formatEntry,
} from "../src/renderer/inputlog.js";

// A fixed clock, so the timestamps in a formatted line are deterministic.
function clock(times) {
  let i = 0;
  return () => times[Math.min(i++, times.length - 1)];
}

test("modString names the held modifiers in a stable order", () => {
  assert.equal(modString({}), "");
  assert.equal(modString({ ctrl: true }), "C-");
  assert.equal(modString({ ctrl: true, shift: true }), "C-S-");
  assert.equal(modString({ ctrl: true, alt: true, shift: true, meta: true }), "C-A-S-M-");
});

test("keyEvent reads a DOM-shaped event, defaulting the modifiers", () => {
  const r = keyEvent({ key: "a", code: "KeyA", ctrlKey: true });
  assert.equal(r.kind, "key");
  assert.equal(r.key, "a");
  assert.equal(r.code, "KeyA");
  assert.equal(r.ctrl, true);
  assert.equal(r.alt, false);
  assert.equal(r.repeat, false);
});

test("keyEvent carries caller-supplied routing through", () => {
  const r = keyEvent({ key: "b", ctrlKey: true }, { route: "prefix" });
  assert.equal(r.route, "prefix");
});

test("mouseEvent reads offset coords and rounds them; wheel keeps its deltas", () => {
  const m = mouseEvent("down", { offsetX: 10.6, offsetY: 3.2, button: 2 });
  assert.equal(m.action, "down");
  assert.equal(m.x, 11);
  assert.equal(m.y, 3);
  assert.equal(m.button, 2);
  const w = wheelEvent({ offsetX: 1, offsetY: 2, deltaX: -3, deltaY: 120 });
  assert.equal(w.action, "wheel");
  assert.equal(w.dy, 120);
  assert.equal(w.dx, -3);
});

test("record stamps a sequence number and a time, in order", () => {
  // the first tick stamps the session start; the records take the next two
  const log = createLog({ sessionId: "s", now: clock([900, 1000, 1001]) });
  log.record(keyEvent({ key: "a" }));
  log.record(keyEvent({ key: "b" }));
  const [a, b] = log.entries();
  assert.equal(a.seq, 1);
  assert.equal(b.seq, 2);
  assert.equal(a.t, 1000);
  assert.equal(b.t, 1001);
  assert.equal(log.startedAt, 900);
});

test("the log is per-session: it keeps the id it was given", () => {
  const log = createLog({ sessionId: "session-42" });
  assert.equal(log.sessionId, "session-42");
});

test("a session without an id gets a non-empty one of its own", () => {
  const a = createLog();
  const b = createLog();
  assert.ok(a.sessionId.length > 0);
  // two sessions must not collide; the fallback is time+random when there is no
  // crypto.randomUUID, so this only asserts they differ.
  assert.notEqual(a.sessionId, b.sessionId);
});

test("the log is bounded, dropping the oldest entries past the limit", () => {
  const log = createLog({ sessionId: "s", limit: 3 });
  for (const k of ["a", "b", "c", "d", "e"]) log.record(keyEvent({ key: k }));
  assert.equal(log.size(), 3);
  assert.deepEqual(log.entries().map((r) => r.key), ["c", "d", "e"]);
});

test("takePending returns only what is new, and never replays", () => {
  const log = createLog({ sessionId: "s", now: clock([0, 1, 2, 3]) });
  log.record(keyEvent({ key: "a" }));
  assert.deepEqual(log.takePending().map((r) => r.key), ["a"]);
  assert.deepEqual(log.takePending().map((r) => r.key), []);
  log.record(keyEvent({ key: "b" }));
  assert.deepEqual(log.takePending().map((r) => r.key), ["b"]);
});

test("a dropped head does not make takePending replay old entries", () => {
  const log = createLog({ sessionId: "s", limit: 2 });
  log.record(keyEvent({ key: "a" }));
  assert.deepEqual(log.takePending().map((r) => r.key), ["a"]);
  // now the ring wraps past a and b; only c has not been taken, and the entry
  // dropped since the last flush was already flushed, so it must not reappear.
  for (const k of ["b", "c", "d"]) log.record(keyEvent({ key: k }));
  assert.deepEqual(log.takePending().map((r) => r.key), ["c", "d"]);
  assert.deepEqual(log.takePending(), []);
});

test("formatEntry renders a key line with time, key, code and mods", () => {
  // a LOCAL wall-clock time, since formatEntry prints local HH:MM:SS.mmm
  const at = new Date(2026, 0, 1, 12, 0, 0, 5).getTime();
  const log = createLog({ sessionId: "s", now: clock([at]) });
  log.record(keyEvent({ key: "w", code: "KeyW", ctrlKey: true }, { route: "nvim", nvim: "<C-w>" }));
  const line = formatEntry(log.entries()[0]);
  assert.match(line, /^12:00:00\.005 key {3}w +KeyW +C- +route=nvim nvim="<C-w>"$/);
});

test("formatEntry names the space key rather than showing a blank", () => {
  const r = { seq: 1, t: 0, ...keyEvent({ key: " ", code: "Space" }) };
  assert.match(formatEntry(r), /key {3}Space/);
});

test("formatEntry escapes a control-character key so the record stays one line", () => {
  // Enter arrives as "\n" in e.key; a raw newline would split the record in two
  // and corrupt the transcript. It must be named, and no line may contain a
  // literal newline of its own.
  for (const [key, shown] of [["\n", "Enter"], ["\t", "Tab"], ["\r", "CR"]]) {
    const line = formatEntry({ seq: 1, t: 0, ...keyEvent({ key }, { route: "nvim" }) });
    assert.equal(line.includes("\n"), false, `${JSON.stringify(key)} did not split the line`);
    assert.match(line, new RegExp(`key {3}${shown} `), `${JSON.stringify(key)} is shown as ${shown}`);
  }
});

test("formatEntry shows any other control char as \\xNN", () => {
  // <C-a> can arrive as a raw 0x01; it must not survive as a control byte
  const line = formatEntry({ seq: 1, t: 0, ...keyEvent({ key: "\x01" }) });
  assert.match(line, /key {3}\\x01 /);
  assert.equal(/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(line), false, "no raw control byte in the line");
});

test("formatEntry renders a mouse line with its action and coords", () => {
  const r = { seq: 1, t: 0, ...mouseEvent("down", { offsetX: 12, offsetY: 34, button: 0 }) };
  const line = formatEntry(r);
  assert.match(line, /mouse down/);
  assert.match(line, /\( {2}12, {2}34\)/);
});

test("formatEntry marks a mouse event handed to Neovim", () => {
  const r = { seq: 1, t: 0, ...mouseEvent("down", { offsetX: 1, offsetY: 2 }, { nvim: true }) };
  assert.match(formatEntry(r), /->nvim/);
});

test("formatEntry renders a wheel line with both deltas", () => {
  const r = { seq: 1, t: 0, ...wheelEvent({ offsetX: 0, offsetY: 0, deltaX: 0, deltaY: -120 }) };
  const line = formatEntry(r);
  assert.match(line, /wheel dy= -120/);
});
