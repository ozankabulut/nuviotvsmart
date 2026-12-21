import assert from "node:assert/strict";

globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.__NUVIO_PLATFORM__ = "vidaa";
globalThis.location = { search: "" };
globalThis.document = { getElementById: () => null, documentElement: {} };
globalThis.fetch = () => {
  throw Error("Unexpected network request");
};

const [
  { createVidaaFreezeWatchdogState, evaluateVidaaFreezeWatchdog },
  { PlayerController },
  { PlayerScreen },
  { Platform }
] = await Promise.all([
  import("../js/platform/vidaa/vidaaFreezeWatchdog.js"),
  import("../js/core/player/playerController.js"),
  import("../js/ui/screens/player/playerScreen.js"),
  import("../js/platform/index.js")
]);

globalThis.__NUVIO_PLATFORM__ = "vidaa";
Platform.current = null;

// 1. Advancing playback produces no recovery action.
{
  const state = createVidaaFreezeWatchdogState();
  assert.equal(
    evaluateVidaaFreezeWatchdog(state, { now: 1000, currentSeconds: 1800 }).action,
    "none"
  );
  assert.equal(
    evaluateVidaaFreezeWatchdog(state, { now: 2000, currentSeconds: 1801 }).action,
    "none"
  );
  assert.equal(
    evaluateVidaaFreezeWatchdog(state, { now: 3000, currentSeconds: 1802 }).action,
    "none"
  );
}

// 2. Paused/seeking/ended playback never triggers recovery even after 60s at same timestamp.
{
  const state = createVidaaFreezeWatchdogState();
  evaluateVidaaFreezeWatchdog(state, { now: 1000, currentSeconds: 1800 });
  assert.equal(
    evaluateVidaaFreezeWatchdog(state, { now: 65000, currentSeconds: 1800, paused: true }).action,
    "none"
  );
  assert.equal(
    evaluateVidaaFreezeWatchdog(state, { now: 65000, currentSeconds: 1800, seeking: true }).action,
    "none"
  );
  assert.equal(
    evaluateVidaaFreezeWatchdog(state, { now: 65000, currentSeconds: 1800, ended: true }).action,
    "none"
  );
}

// 3. Frozen currentTime >= 4s with a forward buffered range triggers seek_gap with cooldown.
{
  const state = createVidaaFreezeWatchdogState();
  const bufferedRanges = [
    [0, 1800],
    [1802.0, 1825.0]
  ];
  evaluateVidaaFreezeWatchdog(state, { now: 1000, currentSeconds: 1800, bufferedRanges });
  const gapDecision = evaluateVidaaFreezeWatchdog(state, {
    now: 5500,
    currentSeconds: 1800,
    bufferedRanges
  });
  assert.equal(gapDecision.action, "seek_gap");
  assert.ok(gapDecision.targetTime >= 1802.0);

  // Within cooldown window, seek_gap does not repeat immediately.
  const cooldownDecision = evaluateVidaaFreezeWatchdog(state, {
    now: 10000,
    currentSeconds: 1800,
    bufferedRanges
  });
  assert.equal(cooldownDecision.action, "none");
}

// 4. Frozen currentTime without a recoverable buffer hole nudges range at >= 12s (with cooldown)
// and restarts the stream at >= 26s if still stuck.
{
  const state = createVidaaFreezeWatchdogState();
  evaluateVidaaFreezeWatchdog(state, { now: 1000, currentSeconds: 1800 });
  assert.equal(
    evaluateVidaaFreezeWatchdog(state, { now: 12000, currentSeconds: 1800 }).action,
    "none"
  );
  const nudgeDecision = evaluateVidaaFreezeWatchdog(state, { now: 13500, currentSeconds: 1800 });
  assert.equal(nudgeDecision.action, "nudge_range");
  assert.ok(nudgeDecision.targetTime > 1800);
  // Within cooldown window, nudge_range does not repeat.
  assert.equal(
    evaluateVidaaFreezeWatchdog(state, { now: 18000, currentSeconds: 1800 }).action,
    "none"
  );
  const restartDecision = evaluateVidaaFreezeWatchdog(state, { now: 27500, currentSeconds: 1800 });
  assert.equal(restartDecision.action, "restart");
}

// 5. buildHlsConfig bounds memory on VIDAA to prevent ~30m OOM/buffer freezes.
{
  const hlsConfig = PlayerController.buildHlsConfig({});
  assert.equal(hlsConfig.maxBufferLength, 25);
  assert.equal(hlsConfig.maxMaxBufferLength, 30);
  assert.equal(hlsConfig.maxBufferSize, 30 * 1000 * 1000);
}

// 6. PlayerScreen.restartVidaaFrozenPlayback restarts 3 times within 2 min, then fails over on 4th stall.
{
  const restartedCalls = [];
  const failedSources = [];
  const failovers = [];
  let fakeNow = 1_000_000;
  const origNow = Date.now;
  Date.now = () => fakeNow;

  try {
    const ui = {
      ...PlayerScreen,
      activePlaybackUrl: "https://stream.invalid/video.m3u8",
      vidaaStallRestartsByUrl: {},
      lastVidaaFreezeRestartAt: 0,
      getStreamCandidateByUrl: () => ({ url: "https://stream.invalid/video.m3u8" }),
      getCurrentStreamCandidate: () => ({ url: "https://stream.invalid/video.m3u8" }),
      playStreamByUrl(url, opts) {
        restartedCalls.push({ url, opts });
        return Promise.resolve();
      },
      markPlaybackSourceFailed(url, candidate) {
        failedSources.push({ url, candidate });
      },
      tryVidaaAutoPlayNextSource(candidate) {
        failovers.push(candidate);
        return true;
      }
    };

    for (let i = 1; i <= 3; i += 1) {
      fakeNow += 10_000;
      assert.equal(ui.restartVidaaFrozenPlayback("watchdog"), true);
      assert.equal(restartedCalls.length, i);
      assert.equal(restartedCalls[i - 1].opts.preservePlaybackState, true);
      assert.equal(restartedCalls[i - 1].opts.resetSilentAudioState, false);
    }

    fakeNow += 10_000;
    assert.equal(ui.restartVidaaFrozenPlayback("watchdog"), true);
    assert.equal(restartedCalls.length, 3, "4th stall in 2m should fail over instead of looping");
    assert.equal(failedSources.length, 1);
    assert.equal(failovers.length, 1);
  } finally {
    Date.now = origNow;
  }
}

console.log("test-vidaa-freeze-watchdog passed");
