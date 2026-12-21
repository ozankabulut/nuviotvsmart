import { Platform } from "./index.js";

export const Environment = {
  isWebOS() {
    return Platform.isWebOS();
  },

  // These platforms read embedded subtitles from the file and draw them in HTML.
  extractsEmbeddedSubtitles() {
    return Platform.isWebOS() || Platform.getName() === "vega";
  },

  isTizen() {
    return Platform.isTizen();
  },

  isVidaa() {
    return Platform.isVidaa();
  },

  getWebOsMajorVersion() {
    return Platform.getWebOsMajorVersion();
  },

  isBrowser() {
    return Platform.isBrowser();
  },

  isBackEvent(event) {
    return Platform.isBackEvent(event);
  },

  getDeviceLabel() {
    return Platform.getDeviceLabel();
  },

  // Which label glyphs the device can draw ({ emoji, flags, symbols, letters }),
  // or null when it draws them all (only VIDAA reports this).
  getGlyphSupport() {
    return Platform.getCapabilities?.()?.glyphs || null;
  }
};
