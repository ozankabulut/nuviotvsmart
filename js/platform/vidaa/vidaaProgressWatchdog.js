// VIDAA's native player can freeze mid-playback without a usable "waiting" event:
// currentTime stops while the video still reads as playing. Pause/play or a seek
// recovers it, so the watchdog does the same when the position has not moved:
// first a seek to the current position ("nudge"), then a restart of the source at
// that position. It only runs while playback is meant to be running (see the caller).
export const VIDAA_PROGRESS_CHECK_INTERVAL_MS = 2000;
export const VIDAA_PROGRESS_NUDGE_AFTER_MS = 8000;
export const VIDAA_PROGRESS_RESTART_AFTER_MS = 10000;
const MOVED_SECONDS = 0.05;

function freshState(now, currentTime) {
  return {
    lastTime: Number.isFinite(currentTime) ? currentTime : null,
    since: now,
    nudged: false
  };
}

// Returns { state, action } where action is "none", "nudge" or "restart".
export function stepVidaaProgressWatchdog(
  previous,
  { now, currentTime, eligible },
  {
    nudgeAfterMs = VIDAA_PROGRESS_NUDGE_AFTER_MS,
    restartAfterMs = VIDAA_PROGRESS_RESTART_AFTER_MS
  } = {}
) {
  if (!eligible || !Number.isFinite(currentTime) || !previous || previous.lastTime === null) {
    return { state: freshState(now, currentTime), action: "none" };
  }
  if (Math.abs(currentTime - previous.lastTime) > MOVED_SECONDS) {
    return { state: freshState(now, currentTime), action: "none" };
  }
  const stuckMs = now - previous.since;
  if (!previous.nudged && stuckMs >= nudgeAfterMs) {
    return { state: { lastTime: currentTime, since: now, nudged: true }, action: "nudge" };
  }
  if (previous.nudged && stuckMs >= restartAfterMs) {
    return { state: freshState(now, currentTime), action: "restart" };
  }
  return { state: previous, action: "none" };
}
