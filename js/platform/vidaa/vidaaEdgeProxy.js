import { VIDAA_PROXY_TOKEN, VIDAA_PROXY_URL } from "../../config.js";

const DEFAULT_RESOLVE_TIMEOUT_MS = 6000;

function isMediaContentType(contentType = "") {
  const ct = String(contentType || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  return /^(?:video|audio)\//.test(ct) || ct.includes("mpegurl") || ct.includes("dash+xml");
}

function isKnownDashEndpoint(rawUrl = "", sourceType = "") {
  if (/dash\+xml/i.test(String(sourceType || ""))) return true;
  try {
    return new URL(rawUrl).pathname.toLowerCase().endsWith(".mpd");
  } catch {
    return /\.mpd(?:$|\?)/i.test(String(rawUrl || ""));
  }
}

function isKnownHlsEndpoint(rawUrl = "", sourceType = "") {
  if (/mpegurl/i.test(String(sourceType || ""))) return true;
  try {
    const pathname = new URL(rawUrl).pathname.toLowerCase();
    return (
      pathname.endsWith(".m3u8") ||
      pathname.endsWith(".m3u") ||
      pathname === "/rtv" ||
      pathname === "/hls"
    );
  } catch {
    return /\.m3u8(?:$|\?)|\/(?:rtv|hls)(?:\?|$)/i.test(String(rawUrl || ""));
  }
}

export function getVidaaEdgeProxyConfig() {
  const runtimeEnv = globalThis.__NUVIO_ENV__ || {};
  const baseUrl = String(runtimeEnv.VIDAA_PROXY_URL ?? VIDAA_PROXY_URL ?? "")
    .trim()
    .replace(/\/+$/, "");
  const token = String(runtimeEnv.VIDAA_PROXY_TOKEN ?? VIDAA_PROXY_TOKEN ?? "").trim();
  return { baseUrl, token };
}

export function isVidaaEdgeProxyConfigured() {
  const { baseUrl, token } = getVidaaEdgeProxyConfig();
  return Boolean(baseUrl && token);
}

export function isVidaaEdgeProxyUrl(rawUrl, proxyBaseUrl = getVidaaEdgeProxyConfig().baseUrl) {
  if (!rawUrl || !proxyBaseUrl) return false;
  try {
    return new URL(String(rawUrl)).origin === new URL(String(proxyBaseUrl)).origin;
  } catch {
    return false;
  }
}

export function isProxyableHttpUrl(rawUrl, proxyBaseUrl = getVidaaEdgeProxyConfig().baseUrl) {
  const value = String(rawUrl || "").trim();
  if (!value) return false;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return false;
  if (proxyBaseUrl) {
    try {
      if (parsed.origin === new URL(proxyBaseUrl).origin) return false;
    } catch {
      // ignore invalid base url
    }
  }
  return true;
}

export function encodeHeadersBase64Url(headers = {}) {
  if (!headers || typeof headers !== "object") return "";
  const clean = {};
  for (const [key, value] of Object.entries(headers)) {
    const name = String(key || "").trim();
    const val = String(value ?? "").trim();
    if (name && val) clean[name] = val;
  }
  if (!Object.keys(clean).length) return "";
  const bytes = new TextEncoder().encode(JSON.stringify(clean));
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function buildVidaaEdgeUrl(
  endpoint,
  targetUrl,
  headers = {},
  { proxySegments = false } = {}
) {
  const { baseUrl, token } = getVidaaEdgeProxyConfig();
  if (!baseUrl || !token || !targetUrl) return "";
  const url = new URL(endpoint, `${baseUrl}/`);
  url.searchParams.set("t", token);
  url.searchParams.set("u", targetUrl);
  const encodedHeaders = encodeHeadersBase64Url(headers);
  if (encodedHeaders) {
    url.searchParams.set("h", encodedHeaders);
  }
  if (endpoint === "/hls" && proxySegments) {
    url.searchParams.set("seg", "1");
  }
  return url.toString();
}

export function upgradeVidaaHlsProxyToSegmentMode(rawUrl) {
  const { baseUrl } = getVidaaEdgeProxyConfig();
  if (!baseUrl || !rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    const proxyOrigin = new URL(baseUrl).origin;
    if (parsed.origin !== proxyOrigin || parsed.pathname !== "/hls") return null;
    if (parsed.searchParams.get("seg") === "1") return null;
    parsed.searchParams.set("seg", "1");
    return parsed.toString();
  } catch {
    return null;
  }
}

export async function resolveVidaaEdgePlayback(
  rawUrl,
  {
    requestHeaders = {},
    sourceType = "",
    restrictedHeaders = false,
    notWebReady = false,
    forceStreamProxy = false,
    timeoutMs = DEFAULT_RESOLVE_TIMEOUT_MS,
    fetchImpl = globalThis.fetch
  } = {}
) {
  const { baseUrl, token } = getVidaaEdgeProxyConfig();
  if (!baseUrl || !token || typeof fetchImpl !== "function") {
    return null;
  }
  if (!isProxyableHttpUrl(rawUrl, baseUrl)) {
    return null;
  }

  // Known HLS endpoints with browser-restricted headers (e.g. RecTV /rtv with
  // User-Agent + Referer) skip /resolve to avoid a second cold playlist scan
  // and enable segment proxying immediately so segments carry required headers
  // and clean single-value CORS.
  if (restrictedHeaders && isKnownHlsEndpoint(rawUrl, sourceType)) {
    return {
      url: buildVidaaEdgeUrl("/hls", rawUrl, requestHeaders, { proxySegments: true }),
      resolvedUrl: rawUrl,
      sourceType: "application/vnd.apple.mpegurl",
      preferEngine: "hls.js",
      mode: "hls-manifest-segments",
      redirected: false
    };
  }

  const resolveUrl = buildVidaaEdgeUrl("/resolve", rawUrl, requestHeaders);
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    const response = await fetchImpl(resolveUrl, {
      method: "GET",
      headers: { "X-Proxy-Token": token },
      signal: controller?.signal
    });
    if (!response.ok) return null;
    const data = await response.json();
    const upstreamStatus = Number(data?.status || 0);
    // Fail open whenever the edge Worker itself was rejected (e.g. 403/427
    // datacenter IP block on Pixeldrain/HubCloud/PlavioHD) so the TV plays the
    // original URL directly from the user's own IP without poisoning sourceType.
    if (!Number.isFinite(upstreamStatus) || upstreamStatus < 200 || upstreamStatus >= 400) {
      return null;
    }
    const finalUrl = String(data?.finalUrl || rawUrl).trim() || rawUrl;
    const resolvedType = String(data?.contentType || "").trim();
    const safeMediaType = isMediaContentType(resolvedType) ? resolvedType : "";
    const isHls =
      Boolean(data?.isHls) ||
      /mpegurl/i.test(resolvedType) ||
      /mpegurl/i.test(String(sourceType || "")) ||
      /\.m3u8(?:$|\?)/i.test(finalUrl);
    const redirected = Boolean(data?.redirected) && finalUrl !== rawUrl;
    const hasHeaders = Object.keys(requestHeaders || {}).length > 0;

    if (isHls) {
      const needsSegmentProxy = Boolean(restrictedHeaders) || data?.directOk === false;
      return {
        url: buildVidaaEdgeUrl("/hls", finalUrl, requestHeaders, {
          proxySegments: needsSegmentProxy
        }),
        resolvedUrl: finalUrl,
        sourceType: "application/vnd.apple.mpegurl",
        preferEngine: "hls.js",
        mode: needsSegmentProxy ? "hls-manifest-segments" : "hls-manifest",
        redirected
      };
    }

    if (
      !isKnownDashEndpoint(finalUrl, safeMediaType || sourceType) &&
      (Boolean(forceStreamProxy) ||
        (data?.directOk === false && (restrictedHeaders || notWebReady || hasHeaders)))
    ) {
      return {
        url: buildVidaaEdgeUrl("/seg", finalUrl, requestHeaders),
        resolvedUrl: finalUrl,
        sourceType: safeMediaType || sourceType,
        preferEngine: null,
        mode: forceStreamProxy ? "stream-proxy-fallback" : "stream-headers",
        redirected
      };
    }

    return {
      url: finalUrl,
      resolvedUrl: finalUrl,
      sourceType: safeMediaType || sourceType,
      preferEngine: null,
      mode: redirected ? "redirect-resolved" : "direct",
      redirected
    };
  } catch {
    return null;
  } finally {
    if (timer != null) clearTimeout(timer);
  }
}
