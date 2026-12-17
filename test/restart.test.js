/* Unit tests for the Neovim restart policy (src/main/restart.js). Pure: the
 * clock is injected, so the backoff and give-up rules are checked exactly, with
 * no process to spawn and no timers to wait on. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRestartPolicy } from "../src/main/restart.js";

test("an engine that ran a while then died is restarted promptly", () => {
  const p = createRestartPolicy();
  p.started(0);
  const v = p.exited(10_000); // up for 10s: a real crash, not a doomed binary
  assert.equal(v.restart, true);
  assert.equal(v.failures, 0, "a long-lived engine carries no failure count");
});

test("rapid failures back off, doubling, and are capped", () => {
  const p = createRestartPolicy({ baseDelayMs: 50, maxDelayMs: 400, maxFailures: 10 });
  const delays = [];
  for (let i = 0; i < 5; i++) {
    p.started(0);
    delays.push(p.exited(10).delay); // 10ms later: rapid
  }
  assert.deepEqual(delays, [50, 100, 200, 400, 400], "doubles then caps at maxDelayMs");
});

test("a doomed engine is given up on after maxFailures", () => {
  const p = createRestartPolicy({ maxFailures: 3 });
  const verdicts = [];
  for (let i = 0; i < 4; i++) {
    p.started(0);
    verdicts.push(p.exited(10).restart);
  }
  assert.deepEqual(verdicts, [true, true, false, false], "stops at the cap");
  assert.equal(p.failures, 4, "the count keeps rising so the log can report it");
});

test("a healthy run in between resets the count (a flapping engine recovers)", () => {
  const p = createRestartPolicy({ maxFailures: 2 });
  p.started(0);
  p.exited(10); // rapid failure 1
  p.started(0);
  assert.equal(p.exited(10).restart, false, "failure 2 reaches the cap and stops");
  // an engine that then stays up for a while, and dies -- the count resets, so
  // a later genuine crash is retried again rather than being written off.
  p.started(0);
  p.exited(10_000);
  assert.equal(p.failures, 0, "a healthy run clears the failures");
  assert.equal(p.exited(10).failures, 1, "and counting starts over");
});

test("an exit exactly at rapidMs is not counted as rapid", () => {
  const p = createRestartPolicy({ rapidMs: 1000 });
  p.started(0);
  assert.equal(p.exited(1000).failures, 0, "the boundary counts as a real run");
});
