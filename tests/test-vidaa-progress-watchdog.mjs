import assert from "node:assert/strict";
import {
  stepVidaaProgressWatchdog,
  VIDAA_PROGRESS_NUDGE_AFTER_MS,
  VIDAA_PROGRESS_RESTART_AFTER_MS
} from "../js/platform/vidaa/vidaaProgressWatchdog.js";

const run = (steps) => {
  let state = null;
  return steps.map((input) => {
    const result = stepVidaaProgressWatchdog(state, { eligible: true, ...input });
    state = result.state;
    return result.action;
  });
};

// Playback that moves never triggers anything.
assert.deepEqual(
  run([
    { now: 0, currentTime: 10 },
    { now: 2000, currentTime: 12 },
    { now: 20000, currentTime: 30 }
  ]),
  ["none", "none", "none"]
);

// A frozen position: nudge first, then restart if it is still frozen.
const nudgeAt = VIDAA_PROGRESS_NUDGE_AFTER_MS;
const restartAt = nudgeAt + VIDAA_PROGRESS_RESTART_AFTER_MS;
assert.deepEqual(
  run([
    { now: 0, currentTime: 60 },
    { now: nudgeAt - 1, currentTime: 60 },
    { now: nudgeAt, currentTime: 60 },
    { now: restartAt - 1, currentTime: 60 },
    { now: restartAt, currentTime: 60 }
  ]),
  ["none", "none", "nudge", "none", "restart"]
);

// The nudge worked: playback moves again, no restart.
assert.deepEqual(
  run([
    { now: 0, currentTime: 60 },
    { now: nudgeAt, currentTime: 60 },
    { now: nudgeAt + 2000, currentTime: 62 },
    { now: restartAt + 5000, currentTime: 69 }
  ]),
  ["none", "nudge", "none", "none"]
);

// Paused, seeking or hidden (not eligible) resets the clock.
let state = stepVidaaProgressWatchdog(null, { now: 0, currentTime: 5, eligible: true }).state;
state = stepVidaaProgressWatchdog(state, { now: nudgeAt + 1, currentTime: 5, eligible: false }).state;
assert.equal(stepVidaaProgressWatchdog(state, { now: nudgeAt + 2, currentTime: 5, eligible: true }).action, "none");

console.log("VIDAA progress watchdog checks passed.");
