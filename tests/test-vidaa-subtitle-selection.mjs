import assert from "node:assert/strict";

globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.__NUVIO_PLATFORM__ = "vidaa";
globalThis.location = { search: "" };
const stubEl = () => {
  const childNodes = [];
  return {
    style: {},
    textContent: "",
    innerHTML: "",
    dataset: {},
    width: 0,
    height: 0,
    childNodes,
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    setAttribute() {},
    getAttribute: () => null,
    getContext: () => ({ clearRect() {} }),
    appendChild(child) {
      childNodes.push(child);
    },
    removeChild(child) {
      const idx = childNodes.indexOf(child);
      if (idx >= 0) childNodes.splice(idx, 1);
    },
    replaceChildren(...children) {
      childNodes.splice(0, childNodes.length, ...children);
    },
    querySelector: () => null,
    querySelectorAll: () => []
  };
};
globalThis.document = {
  getElementById: () => stubEl(),
  createElement: () => stubEl(),
  documentElement: {}
};
globalThis.fetch = async (url) => {
  const body = `WEBVTT\n\n00:00:01.000 --> 00:00:05.000\nTest line from ${url}\n`;
  return {
    ok: true,
    status: 200,
    headers: { get: () => "text/vtt; charset=utf-8" },
    text: async () => body,
    arrayBuffer: async () => new TextEncoder().encode(body).buffer
  };
};

const [
  { PlayerController },
  { PlayerScreen },
  { Platform },
  { subtitleRepository },
  { addonRepository },
  { SubtitleApi }
] = await Promise.all([
  import("../js/core/player/playerController.js"),
  import("../js/ui/screens/player/playerScreen.js"),
  import("../js/platform/index.js"),
  import("../js/data/repository/subtitleRepository.js"),
  import("../js/data/repository/addonRepository.js"),
  import("../js/data/remote/api/subtitleApi.js")
]);

globalThis.__NUVIO_PLATFORM__ = "vidaa";
Platform.current = null;

// 1. SubtitleRepository must disambiguate duplicate subtitle IDs returned by multiple addons.
const originalGetInstalledAddons = addonRepository.getInstalledAddons;
const originalApiGetSubtitles = SubtitleApi.getSubtitles;
try {
  addonRepository.getInstalledAddons = async () => [
    {
      id: "opensubs-a",
      name: "OpenSubtitles A",
      displayName: "OpenSubtitles A",
      baseUrl: "https://subs-a.invalid",
      resources: [{ name: "subtitles", types: ["movie"] }]
    },
    {
      id: "opensubs-b",
      name: "OpenSubtitles B",
      displayName: "OpenSubtitles B",
      baseUrl: "https://subs-b.invalid",
      resources: [{ name: "subtitles", types: ["movie"] }]
    }
  ];
  SubtitleApi.getSubtitles = async (url) => ({
    subtitles: [
      {
        id: "12345",
        url: url.includes("subs-a")
          ? "https://subs-a.invalid/12345.srt"
          : "https://subs-b.invalid/12345.srt",
        lang: "tur"
      }
    ]
  });

  const merged = await subtitleRepository.getSubtitles("movie", "tt1234567", null, {});
  assert.equal(merged.length, 2);
  assert.notEqual(merged[0].id, merged[1].id, "duplicate addon subtitle ids must be disambiguated");
} finally {
  addonRepository.getInstalledAddons = originalGetInstalledAddons;
  SubtitleApi.getSubtitles = originalApiGetSubtitles;
}

// 2. applyFallbackAddonSubtitle on VIDAA must use HTML overlay and disable native/HLS/DASH tracks.
const disabledCalls = [];
const origHls = PlayerController.setHlsSubtitleTrack;
const origDash = PlayerController.setDashTextTrack;
const origNative = PlayerController.setNativeTextTrack;
const origAvPlayCheck = PlayerController.isUsingAvPlay;
const origVideo = PlayerController.video;

try {
  PlayerController.isUsingAvPlay = () => false;
  PlayerController.setHlsSubtitleTrack = (idx) => disabledCalls.push(["hls", idx]);
  PlayerController.setDashTextTrack = (idx) => disabledCalls.push(["dash", idx]);
  PlayerController.setNativeTextTrack = (idx) => disabledCalls.push(["native", idx]);
  PlayerController.video = {
    currentTime: 2,
    textTracks: [
      { language: "eng", label: "English", mode: "showing" },
      { language: "tur", label: "Turkish", mode: "disabled" }
    ],
    querySelectorAll: () => [],
    appendChild() {}
  };

  let htmlOverlayCalled = false;
  let clearOverlayCalled = false;
  const ui = {
    ...PlayerScreen,
    container: stubEl(),
    selectedAddonSubtitleId: null,
    selectedSubtitleTrackIndex: 0,
    selectedEmbeddedSubtitleTrackIndex: -1,
    selectedManifestSubtitleTrackId: null,
    htmlSubtitleSelectedId: null,
    htmlSubtitleCues: [],
    htmlSubtitleOverlayCues: [],
    assSubtitleRenderer: null,
    externalTrackNodes: [],
    externalSubtitleObjectUrls: [],
    embeddedSubtitleTracks: [],
    manifestSubtitleTracks: [],
    subtitleSelectionToken: 1,
    subtitles: [
      { id: "sub-1", url: "https://subs-a.invalid/1.vtt", lang: "tur", addonName: "OpenSubtitles" },
      { id: "sub-2", url: "https://subs-b.invalid/2.vtt", lang: "tur", addonName: "SubDL" }
    ],
    clearMountedExternalSubtitleTracks() {},
    clearHtmlSubtitleOverlay() {
      clearOverlayCalled = true;
      this.htmlSubtitleSelectedId = null;
      this.htmlSubtitleCues = [];
      this.htmlSubtitleOverlayCues = [];
    },
    destroyAssSubtitleRenderer() {},
    invalidateTrackDialogCaches() {},
    refreshSubtitleCueStyles() {},
    renderControlButtons() {},
    renderSubtitleDialog() {},
    maybeRunAutomaticSubtitleSync() {},
    syncTrackState() {
      return PlayerScreen.syncTrackState.call(this);
    },
    renderSubtitleOptions() {},
    updateSubtitleSelectionUi() {},
    updateSubtitleMenuButton() {},
    resolveBuiltInSubtitleBoundary(tracks) {
      return tracks.length;
    },
    getTextTracks() {
      return Array.from(PlayerController.video.textTracks || []);
    },
    getPlaybackCurrentSeconds() {
      return PlayerController.video.currentTime;
    }
  };

  const origApplyHtml = ui.applyTvHtmlAddonSubtitle;
  ui.applyTvHtmlAddonSubtitle = async function (...args) {
    htmlOverlayCalled = true;
    return origApplyHtml.apply(this, args);
  };

  await ui.applyFallbackAddonSubtitle(0, 1, ui.subtitles[0]);

  assert.equal(
    htmlOverlayCalled,
    true,
    "VIDAA must route addon subtitles through applyTvHtmlAddonSubtitle"
  );
  assert.equal(clearOverlayCalled, true);
  assert.equal(ui.htmlSubtitleSelectedId, "sub-1");
  assert.equal(
    ui.externalTrackNodes.length,
    0,
    "VIDAA HTML overlay should not append native <track> elements"
  );
  assert.deepEqual(disabledCalls, [
    ["hls", -1],
    ["dash", -1],
    ["native", -1]
  ]);

  // 3. syncTrackState on VIDAA must NOT adopt native showing track while HTML addon subtitle is active.
  ui.selectedAddonSubtitleId = "sub-1";
  ui.selectedSubtitleTrackIndex = 0;
  ui.syncTrackState();
  assert.equal(ui.selectedSubtitleTrackIndex, -1);

  // 4. getSubtitleEntries("builtIn") must show 0 selected tracks while an addon subtitle is active,
  // and getSubtitleEntries("addons") must highlight only 1 addon entry.
  const builtInEntries = ui.getSubtitleEntries("builtIn");
  const selectedBuiltIn = builtInEntries.filter((entry) => entry.selected);
  assert.equal(
    selectedBuiltIn.length,
    0,
    "built-in tracks must not appear selected alongside an addon subtitle"
  );

  const addonEntries = ui.getSubtitleEntries("addons");
  const selectedAddons = addonEntries.filter((entry) => entry.selected);
  assert.equal(selectedAddons.length, 1, "exactly one addon subtitle entry must appear selected");
  assert.equal(selectedAddons[0].subtitleId, "sub-1");
  if (ui.htmlSubtitleRenderTimer != null) {
    clearTimeout(ui.htmlSubtitleRenderTimer);
    ui.htmlSubtitleRenderTimer = null;
  }
} finally {
  PlayerController.setHlsSubtitleTrack = origHls;
  PlayerController.setDashTextTrack = origDash;
  PlayerController.setNativeTextTrack = origNative;
  PlayerController.isUsingAvPlay = origAvPlayCheck;
  PlayerController.video = origVideo;
}

console.log("test-vidaa-subtitle-selection passed");
