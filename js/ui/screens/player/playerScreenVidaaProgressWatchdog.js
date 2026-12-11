import * as internals from "./playerScreenContext.js";
import {
  stepVidaaProgressWatchdog,
  VIDAA_PROGRESS_CHECK_INTERVAL_MS
} from "../../../platform/vidaa/vidaaProgressWatchdog.js";

// VIDAA: recover a playback whose position stopped moving although nothing paused it.
// The startup and buffering guards do not cover this: after the first frame a native
// freeze shows no loading overlay, so schedulePlaybackStallGuard() returns early.
export function createPlayerScreenVidaaProgressWatchdogMethods() {
  const { PlayerController, Environment } = internals;

  return {
    startVidaaProgressWatchdog() {
      this.stopVidaaProgressWatchdog();
      if (!Environment.isVidaa()) return;
      this.vidaaProgressWatchdogState = null;
      this.vidaaProgressWatchdogTimer = setInterval(
        () => this.checkVidaaProgressWatchdog(),
        VIDAA_PROGRESS_CHECK_INTERVAL_MS
      );
    },
    stopVidaaProgressWatchdog() {
      if (this.vidaaProgressWatchdogTimer) {
        clearInterval(this.vidaaProgressWatchdogTimer);
      }
      this.vidaaProgressWatchdogTimer = null;
      this.vidaaProgressWatchdogState = null;
    },
    isVidaaProgressWatchdogEligible(video) {
      return Boolean(
        video &&
        this.activePlaybackUrl &&
        this.hasPresentedPlaybackFrame &&
        !this.paused &&
        !video.paused &&
        !video.ended &&
        !video.seeking &&
        !this.seekLoading &&
        this.seekPreviewSeconds == null &&
        globalThis.document?.visibilityState !== "hidden" &&
        !this.isExternalFrameMode?.() &&
        !this.isStartupErrorVisible?.() &&
        !this.isPostPlayVisible?.()
      );
    },
    checkVidaaProgressWatchdog() {
      if (!this.playerRouteActive) {
        this.stopVidaaProgressWatchdog();
        return;
      }
      const video = PlayerController.video;
      const currentTime = Number(video?.currentTime);
      const { state, action } = stepVidaaProgressWatchdog(this.vidaaProgressWatchdogState, {
        now: Date.now(),
        currentTime,
        eligible: this.isVidaaProgressWatchdogEligible(video)
      });
      this.vidaaProgressWatchdogState = state;
      if (action === "nudge") {
        // What a manual seek does: the native player reopens the stream at this position.
        console.warn("VIDAA playback position frozen; seeking in place", {
          currentTime,
          engine: PlayerController.playbackEngine
        });
        try {
          video.currentTime = currentTime;
          video.play()?.catch?.(() => {});
        } catch (_) {
          // The restart step below still follows if the position stays frozen.
        }
        return;
      }
      if (action !== "restart") return;
      const playbackUrl = this.activePlaybackUrl;
      const sourceCandidate =
        this.getStreamCandidateByUrl(playbackUrl) || this.getCurrentStreamCandidate();
      const attempt = this.claimVidaaPlaybackRestart(playbackUrl);
      if (attempt) {
        console.warn("VIDAA playback position still frozen; restarting the current source", {
          attempt,
          engine: PlayerController.playbackEngine
        });
        void this.playStreamByUrl(playbackUrl, {
          preservePlaybackState: true,
          resetSilentAudioState: false,
          sourceCandidate
        });
        return;
      }
      // Restarts used up: same ending as the stall guard.
      this.markPlaybackSourceFailed(playbackUrl, sourceCandidate);
      this.tryVidaaAutoPlayNextSource(sourceCandidate, { mediaErrorCode: 0, stalled: true });
    }
  };
}
