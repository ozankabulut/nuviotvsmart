import { getVidaaBufferGapTarget } from "./vidaaBufferGap.js";

export const VIDAA_FREEZE_GAP_STALL_MS = 4000;
export const VIDAA_FREEZE_GAP_COOLDOWN_MS = 15000;
export const VIDAA_FREEZE_NUDGE_MS = 12000;
export const VIDAA_FREEZE_NUDGE_COOLDOWN_MS = 30000;
export const VIDAA_FREEZE_RESTART_MS = 26000;
export const VIDAA_FREEZE_MIN_PROGRESS_SECONDS = 0.05;
export const VIDAA_REBUFFER_FALLBACK_WINDOW_MS = 25000;
export const VIDAA_REBUFFER_FALLBACK_THRESHOLD = 2;
export const VIDAA_REBUFFER_FALLBACK_MIN_GAP_MS = 1500;

export function recordVidaaRebufferSample(
  timestamps = [],
  {
    now = Date.now(),
    windowMs = VIDAA_REBUFFER_FALLBACK_WINDOW_MS,
    threshold = VIDAA_REBUFFER_FALLBACK_THRESHOLD,
    minGapMs = VIDAA_REBUFFER_FALLBACK_MIN_GAP_MS
  } = {}
) {
  const valid = Array.isArray(timestamps)
    ? timestamps.filter((ts) => Number.isFinite(ts) && ts <= now && now - ts <= windowMs)
    : [];
  const last = valid.length ? valid[valid.length - 1] : null;
  if (last === null || now - last >= minGapMs) {
    valid.push(now);
  }
  return {
    timestamps: valid,
    triggered: valid.length >= threshold
  };
}

export function createVidaaFreezeWatchdogState() {
  return {
    lastCurrentSeconds: null,
    lastProgressAtMs: 0,
    lastGapRecoveryAtMs: 0,
    lastNudgeAtMs: 0
  };
}

/**
 * Inspects VIDAA playback progress on a 1s tick and decides whether silent
 * mid-playback freeze recovery (seeking across a buffer hole or restarting
 * the current stream) is needed.
 */
export function evaluateVidaaFreezeWatchdog(state, sample = {}) {
  const {
    now = Date.now(),
    currentSeconds,
    paused = false,
    ended = false,
    seeking = false,
    bufferedRanges = [],
    gapStallMs = VIDAA_FREEZE_GAP_STALL_MS,
    gapCooldownMs = VIDAA_FREEZE_GAP_COOLDOWN_MS,
    nudgeStallMs = VIDAA_FREEZE_NUDGE_MS,
    nudgeCooldownMs = VIDAA_FREEZE_NUDGE_COOLDOWN_MS,
    freezeThresholdMs = VIDAA_FREEZE_RESTART_MS,
    minProgressSeconds = VIDAA_FREEZE_MIN_PROGRESS_SECONDS
  } = sample;

  if (
    !state ||
    paused ||
    ended ||
    seeking ||
    !Number.isFinite(currentSeconds) ||
    currentSeconds < 0
  ) {
    if (state) {
      state.lastProgressAtMs = now;
      if (Number.isFinite(currentSeconds) && currentSeconds >= 0) {
        state.lastCurrentSeconds = currentSeconds;
      }
    }
    return { action: "none", stalledMs: 0 };
  }

  if (
    state.lastCurrentSeconds === null ||
    !state.lastProgressAtMs ||
    Math.abs(currentSeconds - state.lastCurrentSeconds) >= minProgressSeconds
  ) {
    state.lastCurrentSeconds = currentSeconds;
    state.lastProgressAtMs = now;
    return { action: "none", stalledMs: 0 };
  }

  const stalledMs = Math.max(0, now - state.lastProgressAtMs);
  if (stalledMs >= gapStallMs && Array.isArray(bufferedRanges) && bufferedRanges.length) {
    const gapTarget = getVidaaBufferGapTarget(currentSeconds, bufferedRanges);
    if (
      gapTarget !== null &&
      (!state.lastGapRecoveryAtMs || now - state.lastGapRecoveryAtMs >= gapCooldownMs)
    ) {
      state.lastGapRecoveryAtMs = now;
      return { action: "seek_gap", targetTime: gapTarget, stalledMs };
    }
  }

  if (
    stalledMs >= nudgeStallMs &&
    stalledMs < freezeThresholdMs &&
    (!state.lastNudgeAtMs || now - state.lastNudgeAtMs >= nudgeCooldownMs)
  ) {
    state.lastNudgeAtMs = now;
    return { action: "nudge_range", targetTime: currentSeconds + 0.05, stalledMs };
  }

  if (stalledMs >= freezeThresholdMs) {
    state.lastProgressAtMs = now;
    return { action: "restart", stalledMs };
  }

  return { action: "none", stalledMs };
}
