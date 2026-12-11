// VIDAA opens HLS with the TV's own <video> pipeline first (native-hls). Some HLS hosts
// stall that pipeline once its first buffer runs out, while hls.js plays them through.
// For those hosts only, hls.js goes first; every other HLS source keeps native-hls, so
// HDR, Dolby Vision and passthrough audio still reach the TV decoder.
// The whole URL is tested so a host wrapped in a proxy URL still matches.
const VIDAA_HLS_JS_FIRST_PATTERNS = [
  // RecTV CDN, e.g. load.prectv63.lol (the number changes over time).
  /(^|[./])p?rectv\d*\.[a-z]/i
];

export function isVidaaHlsJsFirstUrl(url) {
  const value = String(url || "");
  if (!value) return false;
  return VIDAA_HLS_JS_FIRST_PATTERNS.some((pattern) => pattern.test(value));
}
