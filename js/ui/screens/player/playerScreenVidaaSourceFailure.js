/* eslint-disable no-unused-vars */
import * as internals from "./playerScreenContext.js";
import {
  decideVidaaSourceFailureReaction,
  isVidaaFailoverMediaError
} from "../../../platform/vidaa/vidaaAutoPlayFailover.js";
import { timeRangesToArray } from "../../../platform/vidaa/vidaaBufferGap.js";
import {
  isProxyableHttpUrl,
  isVidaaEdgeProxyConfigured,
  isVidaaEdgeProxyUrl
} from "../../../platform/vidaa/vidaaEdgeProxy.js";
import {
  createVidaaFreezeWatchdogState,
  evaluateVidaaFreezeWatchdog,
  recordVidaaRebufferSample
} from "../../../platform/vidaa/vidaaFreezeWatchdog.js";
import { nextVidaaStallRestarts } from "../../../platform/vidaa/vidaaStallRestart.js";

// VIDAA: every "this source cannot play here" ends the same way. Auto-play moves on to
// the next ranked source; otherwise playback stops on the in-player sources list with
// an alert on top and the next source focused. The startup error card is not used:
// its Go Back leaves the player when playback came from continue watching.
// Other platforms keep their error card and sources line.
export function createPlayerScreenVidaaSourceFailureMethods() {
  const { PlayerController, Environment, t } = internals;

  return {
    // A check found that the source cannot play (no media error fired).
    // `message` says what is wrong; the hint to choose another source is added here.
    handleVidaaSourceFailure({
      candidate = null,
      playbackUrl = this.activePlaybackUrl,
      title = "",
      message = "",
      failoverToast = "",
      logMessage = "VIDAA auto-play: source cannot play, trying the next one"
    } = {}) {
      const { settings, eligibility } = this.getVidaaAutoPlayFailoverContext();
      const next =
        eligibility === "eligible"
          ? this.pickVidaaAutoPlayFailoverCandidate(candidate, settings)
          : null;
      const reaction = decideVidaaSourceFailureReaction({
        eligibility,
        hasNextCandidate: Boolean(next)
      });
      this.markPlaybackSourceFailed(playbackUrl, candidate);
      if (reaction === "failover") {
        if (failoverToast) {
          this.showAspectToast(failoverToast, 4000);
        }
        this.startVidaaAutoPlayFailover(candidate, next, { logMessage });
        return reaction;
      }
      const hint =
        reaction === "none-left"
          ? t(
              "player_vidaa_no_source_left",
              {},
              "No other source could be tried automatically. Choose another source."
            )
          : t("player_vidaa_choose_another_source", {}, "Choose another source.");
      this.showVidaaSourcesAlert({ title, message: `${message} ${hint}` });
      return reaction;
    },
    // Opens the in-player sources list with an alert above the filters. Unlike
    // sourcesError it survives the list reload that opening the panel starts; it is
    // cleared when the panel closes (also when a new source is picked).
    showVidaaSourcesAlert({ title = "", message = "", keepPlayback = false } = {}) {
      if (!keepPlayback) {
        PlayerController.pause();
        this.paused = true;
        this.updateMediaSessionPlaybackState();
        this.loadingVisible = false;
        this.bufferingActive = false;
        this.dismissPauseOverlay();
        this.updateLoadingVisibility();
      }
      this.setControlsVisible(true, { focus: false });
      this.openSourcesPanel();
      this.sourcesAlert = {
        title: title || t("player_error_title", {}, "Playback Error"),
        message:
          String(message || "").trim() || t("player_error_playback_fallback", {}, "Playback error")
      };
      // Focus the source after the failed one: OK plays the next candidate.
      const listLength = this.getFilteredSources().length;
      if (
        !keepPlayback &&
        this.sourcesFocus?.zone === "list" &&
        this.sourcesFocus.index + 1 < listLength
      ) {
        this.sourcesFocus = { zone: "list", index: this.sourcesFocus.index + 1 };
      }
      this.renderSourcesPanel();
      this.updateUiTick();
    },
    // Called at the end of showStartupError. Returns true when the error went to the
    // sources list instead of the card (VIDAA with sources to choose from).
    presentStartupErrorInVidaaSources() {
      if (
        !Environment.isVidaa() ||
        !this.streamCandidates?.length ||
        this.isExternalFrameMode?.()
      ) {
        return false;
      }
      const message = this.startupErrorMessage;
      this.clearStartupError();
      this.showVidaaSourcesAlert({ message });
      return true;
    },
    // Restarts of the same source (stalls and media errors) are bounded per source:
    // another source starts with a fresh budget. Returns the attempt number, or 0.
    claimVidaaPlaybackRestart(playbackUrl) {
      const url = String(playbackUrl || "");
      if (this.vidaaStallRestartsUrl !== url) {
        this.vidaaStallRestartsUrl = url;
        this.vidaaStallRestarts = [];
      }
      const restarts = nextVidaaStallRestarts(this.vidaaStallRestarts, Date.now());
      if (!restarts) {
        return 0;
      }
      this.vidaaStallRestarts = restarts;
      return restarts.length;
    },
    // A media error after playback had started. Restart the same source at its position
    // (decode errors after a seek are often one-off, shared budget with stall restarts),
    // then fail over (auto-play). Returns true when one of them started.
    recoverVidaaPlaybackError(candidate, mediaErrorCode) {
      if (
        !Environment.isVidaa() ||
        !isVidaaFailoverMediaError(mediaErrorCode, globalThis.navigator?.onLine)
      ) {
        return false;
      }
      const attempt = this.claimVidaaPlaybackRestart(this.activePlaybackUrl);
      if (attempt) {
        console.warn("Playback error on VIDAA; restarting the current source", {
          attempt,
          mediaErrorCode
        });
        this.lastPlaybackErrorAt = 0;
        void this.playStreamByUrl(this.activePlaybackUrl, {
          preservePlaybackState: true,
          resetSilentAudioState: false,
          sourceCandidate: candidate
        });
        return true;
      }
      this.markPlaybackSourceFailed(this.activePlaybackUrl, candidate);
      return this.tryVidaaAutoPlayNextSource(candidate, { mediaErrorCode });
    },

    resetVidaaFreezeWatchdog({ clearRestartCooldown = false } = {}) {
      this.vidaaFreezeWatchdogState = createVidaaFreezeWatchdogState();
      if (clearRestartCooldown) {
        this.lastVidaaFreezeRestartAt = 0;
      }
    },

    maybeUpgradeVidaaDirectStreamToEdgeProxy(reason = "rebuffer-loop") {
      if (!Environment.isVidaa() || !this.activePlaybackUrl || !this.hasPresentedPlaybackFrame) {
        return false;
      }
      if (
        this.paused ||
        this.seeking ||
        this.pendingPlaybackRestore ||
        this.startupAudioGateActive
      ) {
        return false;
      }
      if (String(PlayerController.playbackEngine || "") !== "native-file") {
        return false;
      }
      if (!isVidaaEdgeProxyConfigured() || !isProxyableHttpUrl(this.activePlaybackUrl)) {
        return false;
      }
      if (
        isVidaaEdgeProxyUrl(PlayerController.currentPlaybackUrl) ||
        isVidaaEdgeProxyUrl(this.activePlaybackUrl)
      ) {
        return false;
      }
      if (!this.vidaaEdgeSegFallbackUrls) {
        this.vidaaEdgeSegFallbackUrls = new Set();
      }
      const stalledPlaybackUrl = this.activePlaybackUrl;
      if (this.vidaaEdgeSegFallbackUrls.has(stalledPlaybackUrl)) {
        return false;
      }
      this.vidaaEdgeSegFallbackUrls.add(stalledPlaybackUrl);
      this.vidaaRebufferStallTimestamps = [];
      this.vidaaFreezeWatchdogState = createVidaaFreezeWatchdogState();
      const sourceCandidate =
        this.getStreamCandidateByUrl?.(stalledPlaybackUrl) || this.getCurrentStreamCandidate?.();
      console.warn("VIDAA direct progressive stream stalling; switching to edge /seg proxy", {
        reason,
        url: stalledPlaybackUrl
      });
      this.showAspectToast?.("Proxy tamponu aktif edildi...", 3000);
      void this.playStreamByUrl(stalledPlaybackUrl, {
        preservePlaybackState: true,
        resetSilentAudioState: false,
        forceEdgeSegProxy: true,
        sourceCandidate
      });
      return true;
    },

    noteVidaaDirectRebufferStall(now = Date.now()) {
      if (!Environment.isVidaa() || !this.activePlaybackUrl || !this.hasPresentedPlaybackFrame) {
        return false;
      }
      if (String(PlayerController.playbackEngine || "") !== "native-file") {
        return false;
      }
      if (
        !isVidaaEdgeProxyConfigured() ||
        isVidaaEdgeProxyUrl(PlayerController.currentPlaybackUrl) ||
        isVidaaEdgeProxyUrl(this.activePlaybackUrl)
      ) {
        return false;
      }
      const result = recordVidaaRebufferSample(this.vidaaRebufferStallTimestamps, { now });
      this.vidaaRebufferStallTimestamps = result.timestamps;
      if (result.triggered) {
        return this.maybeUpgradeVidaaDirectStreamToEdgeProxy("rebuffer-loop");
      }
      return false;
    },

    restartVidaaFrozenPlayback(reason = "stall") {
      if (!Environment.isVidaa() || !this.activePlaybackUrl) {
        return false;
      }
      if (this.maybeUpgradeVidaaDirectStreamToEdgeProxy?.(reason)) {
        return true;
      }
      const now = Date.now();
      if (this.lastVidaaFreezeRestartAt && now - this.lastVidaaFreezeRestartAt < 5000) {
        return false;
      }
      const stalledPlaybackUrl = this.activePlaybackUrl;
      const sourceCandidate =
        this.getStreamCandidateByUrl?.(stalledPlaybackUrl) || this.getCurrentStreamCandidate?.();
      const attempt = this.claimVidaaPlaybackRestart(stalledPlaybackUrl);
      if (attempt) {
        this.lastVidaaFreezeRestartAt = now;
        this.vidaaFreezeWatchdogState = createVidaaFreezeWatchdogState();
        console.warn("Playback stalled on VIDAA; restarting the current source", {
          attempt,
          reason,
          engine: PlayerController.playbackEngine
        });
        void this.playStreamByUrl(stalledPlaybackUrl, {
          preservePlaybackState: true,
          resetSilentAudioState: false,
          sourceCandidate
        });
        return true;
      }
      console.warn("VIDAA stall restart limit reached; failing over to next source", {
        reason,
        url: stalledPlaybackUrl
      });
      this.vidaaFreezeWatchdogState = createVidaaFreezeWatchdogState();
      this.markPlaybackSourceFailed?.(stalledPlaybackUrl, sourceCandidate);
      return Boolean(this.tryVidaaAutoPlayNextSource?.(sourceCandidate, {}));
    },

    checkVidaaPlaybackFreeze(currentSeconds = this.getPlaybackCurrentSeconds()) {
      const video = PlayerController.video;
      if (!Environment.isVidaa() || !this.activePlaybackUrl || !video) {
        return false;
      }
      if (!this.vidaaFreezeWatchdogState) {
        this.vidaaFreezeWatchdogState = createVidaaFreezeWatchdogState();
      }
      const startupPending = Number(currentSeconds || 0) <= 0 && Number(video.readyState || 0) < 2;
      const decision = evaluateVidaaFreezeWatchdog(this.vidaaFreezeWatchdogState, {
        now: Date.now(),
        currentSeconds,
        paused:
          Boolean(video.paused) ||
          Boolean(this.paused) ||
          startupPending ||
          Boolean(this.pendingPlaybackRestore),
        ended: Boolean(video.ended),
        seeking: Boolean(video.seeking || this.seeking),
        bufferedRanges: timeRangesToArray(video.buffered)
      });
      if (decision.action === "seek_gap") {
        console.warn("Buffer hole detected on VIDAA mid-playback; jumping ahead", {
          targetTime: decision.targetTime,
          stalledMs: decision.stalledMs
        });
        try {
          video.currentTime = decision.targetTime;
          video.play?.();
          this.markPlaybackProgress?.();
          return true;
        } catch (_) {
          // Fall through to stall restart on next tick if seek fails.
        }
      }
      if (decision.action === "nudge_range") {
        console.warn("Progressive playback stalled on VIDAA; nudging range request", {
          targetTime: decision.targetTime,
          stalledMs: decision.stalledMs
        });
        try {
          video.currentTime = decision.targetTime;
          video.play?.();
          this.markPlaybackProgress?.();
          return true;
        } catch (_) {
          // Fall through to full restart if range nudge fails.
        }
      }
      if (decision.action === "restart") {
        return this.restartVidaaFrozenPlayback("watchdog");
      }
      return false;
    }
  };
}
